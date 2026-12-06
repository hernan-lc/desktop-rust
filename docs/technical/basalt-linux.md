# Experimental Basalt Linux shell

`native/basalt-linux` is an experimental native Linux prototype. It uses
React Native through Basalt's GTK4 host, so its widgets are native rather than
a WebView. The production Tao/Wry WebView shell remains the supported desktop
application; Basalt is not yet a replacement.

## Why it is separate

The production renderer is a React 16 DOM/CSS application. Basalt requires
React Native 0.86-0.88 and React 19. The prototype is therefore an isolated
pnpm workspace package with its own React version. Shared application logic
must be introduced deliberately rather than by importing the DOM renderer.

## Linux prerequisites

```sh
sudo apt install build-essential clang cmake ninja-build pkg-config \
  libgtk-4-dev libpango1.0-dev libglib2.0-dev \
  libgoogle-glog-dev libboost-dev libboost-regex-dev libfmt-dev \
  libdouble-conversion-dev libgflags-dev libssl-dev libcurl4-openssl-dev
```

Check the environment with:

```sh
pnpm native:linux:doctor
```

Basalt currently needs GTK APIs newer than Ubuntu 22.04 provides; use a Linux
environment with GTK 4.14 or newer. `script/basalt-linux-docker.sh` builds an
Ubuntu 24.04 container image when needed and compiles the prototype there while
reusing the checkout and pnpm store through a bind mount. The script uses host
networking and IPC so the prototype can reach a local `desktop-rs serve`
backend and render through the host X server.

The first build compiles Hermes and React Native C++ code and can take tens of
minutes. Build artifacts stay under `native/basalt-linux/.basalt` and are not
committed. Those artifacts are ABI-specific; delete that directory before
rebuilding when switching between the host toolchain and the Ubuntu 24.04
container.

## Build and run

On a host with GTK 4.14 or newer, install dependencies and use Basalt's
build-and-run command:

```sh
pnpm install --ignore-scripts
pnpm native:linux:build
```

`react-native run-linux --build` compiles the host and then starts the
prototype in development mode. After that first build, `pnpm native:linux`
starts the existing host without compiling it again.

On hosts with an older GTK such as Ubuntu 22.04, use the Ubuntu 24.04
container instead:

```sh
pnpm native:linux:docker-build
```

Despite the script name, this command also starts the prototype inside the
container after compiling it. Do not start the resulting container-built
`basalt_gtk` binary directly on an Ubuntu 22.04 host: it is linked against the
newer Ubuntu 24.04 GTK libraries. Start Metro separately when iterating with
`pnpm native:linux:metro`.

## Backend smoke test

In another terminal, start the existing Rust bridge:

```sh
pnpm vite:build
cargo build -p desktop-cli --features embedded-ui --locked
./rust/target/debug/desktop-rs serve --empty
```

Paste the authenticated URL printed by `desktop-rs` into the prototype and
choose **Test backend connection**. A successful smoke displays the global Git
configuration path returned through the bridge's typed WebSocket protocol. The
bridge requires the session token and accepts native clients without a
WebSocket `Origin` header; incorrect browser origins remain forbidden.

## Current limits

- Linux only; macOS and Windows remain on the Tao/Wry shell.
- The screen is a backend connectivity smoke, not a production GitHub Desktop
  UI.
- DOM, CSS/SCSS, xterm, browser APIs, and React 16 components cannot be reused
  directly.
- Basalt is `0.2.x`; APIs and platform coverage can change between releases.
- Fast Refresh, accessibility, text input, keyboard shortcuts, packaging,
  window lifecycle, and long-running bridge reconnection require further
  validation before expanding the prototype.
