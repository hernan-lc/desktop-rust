# Experimental gpuijs Linux evaluation

This directory contains a throwaway harness for evaluating whether the existing web renderer can run under [gpuijs](https://github.com/Gpuijs/gpuijs) without a WebView. It is not production packaging and does not change the Tao/Wry shell.

## Status

The compiled production renderer boots and renders under gpuijs on Linux/X11. The welcome flow is visible, images and theme classes render, pointer clicks work, text input works including Ctrl+A replacement, and the real Rust backend is reached through the authenticated browser-serve WebSocket. Submitting Configure Git reaches the repository onboarding screen shown in `lets-get-started.png`. This is a promising compatibility result, not a completed migration.

Important limitations found so far:

- gpuijs Linux support is local experimental work; upstream is still macOS-first.
- IndexedDB is shimmed with `fake-indexeddb`, so browser storage is memory-backed in this harness.
- WebGL tests in gpuijs are macOS-only; xterm/WebGL-heavy views remain high risk.
- Linux text input needed extra Ctrl+A/C/V/X bindings; Ctrl+A is now covered, but validation and copy/paste behavior still need deeper testing.
- `accent-color` is ignored by gpuijs CSS.
- Native shell APIs (menus, shell integration, window controls, auto-updater, deep links) are not wired to desktop-rust.
- React 16 is running through ReactDOM's DOM API rather than gpuijs's supported React 19 host path. This experiment works surprisingly far, but it is not a supported gpuijs configuration. gpuijs needed a real bubbling DOM submit event for ReactDOM form handlers. A remaining hard blocker is controlled-input state: typing reaches document `input` listeners, but ReactDOM does not reliably turn those events into controlled state updates; the Add Existing Repository dialog visibly accepts text and then resets it when submitted.
- Advanced GPUI shader features (multi-stop gradients, group compositing, backdrop blur, filters) are incomplete on Linux.

## Run it

Build desktop-rust normally so `out/vite-dist` exists, and build the Rust CLI. Clone gpuijs beside this repository and apply the included patch:

```sh
git clone https://github.com/Gpuijs/gpuijs ../gpuijs
cd ../gpuijs
git apply ../desktop-rust/native/gpuijs-linux/gpuijs-linux-support.patch
bun install
cargo build
cd ../desktop-rust
```

Start the backend bridge:

```sh
nohup ./rust/target/debug/desktop-rs serve --empty --port 9418 >/tmp/desktop-rs-serve.log 2>&1 &
token=$(sed -n 's/.*token=//p' /tmp/desktop-rs-serve.log | head -1)
```

Run the native harness on X11 with a Vulkan driver (lavapipe works for smoke testing):

```sh
DISPLAY=${DISPLAY:-:0} \
XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/tmp/xdg-runtime} \
VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.x86_64.json \
GPUIJS_BUN=$(command -v bun) \
GPUIJS_DESKTOP_TOKEN="$token" \
../gpuijs/target/debug/gpuijs native/gpuijs-linux/harness.js
```

The harness intentionally keeps running after uncaught renderer exceptions so missing APIs are visible in logs instead of ending the experiment at the first failure.
