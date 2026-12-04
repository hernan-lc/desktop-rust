# Migration removals

This file tracks what is out of the active flow, which compatibility pieces
remain temporarily, and what evidence is required before deleting them.

## Removal rule

A removal is complete only when the replacement path is exercised at runtime.
Source counts, renamed files, or the existence of a typed Rust operation are
not enough. Where relevant, evidence must cover failure, cancellation,
recovery, progress, security, and byte-exact behavior.

## Out of the active flow

- Electron main-process source, launchers, packagers, installers, type
  declarations, crash shell, and Electron-only test harnesses.
- Webpack and esbuild renderer builds and their exclusive dependencies.
- The root npm lockfile, `app/package-lock.json`, ESLint/Prettier tooling,
  and explicit Vitest suite routing.
- Python smoke/integration paths replaced by Rust or Vitest coverage.
- Renderer-driven Git command execution measured by `pnpm migration:status`.
- `dugite`, `desktop-trampoline`, `keytar`, `registry-js`, `fs-admin`, and
  the renderer Node-API shim stack.
- The `node:test` compatibility layer and node-style mock compatibility
  helper; unit suites use Vitest directly.
- `desktop-shell-core-legacy`; its remaining behavior was absorbed into
  `rust/crates/desktop-app` or removed with its unused consumers.
- Legacy hook interception machinery. Commit and push hooks are host-owned in
  Rust with progress and decision callbacks streamed through typed operations.

## Temporary compatibility pieces

| Piece | Current state | Final removal condition |
| --- | --- | --- |
| `printenvz` | Vendored helper remains for hook shell-environment capture. | Hook environment capture is Rust-owned or removed. |

## Structural removal candidates

| Candidate | Required before deletion |
| --- | --- |
| `rust/crates/native` as an independent host | The definitive shell is validated on supported platforms and required executable compatibility is represented explicitly. |
| Residual release scripts | Versioning, packaging, signing, updates, and license inventory are validated without them. |

## Preserved intentionally

React/Primer components, current styles and assets, syntax highlighting,
`gemoji`, `gitignore`, license templates, provenance notices, useful oracle
fixtures, and current tests are not legacy merely because they are old. Do not
remove them without a product or migration reason.

## Live evidence

Use `pnpm migration:status` for the numeric baseline. Detailed historical
evidence lives in commit history and focused tests rather than in a second
ledger here.
