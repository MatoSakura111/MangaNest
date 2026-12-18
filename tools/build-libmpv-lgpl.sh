#!/usr/bin/env bash
# 极简 LGPL libmpv（进程内播放，替代 mpv.exe + 命名管道）
#
# 目标：libmpv-2.dll，动态链接我们自编的 LGPL ffmpeg，保留：
#   · gpu-next + shaderc/spirv-cross —— Anime4K GLSL（超分）
#   · --interpolation / --video-sync=display-resample —— 插帧
#   · VapourSynth 桥（-Dvapoursynth=enabled）—— MVT/RIFE 倍帧
#
# 用法（MSYS2 MINGW64，在仓库根目录执行）：
#   bash tools/build-libmpv-lgpl.sh
#   可用环境变量 SRC / BUILD / PREFIX / FFMPEG_PREFIX / VS_INC 覆盖默认路径
#   （默认落在 $MANGANEST_BUILD_DIR 或 ~/manganest-build）。

set -euo pipefail

BUILD_ROOT="${MANGANEST_BUILD_DIR:-$HOME/manganest-build}"
SRC="${SRC:-$BUILD_ROOT/src/mpv-0.42.0}"
BUILD="${BUILD:-$BUILD_ROOT/mpv-build}"
PREFIX="${PREFIX:-$BUILD_ROOT/mpv-lgpl}"
FFMPEG_PREFIX="${FFMPEG_PREFIX:-$BUILD_ROOT/ffmpeg-lgpl}"
VS_INC="${VS_INC:-$BUILD_ROOT/vs-headers/lib/pkgconfig}"

export PKG_CONFIG_PATH="$FFMPEG_PREFIX/lib/pkgconfig:$VS_INC:${PKG_CONFIG_PATH:-}"

if [ -d "$BUILD" ]; then
  rm -rf "$BUILD"
fi

meson setup "$BUILD" "$SRC" \
  --prefix="$PREFIX" \
  --buildtype=release \
  -Dlibmpv=true \
  -Dcplayer=false \
  -Dgpl=false \
  -Dbuild-date=false \
  -Dvapoursynth=enabled \
  -Dgl-win32=enabled \
  -Dd3d11=enabled \
  -Dwasapi=enabled \
  -Dshaderc=enabled \
  -Dspirv-cross=enabled \
  -Dlua=disabled \
  -Djavascript=disabled \
  -Dlibarchive=disabled \
  -Dlibbluray=disabled \
  -Ddvdnav=disabled \
  -Dcdda=disabled \
  -Duchardet=disabled \
  -Drubberband=disabled \
  -Dzimg=disabled \
  -Dcplugins=disabled \
  -Dmanpage-build=disabled

meson compile -C "$BUILD" -j 6
meson install -C "$BUILD"

echo "== done =="
ls -la "$PREFIX/bin" 2>/dev/null || true
find "$PREFIX" -name "libmpv*" -printf "%10s  %p\n"
