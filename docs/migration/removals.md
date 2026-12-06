# Migration removals and retained compatibility

A removal is complete only when the replacement path is exercised at runtime.
Source counts or renamed files are not evidence. Where relevant, evidence must
cover failure, cancellation, recovery, progress, security, and byte-exact
behavior.

## Removed from the active flow

- Electron main-process source, launchers, packagers, installers, type
  declarations, crash shell, and Electron-only test harnesses.
- Webpack and esbuild renderer builds and their exclusive dependencies.
- Nested npm lockfiles, ESLint/Prettier tooling, and explicit Vitest suite routing.
- Renderer-driven Git command execution and the renderer Node-API shim stack.
- `dugite`, `desktop-trampoline`, `keytar`, `registry-js`, and `fs-admin`.
- `desktop-shell-core-legacy` and the legacy independent `rust/crates/native` host.
- Legacy hook interception machinery; hooks are host-owned in Rust.
- Upstream issue/PR triage automation that depended on Desktop organization
  shared workflows and secrets.
- Git submodules for static resources. Required emoji, gitignore templates,
  and license texts are vendored in the runtime subset actually bundled.

## Retained intentionally

- `vendor/printenvz` for hook shell-environment capture.
- React/Primer components, current styles and assets, syntax highlighting,
  license templates, provenance notices, oracle fixtures, and current tests.

Do not remove retained pieces without a product or migration reason and runtime
evidence for the replacement.
