# Testing

Use automated tests as the normal validation path. Do not treat upstream manual
release checklists as required for this fork.

## Routine validation

```sh
pnpm lint
pnpm check:types
pnpm compile:script
pnpm migration:check
pnpm architecture:check
pnpm vite:build
pnpm test
pnpm test:script
pnpm test:oxlint
cargo fmt --all -- --check
cargo clippy --workspace --exclude desktop-app --all-targets --locked -- -D warnings
cargo test --workspace --exclude desktop-app --locked
```

For shell changes also run `cargo clippy -p desktop-app --all-targets --locked -- -D warnings`
and `cargo test -p desktop-app --locked`.

## GUI smoke coverage

CI launches the real Tao/Wry shell on Linux, Windows, and macOS. The smoke
creates a native window and WebKitGTK/WebView2/WKWebView instance, waits for
React to mount, completes shell and backend RPC, and exits through the normal
shutdown path.

Before release, supplement this with manual exploratory testing on real
machines, especially sign-in, repository operations, external editors, shell
integration, updates, and installer/uninstaller behavior.
