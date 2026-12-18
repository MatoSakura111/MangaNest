#!/usr/bin/env python3
"""MangaNest 规则闸门。

两种模式：
  python tools/rules_check.py --staged            # 只查暂存区新增行/新增文件（pre-commit 用）
  python tools/rules_check.py --full              # 全库计数 + 结构红线，不得高于 baseline
  python tools/rules_check.py --full --no-node    # 跳过内置 node --check（供 verify.py 避免重复检查）

拦截项（均带规则编号，便于快速定位修复）：
  - [Z4] 新增 *-final.css / *-late-fixes.css / *-patch.css 补丁层、!important、html body 提权
  - [H7] 新增“用户 2026-xx-xx”式口述注释（规则要求写契约，不写谁哪天说的）
  - [G13] 新增 .bak/.old/.orig/.log 文件，或 data/logs 入库
  - [G5] tools/build.ps1 丢失 UTF-8 BOM（PowerShell 5.1 会按 GBK 解析报错）
  - [B4] desktop/crates/core/Cargo.toml 引入 tauri 窗口壳依赖
  - [C5/C6] desktop/web/css 回退出现 --p-menu-solid 或 --pd-bar-floor
  - 新增/修改 JS 语法错误（有 node 时）
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "tools" / "rules_baseline.json"

PATCH_LAYER = re.compile(r"(?:-final|-late-fixes|-patch)\.css$", re.I)
USER_COMMENT = re.compile(r"用户\s*20\d{2}[-年]|20\d{2}-\d{2}-\d{2}[（(]\s*用户")
HTML_BODY = re.compile(r"^\s*html\s+body")
BAD_FILE = re.compile(r"(?:\.bak|\.old|\.orig|\.log)$", re.I)
CORE_TAURI_DEP = re.compile(r"^\s*tauri[\w-]*\s*=", re.M)
FORBIDDEN_CSS_TOKENS = (
    ("--p-menu-solid", "[C5] 禁止回退 --p-menu-solid，抽屉/浮层统一走 --p-menu 现算"),
    ("--pd-bar-floor", "[C6] 禁止回退 --pd-bar-floor，栏透明度必须 0–100 直接映射"),
)

# 工具脚本自身会提到这些模式，不按“代码注释”处理。
TEXT_EXEMPT = ("tools/",)
CODE_EXTS = {".rs", ".js", ".css", ".html"}


def git(*args: str) -> str:
    # 必须显式 utf-8：Windows 下 text=True 走本地代码页（GBK），
    # 一旦 diff 里有中文就会在读取线程里解码失败，返回 None 而不是报错。
    return subprocess.run(
        ["git", *args], cwd=ROOT, check=True, text=True,
        encoding="utf-8", errors="replace",
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    ).stdout


def staged_files() -> list[Path]:
    out = git("diff", "--cached", "--name-only", "--diff-filter=ACMR")
    return [ROOT / p for p in out.splitlines() if p.strip()]


def added_files() -> set[str]:
    out = git("diff", "--cached", "--name-only", "--diff-filter=A")
    return {p.strip() for p in out.splitlines() if p.strip()}


def staged_status_map() -> dict[str, tuple[str, str | None]]:
    """暂存区状态表：new_rel -> (status_code, old_rel_if_renamed)。"""
    out = git("diff", "--cached", "-M", "--name-status")
    info: dict[str, tuple[str, str | None]] = {}
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        code = parts[0]
        if code.startswith("R") and len(parts) >= 3:
            info[parts[2]] = (code, parts[1])
        else:
            info[parts[1]] = (code, None)
    return info


def added_lines(path: Path, status_map: dict[str, tuple[str, str | None]] | None = None) -> list[tuple[int, str]]:
    """暂存区里该文件新增的行（新文件=全部行，纯重命名 R100=无新增行）。"""
    rel = path.relative_to(ROOT).as_posix()
    if status_map is not None and rel in status_map:
        status, old_rel = status_map[rel]
    else:
        status = git("diff", "--cached", "--name-status", "--", rel).strip().split("\t", 1)[0]
        old_rel = None
    if status == "R100":
        return []
    if status == "A":
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            return []
        return list(enumerate(text.splitlines(), 1))
    diff_args = ["diff", "--cached", "-M", "-U0", "--no-color", "--"]
    if old_rel:
        diff_args.append(old_rel)
    diff_args.append(rel)
    diff = git(*diff_args)
    result = []
    new_ln = 0
    for line in diff.splitlines():
        if line.startswith("@@"):
            m = re.search(r"\+(\d+)", line)
            new_ln = int(m.group(1)) - 1 if m else 0
        elif line.startswith("+") and not line.startswith("+++"):
            new_ln += 1
            result.append((new_ln, line[1:]))
        elif line.startswith("-") and not line.startswith("---"):
            continue
    return result


def lint_invariants() -> list[str]:
    """低成本全仓结构红线（<10ms），--full 与 --staged 均执行。"""
    problems: list[str] = []

    build_ps1 = ROOT / "tools" / "build.ps1"
    if build_ps1.exists():
        head = build_ps1.read_bytes()[:3]
        if head != b"\xef\xbb\xbf":
            problems.append(
                "[G5] tools/build.ps1 缺少 UTF-8 BOM（EF BB BF），PowerShell 5.1 会按 GBK 解析报错；请以 UTF-8 with BOM 保存"
            )

    core_toml = ROOT / "desktop" / "crates" / "core" / "Cargo.toml"
    if core_toml.exists():
        text = core_toml.read_text(encoding="utf-8", errors="ignore")
        if CORE_TAURI_DEP.search(text):
            problems.append(
                "[B4] desktop/crates/core/Cargo.toml 禁止依赖 tauri 窗口壳；窗口逻辑必须放在 desktop/src-tauri"
            )

    css_dir = ROOT / "desktop" / "web" / "css"
    if css_dir.is_dir():
        for p in sorted(css_dir.glob("*.css")):
            text = p.read_text(encoding="utf-8", errors="ignore")
            rel = p.relative_to(ROOT).as_posix()
            for token, msg in FORBIDDEN_CSS_TOKENS:
                if token in text:
                    problems.append(f"{rel}: {msg}")

    return problems


def lint_staged() -> list[str]:
    problems: list[str] = lint_invariants()
    status_map = staged_status_map()
    newly_added = added_files()
    for path in staged_files():
        rel = path.relative_to(ROOT).as_posix()
        if BAD_FILE.search(path.name) or rel.startswith("data/logs/"):
            problems.append(f"{rel}: [G13] 禁止入库的备份/日志文件，请删除后再提交")
        if rel in newly_added and PATCH_LAYER.search(path.name):
            problems.append(f"{rel}: [Z4] 禁止新增补丁层 CSS（*-final/*-late-fixes/*-patch），请改归属模块")
        if path.suffix not in CODE_EXTS:
            continue
        exempt = rel.startswith(TEXT_EXEMPT)
        for ln, text in added_lines(path, status_map):
            if "!important" in text:
                problems.append(f"{rel}:{ln}: [Z4] 新增 !important，请排查层叠权重与顺序")
            if not exempt and USER_COMMENT.search(text):
                problems.append(f"{rel}:{ln}: [H7] 新增“用户 日期”式注释，请改写为维护者视角的契约")
            if path.suffix == ".css" and HTML_BODY.search(text):
                problems.append(f"{rel}:{ln}: [Z4] 新增 html body 权重战选择器")

    # JS 语法检查只跑改到的文件；没有 node 就明确跳过。
    js = [p for p in staged_files() if p.suffix == ".js" and p.exists()]
    if js:
        node = subprocess.run(["node", "--version"], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL).returncode == 0
        if node:
            for p in js:
                r = subprocess.run(["node", "--check", str(p)],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                if r.returncode != 0:
                    problems.append(f"{p.relative_to(ROOT).as_posix()}: node --check 失败\n{r.stderr.strip()}")
        else:
            print("[rules] 未找到 node，跳过 JS 语法检查", file=sys.stderr)
    return problems


def count_full() -> dict:
    css = list((ROOT / "desktop" / "web" / "css").glob("*.css"))
    if (ROOT / "webapp").exists():
        css += [
            p for p in (ROOT / "webapp").rglob("*.css")
            if "dist" not in p.relative_to(ROOT / "webapp").parts
        ]
    code_files = []
    for base in ("desktop/web", "desktop/src-tauri/src", "desktop/crates", "webapp", "extension"):
        d = ROOT / base
        if d.exists():
            code_files += [
                p for p in d.rglob("*")
                if p.is_file() and p.suffix in CODE_EXTS
                and "dist" not in p.relative_to(d).parts
                and "node_modules" not in p.parts
            ]
    important = sum(p.read_text(encoding="utf-8", errors="ignore").count("!important") for p in css)
    user = 0
    for p in code_files:
        user += len(USER_COMMENT.findall(p.read_text(encoding="utf-8", errors="ignore")))
    patch = sorted(p.relative_to(ROOT).as_posix() for p in css if PATCH_LAYER.search(p.name))
    return {
        "important_css": important,
        "user_dated_comments": user,
        "patch_layers": patch,
    }


def lint_full(check_node: bool = True) -> list[str]:
    if not BASELINE.exists():
        return [f"缺少基线文件 {BASELINE.relative_to(ROOT)}"]
    base = json.loads(BASELINE.read_text(encoding="utf-8"))
    now = count_full()
    problems = lint_invariants()
    if now["important_css"] > base.get("important_css", 0):
        problems.append(f"[Z4] !important 增加：{base.get('important_css')} -> {now['important_css']}")
    if now["user_dated_comments"] > base.get("user_dated_comments", 0):
        problems.append(
            f"[H7] 用户日期注释增加：{base.get('user_dated_comments')} -> {now['user_dated_comments']}"
        )
    allowed = set(base.get("patch_layers", []))
    extra = [p for p in now["patch_layers"] if p not in allowed]
    if extra:
        problems.append("[Z4] 新增补丁层：" + ", ".join(extra))
    print(
        "[rules] 全库：!important={important_css} 用户日期注释={user_dated_comments} 补丁层={patch_layers}".format(**now)
    )
    if not check_node:
        return problems
    js_dirs = ("desktop/web", "webapp/web-shim", "extension")
    js_files = [
        p for d in js_dirs if (ROOT / d).exists()
        for p in sorted((ROOT / d).rglob("*.js"))
        if p.is_file() and "vendor" not in p.parts
    ]
    if js_files:
        has_node = subprocess.run(["node", "--version"], stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL).returncode == 0
        if has_node:
            for p in js_files:
                r = subprocess.run(["node", "--check", str(p)],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                if r.returncode != 0:
                    problems.append(f"{p.relative_to(ROOT).as_posix()}: node --check 失败\n{r.stderr.strip()}")
    return problems


def main() -> int:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--staged", action="store_true", help="只查暂存区新增内容")
    g.add_argument("--full", action="store_true", help="全库计数与基线比较")
    ap.add_argument("--no-node", action="store_true", help="跳过内置 node --check（供 verify.py 避免重复执行）")
    args = ap.parse_args()
    problems = lint_staged() if args.staged else lint_full(check_node=not args.no_node)
    if problems:
        print("规则闸门未通过：", file=sys.stderr)
        for p in problems:
            print("  - " + p, file=sys.stderr)
        return 1
    print("[rules] 通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
