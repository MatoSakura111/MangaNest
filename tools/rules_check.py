#!/usr/bin/env python3
"""MangaNest 规则闸门。

两种模式：
  python tools/rules_check.py --staged            # 只查暂存区新增行/新增文件（pre-commit 用）
  python tools/rules_check.py --full              # 全库计数 + 结构红线，不得高于 baseline
  python tools/rules_check.py --full --no-node    # 跳过内置 node --check（供 verify.py 避免重复检查）

拦截项（均带规则编号，便于快速定位修复）：
  - [Z4] 新增 *-final.css / *-late-fixes.css / *-patch.css 补丁层、!important、html body 提权
  - [H7] 新增“用户 2026-xx-xx”式口述注释（规则要求写契约，不写谁哪天说的）
  - [G13] 新增 .bak/.old/.orig/.log 文件，或 data/logs 入库（--full 与 --staged 均检查）
  - [G5] tools/*.ps1 含非 ASCII 却丢失 UTF-8 BOM（PowerShell 5.1 会按 GBK 解析报错）
  - [B4] desktop/crates/core/Cargo.toml 引入 tauri 窗口壳依赖
  - [C5/C6] desktop/web/css 回退出现 --p-menu-solid 或 --pd-bar-floor
  - [Z6] desktop/web/css 同一规则块内重复定义同一属性（零容忍，必须原地合并为最终值）
  - [Z7] 跨 CSS 文件重复选择器只减不增、禁止扩散到新文件（基线集合比较）
  - [Z8] 禁止新增 part_x.rs 式按行数机械切分文件（按职责域命名子模块）
  - [Z9] 禁止跨文件重复定义同名顶层全局函数、禁止 monkey-patch 覆盖已有函数（仅查新增行）
  - [Z10] 测试沙箱禁止向 vm 裸传真实 setInterval/clearInterval（仅查新增行）
  - [RATCHET] fs::rename（atomic.rs 外）、.mh-mobile（desktop/web）、scrollbar-width: thin、
    裸 fetch(、keydown 监听、裸数字 z-index、allowlist 外 blur(max( 不得高于基线
  - 新增/修改 JS 语法错误（有 node 时）
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "tools" / "rules_baseline.json"
_CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

# 单次运行内缓存文件内容/目录遍历，避免 count_full / invariants / worktree 重复读同一批文件。
_TEXT_CACHE: dict[Path, str] = {}
_FILES_CACHE: dict[tuple[tuple[str, ...], tuple[str, ...]], list[Path]] = {}


def _read_text(p: Path) -> str:
    try:
        return _TEXT_CACHE[p]
    except KeyError:
        text = p.read_text(encoding="utf-8", errors="ignore")
        _TEXT_CACHE[p] = text
        return text


def _reset_scan_caches() -> None:
    _TEXT_CACHE.clear()
    _FILES_CACHE.clear()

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

FS_RENAME = re.compile(r"(?:std::)?fs::rename\s*\(")
SCROLLBAR_THIN = re.compile(r"scrollbar-width\s*:\s*thin", re.I)
RAW_FETCH = re.compile(r"(?<![\w$.])fetch\s*\(")
SET_INTERVAL_RAW = re.compile(r"(?<![\w.])setInterval\s*\(")
KEYDOWN_LISTENER = re.compile(r"""addEventListener\s*\(\s*['"]keydown['"]""")
NUMERIC_Z_INDEX = re.compile(r"(?<!-)z-index\s*:\s*(-?\d+)")
JS_LINE_COMBINED = re.compile(
    r"(?P<fetch>(?<![\w$.])fetch\s*\()"
    r"|(?P<timer>(?<![\w.])setInterval\s*\()"
    r"|(?P<key>addEventListener\s*\(\s*['\"]keydown['\"])"
)
_WALK_SKIP_DIRS = {"dist", "node_modules", "vendor", "target"}

PART_RS_NAME = re.compile(r"(?:^|/)part_[a-z]+\.rs$")
CSS_BLOCK_RE = re.compile(r"([^{}@]+)\{([^{}]*)\}")
CSS_KEYFRAMES_START = re.compile(r"@(?:-webkit-|-moz-)?keyframes\b")
CSS_KEYFRAME_SEL = re.compile(r"^(?:from|to)\b", re.I)
CSS_KEYFRAME_PCT = re.compile(r"^\d+(\.\d+)?%$")
CSS_SELECTOR_SKIP = {":root", "*", "html"}

ATOMIC_RS = "desktop/crates/core/src/atomic.rs"
BLUR_MAX_OVERLAY_ALLOWLIST = {
    "desktop/web/css/03-appearance.css",
    "desktop/web/css/05b-tokens.css",
    "desktop/web/css/05c-controls.css",
    "desktop/web/css/05d-chrome.css",
    "desktop/web/css/07-flows.css",
    "desktop/web/css/07b-anime-grid.css",
    "webapp/web-shim/mobile/css/01-base.css",
}
RATCHET_KEYS = (
    ("fs_rename_outside_atomic", "atomic.rs 外 fs::rename"),
    ("mh_mobile_in_desktop_web", "desktop/web 内 .mh-mobile"),
    ("scrollbar_width_thin", "scrollbar-width: thin"),
    ("raw_fetch", "裸 fetch("),
    ("keydown_listeners", "keydown 监听器"),
    ("numeric_z_index", "裸数字 z-index"),
    ("set_interval_raw", "裸 setInterval("),
    ("blur_max_outside_allowlist", "allowlist 外 blur(max("),
)


# 文档同步检查：这些文档里引用的代码路径必须真实存在，行数不得超上限。
SYNC_DOC_REL_PATHS = (
    "AGENTS.md",
    "desktop/web/AGENTS.md",
    "desktop/web/FRONTEND.md",
    "desktop/crates/AGENTS.md",
    "desktop/src-tauri/AGENTS.md",
    "extension/AGENTS.md",
    "tools/AGENTS.md",
    "webapp/AGENTS.md",
    "docs/约束.md",
    "docs/交付口径.md",
    "docs/build-deploy.md",
    "docs/README.md",
    "docs/仓库与发布.md",
)
DOC_MAX_LINES = {
    "AGENTS.md": 120,
    "desktop/web/AGENTS.md": 80,
    "desktop/web/FRONTEND.md": 180,
    "docs/约束.md": 185,
    "docs/交付口径.md": 185,
    "docs/build-deploy.md": 160,
}
# Esc/键盘监听的模块白名单（固定文件路径集合，不按出现次数设基线）：集合外文件注册监听即拦，
# 白名单内文件清理掉监听后无需维护本表；任何扩充必须显式改这里并说明模块归属。
KEYDOWN_ALLOWED_FILES = {
    "desktop/web/anime/ctx-purge.js",
    "desktop/web/anime-eplist.js",
    "desktop/web/core/base.js",
    "desktop/web/core/dialog.js",
    "desktop/web/core/layout.js",
    "desktop/web/detail/fill.js",
    "desktop/web/finder/suggest.js",
    "desktop/web/lib-controller/bind.js",
    "desktop/web/mini-page.js",
    "desktop/web/online-src/detail.js",
    "desktop/web/online-src/picker.js",
    "desktop/web/online-src/runtime.js",
    "desktop/web/online-src/settings.js",
    "desktop/web/online-src/ui.js",
    "desktop/web/player/danmaku-ui.js",
    "desktop/web/player/keys.js",
    "desktop/web/player/look.js",
    "desktop/web/queue-ui.js",
    "desktop/web/rail-resume.js",
    "desktop/web/rail-tags/cats.js",
    "desktop/web/rail-tags.js",
    "desktop/web/reader/chrome.js",
    "desktop/web/reader/render.js",
    "desktop/web/run-store.js",
    "desktop/web/settings/bt-cache.js",
    "desktop/web/setview/drawer.js",
    "desktop/web/ui-generate/list.js",
    "desktop/web/ui-panel.js",
    "desktop/web/ui-select.js",
    "desktop/web/ui-tip.js",
    "desktop/web/wizard/bind.js",
    "desktop/web/wizard/cloud.js",
    "webapp/web-shim/mobile/chrome.js",
}
KEYDOWN_ANY = re.compile(
    r"""addEventListener\s*\(\s*['"]key(?:down|up)['"]|\.onkey(?:down|up)\s*="""
)
DOC_CODE_REF = re.compile(
    r"`((?:desktop|tools|webapp|extension|crates)/[^`\s*<>]+\.(?:js|mjs|py|rs|ps1|css|html))(?::[0-9][0-9,\-]*)?`"
)


def doc_sync_problems(rel: str, text: str, exists) -> list[str]:
    """检查单份约束文档：行数不超上限、反引号里的代码文件路径真实存在（纯函数，可注入 exists 测试）。"""
    problems: list[str] = []
    lines = text.splitlines()
    cap = DOC_MAX_LINES.get(rel)
    if cap is not None and len(lines) > cap:
        problems.append(
            f"[D2] {rel} 行数 {len(lines)} 超过上限 {cap}：改口径请原地小改对应条款或删旧条款，不要在文末只加不改"
        )
    in_fence = False
    for ln, line in enumerate(lines, 1):
        if line.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence or "已删除" in line or "已废弃" in line or "不再存在" in line:
            continue
        for m in DOC_CODE_REF.finditer(line):
            raw = m.group(1)
            target = ("desktop/" + raw) if raw.startswith("crates/") else raw
            p = Path(target)
            if not exists(p):
                problems.append(
                    f"[D1] {rel}:{ln} 引用了不存在的代码路径 '{raw}'：请原地小改文档路径/模块名与现行代码一致（或删除该过时条款）"
                )
    return problems


def lint_docs_sync() -> list[str]:
    problems: list[str] = []
    for rel in SYNC_DOC_REL_PATHS:
        f = ROOT / rel
        if not f.is_file():
            continue
        text = f.read_text(encoding="utf-8", errors="ignore")
        problems.extend(doc_sync_problems(rel, text, lambda p: (ROOT / p).is_file()))
    return problems


def git(*args: str) -> str:
    # 必须显式 utf-8：Windows 下 text=True 走本地代码页（GBK），
    # 一旦 diff 里有中文就会在读取线程里解码失败，返回 None 而不是报错。
    return subprocess.run(
        ["git", *args], cwd=ROOT, check=True, text=True,
        encoding="utf-8", errors="replace",
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        creationflags=_CREATE_NO_WINDOW,
    ).stdout


def _has_node() -> bool:
    try:
        return subprocess.run(
            ["node", "--version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=_CREATE_NO_WINDOW,
        ).returncode == 0
    except OSError:
        return False


_PKG_TYPE_CACHE: dict[Path, bool] = {}


def _is_strong_esm(path: Path) -> bool:
    """.mjs 或最近 package.json 标明 type=module 为明确 ESM，其余 .js 允许按 Node 自动探测复检。"""
    if path.suffix == ".mjs":
        return True
    d = path.resolve().parent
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


# 与 verify.py 相同的单进程批量语法检查：CJS 走 vm.compileFunction（等价 node --check 的
# CommonJS 包装，允许顶层 return），ESM 走 SourceTextModule；非明确 ESM 的 .js 先 CJS
# 解析失败再按 ESM 复检（对齐 Node 22 的模块语法自动探测），严格度不低于逐个 node --check。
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


def node_syntax_failures(paths: list[Path]) -> list[tuple[str, str]]:
    """批量 node 语法检查，返回 [(相对路径, 错误详情)]。"""
    if not paths:
        return []
    payload = []
    rel_by_abs: dict[str, str] = {}
    for p in paths:
        ap = str(p.resolve())
        rel_by_abs[ap] = p.relative_to(ROOT).as_posix()
        payload.append([ap, _is_strong_esm(p)])
    r = subprocess.run(
        ["node", "--experimental-vm-modules", "--no-warnings", "-e", _NODE_CHECK_SCRIPT],
        input=json.dumps(payload), capture_output=True, text=True,
        encoding="utf-8", errors="replace", creationflags=_CREATE_NO_WINDOW,
    )
    try:
        bad = json.loads(r.stdout or "[]")
    except ValueError:
        detail = ((r.stderr or "") + (r.stdout or "")).strip() or f"退出码 {r.returncode}"
        return [("<node>", detail)]
    out: list[tuple[str, str]] = []
    for b in bad:
        f = b.get("file", "")
        out.append((rel_by_abs.get(f, f), (b.get("error") or "").strip()))
    if not out and r.returncode != 0:
        detail = ((r.stderr or "") + (r.stdout or "")).strip() or f"退出码 {r.returncode}"
        out.append(("<node>", detail))
    return out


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
    return parse_added_from_diff(diff)


def _css_files() -> list[Path]:
    out = sorted((ROOT / "desktop" / "web" / "css").glob("*.css"))
    webapp = ROOT / "webapp"
    if webapp.exists():
        out += [
            p for p in sorted(webapp.rglob("*.css"))
            if "dist" not in p.relative_to(webapp).parts and "node_modules" not in p.parts
        ]
    return out


def _repo_files_for_hygiene() -> list[str]:
    """返回已跟踪 + 未忽略的新文件相对路径，避免扫描 target/ 与用户 data/。"""
    try:
        out = git("ls-files", "--cached", "--others", "--exclude-standard")
    except subprocess.CalledProcessError:
        return []
    return [line.strip().replace("\\", "/") for line in out.splitlines() if line.strip()]


def _tracked_css_rels() -> list[str]:
    """git 索引里 desktop/web/css 与 webapp 下的 CSS 相对路径。"""
    try:
        out = git("ls-files", "desktop/web/css", "webapp")
    except subprocess.CalledProcessError:
        return []
    rels: list[str] = []
    for line in out.splitlines():
        rel = line.strip().replace("\\", "/")
        if not rel or not rel.endswith(".css"):
            continue
        parts = rel.split("/")
        if "dist" in parts or "node_modules" in parts:
            continue
        rels.append(rel)
    return rels


def _blank_preserve_newlines(seg: str) -> str:
    return re.sub(r"[^\n]", " ", seg)


def _strip_keyframes(text: str) -> str:
    """整体剔除 @keyframes 块（用大括号深度匹配），保留换行以稳住行号。"""
    out: list[str] = []
    i = 0
    while True:
        m = CSS_KEYFRAMES_START.search(text, i)
        if not m:
            out.append(text[i:])
            break
        out.append(text[i:m.start()])
        j = text.find("{", m.end())
        if j == -1:
            out.append(_blank_preserve_newlines(text[m.start():]))
            break
        depth = 0
        k = j
        end_k = len(text) - 1
        while k < len(text):
            if text[k] == "{":
                depth += 1
            elif text[k] == "}":
                depth -= 1
                if depth == 0:
                    end_k = k
                    break
            k += 1
        out.append(_blank_preserve_newlines(text[m.start():end_k + 1]))
        i = end_k + 1
    return "".join(out)


def iter_css_blocks(text: str) -> list[tuple[str, str, int]]:
    """解析 CSS 最内层规则块，返回 (归一化单个选择器, body, 行号) 列表（纯函数）。"""
    cleaned = re.sub(r"/\*.*?\*/", lambda m: _blank_preserve_newlines(m.group(0)), text, flags=re.S)
    cleaned = _strip_keyframes(cleaned)
    blocks: list[tuple[str, str, int]] = []
    for m in CSS_BLOCK_RE.finditer(cleaned):
        sel_raw = m.group(1).strip()
        if not sel_raw:
            continue
        if CSS_KEYFRAME_SEL.search(sel_raw) or CSS_KEYFRAME_PCT.match(sel_raw):
            continue
        ln = cleaned.count("\n", 0, m.start(1) + (len(m.group(1)) - len(m.group(1).lstrip()))) + 1
        body = m.group(2)
        for part in sel_raw.split(","):
            sel = " ".join(part.split())
            if sel:
                blocks.append((sel, body, ln))
    return blocks


def css_dup_prop_problems(rel: str, text: str) -> list[str]:
    """[Z6] 同一规则块内重复定义同一属性（桌面 CSS 零容忍，纯函数）。"""
    problems: list[str] = []
    for sel, body, ln in iter_css_blocks(text):
        seen: set[str] = set()
        for decl in body.split(";"):
            if ":" not in decl:
                continue
            prop = decl.split(":", 1)[0].strip().lower()
            if not prop or prop.startswith("--"):
                continue
            if prop in seen:
                problems.append(
                    f"{rel}:{ln}: [Z6] 选择器 '{sel}' 同一规则块内重复定义属性 '{prop}'："
                    "请原地合并为最终值，不要写覆盖自己的补丁属性"
                )
            else:
                seen.add(prop)
    return problems


def css_selector_file_map(texts: dict[str, str]) -> dict[str, set[str]]:
    """选择器 -> 定义它的文件相对路径集合（纯函数）。"""
    out: dict[str, set[str]] = {}
    for rel, text in texts.items():
        for sel, _body, _ln in iter_css_blocks(text):
            if sel in CSS_SELECTOR_SKIP:
                continue
            out.setdefault(sel, set()).add(rel)
    return out


def cross_file_dup_entries(file_map: dict[str, set[str]]) -> list[str]:
    """跨文件重复选择器的规范化条目（唯一、排序，纯函数）。"""
    entries = [
        f"{sel} -> {', '.join(sorted(files))}"
        for sel, files in file_map.items()
        if len(files) > 1
    ]
    return sorted(set(entries))


def staged_cross_file_problems(
    head_texts: dict[str, str],
    staged_texts: dict[str, str],
    changed_css_rels: list[str],
) -> list[str]:
    """[Z7] 暂存区改动的 CSS 文件是否把某选择器新增扩散为跨文件重复（纯函数）。"""
    problems: list[str] = []
    head_map = css_selector_file_map(head_texts)
    now_map = css_selector_file_map(staged_texts)
    for rel in changed_css_rels:
        text = staged_texts.get(rel)
        if text is None:
            continue
        sels = sorted({sel for sel, _body, _ln in iter_css_blocks(text)})
        for sel in sels:
            files = now_map.get(sel, set())
            if len(files) > 1 and rel not in head_map.get(sel, set()):
                others = ", ".join(sorted(files - {rel}))
                problems.append(
                    f"{rel}: [Z7] 跨文件新增重复选择器 '{sel}'（同时定义于 {others}）："
                    "请到归属 CSS 文件的原规则块原地修改，不要跨文件覆盖"
                )
    return problems


def keydown_boundary_problems(rels_with_keydown: list[str], allowed: set[str]) -> list[str]:
    """模块白名单外的文件不得注册键盘监听（纯函数，固定路径集合、无数量棘轮）。"""
    return [
        f"{rel}: [ESC1] 文件不在键盘监听模块白名单内：Esc 请走 MHESC / 播放器既有键盘入口，不要新挂 keydown/onkeydown"
        for rel in sorted(set(rels_with_keydown))
        if rel not in allowed
    ]


def current_keydown_files() -> list[str]:
    out: list[str] = []
    for p in _iter_files(("desktop/web", "webapp/web-shim"), (".js",)):
        if ".test." in p.name:
            continue
        for line in _read_text(p).splitlines():
            s = line.strip()
            if s.startswith(("//", "/*", "*")):
                continue
            if "key" in line and KEYDOWN_ANY.search(line):
                out.append(p.relative_to(ROOT).as_posix())
                break
    return out


def part_rs_problems(rel_paths: list[str], allowed: set[str]) -> list[str]:
    """[Z8] 禁止新增 part_x.rs 式按行数机械切分文件（纯函数）。"""
    out: list[str] = []
    for rel in sorted(set(rel_paths)):
        if not rel.startswith(("desktop/crates/", "desktop/src-tauri/src/")):
            continue
        if not PART_RS_NAME.search(rel) or rel in allowed:
            continue
        out.append(
            f"{rel}: [Z8] 禁止新增 part_x.rs 式按行数机械切分文件："
            "请按职责域命名子模块（如 delete.rs）并显式导出符号，不要再用 pub use part_x::* 通配重导出"
        )
    return out


TOP_FUNCTION_DECL = re.compile(r"^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(")
GLOBAL_FN_REASSIGN = re.compile(r"^(?:\s*)(?:window\.)?([A-Za-z_$][\w$]*)\s*=\s*function\s*\(")
WINDOW_ASSIGN_FN = re.compile(r"^\s*window\.([A-Za-z_$][\w$]*)\s*=\s*function\s*\(")
REAL_TIMER_RAW = re.compile(
    r"(?:^|[{,\s])(?:setInterval|clearInterval)\s*[,}]"
    r"|(?:setInterval|clearInterval)\s*:\s*(?:setInterval|clearInterval)\s*[,}]"
)
TIMER_EXEMPT_TOKENS = ("=>", "function", "mock", "stub", "noop")
WEB_JS_EXCLUDE_NAMES = {"pinyin.js"}


def parse_added_from_diff(diff: str) -> list[tuple[int, str]]:
    """从 -U0 统一 diff 提取新增行（+ 开头、排除 +++），返回 (新文件行号, 文本)（纯函数）。"""
    result: list[tuple[int, str]] = []
    new_ln = 0
    for line in diff.splitlines():
        if line.startswith("@@"):
            m = re.search(r"\+(\d+)", line)
            new_ln = int(m.group(1)) - 1 if m else 0
        elif line.startswith("+") and not line.startswith("+++"):
            new_ln += 1
            result.append((new_ln, line[1:]))
    return result


def repo_top_function_map(texts: dict[str, str]) -> dict[str, set[str]]:
    """顶层 function NAME( 声明 -> 定义它的文件相对路径集合（纯函数）。"""
    out: dict[str, set[str]] = {}
    for rel, text in texts.items():
        for line in text.splitlines():
            m = TOP_FUNCTION_DECL.match(line)
            if m:
                out.setdefault(m.group(1), set()).add(rel)
    return out


def _pre_existing_def_lines(lines: list[str], added_lns: set[int], name: str) -> list[int]:
    fn = re.compile(rf"^(?:async\s+)?function\s+{re.escape(name)}\s*\(")
    win = re.compile(rf"^\s*window\.{re.escape(name)}\s*=")
    return [
        i for i, line in enumerate(lines, 1)
        if i not in added_lns and (fn.match(line) or win.match(line))
    ]


def monkey_patch_problems(rel: str, text: str, added: list[tuple[int, str]]) -> list[str]:
    """[Z9] 禁止对已有函数外部重赋值/包装覆盖（只拦顶层 `NAME = function` 或 `window.NAME = function`，纯函数）。"""
    problems: list[str] = []
    lines = text.splitlines()
    added_lns = {ln for ln, _ in added}
    for ln, line in added:
        stripped = line.strip()
        if stripped.startswith(("//", "/*", "*")):
            continue
        m = WINDOW_ASSIGN_FN.match(line)
        if m:
            name = m.group(1)
            if _pre_existing_def_lines(lines, added_lns, name):
                problems.append(
                    f"{rel}:{ln}: [Z9] 禁止对已有函数做外部重赋值/包装覆盖（monkey-patch）："
                    f"请直接原地修改 function {name}(...) 函数体，新逻辑替换旧逻辑不留包装层"
                )
            continue
        if line[:1].isspace():
            continue
        m = GLOBAL_FN_REASSIGN.match(line)
        if m:
            name = m.group(1)
            if _pre_existing_def_lines(lines, added_lns, name):
                problems.append(
                    f"{rel}:{ln}: [Z9] 禁止对已有函数做外部重赋值/包装覆盖（monkey-patch）："
                    f"请直接原地修改 function {name}(...) 函数体，新逻辑替换旧逻辑不留包装层"
                )
    return problems


def test_timer_problems(rel: str, added: list[tuple[int, str]]) -> list[str]:
    """[Z10] 测试沙箱禁止裸传真实 setInterval/clearInterval（会导致 node --test 挂死，纯函数）。"""
    if not (rel.startswith("desktop/web/") and rel.endswith(".test.js")):
        return []
    problems: list[str] = []
    for ln, line in added:
        stripped = line.strip()
        if stripped.startswith(("//", "/*", "*")):
            continue
        low = line.lower()
        if any(tok in low for tok in TIMER_EXEMPT_TOKENS):
            continue
        if REAL_TIMER_RAW.search(line):
            problems.append(
                f"{rel}:{ln}: [Z10] 测试沙箱禁止传入真实 setInterval/clearInterval"
                "（会导致 node --test 进程挂死不退出），请传 mock/no-op 定时器"
                "（如 `setInterval: () => 0`）并在测试中显式验证清理调用"
            )
    return problems


def added_patch_problems(
    added_by_rel: dict[str, list[tuple[int, str]]],
    file_texts: dict[str, str],
    fn_map: dict[str, set[str]],
) -> list[str]:
    """[Z9/Z10] 仅针对 git diff 新增行的反补丁机检（纯函数）。"""
    problems: list[str] = []
    for rel in sorted(added_by_rel):
        lines = added_by_rel[rel]
        if rel.endswith(".test.js"):
            problems.extend(test_timer_problems(rel, lines))
            continue
        if not (rel.startswith("desktop/web/") and rel.endswith(".js")):
            continue
        if rel.endswith(".min.js") or Path(rel).name in WEB_JS_EXCLUDE_NAMES:
            continue
        for ln, line in lines:
            m = TOP_FUNCTION_DECL.match(line)
            if not m:
                continue
            name = m.group(1)
            files = fn_map.get(name, set())
            if len(files) > 1 and rel in files:
                others = ", ".join(sorted(files - {rel}))
                problems.append(
                    f"{rel}:{ln}: [Z9] 禁止跨文件重复定义同名全局函数 {name}（同时定义于 {others}）："
                    "请原地修改已有定义或改名分域"
                )
        text = file_texts.get(rel)
        if text is not None:
            problems.extend(monkey_patch_problems(rel, text, lines))
    return problems


def _web_js_for_dup_scan() -> list[Path]:
    return [
        p for p in _iter_files(("desktop/web",), (".js",))
        if not p.name.endswith(".test.js")
        and not p.name.endswith(".min.js")
        and p.name not in WEB_JS_EXCLUDE_NAMES
    ]


def _current_web_fn_texts() -> dict[str, str]:
    return {
        p.relative_to(ROOT).as_posix(): _read_text(p)
        for p in _web_js_for_dup_scan()
    }


def _untracked_rels() -> list[str]:
    try:
        out = git("ls-files", "--others", "--exclude-standard")
    except subprocess.CalledProcessError:
        return []
    return [line.strip().replace("\\", "/") for line in out.splitlines() if line.strip()]


def lint_worktree_added() -> list[str]:
    """只查工作区相对 HEAD 的新增行（含未跟踪新文件全部行）：[Z9] 重复全局函数 / monkey-patch、[Z10] 测试真定时器。"""
    try:
        out = git("diff", "HEAD", "--name-only", "--diff-filter=ACMR")
    except subprocess.CalledProcessError:
        return []
    untracked = set(_untracked_rels())
    rels = sorted({p.strip().replace("\\", "/") for p in out.splitlines() if p.strip()} | untracked)
    added_by_rel: dict[str, list[tuple[int, str]]] = {}
    file_texts: dict[str, str] = {}
    for rel in rels:
        if not rel.endswith(".js"):
            continue
        p = ROOT / rel
        if not p.is_file():
            continue
        if rel in untracked:
            try:
                text = p.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                continue
            added_by_rel[rel] = list(enumerate(text.splitlines(), 1))
        else:
            diff = git("diff", "HEAD", "-U0", "--no-color", "--", rel)
            added_by_rel[rel] = parse_added_from_diff(diff)
        file_texts[rel] = _read_text(p)
    if not added_by_rel:
        return []
    texts = _current_web_fn_texts()
    return added_patch_problems(added_by_rel, file_texts, repo_top_function_map(texts))


def lint_invariants() -> list[str]:
    """低成本全仓结构红线（<50ms），--full 与 --staged 均执行。"""
    problems: list[str] = []

    tools_dir = ROOT / "tools"
    if tools_dir.is_dir():
        for ps1 in sorted(tools_dir.glob("*.ps1")):
            raw = ps1.read_bytes()
            if any(b >= 128 for b in raw) and not raw.startswith(b"\xef\xbb\xbf"):
                rel = ps1.relative_to(ROOT).as_posix()
                problems.append(
                    f"[G5] {rel} 含非 ASCII 字符但缺少 UTF-8 BOM（EF BB BF），PowerShell 5.1 会按 GBK 解析报错；请以 UTF-8 with BOM 保存"
                )

    repo_files = _repo_files_for_hygiene()
    for rel in repo_files:
        name = Path(rel).name
        if BAD_FILE.search(name) or rel.startswith("data/logs/"):
            problems.append(f"{rel}: [G13] 禁止存在的备份/日志文件，请删除")

    allowed_part_rs: set[str] = set()
    try:
        allowed_part_rs = set(json.loads(BASELINE.read_text(encoding="utf-8")).get("part_rs_files", []))
    except (OSError, ValueError):
        allowed_part_rs = set()
    problems.extend(part_rs_problems(repo_files, allowed_part_rs))
    problems.extend(keydown_boundary_problems(current_keydown_files(), KEYDOWN_ALLOWED_FILES))

    core_toml = ROOT / "desktop" / "crates" / "core" / "Cargo.toml"
    if core_toml.exists():
        text = _read_text(core_toml)
        if CORE_TAURI_DEP.search(text):
            problems.append(
                "[B4] desktop/crates/core/Cargo.toml 禁止依赖 tauri 窗口壳；窗口逻辑必须放在 desktop/src-tauri"
            )

    css_dir = ROOT / "desktop" / "web" / "css"
    if css_dir.is_dir():
        for p in sorted(css_dir.glob("*.css")):
            text = _read_text(p)
            rel = p.relative_to(ROOT).as_posix()
            for token, msg in FORBIDDEN_CSS_TOKENS:
                if token in text:
                    problems.append(f"{rel}: {msg}")
            problems.extend(css_dup_prop_problems(rel, text))

    for p in _css_files():
        rel = p.relative_to(ROOT).as_posix()
        for ln, line in enumerate(_read_text(p).splitlines(), 1):
            if "html" in line and HTML_BODY.search(line):
                problems.append(f"{rel}:{ln}: [Z4] 禁止 html body 权重战选择器")

    problems.extend(lint_docs_sync())
    return problems


def lint_staged() -> list[str]:
    _reset_scan_caches()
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
        if _has_node():
            for rel, detail in node_syntax_failures(js):
                problems.append(f"{rel}: node --check 失败\n{detail}")
        else:
            print("[rules] 未找到 node，跳过 JS 语法检查", file=sys.stderr)

    changed_css_rels = sorted(
        {p.relative_to(ROOT).as_posix() for p in staged_files() if p.suffix == ".css"}
    )
    if changed_css_rels:
        head_texts: dict[str, str] = {}
        staged_texts: dict[str, str] = {}
        for rel in sorted(set(_tracked_css_rels()) | set(changed_css_rels)):
            try:
                head_texts[rel] = git("show", f"HEAD:{rel}")
            except subprocess.CalledProcessError:
                pass
            try:
                staged_texts[rel] = git("show", f":{rel}")
            except subprocess.CalledProcessError:
                pass
        problems.extend(staged_cross_file_problems(head_texts, staged_texts, changed_css_rels))

    changed_js_rels = sorted(
        {p.relative_to(ROOT).as_posix() for p in staged_files() if p.suffix == ".js" and p.is_file()}
    )
    if changed_js_rels:
        added_by_rel: dict[str, list[tuple[int, str]]] = {}
        file_texts: dict[str, str] = {}
        for rel in changed_js_rels:
            p = ROOT / rel
            added_by_rel[rel] = added_lines(p, status_map)
            file_texts[rel] = p.read_text(encoding="utf-8", errors="ignore")
        problems.extend(
            added_patch_problems(added_by_rel, file_texts, repo_top_function_map(_current_web_fn_texts()))
        )
    return problems


def _iter_files(bases: tuple[str, ...], exts: tuple[str, ...]) -> list[Path]:
    key = (tuple(bases), tuple(exts))
    hit = _FILES_CACHE.get(key)
    if hit is not None:
        return list(hit)
    out: list[Path] = []
    for base in bases:
        d = ROOT / base
        if not d.exists():
            continue
        found: list[Path] = []
        for dp, dn, fn in os.walk(d):
            dn[:] = [x for x in dn if x not in _WALK_SKIP_DIRS]
            for name in fn:
                p = Path(dp) / name
                if p.suffix in exts:
                    found.append(p)
        out.extend(sorted(found))
    _FILES_CACHE[key] = out
    return list(out)


def count_full() -> dict:
    css = _css_files()
    code_files = _iter_files(
        ("desktop/web", "desktop/src-tauri/src", "desktop/crates", "webapp", "extension"),
        tuple(CODE_EXTS),
    )
    important = sum(_read_text(p).count("!important") for p in css)
    patch = sorted(p.relative_to(ROOT).as_posix() for p in css if PATCH_LAYER.search(p.name))

    # 一次遍历 code_files 同时完成用户日期注释与各子集的行级红线计数（语义与原分项循环逐一对应）。
    user = 0
    fs_rename = 0
    mh_mobile = 0
    raw_fetch = 0
    keydown_listeners = 0
    set_interval_raw = 0
    for p in code_files:
        text = _read_text(p)
        user += len(USER_COMMENT.findall(text))
        rel = p.relative_to(ROOT).as_posix()
        if rel == ATOMIC_RS:
            continue
        if p.suffix == ".rs" and rel.startswith(("desktop/crates/", "desktop/src-tauri/src/")):
            for line in text.splitlines():
                if "fs::rename" in line and not line.strip().startswith("//") and FS_RENAME.search(line):
                    fs_rename += 1
            continue
        if rel.startswith("desktop/web/") and p.suffix in (".css", ".js", ".html"):
            is_js = p.suffix == ".js"
            check_set_interval = is_js and not p.name.endswith((".min.js", ".test.js"))
            for line in text.splitlines():
                s = line.strip()
                if s.startswith(("//", "/*", "*")):
                    continue
                if ".mh-mobile" in line:
                    mh_mobile += 1
                if is_js:
                    fetch_hit = False
                    key_hit = False
                    for m in JS_LINE_COMBINED.finditer(line):
                        g = m.lastgroup
                        if g == "fetch":
                            fetch_hit = True
                        elif g == "key":
                            key_hit = True
                        elif check_set_interval:
                            set_interval_raw += 1
                    if fetch_hit:
                        raw_fetch += 1
                    if key_hit:
                        keydown_listeners += 1
            continue
        if rel.startswith("webapp/web-shim/") and p.suffix == ".js":
            for line in text.splitlines():
                s = line.strip()
                if s.startswith(("//", "/*", "*")):
                    continue
                fetch_hit = False
                key_hit = False
                for m in JS_LINE_COMBINED.finditer(line):
                    g = m.lastgroup
                    if g == "fetch":
                        fetch_hit = True
                    elif g == "key":
                        key_hit = True
                if fetch_hit:
                    raw_fetch += 1
                if key_hit:
                    keydown_listeners += 1

    scrollbar_thin = 0
    css_texts: dict[str, str] = {}
    for p in css:
        text = _read_text(p)
        css_texts[p.relative_to(ROOT).as_posix()] = text
        for line in text.splitlines():
            s = line.strip()
            if not s.startswith(("/*", "*", "//")) and SCROLLBAR_THIN.search(line):
                scrollbar_thin += 1

    numeric_z = 0
    for p in sorted((ROOT / "desktop" / "web" / "css").glob("*.css")):
        for line in _read_text(p).splitlines():
            s = line.strip()
            if s.startswith(("/*", "*", "//", "--")):
                continue
            numeric_z += len(NUMERIC_Z_INDEX.findall(line))

    blur_max_outside = 0
    for p in _iter_files(("desktop/web/css", "webapp/web-shim"), (".css",)):
        rel = p.relative_to(ROOT).as_posix()
        if rel in BLUR_MAX_OVERLAY_ALLOWLIST:
            continue
        for line in _read_text(p).splitlines():
            s = line.strip()
            if not s.startswith(("/*", "*", "//")) and "blur(max(" in line:
                blur_max_outside += 1

    return {
        "important_css": important,
        "user_dated_comments": user,
        "patch_layers": patch,
        "fs_rename_outside_atomic": fs_rename,
        "mh_mobile_in_desktop_web": mh_mobile,
        "scrollbar_width_thin": scrollbar_thin,
        "raw_fetch": raw_fetch,
        "keydown_listeners": keydown_listeners,
        "numeric_z_index": numeric_z,
        "set_interval_raw": set_interval_raw,
        "blur_max_outside_allowlist": blur_max_outside,
        "css_cross_file_dups": cross_file_dup_entries(css_selector_file_map(css_texts)),
    }


def lint_full(check_node: bool = True, worktree: bool = False) -> list[str]:
    _reset_scan_caches()
    if not BASELINE.exists():
        return [f"缺少基线文件 {BASELINE.relative_to(ROOT)}"]
    base = json.loads(BASELINE.read_text(encoding="utf-8"))
    now = count_full()
    problems = lint_invariants()
    if worktree:
        problems.extend(lint_worktree_added())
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
    dup_base = set(base.get("css_cross_file_dups", []))
    for entry in now["css_cross_file_dups"]:
        if entry not in dup_base:
            problems.append(
                f"[Z7] 新增跨文件重复选择器：{entry}（到原归属 CSS 文件原地改规则块，禁止跨文件再定义覆盖）"
            )
    for key, label in RATCHET_KEYS:
        if key not in base:
            problems.append(f"[RATCHET] rules_baseline.json 缺少字段 {key}（当前={now[key]}）")
        elif now[key] > base[key]:
            problems.append(f"[RATCHET] {label} 增加：{base[key]} -> {now[key]}")
    print(
        "[rules] 全库：!important={important_css} 用户日期注释={user_dated_comments} 补丁层={patch_layers} "
        "fs_rename={fs_rename_outside_atomic} mh_mobile={mh_mobile_in_desktop_web} "
        "scrollbar_thin={scrollbar_width_thin} raw_fetch={raw_fetch} keydown={keydown_listeners} "
        "numeric_z={numeric_z_index} blur_max_outside={blur_max_outside_allowlist}".format(**now)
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
        if _has_node():
            for rel, detail in node_syntax_failures(js_files):
                problems.append(f"{rel}: node --check 失败\n{detail}")
    return problems


def main() -> int:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--staged", action="store_true", help="只查暂存区新增内容")
    g.add_argument("--full", action="store_true", help="全库计数与基线比较")
    ap.add_argument("--no-node", action="store_true", help="跳过内置 node --check（供 verify.py 避免重复执行）")
    ap.add_argument("--worktree", action="store_true", help="--full 时附加检查工作区相对 HEAD 新增行（Z9/Z10 反补丁机检）")
    args = ap.parse_args()
    if args.worktree:
        problems = lint_full(check_node=not args.no_node, worktree=True)
    else:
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
