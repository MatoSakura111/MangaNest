#!/usr/bin/env python3
"""MangaNest 统一验证入口：一条命令跑完全部闸门。

把分散的检查合并成一次进程调用：前端静态检查 + 语法检查 + 单测 + Rust 检查。
提交 / 发版 / CI 都跑这一条。

用法：
  python tools/verify.py                 # 全部检查（独立步骤并行，提交/发版前必跑）
  python tools/verify.py --fast          # 日常快检：只检 git 改动涉及的 JS/MJS/RS + 廉价结构检查
  python tools/verify.py --js            # 前端：manifest + css_dead(--strict) + freevar + rules + node-check + node-test
  python tools/verify.py --rs            # Rust：cargo check + rs_size + rs_panic(--strict)
  python tools/verify.py --rs-pkg mh-server # 编码中途单包快检：只 check 指定包 lib + 规则检查
  python tools/verify.py --e2e           # 只跑本地 E2E（Edge CDP，不连外网，串行）
  python tools/verify.py --allow-missing # 缺少外部工具时跳过而非失败
  python tools/verify.py --quiet         # 只输出失败项与总结果

退出码：0 全过；1 有失败。
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Windows 控制台与 CI 的默认代码页可能不是 UTF-8；输出中文前统一改掉，避免 UnicodeEncodeError。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")


def mingw_bin() -> Path | None:
    """定位 MinGW-w64 的 bin 目录：优先 MANGANEST_MINGW，其次 PATH 里的交叉编译器。"""
    env = os.environ.get("MANGANEST_MINGW")
    if env and Path(env).is_dir():
        return Path(env)
    for name in ("x86_64-w64-mingw32-gcc.exe", "x86_64-w64-mingw32-gcc"):
        found = shutil.which(name)
        if found:
            return Path(found).parent
    # 常见本机离线安装位置兜底（存在交叉编译器才认，不盲目写 PATH）。
    fallback = Path("D:/mingw64/bin")
    if (fallback / "x86_64-w64-mingw32-gcc.exe").is_file():
        return fallback
    return None


def env_with_mingw() -> dict[str, str]:
    """GNU 工具链下 cargo 需要 windres 与 C 编译器，把 MinGW 放到 PATH 最前面。"""
    env = dict(os.environ)
    # 子脚本同样按 UTF-8 输出，避免 CI 默认 cp1252 打印中文时崩掉。
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    found = mingw_bin()
    if found:
        env["PATH"] = str(found) + os.pathsep + env.get("PATH", "")
    return env


def cargo_check(cwd: Path, env: dict[str, str]) -> tuple[bool, str]:
    """分两步跑 cargo check：先库/二进制，再测试/示例。

    Tauri 的 generate_context! 在编译时会把嵌入资源写到 OUT_DIR；同一个包里的
    二进制与测试目标并行编译时会同时读写同一批资源文件，在 Windows 上偶发
    「拒绝访问」。拆成两次串行调用后目标产物被复用，不再并发写。
    """
    for args in (
        ["cargo", "check", "--workspace", "--lib", "--bins"],
        ["cargo", "check", "--workspace", "--tests", "--examples"],
    ):
        p = subprocess.run(
            args, cwd=str(cwd), env=env, capture_output=True,
            text=True, encoding="utf-8", errors="replace",
        )
        if p.returncode != 0:
            return False, ((p.stdout or "") + (p.stderr or "")).strip()
    return True, "cargo check 通过（库/二进制 + 测试/示例）"


def run(
    name: str, cmd: list[str], cwd: Path, env: dict[str, str], allow_missing: bool = False
) -> tuple[bool, str]:
    # 伪命令走自定义校验，其余照常。
    if cmd[0] == "node-check-each":
        return node_check_all(cmd[1:])
    if cmd[0] == "cargo-check-split":
        return cargo_check(cwd, env)
    if len(cmd) > 1 and cmd[1].endswith(".py") and not Path(cmd[1]).is_file():
        return False, "%s: 脚本文件不存在：%s" % (name, cmd[1])
    try:
        p = subprocess.run(
            cmd, cwd=str(cwd), env=env, capture_output=True,
            text=True, encoding="utf-8", errors="replace",
        )
    except FileNotFoundError:
        if allow_missing:
            return True, "%s: 未安装（%s），已跳过" % (name, cmd[0])
        return False, "%s: 命令未找到（%s）；如需跳过请显式传 --allow-missing" % (name, cmd[0])
    out = ((p.stdout or "") + (p.stderr or "")).strip()
    return p.returncode == 0, out


def py(script: str, *args: str) -> list[str]:
    return [sys.executable, str(ROOT / "tools" / script), *args]


def node_test_step(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    """收集 webapp/desktop/tools 下的 *.test.* 并组装成 node --test 步骤。"""
    test_files: list[str] = []
    for pat in ("webapp/tests/*.test.mjs", "desktop/web/**/*.test.js", "tools/*.test.js"):
        for p in sorted(ROOT.glob(pat)):
            if any(part in ("vendor", "dist", "node_modules") for part in p.parts):
                continue
            test_files.append(str(p))
    if not test_files:
        return []
    if shutil.which("node"):
        return [("node-test", ["node", "--test", *test_files], ROOT)]
    if allow_missing:
        return []
    return [("node-test", ["node", "--version"], ROOT)]


def meta_steps() -> list[tuple[str, list[str], Path]]:
    # 只放 git 跟踪、干净 clone 必然存在的元检查；AGENTS.md/repo_map 属本机私有约定，
    # 由本机手工或独立包装脚本检查，不进 verify.py 默认链路。
    return []


def js_steps(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    steps: list[tuple[str, list[str], Path]] = []
    steps.append(("manifest", py("web_manifest_check.py"), ROOT))
    steps.append(("css_dead", py("css_dead_check.py", "--strict"), ROOT))
    # 拆过 IIFE 闭包（player/ reader/ anime/）后，裸引用只有运行时才炸：
    # node --check 是语法检查，拦不住 ReferenceError。
    steps.append(("freevar", py("freevar_check.py"), ROOT))
    steps.append(("rules", py("rules_check.py", "--full", "--no-node"), ROOT))
    steps.append(("rules-test", py("test_rules_check.py"), ROOT))
    # node --check 覆盖所有改得动的 JS/MJS（含 Pages Functions / SW / 工具脚本）。
    js_dirs = ["desktop/web", "webapp/web-shim", "webapp/functions", "tools", "extension"]
    files: list[str] = []
    for d in js_dirs:
        base = ROOT / d
        if not base.is_dir():
            continue
        for ext in ("*.js", "*.mjs"):
            for p in sorted(base.rglob(ext)):
                if any(part in ("vendor", "dist", "node_modules") for part in p.parts):
                    continue
                files.append(str(p))
    sw_file = ROOT / "webapp" / "sw.js"
    if sw_file.is_file():
        files.append(str(sw_file))
    # node --check 只校验第一个文件，多余参数被当脚本参数静默忽略 ——
    # 必须逐个调用，否则第 2 个文件之后语法错误全部漏检。
    has_node = bool(shutil.which("node"))
    if files:
        if has_node:
            steps.append(("node-check", ["node-check-each", *files], ROOT))
        elif not allow_missing:
            steps.append(("node-check", ["node", "--version"], ROOT))
    # 单测也是提交/发版前必跑项：验证全过但单测已红的情况不能再漏。
    steps.extend(node_test_step(allow_missing=allow_missing))
    return steps


def _check_one_js(f: str) -> str | None:
    p = subprocess.run(
        ["node", "--check", f], capture_output=True,
        text=True, encoding="utf-8", errors="replace",
    )
    if p.returncode != 0:
        return "%s\n%s" % (f, (p.stderr or "").strip())
    return None


def node_check_all(files: list[str]) -> tuple[bool, str]:
    """并行逐个 node --check，返回 (是否全过, 汇总输出)。"""
    if not files:
        return True, "无改动 JS，跳过"
    workers = min(8, max(1, len(files)))
    with ThreadPoolExecutor(max_workers=workers) as ex:
        results = list(ex.map(_check_one_js, files))
    bad = [r for r in results if r]
    if bad:
        return False, "\n".join(bad)
    return True, "检查 %d 个 JS，全部通过" % len(files)


def changed_files() -> list[Path]:
    """返回工作区 + 暂存区中新增或修改的文件路径。"""
    p = subprocess.run(
        ["git", "status", "--porcelain", "-uall"],
        cwd=str(ROOT), capture_output=True, text=True,
        encoding="utf-8", errors="replace",
    )
    if p.returncode != 0:
        return []
    out: list[Path] = []
    for line in p.stdout.splitlines():
        if len(line) < 4:
            continue
        code = line[:2]
        if "D" in code:
            continue
        rel = line[3:].strip()
        if " -> " in rel:
            rel = rel.split(" -> ", 1)[1].strip()
        rel = rel.strip('"')
        full = ROOT / rel
        if full.is_file():
            out.append(full)
    return out


def fast_steps(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    """日常快检：廉价结构检查 + 改动涉及的 JS/MJS/RS 检查 + 全部 node 单测（提交前仍需全量）。"""
    changed = changed_files()
    steps: list[tuple[str, list[str], Path]] = [
        ("manifest", py("web_manifest_check.py"), ROOT),
        ("freevar", py("freevar_check.py"), ROOT),
        ("rules", py("rules_check.py", "--full", "--no-node"), ROOT),
        ("rules-test", py("test_rules_check.py"), ROOT),
    ]
    js_changed = [
        str(p) for p in changed
        if p.suffix in (".js", ".mjs") and "vendor" not in p.parts and "dist" not in p.parts
    ]
    if js_changed:
        if shutil.which("node"):
            steps.append(("node-check", ["node-check-each", *js_changed], ROOT))
        elif not allow_missing:
            steps.append(("node-check", ["node", "--version"], ROOT))
    rs_touched = any(
        p.suffix == ".rs" or p.name in ("Cargo.toml", "Cargo.lock")
        for p in changed
    )
    if rs_touched:
        steps.extend(rs_steps(allow_missing=allow_missing))
    steps.extend(node_test_step(allow_missing=allow_missing))
    return steps


def rs_steps(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    steps: list[tuple[str, list[str], Path]] = []
    desktop = ROOT / "desktop"
    has_cargo = bool(shutil.which("cargo") or (mingw_bin() and (mingw_bin() / "cargo.exe").exists()))
    if has_cargo:
        steps.append(("cargo-check", ["cargo-check-split"], desktop))
    elif not allow_missing:
        steps.append(("cargo-check", ["cargo", "--version"], desktop))
    steps.append(("rs_size", py("rs_size_check.py"), ROOT))
    steps.append(("rs_panic", py("rs_panic_audit.py", "--strict"), ROOT))
    return steps


def rs_pkg_steps(pkg: str, allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    """编码中途单包快检：避免为单个 crates 业务改动 check 整个 workspace 与 Tauri 壳。

    仅替代中途自检；阶段收尾仍须按目录 AGENTS.md 跑 --rs 或全量 verify.py。
    """
    steps: list[tuple[str, list[str], Path]] = []
    desktop = ROOT / "desktop"
    has_cargo = bool(shutil.which("cargo") or (mingw_bin() and (mingw_bin() / "cargo.exe").exists()))
    if has_cargo:
        steps.append(("cargo-check-pkg", ["cargo", "check", "-p", pkg, "--lib"], desktop))
    elif not allow_missing:
        steps.append(("cargo-check-pkg", ["cargo", "--version"], desktop))
    steps.append(("rs_size", py("rs_size_check.py"), ROOT))
    steps.append(("rs_panic", py("rs_panic_audit.py", "--strict"), ROOT))
    return steps


def desktop_fixture_step(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    extra = ["--allow-skip"] if allow_missing else []
    return [
        ("e2e-desktop", ["node", str(ROOT / "tools" / "e2e" / "desktop-fixture.mjs")] + extra, ROOT),
        ("e2e-library", ["node", str(ROOT / "tools" / "e2e" / "desktop-library-filter.mjs")], ROOT),
    ]


def e2e_steps(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    if not shutil.which("node"):
        if allow_missing:
            return []
        return [("e2e", ["node", "--version"], ROOT)]
    return [
        ("e2e-web", ["node", str(ROOT / "tools" / "e2e" / "web-smoke.mjs")], ROOT),
    ] + desktop_fixture_step(allow_missing=allow_missing)


def main() -> int:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--fast", action="store_true", help="日常快检：改动涉及的 JS/MJS/RS + 廉价结构检查 + 全部 node 单测")
    g.add_argument("--js", action="store_true", help="只跑前端相关")
    g.add_argument("--rs", action="store_true", help="只跑 Rust 相关")
    g.add_argument("--rs-pkg", metavar="PKG", help="编码中途单包快检：cargo check -p PKG --lib + rs_size/rs_panic")
    g.add_argument("--e2e", action="store_true", help="跑本地 Edge CDP 端到端测试")
    ap.add_argument("--allow-missing", action="store_true", help="外部命令缺失时跳过而非失败")
    ap.add_argument("--quiet", action="store_true", help="只输出失败项")
    args = ap.parse_args()

    if args.fast:
        steps = fast_steps(allow_missing=args.allow_missing)
    elif args.js:
        steps = js_steps(allow_missing=args.allow_missing)
    elif args.rs:
        steps = rs_steps(allow_missing=args.allow_missing)
    elif args.rs_pkg:
        steps = rs_pkg_steps(args.rs_pkg, allow_missing=args.allow_missing)
    elif args.e2e:
        steps = e2e_steps(allow_missing=args.allow_missing)
    else:
        # 默认全量包含桌面 E2E（js_steps 已含全部 node 单测）。
        steps = js_steps(allow_missing=args.allow_missing) + meta_steps() + rs_steps(allow_missing=args.allow_missing) + desktop_fixture_step(allow_missing=args.allow_missing)

    env = env_with_mingw()
    if args.e2e or len(steps) <= 1:
        results = [run(name, cmd, cwd, env, allow_missing=args.allow_missing) for name, cmd, cwd in steps]
    else:
        workers = min(4, len(steps))
        with ThreadPoolExecutor(max_workers=workers) as ex:
            results = list(ex.map(lambda s: run(s[0], s[1], s[2], env, allow_missing=args.allow_missing), steps))

    failed: list[tuple[str, str]] = []
    for (name, _cmd, _cwd), (ok, out) in zip(steps, results):
        if not ok:
            failed.append((name, out))
            print("[FAIL] %s" % name)
        elif not args.quiet:
            tail = out.splitlines()[-1] if out else ""
            print("[ ok ] %-12s %s" % (name, tail[:100]))

    if failed:
        print()
        for name, out in failed:
            print("=== %s ===" % name)
            print(out[-4000:])
            print()
        print("验证未通过：%d/%d 项失败" % (len(failed), len(steps)))
        return 1

    print("验证通过：%d 项全部通过" % len(steps))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
