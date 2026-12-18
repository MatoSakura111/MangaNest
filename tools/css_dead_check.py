"""扫描 web/css 里只出现在 CSS、JS/HTML 从未生成的类名（死类名候选）。

用法：python tools/css_dead_check.py
输出：候选清单（类名 + 首次出现位置）。动态拼接的类名会被误报，需人工确认。
"""
import io
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSS_DIR = os.path.join(ROOT, "desktop", "web", "css")
WEB = os.path.join(ROOT, "desktop", "web")

CLS_RE = re.compile(r"\.(-?[_a-zA-Z][_a-zA-Z0-9-]*)")


def read(p):
    return io.open(p, encoding="utf-8", errors="replace").read()


def main():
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
    return 0


if __name__ == "__main__":
    sys.exit(main())
