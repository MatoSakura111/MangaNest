#!/usr/bin/env python3
"""按关键词生成 ≤2.4KB 的任务上下文包（精准源码行号 + 关联测试 + 最窄验证命令）。

用法：python tools/task_packet.py <关键词>
原则：验证命令置顶不截断；不塞通用铁律长文（红线由提交钩子与里程碑门自动执行）。
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAX_BYTES = 2400
SRC_BASES = ("desktop/web", "desktop/src-tauri/src", "desktop/crates", "webapp", "tools")
SKIP_PARTS = {"vendor", "dist", "dist-full", "target", "node_modules", "__pycache__"}
SRC_EXTS = (".js", ".mjs", ".rs")


def iter_source_files() -> list[Path]:
    out: list[Path] = []
    for base in SRC_BASES:
        root = ROOT / base
        if not root.is_dir():
            continue
        for p in root.rglob("*"):
            if not p.is_file() or p.suffix not in SRC_EXTS:
                continue
            if SKIP_PARTS & set(p.relative_to(ROOT).parts):
                continue
            out.append(p)
    return out


def rust_pkg_for(rel: str) -> str | None:
    if rel.startswith("desktop/crates/core/"):
        return "mh-core"
    if rel.startswith("desktop/crates/mpv/"):
        return "mh-mpv"
    if rel.startswith("desktop/crates/server/"):
        return "mh-server"
    if rel.startswith("desktop/src-tauri/"):
        return "manganest"
    return None


def search_sources(keyword: str, max_files: int = 12) -> list[dict]:
    kw = keyword.lower()
    defs = re.compile(
        r"(?:function|class)\s+" + re.escape(keyword) + r"\b|(?:pub\s+)?(?:async\s+)?fn\s+" + re.escape(keyword) + r"\b",
        re.I,
    )
    ranked: list[tuple[int, str, list[tuple[int, str]]]] = []
    for p in iter_source_files():
        rel = p.relative_to(ROOT).as_posix()
        is_test = ".test." in p.name or p.name.endswith("_test.rs")
        low_name = p.name.lower()
        if ".test." in p.name:
            continue
        try:
            lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        matches: list[tuple[int, str]] = []
        def_ln = 0
        for ln, line in enumerate(lines, 1):
            if not def_ln and defs.search(line):
                def_ln = ln
            if kw in line.lower() and len(matches) < 2:
                s = line.strip()
                if len(s) > 110:
                    s = s[:107] + "..."
                matches.append((ln, s))
        if not matches and kw not in low_name and kw not in rel.lower():
            continue
        if kw in low_name:
            rank = 0
        elif def_ln:
            rank = 1
            if not matches:
                matches = [(def_ln, lines[def_ln - 1].strip()[:110])]
        elif kw in rel.lower():
            rank = 2
        else:
            rank = 3
        ranked.append((rank, rel, matches[:2]))
    ranked.sort(key=lambda x: (x[0], x[1]))
    return [{"rel": rel, "lines": m} for _r, rel, m in ranked[:max_files]]


def related_tests(hits: list[dict], max_tests: int = 5) -> list[str]:
    found: list[str] = []
    stems: set[str] = set()
    for h in hits:
        rel = h["rel"]
        p = ROOT / rel
        if p.suffix in (".js", ".mjs"):
            stem = p.name.split(".")[0]
            stems.add(stem.lower())
            for cand in (p.with_name(stem + ".test.js"), p.parent / ".." / (stem + ".test.js")):
                if cand.is_file():
                    r = cand.resolve().relative_to(ROOT).as_posix()
                    if r not in found:
                        found.append(r)
    # 再按模块短名在已有测试文件里反查一次（覆盖 player/mini.js -> player-mini.test.js 这类命名）。
    prefixes = {h["rel"].rsplit("/", 1)[-1].split(".")[0].lower() for h in hits if h["rel"].endswith(".js")}
    prefixes |= {s for s in stems if len(s) >= 4}
    if prefixes:
        for tp in sorted((ROOT / "desktop" / "web").rglob("*.test.js")):
            rel = tp.relative_to(ROOT).as_posix()
            if rel in found:
                continue
            low = tp.name.lower()
            if any(pr in low for pr in prefixes):
                found.append(rel)
            if len(found) >= max_tests:
                break
    return found[:max_tests]


def rust_test_hint(hits: list[dict]) -> list[str]:
    pkgs: list[str] = []
    tauri = False
    for h in hits:
        pkg = rust_pkg_for(h["rel"])
        if pkg == "manganest":
            tauri = True
        elif pkg and pkg not in pkgs:
            pkgs.append(pkg)
    out: list[str] = []
    if pkgs:
        parts = ["cargo", "test"]
        for p in pkgs:
            parts.extend(["-p", p])
        parts.append("--lib")
        out.append(" ".join(parts) + "（在 desktop/ 下跑；里程碑统一批）")
    if tauri:
        out.append("cargo test -p manganest --bin manganest（在 desktop/ 下跑；里程碑统一批）")
    return out


def boundary_lines(hits: list[dict]) -> list[str]:
    dirs = {h["rel"] for h in hits}
    out: list[str] = []
    if any(r.startswith("desktop/web/") for r in dirs):
        out.append("前端：CSS 只改归属文件原块（禁 !important/Z6/Z7）；Esc 只走 MHESC；请求走 api/post。")
    if any(r.startswith(("desktop/src-tauri/", "desktop/crates/")) for r in dirs):
        out.append("Rust：非测试禁 unwrap/panic；原子落盘走 atomic.rs；坐标用物理像素；改 .rs 须重编 exe 才生效。")
    return out


def build_packet(keyword: str) -> str:
    hits = search_sources(keyword)
    tests = related_tests(hits)
    pkgs = sorted({rust_pkg_for(h["rel"]) for h in hits if rust_pkg_for(h["rel"])})

    parts = [
        "# Task Packet: " + keyword,
        "",
        "## 验证（日常只做秒检；测试攒到里程碑统一批）",
        "- 日常: `python tools/verify.py --changed`（<2s，不跑测试套件）",
    ]
    if tests:
        shown = tests[:4]
        parts.append("- 定点单测(可选): `node --test " + " ".join(shown) + "`")
    for line in rust_test_hint(hits):
        parts.append("- Rust: `" + line.split("（")[0] + "`（里程碑统一批）")

    parts.extend(["", "## 源码命中（按行号切片读，禁整读大文件）"])
    if hits:
        for h in hits[:10]:
            locs = ", ".join("L%d" % ln for ln, _s in h["lines"]) or "-"
            parts.append("- `%s` (%s)" % (h["rel"], locs))
            for ln, s in h["lines"][:1]:
                parts.append("  L%d: %s" % (ln, s))
    else:
        parts.append("- (源码未直接命中该词，换函数名/CSS 类名/ID 再试)")

    if tests:
        parts.extend(["", "## 关联测试文件"])
        for t in tests:
            parts.append("- `%s`" % t)

    bl = boundary_lines(hits)
    if bl:
        parts.extend(["", "## 模块硬边界"])
        parts.extend("- " + b for b in bl)

    text = "\n".join(parts) + "\n"
    raw = text.encode("utf-8")
    if len(raw) <= MAX_BYTES:
        return text
    # 只压缩源码片段区（验证命令永远在最前面完整保留）。
    short: list[str] = []
    for line in parts:
        if line.startswith("  L"):
            continue
        short.append(line)
    text = "\n".join(short) + "\n"
    raw = text.encode("utf-8")
    if len(raw) > MAX_BYTES:
        raw = raw[:MAX_BYTES].decode("utf-8", errors="ignore")
        text = raw.rsplit("\n", 1)[0] + "\n"
    return text


def main() -> int:
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print("用法: python tools/task_packet.py <关键词>", file=sys.stderr)
        return 2
    sys.stdout.buffer.write(build_packet(sys.argv[1].strip()).encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
