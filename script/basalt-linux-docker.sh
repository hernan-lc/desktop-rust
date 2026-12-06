#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required for the Ubuntu 24.04 Basalt build environment" >&2
  exit 1
fi

if ! docker image inspect desktop-rust-basalt-linux >/dev/null 2>&1; then
  docker build \
    -t desktop-rust-basalt-linux \
    -f native/basalt-linux/Dockerfile \
    native/basalt-linux
fi

repo="$PWD"
xauthority="${XAUTHORITY:-$HOME/.Xauthority}"
if [[ ! -r "$xauthority" ]]; then
  echo "Xauthority file is not readable: $xauthority" >&2
  exit 1
fi

exec docker run --rm \
  --network host \
  --ipc host \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e DISPLAY="${DISPLAY:-:0}" \
  -e XAUTHORITY=/tmp/.Xauthority \
  -v "$repo:$repo" \
  -v /tmp/.X11-unix:/tmp/.X11-unix \
  -v "$xauthority:/tmp/.Xauthority:ro" \
  -w "$repo" \
  desktop-rust-basalt-linux \
  bash -lc 'cd native/basalt-linux && ./node_modules/.bin/react-native run-linux --build'
