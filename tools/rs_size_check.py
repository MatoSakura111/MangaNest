"""Rust 侧的债务闸门。

检查四件事：

1. **单文件 ≤ 2000 行**（超了说明职责没切开）
2. **单函数 ≤ 120 行**（超了说明"一次写太多"）
3. **非测试代码里不许出现** `unwrap()` / `expect(` / `panic!` / `todo!` / `unimplemented!`
4. **不许有时间炸弹**：`TODO` / `FIXME` 必须带 `(存疑#N)` 或 `(P<x>)` 标记

为什么用正则而不是 syn：闸门要能在 CI 里 1 秒跑完，且**不引入依赖**
（引 syn 等于为一个检查脚本拖进半个 compilers）。宁可粗一点，
也不要做成"跑 40 秒、大家都不愿意跑"的东西。

退出码：0 通过；1 有违规。
用法：python tools/rs_size_check.py [--verbose]
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC_DIRS = [os.path.join(ROOT, "desktop", "crates"), os.path.join(ROOT, "desktop", "src-tauri", "src")]

MAX_FILE_LINES = 2000
MAX_FN_LINES = 120

# 这些在非测试代码里出现就是线上一颗雷
FORBIDDEN = [
    (re.compile(r"\.unwrap\(\)"), "unwrap()"),
    (re.compile(r"\.expect\("), "expect()"),
    (re.compile(r"\bpanic!\("), "panic!"),
    (re.compile(r"\btodo!\("), "todo!"),
    (re.compile(r"\bunimplemented!\("), "unimplemented!"),
]
# 预编译合并探针：绝大多数行不含禁用词，先一次命中再按原顺序逐条判定，结果与原循环一致。
FORBIDDEN_ANY = re.compile("|".join("(?:%s)" % pat.pattern for pat, _label in FORBIDDEN))
TODO_WORD = re.compile(r"\b(TODO|FIXME)\b")
TODO_MARK = re.compile(r"\((存疑#\d+|P\d[a-z]?|借\d+)\)")
FN_START = re.compile(r"\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:const\s+)?fn\s+([A-Za-z0-9_]+)")

# 允许出现禁用词的文件/区域
ALLOW_FILES = {
    # 启动失败就该立刻死：这里 expect 是有意的，注释里写了原因
    os.path.join("desktop", "src-tauri", "src", "main.rs"),
}


def iter_rs():
    for d in SRC_DIRS:
        if not os.path.isdir(d):
            continue
        for base, dirs, files in os.walk(d):
            dirs[:] = [x for x in dirs if x != "examples"]
            for f in files:
                if f.endswith(".rs"):
                    yield os.path.join(base, f)


def strip_tests(text, path):
    """排除内联测试模块，以及 tests.rs / tests 目录中的独立测试。"""
    normalized = path.replace("\\", "/")
    if normalized.endswith("/tests.rs") or "/tests/" in normalized:
        return ""
    m = re.search(r"^#\[cfg\(test\)\]", text, re.M)
    return text[: m.start()] if m else text


def _strip_comments_and_strings(text):
    """去掉注释与字符串/字节串/原始字符串字面量（保留换行），避免字面量内花括号干扰统计。"""
    pat = re.compile(
        r'//[^\n]*'
        r'|/\*.*?\*/'
        r'|b?r(#*)".*?"\1'
        r'|b?"(?:\\.|[^"\\])*"'
        r"|b?'(?:\\.|[^'\\])'",
        re.S,
    )
    return pat.sub(lambda m: "\n" * m.group(0).count("\n"), text)


def find_functions(lines):
    """粗粒度找函数体：`fn name(` 后第一个 `{` 到括号平衡处。"""
    clean_lines = _strip_comments_and_strings("\n".join(lines)).splitlines()
    if len(clean_lines) < len(lines):
        clean_lines.extend([""] * (len(lines) - len(clean_lines)))
    out = []
    i = 0
    n = len(lines)
    while i < n:
        line = clean_lines[i]
        m = FN_START.match(line)
        if not m:
            i += 1
            continue
        name = m.group(1)
        # 找到函数体的起始行
        j = i
        while j < n and "{" not in clean_lines[j]:
            if ";" in clean_lines[j]:
                break
            j += 1
        # extern 声明（fn ...;）没有函数体，不能把后面的块算进来
        if j >= n or "{" not in clean_lines[j]:
            i += 1
            continue
        depth = 0
        started = False
        k = j
        end = j
        while k < n:
            depth += clean_lines[k].count("{") - clean_lines[k].count("}")
            if "{" in clean_lines[k]:
                started = True
            if started and depth <= 0:
                end = k
                break
            k += 1
        out.append((name, i + 1, end + 1, end - i + 1))
        i = end + 1
    return out


def main():
    verbose = "--verbose" in sys.argv
    violations = []
    total_files = 0
    total_lines = 0
    total_fns = 0

    for path in iter_rs():
        rel = os.path.relpath(path, ROOT)
        with open(path, encoding="utf-8", errors="replace") as f:
            text = f.read()
        lines = text.splitlines()
        total_files += 1
        total_lines += len(lines)

        if len(lines) > MAX_FILE_LINES:
            violations.append(f"{rel}: 文件 {len(lines)} 行 > {MAX_FILE_LINES}")

        for name, start, end, size in find_functions(lines):
            total_fns += 1
            if size > MAX_FN_LINES:
                violations.append(f"{rel}:{start}: fn {name} 有 {size} 行 > {MAX_FN_LINES}")

        # 禁用词只在非测试区检查
        body = strip_tests(text, path)
        allow = rel in ALLOW_FILES
        for lineno, line in enumerate(body.splitlines(), 1):
            if line.lstrip().startswith("//"):
                continue
            if not allow and FORBIDDEN_ANY.search(line):
                for pat, label in FORBIDDEN:
                    if pat.search(line):
                        violations.append(f"{rel}:{lineno}: 用了 {label}（非测试代码不许）")

        # 临时开关必须有到期标记
        for lineno, line in enumerate(lines, 1):
            if TODO_WORD.search(line) and not TODO_MARK.search(line):
                violations.append(f"{rel}:{lineno}: TODO/FIXME 缺标记（要写 (存疑#N) 或 (P<x>)）")

    print(f"扫描 {total_files} 个 .rs / {total_lines} 行 / {total_fns} 个函数")
    if verbose:
        print(f"  阈值：单文件 {MAX_FILE_LINES} 行，单函数 {MAX_FN_LINES} 行")

    if violations:
        print(f"\n发现 {len(violations)} 处违规：")
        for v in violations:
            print("  - " + v)
        print("\n基线只许降不许升（CODESTYLE 硬指标）。")
        return 1

    print("通过：无超长、无吞错、无无标记 TODO")
    return 0


if __name__ == "__main__":
    sys.exit(main())
