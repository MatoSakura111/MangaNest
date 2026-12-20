#!/usr/bin/env python3
"""从 docs/MAP.md 与 AGENTS.md 提取 <3KB 的关键词作用域工作包。

用法：python tools/task_packet.py <keyword>
目的：让模型只拿匹配到的文件/行号、适用铁律与验证命令，避免整读大文件。
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAP_FILE = ROOT / "docs" / "MAP.md"
AGENTS_FILE = ROOT / "AGENTS.md"
MAX_BYTES = 3072
HEADER_RE = re.compile(r"^### `([^`]+)`")


def extract_map_hits(keyword: str, max_hits: int = 18) -> list[str]:
    if not MAP_FILE.is_file():
        return [f"(missing {MAP_FILE.relative_to(ROOT).as_posix()})"]
    kw = keyword.lower()
    hits: list[str] = []
    current_file = ""
    for line in MAP_FILE.read_text(encoding="utf-8", errors="replace").splitlines():
        m = HEADER_RE.match(line)
        if m:
            current_file = m.group(1)
            if kw in current_file.lower():
                hits.append(line.strip())
                if len(hits) >= max_hits:
                    break
            continue
        if kw in line.lower():
            stripped = line.strip()
            if current_file and not stripped.startswith("###"):
                hits.append(f"[{current_file}] {stripped}")
            else:
                hits.append(stripped)
            if len(hits) >= max_hits:
                break
    return hits


def extract_iron_rules(max_rules: int = 5) -> list[str]:
    if not AGENTS_FILE.is_file():
        return []
    lines = AGENTS_FILE.read_text(encoding="utf-8", errors="replace").splitlines()
    in_rules = False
    rules: list[str] = []
    for line in lines:
        if line.startswith("## §4 "):
            in_rules = True
            continue
        if in_rules and line.startswith("## "):
            break
        if in_rules and re.match(r"^\d+\.\s+", line):
            rules.append(line.strip())
            if len(rules) >= max_rules:
                break
    return rules


def suggest_verify(hits: list[str], keyword: str) -> str:
    joined = (keyword + " " + " ".join(hits)).lower()
    has_rs = ".rs" in joined or "cargo" in joined or "tauri" in joined
    has_web = any(tok in joined for tok in (".js", ".css", ".html", "web/", "webapp/"))
    if has_rs and has_web:
        return "python tools/verify.py --fast"
    if has_rs:
        return "python tools/verify.py --rs"
    if has_web:
        return "python tools/verify.py --js"
    return "python tools/verify.py --fast"


def build_packet(keyword: str) -> str:
    hits = extract_map_hits(keyword)
    rules = extract_iron_rules()
    verify = suggest_verify(hits, keyword)

    parts = [f"# Task Packet: {keyword}", "", "## MAP 命中（先按行号切片读，禁整读大文件）"]
    if hits:
        parts.extend(f"- {h}" for h in hits)
    else:
        parts.append("- (无直接命中，换更短关键词或查对应目录 AGENTS.md)")

    parts.extend(["", "## 适用铁律（AGENTS.md §4 摘录）"])
    parts.extend(f"- {r}" for r in rules)
    parts.extend(["", "## 建议验证", f"- `{verify}`", "- 改文档/目录：`python tools/agents_md_check.py`"])

    text = "\n".join(parts) + "\n"
    raw = text.encode("utf-8")
    if len(raw) > MAX_BYTES:
        trimmed: list[str] = []
        used = 0
        suffix = "\n...(truncated to <3KB)\n"
        budget = MAX_BYTES - len(suffix.encode("utf-8"))
        for line in text.splitlines(keepends=True):
            b = len(line.encode("utf-8"))
            if used + b > budget:
                break
            trimmed.append(line)
            used += b
        text = "".join(trimmed) + suffix
    return text


def main() -> int:
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print("用法: python tools/task_packet.py <keyword>", file=sys.stderr)
        return 2
    sys.stdout.buffer.write(build_packet(sys.argv[1].strip()).encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
