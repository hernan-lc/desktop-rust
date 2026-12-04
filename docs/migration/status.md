# Migration status

The Electron/Webpack/esbuild migration is complete for the active Linux
development and test toolchain. Linux is the validation target for this
branch; macOS, Windows, signing, notarization, production updates, and
production OAuth evidence are release work outside this merge scope.

Use `pnpm migration:status` for live numeric metrics. Do not copy those
numbers here.

## Current state

| Area | Status | Remaining caveat |
| --- | --- | --- |
| Renderer build | Vite builds the React renderer. | Bundle size and browser compatibility shims continue to be pruned. |
| Desktop shell | Tao/Wry shell is active on Linux. | Real macOS/Windows validation is pending. |
| Headless bridge | Authenticated loopback WebSocket bridge serves typed operations. | Reconnect, load, and security hardening continue. |
| Git operations | Renderer-driven Git command sites are zero. | Hook environment and final compatibility cleanup remain gated by runtime evidence. |
| Assisted commit | Typed host operations perform Git object, index, and commit work. | Publication recovery and upstream edge cases continue to receive runtime evidence. |
| Copilot | Rust owns runtime discovery, probing, model and quota metadata, and session execution. | Packaged runtime layout and long-running recovery need more evidence. |
| GitHub/API | Typed operations cover the migrated workflows. | Broader enterprise, pagination, cancellation, PR, issue, and check coverage continues. |
| Credentials | Rust credential broker serves scoped Git operations. | Account/keychain edge cases and Windows askpass validation remain platform work. |
| Packaging | Rust/Vite development package exists. | Relocated smoke, signing, notarization, update channel, and license inventory are incomplete. |
| Tests | Vitest is the only TypeScript runner and uses the Rust backend. | Full-suite interference isolation continues. |

## Measured baseline

The enforced numeric baseline lives in `rust/migration-baseline.json`.
Renderer imports of the tracked Node/Electron compatibility surface are zero.
These measurements are guards against regressions, not proof that every product
workflow has production parity.

## Important contracts

- Remote discovery may preserve configured URLs exactly, while typed transport
  operations must independently reject unsafe or credential-bearing destinations.
- Missing alternate object directories are strict during push but non-fatal for
  status and run protection.
- Development packages are not production installers and must not replace a
  stable GitHub Desktop installation.

## Evidence expectations

A status change is credible only with current runtime evidence. Use focused
Vitest/Rust tests plus the Linux validation gate in
[`../../rust/MIGRATION.md`](../../rust/MIGRATION.md).
