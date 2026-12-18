#!/usr/bin/env bash
# 极简 LGPL ffmpeg（只给 libmpv 用）
#
# 为什么自己编：MSYS2 的 mingw-w64-x86_64-ffmpeg 是 GPL-3.0，链进 libmpv 会把
# 整个 MangaNest 拖成 GPL。这里 --disable-gpl/--disable-nonfree，动态 DLL 发布。
#
# 必须保留的能力：
#   · libavfilter + minterpolate —— 「双倍帧」的轻量档
#   · mov/matroska/mpegts/hls  + h264/hevc/av1  —— 番剧常见容器与编码
#   · mjpeg/png/gif/webp —— 内嵌封面
#   · hdmv_pgs_subtitle/ass/subrip —— 字幕轨
#
# 用法（MSYS2 MINGW64，在仓库根目录执行）：
#   bash tools/build-ffmpeg-lgpl.sh
#   可用环境变量 SRC / PREFIX 覆盖默认路径（默认落在 $MANGANEST_BUILD_DIR 或 ~/manganest-build）。

set -euo pipefail

BUILD_ROOT="${MANGANEST_BUILD_DIR:-$HOME/manganest-build}"
SRC="${SRC:-$BUILD_ROOT/src/ffmpeg-8.1}"
PREFIX="${PREFIX:-$BUILD_ROOT/ffmpeg-lgpl}"
JOBS="${JOBS:-$(nproc)}"

cd "$SRC"

./configure \
  --prefix="$PREFIX" \
  --target-os=mingw32 --arch=x86_64 \
  --disable-gpl --disable-nonfree \
  --disable-programs --disable-doc --disable-avdevice \
  --disable-autodetect --enable-schannel --enable-zlib \
  --enable-shared --disable-static \
  --disable-everything \
  --enable-libdav1d \
  --enable-protocol=file,pipe,http,tcp,crypto,data \
  --enable-demuxer=mov,matroska,webm,mpegts,hls,flv,avi,ogg,mp3,flac,wav,aac,image2,sup \
  --enable-demuxer=srt,ass,webvtt,microdvd,subviewer,subviewer1,jacosub,sami,realtext,stl \
  --enable-decoder=h264,hevc,av1,libdav1d,vp8,vp9,mpeg2video,mpeg4,msmpeg4v3,wmv3,vc1 \
  --enable-decoder=aac,aac_latm,ac3,eac3,dca,truehd,flac,opus,vorbis,mp3,mp2,alac \
  --enable-decoder=pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_bluray,pcm_dvd \
  --enable-decoder=ass,subrip,mov_text,webvtt,hdmv_pgs_subtitle,dvd_subtitle,dvb_subtitle \
  --enable-decoder=mjpeg,png,gif,webp,bmp,tiff \
  --enable-parser=h264,hevc,av1,vp9,mpeg4video,mpegvideo,aac,aac_latm,ac3,dts,opus,flac,vorbis,mpegaudio \
  --enable-filter=minterpolate,scale,format,crop,transpose,aresample,anull,null,setpts,fps,trim,split,concat,select \
  --enable-bsf=h264_mp4toannexb,hevc_mp4toannexb,aac_adtstoasc,vp9_superframe \
  --enable-muxer=null

make -j"$JOBS"
make install

echo "== done =="
ls -la "$PREFIX/bin" | head -20
