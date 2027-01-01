#!/usr/bin/env python3
"""IIFE 闭包拆分后的「运行时未定义引用」闸门。

为什么需要它
------------
`verify.py --js` 只跑 `node --check`，那是**语法**检查。把一个大 IIFE 拆成
`window.MHXXX_SUB = function (C) {...}` 子模块后，子模块里任何对父闭包符号的
**裸引用**在语法上完全合法，运行时才抛 `ReferenceError`：

    ReferenceError: load is not defined        <- anime/dl-updates.js
    ReferenceError: layoutOnce is not defined  <- player-dock.js

表现是整页空白 / 播放器不跟随，而所有静态闸门全绿。

它查什么
--------
1. **子模块 -> 父闭包**：子模块顶层声明的名字如果又在主文件里被裸用，报错
   （应当改写成 `C.xxx`，或在主文件里 alias 成局部 var）。
2. **父闭包 -> 子模块**：子模块里用到 `C.xxx`，但 `C` 上根本没这个键，报错
   （忘了 `return { xxx: xxx }` 或忘了 `Object.assign(C, ...)`）。

扫的时候先剥离字符串 / 模板串 / 注释 / 正则字面量，避免 `'sp|ova'` 这类
正则片段被当成标识符。

用法
----
    python tools/freevar_check.py              # 检查所有已登记的模块组
    python tools/freevar_check.py --list       # 只列模块组，不检查
    python tools/freevar_check.py player       # 只检查某一组

退出码 0 = 全过；1 = 有未定义引用。
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

WEB = Path(__file__).resolve().parent.parent / "desktop" / "web"

# 模块组：组名 -> (主文件, 子模块目录, 共享上下文变量名)。
# 上下文变量名 None = 子模块是顶层全局作用域切片（如 reader/），不需要 C.xxx 改写。
# 新增拆分组时在这里加一行，闸门自动覆盖。
GROUPS: dict[str, tuple[str, str, str | None]] = {
    "player": ("player-dock.js", "player", "C"),
    "anime": ("anime.js", "anime", "AC"),
    "reader": ("reader.js", "reader", None),
    "detail": ("anime-detail.js", "detail", "D"),
    "onsrc": ("anime-onsrc.js", "onsrc", "OS"),
    "settings": ("ui-settings.js", "settings", None),
    "finder": ("anime-finder.js", "finder", "C"),
    "queue": ("queue-ui.js", "queue-ui", "C"),
    "setview": ("lib-set-view.js", "setview", "C"),
    "railtags": ("rail-tags.js", "rail-tags", "RC"),
    "wizard": ("wizard.js", "wizard", "W"),
    "online": ("online-src.js", "online-src", "O"),
    # 全局作用域切片（与主文件共享顶层作用域）
    "anim": ("anim.js", "anim", None),
    "appearance": ("ui-appearance.js", "appearance", None),
    "core": ("core.js", "core", None),
    "init": ("init.js", "init", None),
    "lib-actions": ("lib-actions.js", "lib-actions", None),
    "lib-controller": ("lib-controller.js", "lib-controller", None),
    "lib-health": ("lib-health/ui.js", "lib-health", None),
    "stats": ("stats/panel.js", "stats", None),
    "lib-view": ("lib-view.js", "lib-view", None),
    "ui-generate": ("ui-generate.js", "ui-generate", None),
}

SKIP_ASSET_DIRS = {"vendor", "dist", "node_modules", "css", "img"}


def unlisted_js_subdirs() -> list[str]:
    """检测 desktop/web/ 下含 .js 但未登记到 GROUPS 的子目录。"""
    registered = {sub_dir for _, sub_dir, _ in GROUPS.values()}
    found: list[str] = []
    for d in sorted(WEB.iterdir()):
        if not d.is_dir() or d.name in SKIP_ASSET_DIRS or d.name in registered:
            continue
        if any(p.is_file() and p.suffix == ".js" for p in d.rglob("*.js")):
            found.append(d.name)
    return found

# 子模块里允许直接用的全局（由 core.js / icons.js 等更早的脚本提供）。
GLOBALS = {
    "window", "document", "console", "Math", "Date", "JSON", "Object", "Array",
    "String", "Number", "Boolean", "RegExp", "Error", "TypeError", "Promise",
    "Map", "Set", "Symbol", "parseInt", "parseFloat", "isNaN", "isFinite",
    "setTimeout", "clearTimeout", "setInterval", "clearInterval",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
    "sessionStorage", "navigator", "location", "history", "fetch",
    "XMLHttpRequest", "Image", "Audio", "MutationObserver", "IntersectionObserver",
    "ResizeObserver", "Event", "CustomEvent", "Node", "NodeList", "HTMLElement",
    "Element", "FileReader", "Blob", "URL", "FormData", "encodeURIComponent",
    "decodeURIComponent", "encodeURI", "decodeURI", "alert", "confirm", "prompt",
    "performance", "getComputedStyle", "DOMParser", "AbortController",
    "TextDecoder", "TextEncoder", "undefined", "null", "true", "false", "this",
    "typeof", "void", "new", "delete", "in", "of", "instanceof", "return",
    "function", "var", "let", "const", "if", "else", "for", "while", "do",
    "switch", "case", "break", "continue", "throw", "try", "catch", "finally",
    "class", "extends", "super", "yield", "async", "await", "default", "export",
    "import", "static", "get", "set", "arguments",
    # 全局工具（core.js / icons.js / ui-*.js 提供）
    "api", "post", "toast", "esc", "escAttr", "fmtBytes", "fmtClock", "dotsHtml",
    "mhAnimeCoverSrc", "libCoverUrl", "LIB_W_ROW", "libCoverFitWidth",
    "ICON", "ANIM", "MHESC", "MHUNDO", "MHCFG", "MHMOTION", "MHInput",
    "MHPlayerExtras", "PANEL", "appConfirm", "appAlert", "appPrompt",
    "segBuild", "syncDockForTab", "currentTab", "openExternal", "Sortable", "PY",
    "MHWEB", "MHSHORTCUTS", "MHUL", "MHRESUME", "CSS", "NaN", "Infinity",
    "browseFolder",
    "queueItems", "LIB", "LIBSET", "RUNSTORE", "escText", "htmlEsc", "appChoose",
    "reupGuard", "queueStartRun", "renderBookList", "renderLibrary", "renderLibCats",
    "PREF", "LIBPURE", "loadLibrary", "pickFolder", "gotoTab", "MHSYNC", "CLOUDRESTORE",
    "readerOpenRemote",
}


def strip_literals(src: str) -> str:
    """把字符串 / 模板串 / 注释 / 正则字面量替换成占位，保留换行以便报行号。"""
    out: list[str] = []
    i, n = 0, len(src)
    prev = ""  # 上一个非空白有效字符：用来判断 `/` 是除号还是正则开头
    while i < n:
        c = src[i]
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            j = src.find("\n", i)
            i = n if j < 0 else j
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            j = src.find("*/", i + 2)
            seg = src[i:n if j < 0 else j + 2]
            i = n if j < 0 else j + 2
            # 保留块注释里的换行，否则后面的行号全部前移
            out.append("\n" * seg.count("\n") or " ")
            continue
        if c in "\"'":
            q = c
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                    continue
                if src[i] == q or src[i] == "\n":
                    i += 1
                    break
                i += 1
            out.append('""')
            prev = '"'
            continue
        if c == "`":
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                    continue
                if src[i] == "`":
                    i += 1
                    break
                i += 1
            out.append('""')
            prev = '"'
            continue
        if c == "/" and (prev == "" or prev in "(,=:[!&|?{};+-*%<>~^"
                           or re.search(r"(?:^|[^\w$])(?:return|typeof|case|in|of|new|delete|void|throw|else|do|yield|await)\s*$", "".join(out[-24:]))):
            i += 1
            in_class = False
            while i < n:
                if src[i] == "\\":
                    i += 2
                    continue
                if src[i] == "[":
                    in_class = True
                elif src[i] == "]":
                    in_class = False
                elif src[i] == "/" and not in_class:
                    i += 1
                    break
                elif src[i] == "\n":
                    break
                i += 1
            while i < n and src[i].isalpha():
                i += 1
            out.append("RE")
            prev = "E"
            continue
        out.append(c)
        if not c.isspace():
            prev = c
        i += 1
    return "".join(out)


def top_level_names(src: str) -> set[str]:
    """IIFE 体内第一层的 var/let/const/function 名字。"""
    code = strip_literals(src)
    names: set[str] = set()
    depth = 0
    i, n = 0, len(code)
    while i < n:
        c = code[i]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
        elif depth == 1 and (i == 0 or not (code[i - 1].isalnum() or code[i - 1] in "_$.")):
            m = re.match(r"(?:var|let|const|function)\s+([A-Za-z_$][\w$]*)", code[i:])
            if m:
                names.add(m.group(1))
                i += m.end()
                continue
        i += 1
    return names


def declared_names(src: str) -> set[str]:
    """文件内所有声明（含嵌套函数体），用来排除同名局部变量/参数。"""
    code = strip_literals(src)
    names: set[str] = set()
    ident = r"[A-Za-z_$][\w$]*"

    def balanced(start: int, open_ch: str, close_ch: str) -> str:
        """从 start 处的开括号截到配对闭括号（不包含两端）。"""
        depth = 0
        for j in range(start, len(code)):
            if code[j] == open_ch:
                depth += 1
            elif code[j] == close_ch:
                depth -= 1
                if depth == 0:
                    return code[start + 1:j]
        return code[start + 1:]

    # var / let / const：顶层逗号分隔的每个 declarator，含解构与对象 initializer
    for m in re.finditer(r"\b(?:var|let|const)\s+", code):
        rest = code[m.end():]
        # 截到顶层分号（for 头里的第一个分号）
        depth, end = 0, len(rest)
        for j, ch in enumerate(rest):
            if ch in "([{":
                depth += 1
            elif ch in ")]}":
                if depth == 0:
                    end = j
                    break
                depth -= 1
            elif ch == ";" and depth == 0:
                end = j
                break
        decl = rest[:end]
        parts: list[str] = []
        depth, start = 0, 0
        for j, ch in enumerate(decl):
            if ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth -= 1
            elif ch == "," and depth == 0:
                parts.append(decl[start:j])
                start = j + 1
        parts.append(decl[start:])
        for part in parts:
            part = part.strip()
            if not part:
                continue
            if part[0] in "{[":
                names.update(re.findall(ident, part))
            else:
                mm = re.match(ident, part)
                if mm:
                    names.add(mm.group(0))
    for m in re.finditer(r"\bfunction\s+(" + ident + r")", code):
        names.add(m.group(1))
    for m in re.finditer(r"\bfunction\b", code):
        j = code.find("(", m.end())
        if j >= 0 and not re.search(r"[;{}]", code[m.end():j]):
            names.update(re.findall(ident, balanced(j, "(", ")")))
    # 别把 `.catch(function (e) {...})` 这种 Promise 方法调用当成 catch 参数表：
    # 否则整个回调体里的标识符都会被误当成「已声明」，漏掉真正的裸引用。
    for m in re.finditer(r"(?<![\w$.])catch\s*\(", code):
        names.update(re.findall(ident, balanced(m.end() - 1, "(", ")")))
    for m in re.finditer(r"=>", code):
        j = m.start() - 1
        while j >= 0 and code[j].isspace():
            j -= 1
        if j >= 0 and code[j] == ")":
            depth = 0
            while j >= 0:
                if code[j] == ")":
                    depth += 1
                elif code[j] == "(":
                    depth -= 1
                    if depth == 0:
                        break
                j -= 1
            names.update(re.findall(ident, code[j + 1:m.start() - 1]))
        else:
            mm = re.search(ident + r"$", code[:j + 1])
            if mm:
                names.add(mm.group(0))
    return names


def returned_keys(src: str) -> set[str]:
    """子模块 `return { a: a, b }` 暴露出去的键。"""
    code = strip_literals(src)
    keys: set[str] = set()
    for m in re.finditer(r"return\s*\{", code):
        depth, j = 0, m.end() - 1
        while j < len(code):
            c = code[j]
            if c == "{":
                depth += 1
            elif c == "}":
                depth -= 1
                if depth == 0:
                    break
            elif depth == 1 and (j == 0 or code[j - 1] in "{,\n \t"):
                mm = re.match(r"\s*([A-Za-z_$][\w$]*)\s*[:,}]", code[j:])
                if mm:
                    keys.add(mm.group(1))
            j += 1
    return keys


def ctx_object_keys(src: str, var: str) -> set[str]:
    """主文件里 `var C = { ... }` 的顶层键。"""
    code = strip_literals(src)
    m = re.search(r"var\s+" + re.escape(var) + r"\s*=\s*\{", code)
    if not m:
        return set()
    keys: set[str] = set()
    depth, j = 0, m.end() - 1
    while j < len(code):
        c = code[j]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                break
        elif depth == 1 and (j == 0 or code[j - 1] in "{,\n \t"):
            mm = re.match(r"\s*([A-Za-z_$][\w$]*)\s*:", code[j:])
            if mm:
                keys.add(mm.group(1))
        j += 1
    return keys


def bare_unknown_refs(raw: str, ctx_var: str | None) -> list[tuple[str, int]]:
    """子模块里既没在本文件声明、也不在全局白名单里的裸标识符。

    这类引用在语法上合法，运行时却会 ReferenceError —— 典型是拆模块时
    漏把父闭包里的 layoutOnce 写成 C.layoutOnce。返回 [(名字, 行号)]。
    """
    code = strip_literals(raw)
    declared = declared_names(raw) | GLOBALS | {"RE", "globalThis"}
    if ctx_var:
        declared.add(ctx_var)
    hits: list[tuple[str, int]] = []
    seen: set[str] = set()
    for m in re.finditer(r"(?<![\w$])([A-Za-z_$][\w$]*)", code):
        name = m.group(1)
        if name in declared or name in seen:
            continue
        start, end = m.start(), m.end()
        # 属性访问 `obj.name` / 可选链 `obj?.name`
        if start > 0 and code[start - 1] == ".":
            continue
        # 对象字面量键 `{ name: ... }`
        prev = code[:start].rstrip()
        nxt = code[end:].lstrip()
        if nxt.startswith(":") and prev and prev[-1] in "{,":
            continue
        seen.add(name)
        hits.append((name, line_of(raw, start)))
    return hits


def line_of(raw: str, pos: int) -> int:
    return raw.count("\n", 0, pos) + 1


def check_group(main_rel: str, sub_dir: str, ctx_var: str | None) -> list[str]:
    main_path = WEB / main_rel
    if not main_path.is_file():
        return [f"缺少主文件：{main_rel}"]
    subs = sorted((WEB / sub_dir).glob("*.js"))
    if not subs:
        return [f"{sub_dir}/ 下没有子模块（已拆完或目录名写错）"]

    main_raw = main_path.read_text(encoding="utf-8")
    main_code = strip_literals(main_raw)
    main_declared = declared_names(main_raw)
    problems: list[str] = []

    sub_code: dict[str, tuple[str, str]] = {}
    for p in subs:
        raw = p.read_text(encoding="utf-8")
        sub_code[p.name] = (raw, strip_literals(raw))

    # 顶层全局作用域切片（reader/）：子模块与主文件同一作用域，
    # 只检查「子模块声明了、主文件却裸引用同名」这类重复/遗漏，不检查 C.xxx。
    if ctx_var is None:
        # 只看顶层（行首无缩进）声明：函数体里的 var 是函数作用域，不冲突。
        for fname, (raw, code) in sub_code.items():
            for m in re.finditer(r"^var\s+([A-Za-z_$][\w$]*)", code, re.M):
                name = m.group(1)
                if name in GLOBALS:
                    continue
                dup = re.search(r"^var\s+" + re.escape(name) + r"\b", main_code, re.M)
                if dup:
                    ln = line_of(main_raw, dup.start())
                    problems.append(
                        f"{sub_dir}/{fname} 与 {main_rel}:{ln} 重复声明顶层 `{name}`"
                    )
                    break
        return problems

    # ---- 方向一：子模块符号在主文件里裸用 ----
    moved: set[str] = set()
    exposed: set[str] = set()
    for raw, _code in sub_code.values():
        moved |= top_level_names(raw)
        exposed |= returned_keys(raw)

    # 主文件里 `x = C.y` / `x: C.y` 的 alias 视为已处理
    for m in re.finditer(r"(?<![\w$.])" + re.escape(ctx_var) + r"\s*\.\s*([A-Za-z_$][\w$]*)", main_code):
        main_declared.add(m.group(1))

    for name in sorted(moved):
        if name in main_declared or name in GLOBALS:
            continue
        for m in re.finditer(r"(?<![\w$.])" + re.escape(name) + r"(?![\w$])", main_code):
            pos = m.start()
            before = main_code[max(0, pos - 30):pos]
            tail = main_code[pos + len(name):pos + len(name) + 8]
            # 对象字面量的键 `name:` / 简写属性 `{ name }` 不算引用
            if re.match(r"\s*:", tail) and re.search(r"[{,]\s*$", before):
                continue
            if re.search(r"[{,]\s*$", before) and re.match(r"\s*[,}]", tail):
                continue
            ln = line_of(main_raw, pos)
            line = main_raw.splitlines()[ln - 1].strip()
            problems.append(
                f"{main_rel}:{ln} 裸引用子模块符号 `{name}`（应写成 {ctx_var}.{name}）\n      {line[:120]}"
            )
            break

    # ---- 方向二：子模块用到 C.xxx 但 C 上没有 ----
    # `C.SRC = SRC` 这类后挂的键也要算进去
    defined = ctx_object_keys(main_raw, ctx_var) | exposed
    for m in re.finditer(r"\b" + re.escape(ctx_var) + r"\s*\.\s*([A-Za-z_$][\w$]*)\s*=[^=]", main_code):
        defined.add(m.group(1))
    for fname, (raw, code) in sub_code.items():
        for m in re.finditer(r"(?<![\w$.])" + re.escape(ctx_var) + r"\s*\.\s*([A-Za-z_$][\w$]*)", code):
            key = m.group(1)
            if key in defined:
                continue
            ln = line_of(raw, m.start())
            line = raw.splitlines()[ln - 1].strip()
            problems.append(
                f"{sub_dir}/{fname}:{ln} 用了 {ctx_var}.{key}，但 {ctx_var} 上没这个键"
                f"（子模块忘了 return，或主文件忘了 alias）\n      {line[:120]}"
            )
            defined.add(key)  # 同一键只报一次

    # ---- 方向三：子模块裸引父闭包 / 外部未定义符号 ----
    for fname, (raw, _code) in sub_code.items():
        # 只扫拆出来的 window.MHXXX = function (C) 模块；目录里的
        # UMD / 测试 / 独立库文件不是这个作用域，不参与裸引用判定。
        if ("= function (" + ctx_var + ")") not in raw:
            continue
        for name, ln in bare_unknown_refs(raw, ctx_var):
            line = raw.splitlines()[ln - 1].strip()
            problems.append(
                f"{sub_dir}/{fname}:{ln} 裸引用未声明符号 `{name}`"
                f"（改走 {ctx_var}.{name}，或在子模块内声明）\n      {line[:120]}"
            )

    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description="IIFE 拆分组运行时未定义引用闸门")
    ap.add_argument("group", nargs="*", help="只检查指定组（player / reader / anime）")
    ap.add_argument("--list", action="store_true", help="只列模块组")
    args = ap.parse_args()

    if args.list:
        for name, (main_rel2, sub_dir2, ctx) in GROUPS.items():
            d = WEB / sub_dir2
            n = len(list(d.glob("*.js"))) if d.is_dir() else 0
            mode = f"{ctx}.xxx" if ctx else "全局作用域"
            print(f"  {name:14s} {main_rel2:18s} -> {sub_dir2}/ ({n} 个子模块, {mode})")
        extra = unlisted_js_subdirs()
        if extra:
            print(f"\n[WARN] 未登记的 JS 子目录：{', '.join(extra)}")
        return 0

    targets = args.group or list(GROUPS)
    unknown = [g for g in targets if g not in GROUPS]
    if unknown:
        print(f"未知模块组：{', '.join(unknown)}（可用：{', '.join(GROUPS)}）")
        return 1

    total = 0
    if not args.group:
        extra = unlisted_js_subdirs()
        if extra:
            total += len(extra)
            print(f"[FAIL] 未登记的 JS 子目录：{', '.join(extra)}（请加入 GROUPS）")
    for name in targets:
        main_rel, sub_dir, ctx_var = GROUPS[name]
        problems = check_group(main_rel, sub_dir, ctx_var)
        if problems:
            total += len(problems)
            print(f"[FAIL] {name}（{main_rel} -> {sub_dir}/）{len(problems)} 处")
            for p in problems:
                print("   -", p)
        else:
            print(f"[ ok ] {name}（{main_rel} -> {sub_dir}/）")

    if total:
        print(f"\n共 {total} 处未定义引用。修法：子模块内改走 C.xxx，")
        print("或在主文件里把子模块 return 的键 alias 成局部 var。")
        return 1
    print("\n全部通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
