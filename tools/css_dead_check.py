"""扫描 web/css 里只出现在 CSS、JS/HTML 从未生成的类名（死类名候选）。

用法：python tools/css_dead_check.py [--strict] [--max N]
输出：候选清单（类名 + 首次出现位置）。动态拼接的类名会被误报，需人工确认。
--strict：候选数超过 --max（未传则读 tools/rules_baseline.json 的 css_dead_max，缺省 0）时返回 1。
"""
import argparse
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSS_DIR = os.path.join(ROOT, "desktop", "web", "css")
WEB = os.path.join(ROOT, "desktop", "web")
BASELINE = os.path.join(ROOT, "tools", "rules_baseline.json")

CLS_RE = re.compile(r"\.(-?[_a-zA-Z][_a-zA-Z0-9-]*)")


def read(p):
    return io.open(p, encoding="utf-8", errors="replace").read()


def baseline_limit(key, default=0):
    if not os.path.isfile(BASELINE):
        return default
    try:
        data = json.loads(read(BASELINE))
    except (OSError, ValueError):
        return default
    val = data.get(key)
    return int(val) if isinstance(val, int) and not isinstance(val, bool) else default


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--strict", action="store_true", help="候选数超过上限时返回非零退出码")
    ap.add_argument("--max", dest="max_count", type=int, default=None, help="允许的最大候选数（默认读 rules_baseline.json 或 0）")
    args = ap.parse_args()

    code = []
    for d, dirs, fs in os.walk(WEB):
        dirs[:] = [x for x in dirs if x not in ("css",)]
        for f in fs:
            if f.endswith((".js", ".html")):
                code.append(read(os.path.join(d, f)))
    blob = "\n".join(code)

    used = {}
    for d, _, fs in os.walk(CSS_DIR):
        for f in fs:
            if not f.endswith(".css"):
                continue
            p = os.path.join(d, f)
            for i, line in enumerate(read(p).splitlines(), 1):
                stripped = line.strip()
                if stripped.startswith(("/*", "*", "//")):
                    continue
                if "{" not in line:
                    continue
                head = line.split("{", 1)[0]
                for m in CLS_RE.finditer(head):
                    used.setdefault(m.group(1), f"{os.path.basename(p)}:{i}")

    dead = []
    for cls, where in sorted(used.items()):
        if cls in blob:
            continue
        # 形如 `mh-cur-` + dir 的拼接：只要某个前缀（带连字符）在 JS 里出现过就放过
        parts = cls.split("-")
        prefixed = any("-".join(parts[:i]) + "-" in blob for i in range(1, len(parts)))
        if prefixed:
            continue
        dead.append((cls, where))

    if not dead:
        print("没有发现只在 CSS 出现的类名")
        return 0
    print(f"{len(dead)} 个只在 CSS 出现的类名（含动态拼接误报，需人工确认）：")
    for cls, where in dead:
        print(f"  .{cls:<32} {where}")
    if args.strict:
        limit = args.max_count if args.max_count is not None else baseline_limit("css_dead_max", 0)
        if len(dead) > limit:
            print(f"[css_dead] 回归：{len(dead)} > 基线 {limit}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
