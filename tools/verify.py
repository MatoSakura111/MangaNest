#!/usr/bin/env python3
"""MangaNest 验证入口（三档分层：日常秒检 / 里程碑合批 / 发版全量）。

日常写代码不跑全量回归；重测试集中在里程碑阶段统一跑一次；重型矩阵只留给发版。

用法：
  python tools/verify.py                 # 默认 = --changed（秒级，不跑测试套件）
  python tools/verify.py --changed       # 日常微循环：静态红线 + 改动 JS 语法（<2s）
  python tools/verify.py --milestone     # 里程碑：自上次过门快照以来的改动一次合批测完并更新快照
  python tools/verify.py --release       # 发版：全量前端 + Rust + 本地 E2E（重型）
  python tools/verify.py --js / --rs / --fast / --e2e / --rs-pkg <pkg>  # 定向诊断子集（CI 用 --js/--rs）
  python tools/verify.py --quiet         # 只输出失败项与总结果

退出码：0 全过；1 有失败。失败详情落盘，stdout 只给摘要与前几条报错。
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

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
            creationflags=_CREATE_NO_WINDOW,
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
            creationflags=_CREATE_NO_WINDOW,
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


_PKG_TYPE_CACHE: dict[Path, bool] = {}


def _is_strong_esm(path: str) -> bool:
    """与 node 一致：.mjs 或最近 package.json 标明 type=module 为明确 ESM。"""
    p = Path(path)
    if p.suffix == ".mjs":
        return True
    d = p.parent
    while True:
        pj = d / "package.json"
        if pj.is_file():
            cached = _PKG_TYPE_CACHE.get(pj)
            if cached is None:
                try:
                    cached = json.loads(pj.read_text(encoding="utf-8")).get("type") == "module"
                except (OSError, ValueError):
                    cached = False
                _PKG_TYPE_CACHE[pj] = cached
            return cached
        if d.parent == d:
            return False
        d = d.parent


# 单进程批量语法检查：CJS 用 vm.compileFunction（与 node --check 的 CJS 包装一致，允许顶层 return），
# 明确 ESM 用 SourceTextModule；其余 .js 先按 CJS 解析、失败再按 ESM 复检，
# 对齐 Node 22 的 --experimental-detect-module 自动探测，严格度不低于逐个 node --check。
_NODE_CHECK_SCRIPT = r"""
const fs = require('fs');
const vm = require('vm');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const bad = [];
function fmt(e) { return (e && (e.stack || e.message)) || String(e); }
for (const [f, strongEsm] of payload) {
  try {
    const src = fs.readFileSync(f, 'utf8');
    if (strongEsm) {
      new vm.SourceTextModule(src, { identifier: f });
    } else {
      try {
        vm.compileFunction(src, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: f });
      } catch (cjsErr) {
        try {
          new vm.SourceTextModule(src, { identifier: f });
        } catch (esmErr) {
          bad.push({ file: f, error: fmt(esmErr || cjsErr) });
        }
      }
    }
  } catch (e) {
    bad.push({ file: f, error: fmt(e) });
  }
}
process.stdout.write(JSON.stringify(bad));
"""


def node_check_all(files: list[str]) -> tuple[bool, str]:
    """单进程批量检查全部 JS/MJS 语法，返回 (是否全过, 汇总输出)。"""
    if not files:
        return True, "无改动 JS，跳过"
    payload = [[str(Path(f).resolve()), _is_strong_esm(f)] for f in files]
    try:
        p = subprocess.run(
            ["node", "--experimental-vm-modules", "--no-warnings", "-e", _NODE_CHECK_SCRIPT],
            input=json.dumps(payload),
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            creationflags=_CREATE_NO_WINDOW,
        )
    except OSError as exc:
        return False, "node 批量语法检查启动失败：%s" % exc
    try:
        bad = json.loads(p.stdout or "[]")
    except ValueError:
        detail = ((p.stderr or "") + (p.stdout or "")).strip() or "退出码 %d" % p.returncode
        return False, "node 批量语法检查异常：%s" % detail
    if bad:
        return False, "\n".join("%s\n%s" % (b.get("file", ""), (b.get("error") or "").strip()) for b in bad)
    if p.returncode != 0:
        return False, ((p.stderr or "") + (p.stdout or "")).strip()
    return True, "检查 %d 个 JS，全部通过" % len(files)


def parse_porcelain_z(raw: str) -> list[str]:
    """解析 `git status --porcelain -uall -z` 输出，返回新增/修改文件相对路径。"""
    tokens = raw.split("\0")
    out: list[str] = []
    i = 0
    while i < len(tokens):
        entry = tokens[i]
        i += 1
        if len(entry) < 4:
            continue
        code = entry[:2]
        rel = entry[3:]
        if "R" in code or "C" in code:
            i += 1  # -z 下 rename/copy 的新旧路径分两个 NUL 字段，先新后旧
        if "D" in code:
            continue
        if rel:
            out.append(rel)
    return out


def changed_files() -> list[Path]:
    """返回工作区 + 暂存区中新增或修改的文件路径。"""
    p = subprocess.run(
        ["git", "-c", "core.quotepath=false", "status", "--porcelain", "-uall", "-z"],
        cwd=str(ROOT), capture_output=True, text=True,
        encoding="utf-8", errors="replace",
        creationflags=_CREATE_NO_WINDOW,
    )
    if p.returncode != 0:
        return []
    out: list[Path] = []
    for rel in parse_porcelain_z(p.stdout):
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

    仅替代中途自检；阶段收尾仍须跑 --rs 或里程碑统一验证。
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


def _run_lane_cmd(cmd: list[str], timeout: int = 240) -> tuple[int, str, float]:
    """跑一条车道命令，返回 (returncode, 合并输出, 耗时秒)。超时返回 124 并尽量终止自己的进程树。"""
    t0 = time.perf_counter()
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=str(ROOT),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=_CREATE_NO_WINDOW,
        )
    except OSError as exc:
        return 127, "启动失败：%s" % exc, time.perf_counter() - t0
    try:
        out, _ = proc.communicate(timeout=timeout)
        return proc.returncode, out or "", time.perf_counter() - t0
    except subprocess.TimeoutExpired:
        # 只清理本车道自己拉起的进程树（Windows 下 taskkill /T 可带走 Edge 孙子进程）。
        if os.name == "nt":
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    capture_output=True, text=True, timeout=30,
                    creationflags=_CREATE_NO_WINDOW,
                )
            except Exception:
                proc.kill()
        else:
            proc.kill()
        try:
            out, _ = proc.communicate(timeout=10)
        except Exception:
            out = ""
        msg = (out or "") + "\n[timeout] 超过 %ds，已终止本车道进程树" % timeout
        return 124, msg, time.perf_counter() - t0


def run_accept_parallel(skip_build: bool = False) -> int:
    """并行验收：前置构建后并发跑 js 门禁、移动 E2E、深浅色截图与红线/文档检查。"""
    if not skip_build:
        shell_bin = shutil.which("pwsh") or shutil.which("powershell") or "pwsh"
        print("[build] 前置构建 webapp/dist ...")
        t_build = time.perf_counter()
        try:
            b = subprocess.run(
                [shell_bin, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(ROOT / "tools" / "build_web.ps1")],
                cwd=str(ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=_CREATE_NO_WINDOW,
            )
        except OSError as exc:
            print("[FAIL] 前置构建无法启动：%s" % exc)
            return 1
        if b.returncode != 0:
            print("[FAIL] 前置构建失败（退出码 %d），并行验收中止" % b.returncode)
            combined = ((b.stdout or "") + "\n" + (b.stderr or "")).strip()
            for line in combined.splitlines()[-12:]:
                print(line)
            return b.returncode
        print("[ ok ] %-12s %.1fs" % ("build", time.perf_counter() - t_build))
    else:
        print("[skip] 跳过前置构建，直接对现有 webapp/dist 跑并行验收")

    lanes: list[tuple[str, list[list[str]]]] = [
        ("js-gates", [[sys.executable, str(ROOT / "tools" / "verify.py"), "--js"]]),
        ("mobile-e2e", [["node", str(ROOT / "tools" / "e2e" / "web-mobile-layout.mjs")]]),
        ("screenshots", [[
            "node",
            str(ROOT / "tools" / "e2e" / "web-mobile-screenshots.mjs"),
            str(ROOT / "webapp" / "dist"),
            str(ROOT / "artifacts" / "e2e" / "mobile-shots"),
        ]]),
        ("rules-docs", [c for c in (
            [sys.executable, str(ROOT / "tools" / "rules_check.py"), "--full"],
            [sys.executable, str(ROOT / "tools" / "agents_md_check.py")]
            if (ROOT / "tools" / "agents_md_check.py").is_file() else None,
        ) if c is not None]),
    ]

    def run_lane(item: tuple[str, list[list[str]]]) -> tuple[str, int, float, str]:
        name, cmds = item
        t0 = time.perf_counter()
        chunks: list[str] = []
        rc = 0
        for cmd in cmds:
            rc_i, out_i, _ = _run_lane_cmd(cmd)
            chunks.append("$ " + " ".join(cmd) + "\n" + out_i)
            if rc_i != 0:
                rc = rc_i
                break
        return name, rc, time.perf_counter() - t0, "\n".join(chunks)

    t_all = time.perf_counter()
    with ThreadPoolExecutor(max_workers=4) as ex:
        results = list(ex.map(run_lane, lanes))
    wall = time.perf_counter() - t_all

    failed: list[tuple[str, str]] = []
    for name, rc, secs, out in results:
        if rc == 0:
            print("[ ok ] %-12s %.1fs" % (name, secs))
        else:
            print("[FAIL] %-12s %.1fs (退出码 %d)" % (name, secs, rc))
            failed.append((name, out))

    if failed:
        print()
        for name, out in failed:
            print("=== %s ===" % name)
            for line in out.splitlines()[-12:]:
                print(line)
            print()
        print("并行验收未通过：%d/%d 条车道失败（总耗时 %.1fs）" % (len(failed), len(lanes), wall))
        return 1

    print("并行验收通过：%d 条车道全部通过（总耗时 %.1fs）" % (len(lanes), wall))
    return 0


def git_dir() -> Path:
    p = subprocess.run(["git", "rev-parse", "--git-dir"], cwd=str(ROOT),
                       capture_output=True, text=True, encoding="utf-8",
                       creationflags=_CREATE_NO_WINDOW)
    if p.returncode == 0 and p.stdout.strip():
        gd = Path(p.stdout.strip())
        return gd if gd.is_absolute() else (ROOT / gd).resolve()
    return ROOT / ".git"


def ensure_hooks() -> None:
    """把入库 .githooks 设为本地 core.hooksPath（幂等，本地仓库自动生效）。"""
    if not (ROOT / ".githooks" / "pre-commit").is_file():
        return
    try:
        cur = subprocess.run(
            ["git", "config", "--local", "core.hooksPath"], cwd=str(ROOT),
            capture_output=True, text=True, encoding="utf-8",
            creationflags=_CREATE_NO_WINDOW,
        ).stdout.strip()
        if cur != ".githooks":
            subprocess.run(["git", "config", "--local", "core.hooksPath", ".githooks"],
                           cwd=str(ROOT), check=True, capture_output=True,
                           creationflags=_CREATE_NO_WINDOW)
            print("[hooks] core.hooksPath -> .githooks（pre-commit 只做亚秒静态检查）")
    except (OSError, subprocess.SubprocessError):
        pass


def snapshot_files() -> dict[str, str]:
    """源码内容快照（忽略构建产物/vendor），用于精确圈定『距上次里程碑以来』的改动。"""
    skip = {"target", "node_modules", "dist", "dist-full", "__pycache__", "vendor", "prebaked"}
    exts = (".js", ".mjs", ".py", ".rs", ".css", ".html", ".ps1", ".toml")
    snap: dict[str, str] = {}
    for top in ("desktop", "tools", "webapp", "extension"):
        base = ROOT / top
        if not base.is_dir():
            continue
        for dp, dn, fn in os.walk(base):
            dn[:] = [d for d in dn if d not in skip]
            for name in fn:
                if not name.endswith(exts):
                    continue
                p = Path(dp) / name
                try:
                    rel = p.relative_to(ROOT).as_posix()
                    snap[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
                except OSError:
                    continue
    return snap


def uncommitted_rel_paths() -> set[str]:
    rels: set[str] = set()
    for args in (["diff", "--name-only", "HEAD"], ["ls-files", "--others", "--exclude-standard"]):
        p = subprocess.run(["git", *args], cwd=str(ROOT), capture_output=True,
                           text=True, encoding="utf-8", errors="replace",
                           creationflags=_CREATE_NO_WINDOW)
        for line in p.stdout.splitlines():
            if line.strip():
                rels.add(line.strip().replace("\\", "/"))
    return rels


def milestone_changed_paths(snap: dict[str, str]) -> set[str]:
    marker = git_dir() / "mh-milestone.json"
    try:
        data = json.loads(marker.read_text(encoding="utf-8"))
        old: dict[str, str] = data.get("files", {})
    except (OSError, ValueError):
        return uncommitted_rel_paths()
    changed = {k for k, v in snap.items() if old.get(k) != v}
    changed.update(k for k in old if k not in snap)
    return changed


def save_milestone_snapshot(snap: dict[str, str]) -> None:
    marker = git_dir() / "mh-milestone.json"
    try:
        marker.write_text(json.dumps({"time": int(time.time()), "files": snap}), encoding="utf-8")
    except OSError:
        pass


def rust_pkg_for(rel: str) -> str | None:
    if rel.startswith("desktop/crates/core/"):
        return "mh-core"
    if rel.startswith("desktop/crates/mpv/"):
        return "mh-mpv"
    if rel.startswith("desktop/crates/server/"):
        return "mh-server"
    if rel.startswith("desktop/src-tauri/") or rel in ("desktop/Cargo.toml", "desktop/Cargo.lock"):
        return "manganest"
    return None


def changed_steps(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    """日常微循环（<2s）：静态红线 + 改动 JS 语法；绝不跑全量 node 测试 / cargo / E2E。"""
    steps: list[tuple[str, list[str], Path]] = [
        ("rules", py("rules_check.py", "--full", "--no-node", "--worktree"), ROOT),
        ("rs_size", py("rs_size_check.py"), ROOT),
    ]
    js = [
        str(p) for p in changed_files()
        if p.suffix in (".js", ".mjs") and "vendor" not in p.parts and "dist" not in p.parts
    ]
    if js:
        steps.append(("node-check-changed", ["node-check-each", *js], ROOT) if shutil.which("node")
                     else ("node", ["node", "--version"], ROOT))
    return steps


def milestone_steps(allow_missing: bool = False) -> tuple[list[tuple[str, list[str], Path]], dict[str, str]]:
    """里程碑合批：自上次过门快照以来的改动一次测完。重测试只在这里统一跑。"""
    snap = snapshot_files()
    changed = milestone_changed_paths(snap)
    steps: list[tuple[str, list[str], Path]] = [
        ("manifest", py("web_manifest_check.py"), ROOT),
        ("freevar", py("freevar_check.py"), ROOT),
        ("rules", py("rules_check.py", "--full", "--no-node"), ROOT),
        ("rules-test", py("test_rules_check.py"), ROOT),
        ("rs_size", py("rs_size_check.py"), ROOT),
    ]
    if any(p.startswith("tools/") and p.endswith((".ps1", ".py")) for p in changed):
        steps.append(("deploy-test", py("test_deploy_codeonly.py"), ROOT))
        if (ROOT / "tools" / "test_workflow_tools.py").is_file():
            steps.append(("workflow-test", py("test_workflow_tools.py"), ROOT))

    js_changed = [
        str(ROOT / r) for r in sorted(changed)
        if r.endswith((".js", ".mjs")) and (ROOT / r).is_file()
        and "vendor" not in r and "dist" not in r
    ]
    if js_changed and shutil.which("node"):
        steps.append(("node-check-changed", ["node-check-each", *js_changed], ROOT))

    test_files: list[str] = []
    if any(r.startswith("desktop/web/") for r in changed):
        test_files.extend(str(p) for p in sorted(ROOT.glob("desktop/web/**/*.test.js")))
    if any(r.startswith("webapp/") for r in changed):
        test_files.extend(str(p) for p in sorted(ROOT.glob("webapp/tests/*.test.mjs")))
    if not changed:
        test_files.extend(str(p) for p in sorted(ROOT.glob("desktop/web/**/*.test.js")))
    if test_files and shutil.which("node"):
        steps.append(("node-test-batch", ["node", "--test", *sorted(set(test_files))], ROOT))

    pkgs: list[str] = []
    tauri_touched = False
    for r in sorted(changed):
        pkg = rust_pkg_for(r)
        if pkg == "manganest":
            tauri_touched = True
        elif pkg and pkg not in pkgs:
            pkgs.append(pkg)
    if pkgs:
        cmd = ["cargo", "test"]
        for pkg in pkgs:
            cmd.extend(["-p", pkg])
        cmd.append("--lib")
        steps.append(("rs-test-" + "-".join(pkgs), cmd, ROOT / "desktop"))
        steps.append(("rs_panic", py("rs_panic_audit.py", "--strict"), ROOT))
    if tauri_touched:
        # Tauri 壳无 lib target，单独 --bin 跑避免 generate_context 并发写资源冲突。
        steps.append(("rs-test-manganest-bin", ["cargo", "test", "-p", "manganest", "--bin", "manganest"], ROOT / "desktop"))
    return steps, snap


def release_steps(allow_missing: bool = False) -> list[tuple[str, list[str], Path]]:
    steps = js_steps(allow_missing=allow_missing) + rs_steps(allow_missing=allow_missing)
    steps.append(("rs-test-core", ["cargo", "test", "-p", "mh-core", "-p", "mh-server", "--lib"], ROOT / "desktop"))
    steps.extend(desktop_fixture_step(allow_missing=allow_missing))
    if (ROOT / "webapp" / "dist" / "index.html").is_file():
        steps.append(("e2e-web", ["node", str(ROOT / "tools" / "e2e" / "web-smoke.mjs")], ROOT))
    return steps


def failure_digest(out: str, limit: int = 1200) -> str:
    """失败输出优先摘报错/断言段，压到 ~1KB 内，避免整份测试日志挤进模型上下文。"""
    lines = out.splitlines()
    picked = [
        ln for ln in lines
        if any(k in ln for k in ("FAIL", "fail", "Error", "error", "assert", "✖", "not ok", "未通过", "Exception"))
    ]
    text = "\n".join(picked[:14]) if picked else "\n".join(lines[-12:])
    return text[:limit]


def run_timed(step: tuple[str, list[str], Path], env: dict[str, str], allow_missing: bool) -> tuple[bool, str, float]:
    t0 = time.perf_counter()
    ok, out = run(step[0], step[1], step[2], env, allow_missing=allow_missing)
    return ok, out, time.perf_counter() - t0


def main() -> int:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--changed", action="store_true", help="日常秒检：静态红线 + 改动 JS 语法（不跑测试套件）")
    g.add_argument("--milestone", action="store_true", help="里程碑合批：自上次过门快照以来的改动一次测完")
    g.add_argument("--release", action="store_true", help="发版全量：前端全套 + Rust 测试 + 本地 E2E")
    g.add_argument("--fast", action="store_true", help="兼容旧用法：改动快检 + 全部 node 单测（新流程请用 --changed）")
    g.add_argument("--js", action="store_true", help="前端全部检查（CI / 定向排障用）")
    g.add_argument("--rs", action="store_true", help="Rust check + 行数/panic 审计")
    g.add_argument("--rs-pkg", metavar="PKG", help="单包快检：cargo check -p PKG --lib + rs_size/rs_panic")
    g.add_argument("--e2e", action="store_true", help="单独跑本地 Edge CDP E2E（串行）")
    ap.add_argument("--allow-missing", action="store_true", help="外部命令缺失时跳过而非失败")
    ap.add_argument("--quiet", action="store_true", help="只输出失败项与总结果")
    ap.add_argument("--accept-parallel", action="store_true", help="旧版并行移动 E2E / 截图验收（仅发版/移动专项使用）")
    ap.add_argument("--skip-build", action="store_true", help="与 --accept-parallel 搭配：跳过前置 webapp 构建")
    ap.add_argument("--timing", action="store_true", help="额外输出阶段耗时（毫秒级），默认输出格式不变")
    args = ap.parse_args()
    timing = args.timing or os.environ.get("VERIFY_TIMING") == "1"
    t_collect_start = time.perf_counter()

    ensure_hooks()
    if args.accept_parallel:
        return run_accept_parallel(skip_build=args.skip_build)

    mode = "changed"
    milestone_snap: dict[str, str] | None = None
    if args.milestone:
        mode = "milestone"
        steps, milestone_snap = milestone_steps(allow_missing=args.allow_missing)
    elif args.release:
        mode = "release"
        steps = release_steps(allow_missing=args.allow_missing)
    elif args.fast:
        mode = "fast"
        steps = fast_steps(allow_missing=args.allow_missing)
    elif args.js:
        mode = "js"
        steps = js_steps(allow_missing=args.allow_missing)
    elif args.rs:
        mode = "rs"
        steps = rs_steps(allow_missing=args.allow_missing)
    elif args.rs_pkg:
        mode = "rs-pkg"
        steps = rs_pkg_steps(args.rs_pkg, allow_missing=args.allow_missing)
    elif args.e2e:
        mode = "e2e"
        steps = e2e_steps(allow_missing=args.allow_missing)
    else:
        steps = changed_steps(allow_missing=args.allow_missing)

    t_collect = time.perf_counter() - t_collect_start
    t_all = time.perf_counter()
    env = env_with_mingw()
    results: list[tuple[bool, str, float]] = []
    if args.e2e or len(steps) <= 1:
        for s in steps:
            results.append(run_timed(s, env, args.allow_missing))
    elif mode == "milestone":
        # 非 Rust 步骤并行一次跑完；Rust 步骤串行，避免 cargo 锁竞争与资源并发写。
        rust_idx = [i for i, s in enumerate(steps) if s[0].startswith(("rs-", "rs_"))]
        other_idx = [i for i in range(len(steps)) if i not in rust_idx]
        indexed: dict[int, tuple[bool, str, float]] = {}
        with ThreadPoolExecutor(max_workers=min(4, max(1, len(other_idx)))) as ex:
            for i, r in zip(other_idx, ex.map(lambda i: run_timed(steps[i], env, args.allow_missing), other_idx)):
                indexed[i] = r
        for i in rust_idx:
            indexed[i] = run_timed(steps[i], env, args.allow_missing)
        results = [indexed[i] for i in range(len(steps))]
    else:
        with ThreadPoolExecutor(max_workers=min(4, len(steps))) as ex:
            results = list(ex.map(lambda s: run_timed(s, env, args.allow_missing), steps))

    if timing:
        print(
            "[timing] collect=%.3fs run=%.3fs" % (t_collect, time.perf_counter() - t_all),
            file=sys.stderr,
        )
    failed: list[tuple[str, str]] = []
    for s, (ok, out, dt) in zip(steps, results):
        name = s[0]
        if ok:
            if not args.quiet:
                print("[ ok ] %s (%.1fs)" % (name, dt))
        else:
            failed.append((name, out))
            print("[FAIL] %s (%.1fs)" % (name, dt))

    if failed:
        log_dir = Path("D:/MangaNest/manganest-build/tmp/verify-logs") / time.strftime("%Y%m%d-%H%M%S")
        try:
            log_dir.mkdir(parents=True, exist_ok=True)
            for name, out in failed:
                (log_dir / (name + ".log")).write_text(out, encoding="utf-8")
        except OSError:
            log_dir = None
        print()
        for name, out in failed[:5]:
            print("=== %s ===\n%s" % (name, failure_digest(out)))
        if len(failed) > 5:
            print("... 另有 %d 项失败（详见日志目录）" % (len(failed) - 5))
        if log_dir is not None:
            print("完整失败日志：%s" % log_dir)
        print("验证未通过：%d/%d 项失败（总耗时 %.1fs）" % (len(failed), len(steps), time.perf_counter() - t_all))
        return 1

    if milestone_snap is not None:
        save_milestone_snapshot(milestone_snap)
    if not args.quiet:
        print("验证通过 [%s]：%d 项全部通过（总耗时 %.1fs）" % (mode, len(steps), time.perf_counter() - t_all))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
