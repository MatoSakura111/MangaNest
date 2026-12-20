"""统计 Rust 里 unwrap()/expect()/panic! 的位置，并把 `#[cfg(test)]` 段排除。

用法：python tools/rs_panic_audit.py [--list] [--strict] [--max N]
默认只打印每个文件的条数与"非测试"条数；--list 会逐条打出位置，
供判断哪些落在请求路径上（要改成 ?/ok_or，而不是一次性全仓替换）。
--strict：非测试数超过 --max（未传则读 tools/rules_baseline.json 的 rs_panic_outside_test，缺省 0）时返回 1。

判定规则：
  · `#[cfg(test)]` 后面的 item（通常是 `mod tests {`）整段算出测试；
  · 行内 `#[cfg(test)]` 与 `#[test]` 之后 40 行内也算测试用例体（够用且不会漏太多）；
  · `unwrap_or` / `unwrap_or_else` / `unwrap_or_default` 不算（它们不 panic）。
"""
import argparse
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASELINE = os.path.join(ROOT, "tools", "rules_baseline.json")
SKIP_DIRS = {"target", ".git", "vendor", "node_modules", "examples"}
PAT = re.compile(r"\.unwrap\(\)|\.expect\(|panic!\(")


def rust_files():
    for d, dirs, fs in os.walk(ROOT):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for f in fs:
            if f.endswith(".rs"):
                yield os.path.join(d, f)


CFG_TEST_MOD = re.compile(
    r'#\[cfg\(test\)\]\s*\n\s*(?:#\[path\s*=\s*"([^"]+)"\]\s*\n\s*)?mod\s+(\w+)\s*;'
)


def cfg_test_module_files():
    """`#[cfg(test)] mod tests;` 形式的外置测试模块文件：整份都算测试代码。"""
    out = set()
    for p in rust_files():
        try:
            src = io.open(p, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        if "#[cfg(test)]" not in src:
            continue
        d = os.path.dirname(p)
        stem = os.path.splitext(os.path.basename(p))[0]
        for m in CFG_TEST_MOD.finditer(src):
            rel_path, name = m.group(1), m.group(2)
            if rel_path:
                cand = os.path.normpath(os.path.join(d, rel_path))
                cands = [cand]
            elif stem in ("mod", "lib", "main"):
                cands = [os.path.join(d, name + ".rs"), os.path.join(d, name, "mod.rs")]
            else:
                cands = [os.path.join(d, stem, name + ".rs"), os.path.join(d, stem, name, "mod.rs")]
            for c in cands:
                if os.path.isfile(c):
                    out.add(os.path.normpath(c))
                    break
    return out


def test_lines(lines):
    """返回一个布尔数组：True = 该行属于测试代码。"""
    mark = [False] * len(lines)
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.strip().startswith("#[cfg(test)]"):
            # 跳到 item 起始，从那里数括号，直到配平
            j = i
            depth = 0
            started = False
            while j < len(lines):
                depth += lines[j].count("{") - lines[j].count("}")
                if "{" in lines[j]:
                    started = True
                mark[j] = True
                if started and depth <= 0:
                    break
                j += 1
            i = j + 1
            continue
        st = line.strip()
        if st.startswith(("#[test]", "#[tokio::test", "#[async_std::test", "#[rstest")):
            for k in range(i, min(i + 40, len(lines))):
                mark[k] = True
        i += 1
    return mark


def baseline_limit(key, default=0):
    if not os.path.isfile(BASELINE):
        return default
    try:
        data = json.loads(io.open(BASELINE, encoding="utf-8", errors="replace").read())
    except (OSError, ValueError):
        return default
    val = data.get(key)
    return int(val) if isinstance(val, int) and not isinstance(val, bool) else default


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--list", action="store_true", help="逐条打印非测试命中行号")
    ap.add_argument("--strict", action="store_true", help="非测试命中数超过上限时返回非零退出码")
    ap.add_argument("--max", dest="max_count", type=int, default=None, help="允许的最大非测试命中数（默认读 rules_baseline.json 或 0）")
    args = ap.parse_args()
    listing = args.list
    total = test = outside = 0
    rows = []
    test_files = cfg_test_module_files()
    for p in sorted(rust_files()):
        lines = io.open(p, encoding="utf-8", errors="replace").read().splitlines()
        mark = [True] * len(lines) if os.path.normpath(p) in test_files else test_lines(lines)
        hits = []
        n_test = 0
        for i, line in enumerate(lines):
            if not PAT.search(line):
                continue
            if line.strip().startswith("//"):
                continue
            if mark[i]:
                n_test += 1
            else:
                hits.append(i + 1)
        n = len(hits) + n_test
        if n == 0:
            continue
        total += n
        test += n_test
        outside += len(hits)
        rows.append((len(hits), n_test, os.path.relpath(p, ROOT), hits))

    rows.sort(reverse=True)
    for out_n, test_n, rel, hits in rows:
        print(f"{out_n:>4} 非测试 / {test_n:>4} 测试  {rel}")
        if listing and hits:
            print("       行：" + ", ".join(str(x) for x in hits[:40]) + (" …" if len(hits) > 40 else ""))
    print(f"\n合计 {total} 处：非测试 {outside}，测试内 {test}")
    if args.strict:
        limit = args.max_count if args.max_count is not None else baseline_limit("rs_panic_outside_test", 0)
        if outside > limit:
            print(f"[rs_panic] 回归：非测试 {outside} > 基线 {limit}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
