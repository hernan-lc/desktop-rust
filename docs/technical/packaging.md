# Building and packaging

## Renderer

Vite bundles the React renderer, highlighter worker, static assets, license
metadata, emoji, gitignore templates, and license choices into `out/vite-dist`.
Vite does not type-check; run `pnpm check:types` separately.

The canonical application version is `app/package.json`. User-facing release
entries are tracked in `changelog.json`.

## Rust package

`pnpm package` (`script/package-rust.ts`) is the only packaging path. It builds
the renderer, browser-enabled CLI with embedded renderer, and Tao/Wry shell,
then stages them with runtime resources and license inventory under `dist/`.

`pnpm build:prod` creates optimized binaries and `pnpm start:prod` starts the
staged package. These packages are relocatable development artifacts. Signing,
notarization, production installers, update-channel ownership, and production
OAuth verification remain release work.
