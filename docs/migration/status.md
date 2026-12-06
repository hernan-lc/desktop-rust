# Platform and release status

Use `pnpm migration:status` and `pnpm architecture:check` for live metrics.
Do not copy changing numbers here.

## Current state

| Area | Status | Remaining caveat |
| --- | --- | --- |
| Renderer build | Vite builds the React renderer. | Bundle size and compatibility shims continue to be pruned. |
| Desktop shell | Tao/Wry is active on Linux, Windows, and macOS. | Native smoke coverage verifies startup, React mount, and RPC; deeper manual GUI QA is still needed before release. |
| Headless bridge | Authenticated loopback WebSocket bridge serves typed operations. | Reconnect, load, and security hardening continue. |
| Git operations | Renderer-owned Git command execution is removed. | Edge cases remain covered by runtime evidence rather than compatibility fallbacks. |
| Assisted commit | Typed host operations perform object, index, commit, recovery, and push work. | Publication/upstream edge cases need continued evidence. |
| Copilot | Rust owns runtime discovery, probing, metadata, and session execution. | Packaged runtime layout and long-running recovery need release evidence. |
| GitHub/API | Typed operations cover migrated workflows. | Enterprise, pagination, cancellation, PR, issue, and check coverage continues. |
| Credentials | Rust credential broker serves scoped Git operations. | Account/keychain edge cases remain platform release work. |
| Packaging | Rust/Vite development package exists. | Signing, notarization, installers, update channel, and production OAuth verification are incomplete. |
| Tests | Vitest uses the Rust backend; Rust and GUI smoke tests run in CI. | Full manual cross-platform QA is still pending. |

## Important contracts

- Remote discovery may preserve configured URLs exactly; typed transport must
  independently reject unsafe or credential-bearing destinations.
- Missing alternate object directories are strict during push but non-fatal for
  status and run protection.
- Development packages are not production installers and must not replace a
  stable GitHub Desktop installation.
