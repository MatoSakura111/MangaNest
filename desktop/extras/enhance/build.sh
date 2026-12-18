#!/usr/bin/env bash
# 一键构建插帧引擎（mh_rife_ncnn.dll + mh_rife_bench.exe）
#
# 前置（一次性，目录由 MANGANEST_BUILD_DIR 指定，默认 ~/manganest-build）：
#   git clone --depth 1 https://github.com/Tencent/ncnn.git          "$BUILD_ROOT/ncnn"
#   git clone --depth 1 https://github.com/nihui/rife-ncnn-vulkan.git "$BUILD_ROOT/rife-ncnn-vulkan"
#   bash desktop/extras/enhance/patches/apply-rife-patches.sh
#   （模型：rife-ncnn-vulkan 的 Release 包解压后取 models/rife-v4.6 等）
#
# 依赖（MSYS2 MINGW64）：
#   pacman -S mingw-w64-x86_64-cmake mingw-w64-x86_64-ninja \
#             mingw-w64-x86_64-glslang mingw-w64-x86_64-vulkan-headers \
#             mingw-w64-x86_64-vulkan-loader
#
# 用法：
#   MSYSTEM=MINGW64 bash desktop/extras/enhance/build.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD_ROOT="${MANGANEST_BUILD_DIR:-$HOME/manganest-build}"
NCNN_SRC="${NCNN_SRC:-$BUILD_ROOT/ncnn}"
NCNN_BUILD="${NCNN_BUILD:-$BUILD_ROOT/ncnn-build}"
RIFE_SRC="${RIFE_SRC:-$BUILD_ROOT/rife-ncnn-vulkan/src}"
OUT="${OUT:-$BUILD_ROOT/enhance-build}"

echo "== 1/2 配置 + 编译 ncnn（Vulkan，静态库）=="
if [ ! -f "$NCNN_BUILD/src/libncnn.a" ]; then
  cmake -S "$NCNN_SRC" -B "$NCNN_BUILD" -G Ninja \
    -DCMAKE_BUILD_TYPE=Release \
    -DNCNN_VULKAN=ON -DNCNN_SYSTEM_GLSLANG=ON \
    -DNCNN_BUILD_TOOLS=OFF -DNCNN_BUILD_EXAMPLES=OFF \
    -DNCNN_BUILD_BENCHMARK=OFF -DNCNN_BUILD_TESTS=OFF \
    -DNCNN_OPENMP=OFF -DNCNN_SHARED_LIB=OFF
  cmake --build "$NCNN_BUILD" -j 8
else
  echo "  已有 $NCNN_BUILD/src/libncnn.a，跳过"
fi

echo "== 2/2 编译引擎 + 基准 =="
cmake -S "$ROOT/extras/enhance" -B "$OUT" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DRIFE_SRC="$RIFE_SRC" \
  -DNCNN_DIR="$NCNN_SRC" -DNCNN_BUILD_DIR="$NCNN_BUILD" \
  -DMANGANEST_BUILD_DIR="$BUILD_ROOT"
cmake --build "$OUT" -j 8

echo
echo "产物："
ls -la "$OUT/mh_rife_ncnn.dll" "$OUT/mh_rife_bench.exe"
echo
echo "运行时要一起带的 DLL（引擎同目录）："
echo "  glslang.dll SPIRV.dll libSPIRV-Tools.dll libSPIRV-Tools-opt.dll"
echo "  libstdc++-6.dll libgcc_s_seh-1.dll libwinpthread-1.dll"
echo "  vulkan-1.dll（可从 vendor/libmpv 拿）"
