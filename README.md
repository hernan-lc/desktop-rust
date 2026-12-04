# GitHub Desktop Rust migration

This fork runs GitHub Desktop with a Rust host. The React UI in `app/` is
built by Vite and hosted by the Tao/Wry shell in `rust/crates/desktop-app`.
Git, filesystem, process, credential, HTTP, and update services live in the
Rust workspace; `rust/crates/bridge` exposes the authenticated loopback bridge
and `rust/crates/cli` provides the headless `desktop-rs` entry point.

Electron, Webpack, and esbuild are removed from the active build and test
toolchain. Linux is the validated platform for this migration branch. macOS
and Windows validation, signing, notarization, update-channel ownership, and
production OAuth verification remain release work rather than migration
prerequisites.

## Build and run on Linux

```sh
git submodule update --init --recursive
pnpm install --frozen-lockfile --ignore-scripts
pnpm build:dev
pnpm start
```

`pnpm start` rebuilds the renderer, starts the Rust shell, and watches the
Vite renderer, highlighter, and IPC bootstrap. Use View > Reload
(`Ctrl`/`Cmd` + `Alt` + `R`) after a successful rebuild. Stop the shell with
Ctrl-C or by closing the window.

Useful direct commands:

```sh
pnpm vite:build                   # renderer bundle -> out/vite-dist
cargo build -p desktop-app --locked
./rust/target/debug/github-desktop-rs
```

Node, pnpm, and Cargo must match the same host OS and architecture. `pnpm` is
pinned by `packageManager` in `package.json`. Dependency lifecycle scripts are
not needed; keep using `--ignore-scripts`.

## Packaging and installation

`pnpm build:prod` creates optimized binaries and `pnpm package` stages a
relocatable development package under `dist/`. `pnpm start:prod` starts that
staged package. Set `DESKTOP_RUST_DIST_DIR` to an absolute directory to stage
and launch elsewhere. These packages are migration artifacts, not signed
production installers.

`pnpm install:linux` installs a per-user Linux package and menu entry without
root. Git, GTK 3, WebKitGTK 4.1, and xdg-utils are required; Git LFS is
optional. Close the app before reinstalling. The installer does not change URL
handler defaults.

On Linux the shell can register the OAuth callback scheme selected by the
bundled credentials. Existing handlers are left unchanged. To select this
installation for production credentials, run
`xdg-mime default github-desktop-rs-production.desktop x-scheme-handler/x-github-desktop-auth`.
For development credentials, select `github-desktop-rs-dev-v2.desktop` for
`x-scheme-handler/x-github-desktop-dev-auth`. Custom builds must supply both
`DESKTOP_OAUTH_CLIENT_ID` and `DESKTOP_OAUTH_CLIENT_SECRET`, or neither.

## Headless bridge

To serve the same renderer over the authenticated loopback WebSocket bridge:

```sh
pnpm vite:build
cargo build -p desktop-cli --features embedded-ui --locked
./rust/target/debug/desktop-rs serve --empty
```

The printed URL contains a session secret and must be treated as a credential.

## Verification

All TypeScript unit tests run through Vitest: `pnpm test -- <path>`.
TypeScript 7 provides `tsc`, oxlint provides linting and project security
rules, Biome formats the repository, and Cargo verifies the Rust workspace.
The routine Linux gate is documented in [rust/MIGRATION.md](rust/MIGRATION.md).

## Documentation

- [Rust development and commands](rust/README.md)
- [Migration architecture and validation](rust/MIGRATION.md)
- [Current migration status](docs/migration/status.md)
- [Removal gates](docs/migration/removals.md)
- [Contributor setup](docs/contributing/setup.md)

## Contributing and license

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) and the
[documentation index](docs/README.md). This repository is a fork of
[GitHub Desktop](https://github.com/desktop/desktop), is not an official
GitHub release, and remains available under the [MIT license](LICENSE). The
license grant does not cover GitHub trademarks or logos.
