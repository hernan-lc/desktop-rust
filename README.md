# GitHub Desktop Rust

This fork runs GitHub Desktop with a Rust/Tao/Wry host. The React UI in
`app/` is built by Vite; Git, filesystem, process, credential, HTTP, and update
services live in the Rust workspace. `rust/crates/bridge` provides the
authenticated loopback bridge and `rust/crates/cli` the headless `desktop-rs`
entry point.

Electron, Webpack, esbuild, nested npm lockfiles, and the legacy Node test
compatibility layer are removed from the active toolchain. Linux, Windows, and
macOS have native webview smoke coverage in CI. Signing, notarization,
production installers, update-channel ownership, and production OAuth
verification remain release work.

## Build and run

Requirements: Node.js from `.nvmrc`, pnpm 11.17.0, Rust stable, Python 3, and
the platform dependencies in `docs/contributing/setup.md`.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build:dev
pnpm start
```

`pnpm start` builds the Rust shell and watches the renderer. Reload the webview
with `Ctrl`/`Cmd`+`Alt`+`R` after a renderer rebuild.

Useful commands:

```sh
pnpm vite:build       # renderer bundle -> out/vite-dist
pnpm test             # TypeScript tests using the Rust backend
pnpm lint             # oxlint + formatting check
pnpm check:types      # TypeScript typecheck
cargo test --workspace --exclude desktop-app --locked
```

## Packaging

`pnpm build:prod` creates optimized binaries. `pnpm package` stages a
relocatable development package under `dist/`; `pnpm start:prod` starts it.
These are development packages, not signed production installers.
`pnpm install:linux` installs a per-user Linux package without root.

## Headless bridge

```sh
pnpm vite:build
cargo build -p desktop-cli --features embedded-ui --locked
./rust/target/debug/desktop-rs serve --empty
```

The printed URL contains a session secret; treat it as a credential.

## Documentation

- [Documentation index](docs/README.md)
- [Rust architecture and validation](rust/MIGRATION.md)
- [Rust development commands](rust/README.md)
- [Current platform and release status](docs/migration/status.md)
- [Contributor setup](docs/contributing/setup.md)

## Contributing and license

See [CONTRIBUTING.md](.github/CONTRIBUTING.md). This repository is a fork of
[GitHub Desktop](https://github.com/desktop/desktop), is not an official
GitHub release, and remains available under the [MIT license](LICENSE). The
license grant does not cover GitHub trademarks or logos.
