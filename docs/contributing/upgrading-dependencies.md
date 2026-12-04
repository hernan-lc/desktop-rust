# Upgrading dependencies

Use pnpm for JavaScript dependencies and Cargo for Rust dependencies. Commit
`package.json`, `app/package.json`, `pnpm-lock.yaml`, `Cargo.toml`, and
`Cargo.lock` changes together when they are affected.

## General rules

- Upgrade one dependency or one small related group per pull request.
- Prefer versions published long enough to have basic ecosystem feedback.
- Do not reintroduce nested npm lockfiles or dependency install scripts.
- Keep `@types/*` packages aligned with the runtime package they describe.
- Do not reintroduce the TypeScript 6 compiler API; TypeScript 7 is the
  canonical checker and `@oxc-node/core/register` runs TypeScript scripts.

## Impact

Treat React, React DOM, CodeMirror, TypeScript, Vite, and the Rust workspace
dependencies as core dependencies. Tooling dependencies are lower risk because
CI exercises them directly, but they still require the validation gate when
they affect compilation or test execution.

## Validation

For JavaScript or TypeScript dependency upgrades run:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check:types
pnpm compile:script
pnpm exec tsc -p app/src/highlighter --noEmit
pnpm vite:build
pnpm test
pnpm test:script
pnpm test:oxlint
pnpm lint
```

For Rust dependency upgrades run:

```sh
cargo fmt --all -- --check
cargo clippy --workspace --exclude desktop-app --all-targets --locked -- -D warnings
cargo test --workspace --exclude desktop-app --locked
```

If shell code is affected, also run the `desktop-app` clippy and test commands
from [`../../rust/MIGRATION.md`](../../rust/MIGRATION.md). Branch-rules oracle
changes additionally require the checks in `rust/tests/branch-rules-oracle`.
