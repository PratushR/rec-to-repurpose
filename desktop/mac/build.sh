#!/bin/bash
# Builds what the Mac app needs beside its JavaScript, each for both kinds of Mac (Apple's own chips and Intel) in one file:
#   mac/bin/call-users    who is recording          mac/bin/ffmpeg    from the ffmpeg-static package
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin tmp
for arch in arm64 x86_64; do swiftc -O -target "$arch-apple-macos14.2" call-users.swift -o "tmp/call-users-$arch"; done
lipo -create tmp/call-users-arm64 tmp/call-users-x86_64 -output bin/call-users
# Only these exact files (SHA-256 as ffmpeg-static 5.3.0 served them on 2026-12-16): anything else stops the build.
cd ..
for a in arm64:a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584 x64:ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894; do
  arch=${a%%:*}
  rm -f node_modules/ffmpeg-static/ffmpeg
  npm_config_platform=darwin npm_config_arch=$arch node node_modules/ffmpeg-static/install.js
  echo "${a##*:}  node_modules/ffmpeg-static/ffmpeg" | shasum -a 256 -c -
  mv node_modules/ffmpeg-static/ffmpeg "mac/tmp/ffmpeg-$arch"
done
lipo -create mac/tmp/ffmpeg-arm64 mac/tmp/ffmpeg-x64 -output mac/bin/ffmpeg
chmod +x mac/bin/*
for f in ffmpeg call-users; do lipo mac/bin/$f -verify_arch arm64 x86_64; done
rm -rf mac/tmp
