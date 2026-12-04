# Rust migration overview

Linux is the validated target for the migration. Electron, Webpack, esbuild,
the root npm lockfile, and the old ESLint/Prettier toolchain are out of the
active build. Use [`../docs/migration/status.md`](../docs/migration/status.md)
for current capability notes and [`../docs/migration/removals.md`](../docs/migration/removals.md)
for the remaining compatibility gates. Run `pnpm migration:status` for live
metrics rather than copying numbers into documents or pull requests.

## Architecture

- `app/` contains the React renderer, built by Vite into `out/vite-dist`.
- `rust/crates/desktop-app` is the active Tao/Wry desktop shell.
- `rust/crates/core` owns headless repository, Git, GitHub, credential, and
  update domain logic.
- `rust/crates/bridge` exposes authenticated loopback WebSocket/HTTP access.
- `rust/crates/cli` provides `desktop-rs` and the test backend.
- `rust/crates/native` is a legacy host retained only where compatibility or
  platform evidence still requires it.

The Rust packaging path produces a relocatable development package. It is not
yet a signed production installer and does not own a production update channel.

## Verification toolchain

- pnpm with `pnpm-lock.yaml`; install using `--frozen-lockfile --ignore-scripts`.
- TypeScript 7 through `pnpm check:types` and `pnpm compile:script`.
- oxlint through `pnpm lint`; Biome formatting through `pnpm format:check`.
- Vitest as the only TypeScript test runner.
- Cargo fmt, clippy, and tests for Rust crates.

## Removal rule

Do not remove legacy behavior merely because replacement source exists. A
removal needs runtime evidence that the replacement preserves the workflow,
including failure, cancellation, recovery, progress, and security behavior
where applicable.

## Routine Linux validation gate

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm lint
pnpm check:types
pnpm compile:script
pnpm migration:check
pnpm format:check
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
and run the package outside the checkout. Linux/Xvfb is the current GUI
evidence target; macOS and Windows are outside this branch's validation scope.
