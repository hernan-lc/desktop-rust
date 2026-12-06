# Rust host development

This directory contains the Rust host, domain logic, CLI, and transports. The
React renderer in `app/` remains the user interface; Vite builds it and
`rust/crates/desktop-app` hosts it with Tao/Wry.

## Layout

- `crates/core` — headless repository, Git, GitHub, credential, and update domain logic.
- `crates/bridge` — authenticated loopback WebSocket/HTTP bridge.
- `crates/cli` — `desktop-rs` command-line entry point and test server.
- `crates/desktop-app` — active Tao/Wry desktop shell.
- `tests` — Rust and TypeScript integration helpers.

## Routine commands

From the repository root:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm vite:build
pnpm check:types
pnpm lint
pnpm migration:check
pnpm test
cargo fmt --all -- --check
cargo clippy --workspace --exclude desktop-app --all-targets --locked -- -D warnings
cargo test --workspace --exclude desktop-app --locked
cargo clippy -p desktop-app --all-targets --locked -- -D warnings
cargo test -p desktop-app --locked
```

GUI shell tests need platform webview dependencies. Linux uses Xvfb in CI;
Windows and macOS smoke jobs launch real WebView2/WKWebView instances.

## Development shell

```sh
pnpm build:dev
pnpm start
```

`pnpm package` creates a relocatable development package. It is not a signed
production installer.

## Headless CLI

```sh
cargo build -p desktop-cli --locked
./rust/target/debug/desktop-rs --help
./rust/target/debug/desktop-rs serve --port 0
```

Treat the printed bridge URL as a credential. See [`MIGRATION.md`](MIGRATION.md)
for the validation gate and migration rules.
