# Migration removals

This file tracks what is already out of the active flow, which compatibility
pieces remain temporarily, and what evidence is required before deleting them.
Git history contains the detailed per-change ledger; this document only keeps
actionable current state.

## Removal rule

A removal is complete only when the replacement path is exercised at runtime.
Source counts, renamed files, or the existence of a typed Rust operation are not
enough. Where relevant, evidence must cover failure, cancellation, recovery,
progress, security, and byte-exact behavior.

## Already out of the active flow

- Electron main-process source, launchers, packagers, installers, type
  declarations, crash shell, and Electron-only test harnesses.
- Webpack and esbuild renderer builds and their exclusive dependencies.
- The root npm lockfile, `app/package-lock.json`, ESLint/Prettier tooling, and
  explicit Vitest suite routing.
- Python smoke/integration paths replaced by Rust or Vitest coverage.
- Renderer-driven Git command execution measured by `pnpm migration:status`;
  typed Rust host operations now own those command invocations.
- The broad `crypto-browserify` implementation behind commit links and the
  Copilot compatibility surface; scoped hashing and narrow compatibility code
  replaced it.
- Direct renderer `setImmediate`/`clearImmediate` use; a small MessageChannel
  scheduler now covers application callbacks and the narrow dependency surface.
- The legacy Node `url` module/polyfill in renderer production code; URL parsing
  now uses the web-platform `URL` API and purpose-specific file URL handling.
- The `querystring` polyfill in renderer production code; local clone file URL
  decoding now uses a small byte-exact UTF-8 decoder. Unused `util`, `assert`,
  and `string_decoder` polyfill entries are also out of the renderer build.
- The `node:test` unit-test compatibility layer and its Vitest module alias;
  unit suites now use Vitest lifecycle imports directly.
- Renderer-side Copilot runtime path probing; the Rust host now discovers and
  validates the runtime and reports the selected executable.
- The `registry-js` renderer shim; Windows shell, hook, and Copilot registry
  discovery now uses typed host-owned operations.
- The `fs-admin` compatibility surface; no production consumer, test, package
  entry, or migration artifact still references it.
- The `desktop-trampoline` package and its renderer credential/askpass
  server. SSH interactive authentication — key passphrases, host-key
  confirmation with binary-pinned GitHub fingerprints, and password auth —
  is served by the host-mediated askpass broker (`rust/crates/core/src/askpass.rs`)
  with renderer dialogs answering through the owning operation's channel,
  and HTTPS credentials resolve in the host credential broker. The package
  is absent from `package.json` and `yarn.lock`; residual mentions are
  negative test assertions (`input.trampoline` is undefined) and the frozen
  error-kind vocabulary.
- The `dugite` package entirely. Test-side Git execution routes through the
  host bridge adapter (42 files converted, then the four assisted-commit hook
  harnesses and `refreshable-credentials`), the stderr error-kind table is a
  test-scope port keyed by the frozen `GitErrorKind` vocabulary, and no
  production or test source imports the package. Verified per file through
  `script/test.mts`; the binary-stdin corruption the conversion exposed in
  the streaming shim (cross-realm `instanceof` failure) is fixed and pinned
  by `host-git-exec-binary-stdin-test.ts`.
- The `desktop-shell-core-legacy` crate entirely. Its application core,
  menu model, platform integration, git engine, and the api/error/ipc/
  models/storage cluster were absorbed into `rust/crates/desktop-app`
  (the crate's only consumer) across five commits; workspace members and
  dependency aliases are removed and `cargo test --workspace` is green
  with the crate directory absent. Only one core crate remains:
  `rust/crates/core`.
- The legacy-hooks test harness and the renderer hook-interception
  machinery. Hook execution for commit/push is host-owned in Rust with
  progress/decision callbacks streamed through typed operations;
  `interceptHooks` had no production consumer and the harness circularly
  tested itself. Deleted: the six `helpers/legacy-hooks` files, three
  machinery self-tests, `lib/hooks/get-repo-hooks` and
  `git-config-parameters` with their circular tests, and the
  `interceptHooks` execution option. The behavior hook suites are kept
  and exercise real Rust-host hook execution; seam-mocking suites were
  rewired to the live `require_hook_callbacks` contracts.
- The node-API web shim stack (`web/child_process`, `web/fs`,
  `web/fs-promises`, `web/path`, `web/stream`, `web/crypto` — 2591 lines)
  and their ten circular self-test files. Nothing in production source
  ever imported them after the Copilot SDK runtime elimination, and the
  test bench spawned through them only because the Electron-era harness
  did: the node host fixture always implemented process execution with
  `node:child_process` underneath, making the shim pure indirection in
  the test realm. The suite's git backbone (`host-git-exec`) now spawns
  through `node:child_process` directly; fault-injection coverage in the
  push-boundary suite flows through the bench's own `fs/promises`
  implementation of host file operations. Remaining `app/src/web/*`
  files are live production infrastructure (host bridge, bundle,
  random-uuid), not node-API shims. The orphaned `path-browserify` type
  declaration went with them.
- The `keytar` package and shim; credential storage is fully host-owned
  (`desktop.io.keychain-*` operations) and no production or test source
  references the package — only a migration-metrics counting regex.

## Temporary compatibility pieces

| Piece | Current state | Final removal condition |
| --- | --- | --- |
| `printenvz` | Vendored helper remains for hook shell-environment capture. | Hook environment capture is Rust-owned or removed. |
| `node-compatible-mock` | Removed; assisted-commit harnesses and assertions use Vitest mock APIs. | Keep new tests on direct `vi.fn`/`vi.spyOn` APIs. |

## Structural removal candidates

| Candidate | Required before deletion |
| --- | --- |
| `rust/crates/native` as an independent host | The definitive shell is validated on supported platforms; any required executable compatibility is represented explicitly. |
| Residual release scripts | Versioning, packaging, signing, updates, and license inventory are validated without them. |
| Stale migration documentation | Current concise documentation covers architecture, status, roadmap, and removal gates. |

## Preserved intentionally

React/Primer components, current styles and assets, syntax highlighting,
`gemoji`, `gitignore`, license templates, provenance notices, useful oracle
fixtures, and current tests are not legacy merely because they are old. Do not
remove them without a product or migration reason.

## Live evidence

Use `pnpm migration:status` for the numeric baseline and `rust/ROADMAP.md` for
current removal order. The detailed historical evidence for individual removals
lives in commit history and focused tests rather than in a second ledger here.
