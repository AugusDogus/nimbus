#!/bin/sh
# Run in a fresh directory containing the three pinned archives from the Dockerfile.
set -eu
mkdir x264
tar -xJf x264.tar.xz -C x264 --strip-components=1
(
    cd x264
    ./configure --disable-cli --enable-static --disable-opencl --bit-depth=8 --prefix="$PWD/install"
    make -j"$(nproc)" install
)
mkdir dav1d
tar -xJf dav1d.tar.xz -C dav1d --strip-components=1
meson setup dav1d/build dav1d --buildtype=release --default-library=static --prefix="$PWD"/dav1d/install --libdir=lib \
        -Denable_tools=false -Denable_tests=false -Denable_examples=false -Dbitdepths=8,16
ninja -C dav1d/build install
tar -xJf ffmpeg.tar.xz --strip-components=1
PKG_CONFIG_PATH="$PWD"/dav1d/install/lib/pkgconfig:"$PWD"/x264/install/lib/pkgconfig ./configure --pkg-config-flags=--static \
        --disable-autodetect --disable-everything --disable-network --disable-doc --disable-debug \
        --disable-ffplay --disable-ffprobe --enable-ffmpeg --enable-swscale --enable-static --disable-shared \
        --enable-protocol=file,pipe \
        --enable-demuxer=mov,matroska,ogg,mp3,flac,wav,aac,avi,asf,flv,bink \
        --enable-libdav1d --enable-gpl --enable-libx264 --enable-swresample \
        --enable-decoder=h264,hevc,vp8,vp9,mpeg4,mjpeg,prores,theora,libdav1d,mpeg1video,mpeg2video,msmpeg4v1,msmpeg4v2,msmpeg4v3,wmv1,wmv2,wmv3,vc1,flv,h263,vp6,vp6a,vp6f,bink,cinepak,msvideo1,aac,mp3,mp3float,ac3,eac3,opus,vorbis,flac,pcm_s16le,pcm_s24le,wmav1,wmav2,binkaudio_dct,binkaudio_rdft \
        --enable-parser=h264,hevc,vp8,vp9,mpeg4video,av1,mpegaudio,flac,aac,mpegvideo,vc1,h263,ac3,opus \
        --enable-filter=scale,format,transpose,hflip,vflip,pad,setsar,fps,aresample,aformat,anull,null \
        --enable-muxer=rawvideo,mp4 --enable-encoder=rawvideo,libx264,aac --enable-bsf=aac_adtstoasc \
        --extra-ldflags=-static
make -j"$(nproc)" ffmpeg
strip ffmpeg
./ffmpeg -v error -encoders | grep -w libx264
./ffmpeg -v error -encoders | grep -w aac
