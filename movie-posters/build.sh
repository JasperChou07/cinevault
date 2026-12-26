#!/bin/sh
set -eu

# 零依赖项目：无需 npm 安装，直接组装运行时产物
mkdir -p dist
cp server.js run.sh package.json config.json dist/
cp -R public dist/public
chmod 755 dist/run.sh
