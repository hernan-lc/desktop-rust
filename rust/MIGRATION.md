# Rust architecture and validation

The migration away from Electron, Webpack, esbuild, nested npm lockfiles, and
renderer-owned Node/Git execution is complete for the active development and
test toolchain. Use `pnpm migration:status` for live metrics; do not copy
changing numbers into docs or pull requests.

## Architecture

- `app/` — React renderer built by Vite into `out/vite-dist`.
- `rust/crates/desktop-app` — Tao/Wry desktop shell.
- `rust/crates/core` — repository, Git, GitHub, credential, and update domain logic.
- `rust/crates/bridge` — authenticated loopback WebSocket/HTTP access.
- `rust/crates/cli` — `desktop-rs` and test backend.

Linux, Windows, and macOS CI launch the native webview smoke test. The smoke
creates a real window, mounts React, and round-trips shell and backend RPC.
Production signing, notarization, installers, updates, and OAuth verification
are release work, not evidence that the migration is incomplete.

## Toolchain

- pnpm with `pnpm-lock.yaml`; install using `--frozen-lockfile --ignore-scripts`.
- TypeScript 7 through `pnpm check:types` and `pnpm compile:script`.
- oxlint and Biome through `pnpm lint` / `pnpm format:check`.
- Vitest as the only TypeScript test runner.
- Cargo fmt, clippy, and tests for Rust crates.

## Removal rule

Do not remove legacy behavior merely because replacement source exists. A
removal needs runtime evidence that the replacement preserves the workflow,
including failure, cancellation, recovery, progress, and security behavior
where applicable.

## Routine validation gate

```sh
pnpm install --frozen-lockfile --ignore-scripts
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

For shell changes also run:

```sh
cargo clippy -p desktop-app --all-targets --locked -- -D warnings
cargo test -p desktop-app --locked
```

For release validation use `pnpm build:prod` and `pnpm package`, then relocate
and run the package outside the checkout.
