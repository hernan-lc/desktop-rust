# Migration status

This file summarizes current capability status. It is not a session log; use
`pnpm migration:status` for live numeric metrics and `rust/ROADMAP.md` for the
remaining worklist.

## Current state

| Area | Status | Main remaining gap |
| --- | --- | --- |
| Renderer build | Vite builds the React renderer. | Bundle size and legacy browser compatibility shims. |
| Desktop shell | Tao/Wry shell is active on Linux. | Real macOS/Windows validation and production shutdown/package evidence. |
| Headless bridge | Authenticated loopback WebSocket bridge serves typed operations. | Security review, reconnect/load validation, and request-budget review. |
| Git operations | Measured renderer-driven Git command sites are zero. | Hook environment, trampoline ownership, and final shim removal. |
| Assisted commit | Typed host operations perform Git object/index/commit work. | Transaction ownership still depends on the browser-incomplete async-context design. |
| Copilot | Rust owns runtime discovery/probing, model/quota metadata, and session execution end to end; every renderer SDK reference is type-only and erased at compile time. | Live Rust-client turn validation, durable session recovery, and packaged runtime layout. |
| GitHub/API | Some typed operations exist. | Broad PR/issue/check/enterprise/pagination/cancellation migration. |
| Credentials | Rust credential broker serves scoped Git operations; SSH interactive authentication (passphrases, binary-pinned GitHub host keys, user-confirmed unknown hosts, password auth) is host-brokered with renderer dialogs answering through the owning operation's channel. | Account/keychain and remaining `keytar` shim flows; Windows askpass verification. |
| Packaging | Rust/Vite development package exists. | Relocated smoke, signing, notarization, update channel, license inventory. |
| Tests | Vitest is the only TypeScript runner and uses the Rust backend; per-file backend lifetime is the decided policy. | Full-suite interference isolation. |

## Measured baseline

The enforced numeric baseline lives in `rust/migration-baseline.json`; use
`pnpm migration:status` for current values rather than copying them here.

- Renderer `transportKind` fallback checks and renderer-driven Git command
  sites are zero.
- Renderer imports of `dugite`, `os`, `crypto`, `keytar`, `fs`,
  `child_process`, `path`, `stream`, `stream/promises`, `registry-js`,
  `desktop-trampoline`, `desktop-notifications`, `buffer`, and `events` are
  zero.
- Renderer imports of `async_hooks` (assisted-commit operation context) and
  `net` (trampoline server) remain nonzero.
- Vitest runs every TypeScript test. Measured `node:test` compatibility
  imports and node-style mock compatibility are zero; the transitional
  `node-compatible-mock` helper has been removed.

These measurements do not mean migration is complete. They exclude the internal
implementation of compatibility shims, host crates, test helpers, and workflows
that still need runtime validation.

## Important open contracts

- Assisted-commit ownership must move from Node-style async context propagation
  to explicit Rust transaction ownership before the async-hooks shim can be removed.
- Remote discovery may preserve configured URLs exactly, while typed transport
  operations must independently reject unsafe or credential-bearing destinations.
- Missing alternate object directories are strict during push but non-fatal for
  status and run protection.
- Development packages are not production installers and must not replace a
  stable GitHub Desktop installation.

## Evidence expectations

A status change is credible only with current runtime evidence. Use focused
Vitest/Rust tests plus the validation gate in `rust/MIGRATION.md`. Do not copy
historical one-off session results into this file unless they are reproducible
from the current checkout.
