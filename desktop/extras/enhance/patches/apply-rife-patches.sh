#!/usr/bin/env bash
# 给 rife-ncnn-vulkan 源码打 MangaNest 需要的两处补丁（幂等）
#
# 为什么需要：
#   1. rife.cpp 在 Windows 用 swprintf(L"%s/%s.param") 拼路径 —— MSVC 的 %s 是宽字符，
#      MinGW 的 %s 是窄字符。用 MinGW 编出来路径全是乱码，模型静默加载失败，
#      输出是纯噪声。必须改成 %ls。
#   2. warp.cpp 用了 opt.use_shader_pack8，新版 ncnn 已经删掉这个字段，编不过。
#      我们不用 pack8 路径，直接关掉。
#   3. 打开 fp16 算术：Arc 上实测 96ms → 80ms（1440p），画质无可见差异。
#
# 用法：bash desktop/extras/enhance/patches/apply-rife-patches.sh [rife源码目录]
set -euo pipefail

BUILD_ROOT="${MANGANEST_BUILD_DIR:-$HOME/manganest-build}"
SRC="${1:-$BUILD_ROOT/rife-ncnn-vulkan/src}"

if [ ! -f "$SRC/rife.cpp" ]; then
  echo "找不到 rife.cpp：$SRC" >&2
  exit 1
fi

python - "$SRC" <<'PY'
import io, os, sys

src = sys.argv[1]

def patch(name, pairs):
    p = os.path.join(src, name)
    s = io.open(p, encoding="utf-8").read()
    orig = s
    for a, b in pairs:
        if b in s:
            continue
        if a not in s:
            print("  %s：锚点已变，跳过（可能上游已修）" % name)
            continue
        s = s.replace(a, b)
    if s != orig:
        io.open(p, "w", encoding="utf-8").write(s)
        print("  %s：已打补丁" % name)
    else:
        print("  %s：无需改动" % name)

patch("rife.cpp", [
    ('swprintf(parampath, 256, L"%s/%s.param", modeldir.c_str(), name);',
     'swprintf(parampath, 256, L"%ls/%ls.param", modeldir.c_str(), name);'),
    ('swprintf(modelpath, 256, L"%s/%s.bin", modeldir.c_str(), name);',
     'swprintf(modelpath, 256, L"%ls/%ls.bin", modeldir.c_str(), name);'),
    ('    opt.use_fp16_arithmetic = false;',
     '    opt.use_fp16_arithmetic = true;   // MangaNest: Arc 上开 fp16 算术'),
])

patch("warp.cpp", [
    ('    // pack8\n    if (opt.use_shader_pack8)',
     '    // pack8（新版 ncnn 删了 use_shader_pack8，MangaNest 关掉这条分支）\n    if (false)'),
])
PY

echo "完成：$SRC"
