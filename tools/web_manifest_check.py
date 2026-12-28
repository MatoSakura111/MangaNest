"""前端清单校验：脚本顺序表与 CSS 导入表是否和磁盘一致。

查三件事（任何一件不满足就 exit 1）：
  1. web/ 下每个 .js（不含 mobile/、不含 *.test.js）必须在
     index.html / mini.html / LAZY_SCRIPTS 三处之一登记，且恰好一次；
  2. index.html 与 mini.html 引用的每个本地文件都真的存在（Rust 现场生成的除外）；
  3. web/style.css 的每个 @import 都存在，且每个 css/ 模块都被导入一次。

只校验桌面这一套：手机网页版已废（2026-11-27 用户裁定），web/ 下不该再有第二套 index.html。

用法：python tools/web_manifest_check.py
"""
import io
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "desktop", "web")

SRC_RE = re.compile(r'<script[^>]+src="([^"]+)"')
CSS_RE = re.compile(r'<link[^>]+href="([^"]+\.css)"')
IMPORT_RE = re.compile(r'@import\s+"([^"]+)"')

# 由 Rust 现场生成、磁盘上没有同名文件的脚本（不是静态资源，别让它报"缺文件"）。
# /veil.js = crates/server/src/config_api.rs::get_veil_js（启动遮罩按 config.look 上色）
# /__mh_shim.js = desktop/src-tauri/src/host_api.rs（独立小窗页宿主桥）
RUST_SERVED = {"/veil.js", "/__mh_shim.js"}

# 按需懒加载脚本：不在 index.html / mini.html 静态登记，由 MHLOAD.script() 首次使用时加载。
LAZY_SCRIPTS = {"/Sortable.min.js", "/pinyin.js"}


def read(p):
    with io.open(p, encoding="utf-8", errors="replace") as f:
        return f.read()


def local_script_refs(html, name, problems):
    refs = [r for r in SRC_RE.findall(html) if not r.startswith("http")]
    local = [r for r in refs if r.startswith("/")]
    for r in local:
        if local.count(r) > 1:
            problems.append(f"{name} 重复引用：{r} × {local.count(r)}")
    return local


def desktop_scripts(problems):
    index_html = read(os.path.join(WEB, "index.html"))
    mini_path = os.path.join(WEB, "mini.html")
    mini_html = read(mini_path) if os.path.isfile(mini_path) else ""
    index_refs = local_script_refs(index_html, "index.html", problems)
    mini_refs = local_script_refs(mini_html, "mini.html", problems)

    on_disk = set()
    for d, dirs, fs in os.walk(WEB):
        dirs[:] = [x for x in dirs if x not in ("mobile",)]
        for f in fs:
            # *.test.js 是 `node --test` 的夹具，不进页面
            if f.endswith(".js") and not f.endswith(".test.js"):
                rel = os.path.relpath(os.path.join(d, f), WEB).replace("\\", "/")
                on_disk.add("/" + rel)

    for name, refs in (("index.html", index_refs), ("mini.html", mini_refs)):
        for r in refs:
            if r not in on_disk and r not in RUST_SERVED:
                problems.append(f"{name} 引用了不存在的文件：{r}")

    lazy = set()
    for r in sorted(LAZY_SCRIPTS):
        if not r.startswith("/"):
            problems.append(f"LAZY_SCRIPTS 只允许以 / 开头的本地路径：{r}")
            continue
        lazy.add(r)
        if r not in on_disk:
            problems.append(f"LAZY_SCRIPTS 声明了不存在的文件：{r}")

    registered = set(index_refs) | set(mini_refs) | lazy
    counts = {}
    for r in index_refs + mini_refs + sorted(lazy):
        counts[r] = counts.get(r, 0) + 1
    for r, n in sorted(counts.items()):
        if n > 1:
            problems.append(f"{r} 在 index.html / mini.html / LAZY_SCRIPTS 中重复登记 × {n}")
    for r in sorted(on_disk - registered):
        problems.append(f"{r} 在 web/ 里但没在 index.html / mini.html / LAZY_SCRIPTS 登记")
    return len(index_refs), len(mini_refs)


def css_imports(problems):
    entry = read(os.path.join(WEB, "style.css"))
    imports = IMPORT_RE.findall(entry)
    css_dir = os.path.join(WEB, "css")
    on_disk = {f for f in os.listdir(css_dir) if f.endswith(".css")}
    named = set()
    for i in imports:
        p = os.path.join(WEB, i)
        if not os.path.isfile(p):
            problems.append(f"style.css 导入了不存在的文件：{i}")
            continue
        named.add(os.path.basename(p))
    for i in imports:
        if imports.count(i) > 1:
            problems.append(f"style.css 重复导入：{i}")
    for f in sorted(on_disk - named):
        problems.append(f"css/{f} 存在但没被 style.css 导入")
    return len(imports)


def main():
    problems = []
    n_js, n_mini = desktop_scripts(problems)
    n_css = css_imports(problems)
    if problems:
        print(f"清单不一致（{len(problems)} 条）：")
        for p in problems:
            print("  " + p)
        return 1
    print(f"清单一致：index.html {n_js} 个脚本、mini.html {n_mini} 个脚本、style.css {n_css} 个模块")
    return 0


if __name__ == "__main__":
    sys.exit(main())