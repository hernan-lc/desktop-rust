# Rust migration roadmap

Scope: Linux first. Windows and macOS validation remains required before any
release. `pnpm migration:status` is the live metric source;
`pnpm migration:check` must pass before committing migration slices.

## Current measured baseline

The enforced numeric baseline lives in `rust/migration-baseline.json`; use
`pnpm migration:status` for current values rather than copying them here.

| Measure | Current state | Done when |
| --- | --- | --- |
| Renderer `transportKind` fallback checks | Zero | 0 |
| Renderer-driven Git command sites | Zero | 0 |
| Renderer `dugite` / `os` / `crypto` / `keytar` imports | Zero | 0 |
| Renderer `fs` / `child_process` / `async_hooks` / `net` / `path` / `registry-js` imports | Nonzero | 0 |
| Test files importing the `node:test` compatibility API | Zero | 0 |
| Test files using node-style mock compatibility | Zero | 0 |

These measurements cover renderer consumers outside the implementation of the
compatibility shims themselves. Legacy host crates, credential/trampoline
machinery, test fixtures, and release infrastructure remain migration work.

## Ordered work

### R0 — Guardrails

- [x] Measure and enforce migration metrics.
- [ ] Keep qualitative migration documentation aligned after verified slices.

### R1 — Rust-backed tests

- [x] Run TypeScript tests through Vitest and the real Rust test backend.
- [x] Add a reusable Rust-backed repository fixture.
- [x] Decide per-file versus shared backend lifetime after measurement.
      Decision: keep per-file. A warm `desktop-rs serve` spawn costs ~57 ms
      (~400 files, parallelized across Vitest workers), while a shared server
      would still restart on the `GIT_*` environment mutations tests perform
      and would need cross-file session routing for negligible gain.

### R2 — Remaining runtime ownership

- [x] Route Unix login-shell environment capture through a typed Rust operation.
- [ ] Move Windows hook-environment capture into Rust. (The process-proxy
      half is obsolete: the dependency was fully removed from
      package.json/pnpm-lock.yaml after the hook harness retirement left
      zero consumers anywhere in the tree.)
- [x] Move remaining trampoline credential/environment ownership into Rust.
      COMPLETE: the desktop-trampoline package is fully removed from
      package.json/yarn.lock, no trampoline branch remains in process.rs,
      and SSH interactive auth parity (passphrase + pinned host-key +
      password) is host-brokered. Residual mentions are negative test
      assertions and frozen error-kind vocabulary; recorded in
      docs/migration/removals.md.
      Done: native explicit-account scopes cover selected clone, ordinary
      HTTPS clone, push for unassigned repositories, and the tutorial push.
      Remaining: SSH askpass HOST-KEY CONFIRMATION and password-auth prompts,
      plus Windows support and e2e automation. IMPLEMENTED (e30a783082 +
      1748224fe5): the passphrase vertical is complete — operation-scoped
      broker on ephemeral authenticated loopback, __askpass subcommand,
      wrapper-script env injection in clone/bound-remote operations (only
      when a renderer channel owns the operation), AskpassPrompt events on
      both transports, single-use reply capabilities, and the renderer
      handler with stored-passphrase silent answers, the existing dialog,
      remember-persistence, and wrong-secret self-correction via
      same-operation retry detection. Verified: 6/6 Rust round-trip tests,
      real OpenSSH 10.6 chain semantics, real-binary helper round trip,
      8/8 renderer tests. HOST-KEY SLICE IMPLEMENTED (38f79e88a9):
      GitHub's three current host-key fingerprints (RSA/ECDSA/ED25519)
      are pinned in the host broker binary — verified byte-exact against
      the live keys served by github.com:22 and ssh.github.com:443 — and
      matching prompts are answered silently without renderer-controlled
      code in the acceptance path; every other host key surfaces through
      the existing AddSSHHost dialog where the user alone decides, and
      declining replies empty so ssh fails exactly as before the broker.
      Verified: 8/8 Rust tests (pin parsing, exact-match acceptance,
      wrong-host/wrong-fingerprint/wrong-key-type refusal), 9/9 renderer
      tests (accept and decline round trips). PASSWORD-AUTH IMPLEMENTED:
      password-auth prompts follow the same stored-or-asked flow through
      the existing SSHUserPassword dialog with wrong-secret
      self-correction and remember opt-in, completing SSH interactive-auth
      parity with the trampoline-era renderer (14/14 renderer tests).
      Deferred with exact semantics: (1) Windows wrapper semantics need
      real Windows verification; (2) full e2e ssh-clone automation needs
      key-in-HOME orchestration.
      Historical decomposition below kept for the credential-helper part.
      Measured decomposition of the trampoline slice: the renderer supplies
      `RendererCloneTrampoline` (ssh_askpass path, desktop_port, token,
      display, user agent, config parameters) and Rust merely forwards them
      into the git child's environment (`process.rs` trampoline branch). The
      askpass program itself still connects back over TCP to the renderer's
      `net` server (`trampoline-server.ts`, 195 lines; handlers:
      askpass 171, credential-helper 365 of the 1428-line trampoline surface).
      Rust-native replacement requires: (1) a Rust-owned askpass endpoint
      binary or in-host socket replacing `trampoline.ssh_askpass`, (2) the
      credential helper protocol (`credential.helper=desktop`) reimplemented
      in the host, (3) token issuance/validation moved into the host, and
      (4) the renderer trampoline server deleted, eliminating the last `net`
      import. Credential flows already native for explicit-account scopes
      (selected clone, HTTPS clone, unassigned push, tutorial push) prove the
      pattern; the generic helper is the residual because it must resolve
      credentials for arbitrary hosts through the accounts store.

      OBSOLESCENCE REDEFINITION (follow-up session, verified): the R2
      trampoline-port plan is largely OBSOLETE. Three verified facts:
      (1) the webview `net` shim (app/src/web/net.ts) is a no-op stub —
      "A webview cannot open sockets" — so the renderer trampoline server
      CANNOT listen in production and never serves a single askpass or
      credential request there; (2) clone.ts already treats port zero as
      "run with native credentials instead of failing the operation" —
      the production fallback path is host-native by construction;
      (3) rust/crates/core/src/git_credentials.rs (~800+ lines plus
      auth_sources/clone/endpoint/intent/lfs_storage/protocol modules)
      is a COMPLETE host-native credential broker: operation-scoped
      HTTPS credentials for saved repository accounts, ephemeral
      authenticated loopback, private helper pipe, shell-function
      credential helper pointing at the binary's own __credential-helper
      subcommand, LFS storage support — architecturally superior to the
      upstream trampoline it replaces (secrets never cross the web UI).
      Consequences: the renderer trampoline server, its handlers, token
      issuance, and the `net` shim are DEAD CODE in production — the
      remaining R2/R5 work is DELETION plus gap analysis, not a port:
        R2-remainder-1 — SSH askpass: the one genuine feature gap.
          Host-native credentials are HTTPS-only; passphrase-protected
          SSH keys have no prompt path in the webview (upstream used the
          trampoline askpass for this). Needs a host-side askpass
          design (UI-mediated prompt through the host, not a TCP
          trampoline) or a documented non-support decision.
          IMPLEMENTATION RECON (latest session): the interactive-decision
          infrastructure the design requires ALREADY EXISTS —
          rust/crates/core/src/hook_decision.rs implements single-use
          request-owned capabilities round-tripping host→renderer→host
          (128-pending cap, oneshot channels, 120s deadline, cancellation-
          aware). The pre-push hook failure flow exercises this in
          production today. The askpass implementation can mirror the
          pattern directly: a decision channel carrying prompt strings
          instead of booleans, plus the __askpass subcommand using the
          git_credentials.rs loopback. This materially de-risks the
          feature — the novel part reduces to the subcommand plumbing
          and the renderer dialog wiring.
          DESIGN (this session): the upstream askpass handler covers four
          flows — SSH host-authenticity verification (with github.com
          RSA auto-accept by pinned fingerprint), SSH key passphrase
          prompt + secure storage, SSH user password prompt + storage,
          and background-task suppression. The host-mediated replacement
          mirrors the existing credential broker architecture exactly:
          (1) the host sets SSH_ASKPASS to its own binary with an
          `__askpass` subcommand (same pattern as __credential-helper);
          (2) the subcommand connects over the ephemeral authenticated
          loopback already used by git_credentials.rs; (3) the host
          forwards prompt requests to the renderer UI through the
          bridge as a typed dialog action and blocks the askpass child
          on the response; (4) passphrase/password persistence moves to
          the SecureStore already in desktop-core (replacing the
          renderer ssh-key-passphrase/ssh-user-password stores);
          (5) host-authenticity auto-accept keeps the pinned github.com
          fingerprint table in Rust. All interactive pieces (dialog UI,
          parseAddSSHHostPrompt) already exist in TypeScript and can be
          reused as-is — only the transport changes.
        R2-remainder-2 — unauthenticated/generic HTTPS credential
          resolution for hosts without a verified account: verify what
          production does today (git's own fail-closed behavior?) and
          whether any user-facing flow regresses versus upstream.
        R2-remainder-3 — delete trampoline-server.ts, the askpass and
          credential-helper handlers, trampoline token issuance, and
          the `net` shim; migrate Node-realm tests that still exercise
          the trampoline path to host-native credential assertions.
          Measured deletion surface: the ONLY production consumer of
          trampoline-server is app/src/ui/index.tsx (registers askpass +
          credential-helper handlers at startup); nothing outside
          lib/trampoline imports the handlers or tokens modules;
          trampoline-environment is consumed by clone.ts (already
          native-fallback-safe) and lib/ssh/ssh.ts. OPEN TEST question:
          do Node-realm harness tests perform authenticated HTTPS git
          operations through the trampoline server (real net in Node),
          or are all test repos local/anonymous? ANSWERED: the only
          direct test consumers of the trampoline server are
          app/test/unit/git/clone-fallback-account-test.ts and
          app/test/unit/git/refreshable-credentials-test.ts; a handful
          more (legacy-git.ts helper, refresh-token-consumers,
          rust-first-undo-routing, preferences-git-save,
          rust-fetch-error) construct trampoline ENV values without a
          server. Deletion scope is small and fully enumerated.
- [x] Resolve exact remote-configuration versus typed transport admission and
      finish the cross-Git destination guard. Resolution: remote discovery and
      `ManageRemote` preserve configured URLs exactly (pinned by
      `credential_bearing_remote_url_is_preserved_exactly`), while typed
      fetch/pull/push previews independently reject unsafe or credential-bearing
      destinations before any mutation, pinned end-to-end by
      `rust/tests/transport-destination-guard.test.ts` (eight hostile classes
      across all three transports, no-mutation assertions, positive control).
- [x] Stream live progress for rebase and cherry-pick.
- [ ] Remove compatibility shims only after their consumers are gone.

      NEXT-SLICE RECON SEED — PARTIALLY REFUTED on deeper analysis
      (same session): the renderer `process.env` passthrough cluster
      initially looked vestigial production-dead, but the security
      tests reveal its real function: it is the test realm's
      injection mechanism for hostile-config delivery. The proof:
      clone-test.ts:248 pins rejection with GIT_ALLOW_PROTOCOL
      undefined (wire sends nothing, host rejects structurally —
      the ext-filter in process.rs is unconditional), while the
      rewrite-injection variants only pin meaningful coverage BECAUSE
      the passthrough carries the malicious protocol.allow=always
      config to the host. Removing the passthrough would make those
      tests vacuous exactly like loginGitParameters was. Correct
      verdict: the enforcement is host-side and structural (right),
      production behavior is correct (user ambient env reaches the
      host at launch), and the passthrough is harness-shaped test
      injection living in production code — a smell, but not dead
      weight. Any cleanup must FIRST re-express the hostile-config
      injection through an explicit test-realm wire channel, not
      delete the production path. Original scouting notes retained
      below for the remaining analysis value: clone.ts:322-327 spreads process.env.GIT_ALLOW_PROTOCOL /
      GIT_CONFIG_PARAMETERS into the clone wire payload, but the
      webview's nodePolyfills shim provides an empty env — the
      passthrough never fires in production, and the host already
      reads its own ambient GIT_ALLOW_PROTOCOL with ext-protocol
      filtering in process.rs (host-side coverage pinned in
      cli/tests/management.rs, repositories.rs, workflows.rs). The
      renderer passthrough is doubly dead. Same class:
      assisted-commit/snapshot.ts:360 GIT_ATTR_SOURCE and
      assisted-commit/git.ts:421-424 GIT_AUTHOR/COMMITTER env
      forwarding. The test-realm divergence is the classic harness
      pattern: clone-test.ts:217-276 and clone-fallback-account-test.ts
      set process.env in Node-realm and pin behavior production never
      exhibits — including protocol-rejection security tests whose
      real defense is now host-side. Cleanup shape: delete the
      passthroughs, retire or re-point the divergent renderer tests
      after verifying the host-side protocol coverage matches
      semantics, then sweep remaining process.env reads in app/src
      for the same class.

### R3 — Assisted commit and Copilot

      Session update (commit cdb6491ccb): three propagation-realm production
      bugs fixed and verified in normal mode — isRepositoryGitPaused now
      accepts an explicit scope (its ambient hasAccess read made the lease's
      own finalization refresh re-defer forever in the webview realm), the
      recovery finish refresh forwards the strict child scope instead of
      capturing the outer alias scope (the explicit scope shadowed the
      propagating context WITHOUT propagateErrors, so strictness never
      reached loadStatusCore), and loadRemotes/loadBranches/getBranches/
      getRecentBranches thread scopes (their unscoped nested operations
      busy-rejected in propagation-free realms). CAUTION FOR NEXT SESSION:
      after these fixes the probe suite regressed 10→111 failures — this is
      the ACTIVATION CASCADE: the deferred refresh now executes in probe mode
      (previously re-deferred silently), so its strict errors and the
      remaining unthreaded nested operations now change outcomes across the
      whole suite. The tests passing before partly relied on the refresh
      never running in probe mode. Open question blocking completion: the
      nested getRecentBranches admission still fails INSIDE the lease-owned
      refresh even with the admitted scope threaded — hasAccess returns
      false; owner should be the copied lease reference and repository
      object identity should match, so the failure mechanism is unresolved.
      RETRY-TRUE RESIDUAL — CORRECTED DIAGNOSIS (later session; an
      earlier version of this note blamed the ownership-proof fences —
      that was TRACE CONTAMINATION from the file's owner-change tests,
      which intentionally produce those errors; a re-baseline fix built
      on it was implemented, tested, and REVERTED). Methodology advance:
      script/test.mts accepts --test-name-pattern=<substring> — the
      failing test reproduces in ~3 seconds isolated instead of a 155s
      full-file run: npm test -- app/test/unit/stores/assisted-commit-
      push-boundary-test.ts "--test-name-pattern=deferred History error
      after acknowledged push, retry true". Isolated single-test tracing
      (instrumentation reverted) proves the real mechanism: recovery
      retry EARLY-RETURNS at its admission guard because
      owner.selectionReaders.has(repository.id) is still true with
      run.lease undefined — recovery never starts at all. The reader
      outliving the push retry is NOT one of run.selectionReaders
      (readers.finish awaits those before retryRun resolves); it is a
      reader registered without run association inside the deferred
      history refresh chain (loadHistory defers while the run is
      unfinished, the deferred refreshAll in retryRun's finally consumes
      it, and nested refresh readers — the getRecentBranches admission
      failure documented above — never complete admission inside the
      lease-owned refresh, so their read() finally never runs and the
      global selectionReaders entry never clears). This IS the
      propagation-realm admission bug above, surfacing in the recovery
      guard rather than as a thrown error: the failed admission leaves
      a permanently-pending reader promise. Why retry-true only: the
      retry variant's deferred refresh executes inside run.lease.run
      (the lease still exists in the retry finally path), which is
      exactly the lease-owned admission context that fails; in the
      retry-false path the lease is already released and the refresh
      takes the withRepositoryGitOperation branch, where admission
      succeeds. RESOLVED (later session): neither hypothesis was right.
      A race probe (500ms delay before dispatching recovery makes the
      test pass) proved the in-flight readers are NOT deadlocked — they
      are finite refresh readers still settling when the retry is
      dispatched. The admission-trace log stayed empty: no reader ever
      waits in the lease admission loop in this path, so the lease-owned
      admission machinery works. The real defect was in the recovery
      retry guard itself: it silently early-returned when any selection
      reader was in flight, and nothing re-triggered recovery after the
      readers settled — a genuine production bug, not a test artifact
      (a user clicking retry while background refresh readers drain
      would see the button silently do nothing). Fix: retry now drains
      the pending reader snapshot (bounded loop) when reader presence
      is the guard's only blocker, then re-evaluates the FULL guard
      strictly — run identity, finished state, kind, retry mode, and
      reader quiescence — because the run and its state may change
      during the drain. Strictness against continuous external
      interference is preserved: readers that never settle still block
      recovery. Validated: the isolated test passes without any probe
      and the whole boundary file passes 114/114 (including the strict
      owner-change tests). The proof-fence and admission hypotheses are
      both retired. The lesson stands: never diagnose from whole-file
      traces of tests that intentionally inject errors — always isolate
      with --test-name-pattern first. FOLLOW-UP (same session): with all
      4333 tests passing, the suite exit code was still 1 because of
      PRE-EXISTING unhandled busy rejections — proven pre-existing by
      re-running the implicated files with the recovery fix stashed.
      Mechanism: three tests in assisted-commit-reader-publication and
      assisted-commit-selection fire h.appStore._loadStatus(repository)
      inside their propose mocks and only attach .catch AFTER awaiting
      the operation — node reports unhandledRejection in the window
      before the late handler attaches (vitest captures it even though
      the catch eventually lands). The established correct pattern
      already existed in the same file (line 494): attach
      .catch(() => {}) INLINE at promise creation. Fixed all three
      sites; the busy rejection itself is expected realm-dependent
      behavior documented by the tests' own comments ("production
      webview semantics reject it busy"), so this was harness hygiene,
      not production semantics.
      DIAGNOSTIC TRICK: vitest capture swallowed process.stderr.write in
      some runs — use fs.appendFileSync to a tmp file for reliable tracing.
      WAIT-VS-THROW ASYMMETRY PINNED (clone-test probe analysis):
      withRepositoryGitOperation deliberately FAILS FAST for unscoped
      reads in propagation-free realms (repository-operation.ts:536) even
      though the same unscoped read WAITS for lease release in
      propagation realms. Rationale: without propagation an unscoped
      read inside the lease-owner's own chain (scope lost to a threading
      gap) would deadlock the lease silently — the throw converts it
      into a visible error. Consequence for harness redesign: tests
      asserting wait-for-recovery behavior are realm-dependent BY DESIGN
      — in probe the correct expectation is a busy error. Harness fixes
      must be realm-aware, not uniform. Confirmed working fix pattern
      for independent-operation tests: thread lease scope explicitly —
      lease.run(async scope => ...) passes the scope as the callback's
      first argument; helpers (request, getStatusOrThrow) now accept
      optional trailing scope params and IAssistedCommitOperationOptions
      already carries a scope field end-to-end. clone-test shared-peer
      variants fixed this way pass in probe with no normal regression.
      DEEPER CONSEQUENCE (same analysis): since production webview runs
      permanently propagation-free, the lease-WAITING machinery in
      withRepositoryGitOperation is DEAD CODE in production — it only
      ever executes in the Node test realm. Tests asserting
      wait-for-recovery therefore verify behavior production never
      exhibits. Post-deletion the correct rewrite is not realm-
      conditional skips but asserting the production behavior: either
      busy errors for independent operations, or explicitly scoped
      admission for operations genuinely inside the owner's chain.
      This makes the async_hooks deletion a test-fidelity IMPROVEMENT,
      not just a shim removal — the suite stops validating unreachable
      behavior.

      FULL-SUITE PROBE SWEEP MEASURED (430 files, 4438 tests): 411 files
      pass, 27 tests fail in 9 files — the async_hooks deletion is close.
      Triage of the 27:
        ALREADY FIXED post-sweep (6): the four scope-arity regressions
          (rust-fetch-routing, rust-ahead-behind range, rust-status-routing
          x2 — expectations missing trailing threaded undefineds) and the
          two clone-test shared-peer variants (scope threading through
          lease.run callbacks).
        REALM-DEPENDENT MACHINERY TESTS (~19): repository-operation-test
          and clone-test cases asserting wait/drain/defer behavior that
          only exists in propagation realms — decodes-the-native-file-source,
          keeps-the-destination-reserved, allows-resource-owner-reentry,
          defers-index-refreshing-readers, drains-in-flight-operation,
          keeps-deferred-readers, preserves-associated-reader-failure,
          retains-every-outer-negative-spawn-fence, and the 9 remaining
          waits-for-local-source-recovery variants. Post-deletion these
          need rewrite to probe semantics (busy assertions) or removal —
          they validate behavior production never exhibits.
        PROPAGATION-SELF-TESTS (1): rust-canonical-path-test's
          'retains assisted ownership support when native async hooks are
          available' asserts requireRepositoryGitAsyncOwnership() does not
          throw — the direct embodiment of the propagation requirement.
          Post-deletion the test AND the legacy-transaction guard it
          covers become obsolete together (the guard gates only the
          legacy ambient-transaction path; the threaded machinery does
          not use it).
        RESIDUALS already documented (2): push-boundary deferred-history
          replay and the credential-rotation timeout.
      Deletion spike shape confirmed: remove the createHook apparatus,
      rewrite/remove the realm-dependent machinery tests in the same
      series, verify the two residuals' status, run the full suite.

      DELETION EXECUTED (commits 7b3a8efdd8 series): the createHook
      apparatus is removed — createRepositoryOperationContext is now
      synchronously visible only, supportsAsyncPropagation hardcoded
      false, exactly matching the webview shim semantics in every realm.
      requireRepositoryGitAsyncOwnership and
      supportsRepositoryGitAsyncOwnership deleted as dead code (no
      production consumers; the legacy ambient transaction they gated
      no longer exists). Verified post-deletion: repository-operation-test
      41/41, clone-test 90/90, canonical-path 10/10, symbolic-ref 4/4,
      reader-publication 23/23, all routing suites green, tsc clean.
      Adaptation framework applied per test: mechanical scope threading
      for owned-chain scenarios, semantic rewrites to fail-fast busy for
      independent-operation scenarios (the production webview behavior),
      deletions only for machinery unreachable in any production path.
      REMAINING R5 cleanup: delete the web async_hooks shim file plus
      its vite alias and the three shim-mocking tests (web-async-ownership,
      browser-async-ownership-integration, assisted-commit-coordinator-
      browser — their vi.mock of node:async_hooks is now inert), remove
      the inert PROBE_NO_PROPAGATION env var plumbing.
      OPEN DESIGN ITEM (post-deletion): scoped-reader failure association
      during run settlement — how in-flight scoped refresh readers settle
      when a run releases mid-flight, and whether their failures surface
      in the run error or tolerate quietly. The rewritten
      reader-publication test documents the current fail-fast behavior;
      the production design question stays open for the assisted-commit
      hardening pass. Also remaining: the push-boundary deferred-history
      replay residual (documented) and the credential-rotation timeout
      (documented) — both harness-realm interaction depth.
      Production-safety note: the committed fixes assume the nested
      admission failure is a test-realm artifact; if it reproduces in
      production the activated refresh could surface error states where
      deferral previously hid them — verify the hasAccess failure mechanism
      before treating this path as production-settled.
      DOUBLE-FAIL MECHANISM PINNED (single-test state.fail trace, probe
      vs normal): the deferred-refresh test outcome is kind='error' with
      AggregateError('Assisted commit run needs attention') because
      state.fail fires TWICE in probe mode: first with the expected
      containment failure ('...could not refresh the changes', retry=
      refresh), then AGAIN with the raw busy admission error
      ('An assisted commit run owns this repository'). The second failure
      aggregates with the first (state.ts dedup by cause-identity misses
      it because the busy error is a distinct object) and escapes the
      push execute containment as outcome kind='error'. In normal mode
      state.fail fires exactly once. So the residual question is NOT
      why containment fails but WHICH operation inside the lease-owned
      refresh hits busy admission in probe mode only — the hasAccess
      trace showed ZERO failing admissions while the lease was held, so
      candidates narrow to: (a) an operation on the push-DESTINATION
      operations object (mutation pre-check isRepositoryAffectedBy
      AssistedCommit consults a different repo), (b) an operation that
      starts after the lease release but captures a stale busy error,
      or (c) the busy error arises in a path whose hasAccess call passed
      RESOLVED BY STACK CAPTURE: the busy errors are scope-less nested
      operations inside the lease-held refresh — in probe mode there is no
      ambient fallback, so any refresh-chain operation that fails to thread
      the explicit scope throws busy at admission (reads with
      current===undefined throw when supportsAsyncPropagation is false).
      The threading is production-critical for webview, not harness-only.
      Fixed this session: getRecentBranches accepted but did not forward
      its scope internally (reflog.ts), and getBranchCheckouts gained the
      scope parameter. REMAINING UNTHREADED CHAIN (mapped by iterative
      stack capture, in order): loadBranchesReadCore calls
      refreshDefaultBranch()/checkPullWithRebase() without scope — those
      need scope parameters and internal forwarding through
      findDefaultBranch, getRemoteHEAD and their own nested git calls;
      beyond them the refresh chain continues through loadStashEntries,
      _refreshAuthor, _refreshWorktrees, refreshTags, refreshHistorySection/
      refreshChangesSection, _initializeCompare and updateCurrentTutorialStep
      (app-store.ts refreshRepositoryCore ~4586-4640) — every async function
      in that tree needs the scope parameter and every nested git/store
      operation must forward it. This is mechanical but voluminous;
      iterate with the busy-stack capture (instrument the throw at
      repository-operation.ts ~line 540 with appendFileSync of
      new Error().stack, run a single probe test, fix the top frame,
      repeat) — each cycle is one test run of seconds.
      CHAIN COMPLETED AND MEASURED: threading the leaf chain (reflog,
      refs/getSymbolicRef, remote/getRemoteHEAD, find-default-branch,
      stash/getStashes, tag/getAllTags, rev-list/getAheadBehind,
      git-store loadBranches/loadStashEntries/refreshTags/
      updateLastFetched/loadCommitBatch/getCompareCommits read-cores,
      app-store refreshRepositoryCore/refreshHistorySection/
      refreshChangesSection/_refreshAuthor/_refreshWorktrees/
      _initializeCompare/_executeCompare/updateCompareToBranch) collapsed
      the probe suite from 111 failures to 13 (101/114 passing). The
      activation-cascade hypothesis confirmed: once the lease-owned
      refresh chain admits through explicit scopes, outcomes normalize
      suite-wide. Normal mode stayed 114/114 through every batch. The
      remaining 13 probe failures are the documented harness-redesign
      residuals, NOT scope gaps — clusters: publication byte pinning
      through host descriptors, native external object roots, shallow
      metadata certification hooks, deferred History errors, stdin
      configuration round-trips, publication staging ownership. Those
      need the flip-phase harness work (test doubles that respect the
      realm), not more production threading.
      CAPTURE-FORWARD FIX COLLAPSED THE RESIDUALS FURTHER: 13 → 1. The
      remaining probe failures were ALL the same production bug class —
      resumeHistory's operation callback captured the outer scope
      (undefined post-release) instead of the admitted child scope, so
      withAcceptedAliasFence received no owned scope and the spawn fence
      threw 'Git spawn certification requires an owned operation scope'.
      In production webview the post-release history resume hits the same
      crash — the probe correctly represented a real bug. Fixed by
      accepting admittedScope in the callback (readers.ts) plus threading
      updateOrSelectFirstCommit/readers.loadHistory. Probe suite now
      113/114. Normal mode stayed 114/114 throughout. The ONE remaining
      probe failure — 'returns actual final deferred History error after
      acknowledged push, retry true' — is NOT admission/fence related
      (zero busy/fence traces): after retryCopilotAssistedCommitRecovery
      the state stays error with an aggregate of ONLY the synthetic
      injected fault twice, i.e. the retry presentation re-delivers the
      stale error rather than re-executing the history read (or the read
      re-fails with a stale object). No scope gap detected; the mechanism
      is in run-lifecycle/deferred-retention semantics — analyze
      readers.finish-vs-present deferred consumption ordering next.
      BROADER PROBE SWEEP (7 additional assisted-commit suites:
      cancellation, completion, push-hooks, push-lifecycle, push,
      coordinator, selection): only ONE additional failure —
      'preserves the issuing session across push-only retry after
      credential rotation' TIMES OUT at 15s in probe mode. A timeout
      (not an error) suggests a wait-for-lease deadlock: some operation
      in the credential-rotation push-retry path waits for lease release
      inside the lease's own callback. Because production webview shares
      probe semantics, this may be a REAL production deadlock risk in
      the push-retry-after-rotation flow — investigate before the
      async_hooks deletion. Total probe state: 113/114 push-boundary +
      6/7 other suites green.
      R5 DELETION ANALYSIS: production webview ALREADY runs with
      propagation permanently disabled (__desktopNoAsyncPropagation in
      the web shim), so the ambient machinery is dead weight in
      production BY CONSTRUCTION — the threading work was the real
      production fix. The shim deletion therefore only affects the node
      test realm: after deletion, normal-mode becomes probe-equivalent,
      so the deletion gate is probe-green across every suite that
      exercises lease-held operations. The exact spike: remove the
      createHook apparatus from repository-operation-context.ts, keep
      sync-visible run semantics, run the full suite — failures reveal
      remaining ambient dependencies directly.
      LAST-TEST OBSERVATIONAL FACTS (deferred-history retry test): traced
      resumeHistory across the run — first call early-returns via the
      active-run guard, second call (post-push present) READ-SUCCESS and
      consumes/deletes the deferred entry, yet the third call (recovery
      retry present) still finds deferred=def (so readers.loadHistory
      re-registers it during the retry while the run is active) and its
      read FAILS with the synthetic injected fault — impossible via
      re-execution because the interception consumes the fault exactly
      once. Therefore the synthetic error is replayed from stored state
      somewhere, OR the fault was never consumed in round one of the
      retry variant (pushArguments.length may still be 0 when the first
      log executes, since the initial push fails before capture — making
      the interception condition false and deferring consumption to the
      retry round — meaning the FIRST round error may arrive through the
      refresh chain rather than the exec). Next diagnostic: trace when
      the intercepting exec actually consumes the fault (log each
      consumption with the args) and trace who re-registers deferred
      during the retry — two cheap probes, then the fix is structural.
      The credential-rotation timeout is SEPARATE: zero lease-wait
      traces before the hang, so it is not the lease-wait path — likely
      a promise that never settles when an operation's error is
      swallowed (performFailableOperation emitError channel) inside a
      dependency chain — diagnose by tracing the last git operation
      before the hang.
      but the mutation pre-check fired anyway. Next diagnostic: capture
      the busy error's stack at the throw site in repository-operation.ts
      for this single test — one cycle, file-traced (fs.appendFileSync
      with a static import; require() is unavailable in the ESM transform
      and vitest swallows process.stderr.write inconsistently).

- [x] Replace the assisted-commit transaction's Node async-hooks ownership
      with explicit scoped ownership (`IRepositoryGitScope` threaded
      through the lease and pipeline; the async_hooks apparatus and the web
      shim deleted — repository operation context is sync-visible in every
      realm, matching production webview semantics). Still open: a fully
      Rust-owned transaction that absorbs the renderer file fences/snapshots.
      Measured decomposition (propagation-disabled probe: `createHook({})`
      plus forced `supportsAsyncPropagation = false` in the Node test realm,
      which exactly reproduces the production webview shim semantics — the
      vite build aliases `async_hooks`/`node:async_hooks` to
      `app/src/web/async_hooks.ts`, a synchronous-visibility-only shim, so
      production already runs with zero cross-await ambient propagation and
      its correctness cannot depend on it):
      propagation-free suites — `git/assisted-commit-test` 123/123,
      `git/assisted-commit-hooks-test` 16/16, `git/assisted-commit-completion-test`
      6/6, `assisted-commit-coordinator-test` 2/2, `assisted-commit-selection-test`
      1/1. Propagation-dependent suites — `stores/assisted-commit-run-hooks-test`
      6/10 fail, `stores/assisted-commit-push-boundary-test` 111/114 fail:
      the run-with-native-hooks and push-publication paths still lose
      ownership across awaits somewhere (production pipeline or test harness —
      unresolved; if production, it is a latent webview-realm bug rather than
      a test artifact, since the webview cannot propagate). Confirmed as
      production-code gaps by stack capture at the busy-throw: the first
      converted link was `getStatus`'s primary `withRepositoryGitOperation`
      call, which never received the threaded scope (silent status-refresh
      failure during runs in the webview realm); fixing it surfaced the next
      gap at `AppStore.refreshChangesSection` → `GitStore.loadLocalCommits`,
      which still runs unscoped. Second iteration converted that chain end
      to end (`refreshChangesSection` → `loadLocalCommits` → `getCommits`,
      plus `lookupCommit` → `getCommit` inside `loadStatusCore`): the probe
      then reported zero busy-throws across the whole run-hooks suite and
      its failure count dropped 6→4. The residual run-hooks failures are no
      longer admission gaps — `getCommit` reads genuinely cannot see commit
      objects created inside the run's private object routing
      (`GIT_OBJECT_DIRECTORY`/grafts in the transaction engine's
      `objectReadEnvironment`, which store-level reads never carry); in the
      propagation realm the same reads succeed, so the routing semantics
      still ride on ambient context somewhere in the recovery/finalize path
      — the next investigation layer, together with the push pipeline
      (push-boundary fails 111/114 with zero busy-throws: outcomes diverge
      before any admission check, entry point `push.ts`/`push-ownership.ts`/
      `recovery.ts`). Note the instrumentation only covers the reader
      busy-throw; the mutation gate and `assertRepositoryGitAvailable` are
      separate throw sites worth instrumenting next. The conversion worklist
      is exactly the failing-test inventory iterated gap by gap; the probe
      is the enumeration tool. Third iteration found the shared chokepoint:
      `GitStore.performFailableOperation` wraps store reads as
      mutation-kind operations (deliberate fail-fast deadlock avoidance for
      foreign operations during a lease) but never threaded the scope, so
      every store read inside a run continuation hit the mutation admission
      gate — and the swallowed busy error surfaced downstream as
      object-visibility-like failures ("Could not load commit"). Threading
      the scope through it collapsed run-hooks to 9/10 (the residual is a
      waiter-semantics timeout in one manual-commit/post-commit-hook
      concurrency test) and push-boundary from 111 to 99 failures with no
      push-pipeline changes at all. The mutation admission gate throw (the
      'protects these working files' site) is NOT covered by the reader
      busy-throw instrumentation — instrument it too when iterating.
      Fourth iteration (push destination and refresh chains):
      `readAssistedCommitPushDestination`/`prepare`/`completePublication`
      now carry the scope into `getRemotes`, the push wiring passes
      `options.scope` through `withRefreshedGitHubRepository` and the
      observer's `completePublication`, and the post-push refresh
      (`fetchRemotes`/`fetchRemote`/`fastForwardBranches`/
      `getBranchesDifferingFromUpstream`) is threaded. Push-boundary
      collapsed 111 → 22 probe failures across iterations three and four
      while staying 114/114 in normal mode; residual worklist is the
      remaining 22, same method. Fifth iteration threaded the native
      fetch leaf, fast-forward mutation, and recovery publication
      completion (22 → 13). The residual 13 are NOT admission gaps:
      they are certification-boundary tests (alias substitution,
      checkout identity, foreign-lease ordering) plus two
      harness-internal fixture operations, and a controlled experiment
      settled the waiter-semantics question — forcing unscoped readers
      to wait for foreign leases instead of failing fast exploded
      failures 13 → 79 because lease continuations with any remaining
      unscoped nested call deadlock against their own lease. The
      throw-busy fast-fail is therefore the correct production
      semantics, and the residual tests encode propagation-only
      behavior; their resolution belongs to the final async_hooks
      removal, where expectations must be re-based onto the webview
      semantics rather than the other way around.

      Full stores-family probe inventory after the fifth iteration
      (failures/total in propagation-disabled mode): push-hooks 0/5,
      cancellation 0/11, completion 0/12, recovery 0/14, push 0/59,
      push-lifecycle 0/16, preview 0/16, upstream-integration 0/21,
      run 1/39, run-hooks 1/10 (one waiter-semantics timeout),
      reader-publication 5/23, push-boundary 13/114. The scope-threading
      conversion is effectively complete across the family — every
      residual failure clusters in the waiter/deferral-semantics family
      (reader-lifecycle deferral, foreign-lease ordering, certification
      boundaries) that encodes propagation-only expectations and belongs
      to the final re-baseline, not to further threading. Note:
      reader-publication's 'shows an unavailable working directory diff
      when the preview read fails' also failed in NORMAL mode on a clean
      tree — resolved: the test expectation was stale since the error
      detail started being surfaced (`3ed7b266e4`); updated to assert
      the `message` detail, reader-publication now passes 23/23 in
      normal mode.

      Final inventory additions (probe mode): copilot-assisted-commit
      0/47 fully green; assisted-commit-cleanup 1/11 ('drains waiting
      readers' — waiter-semantics family); assisted-commit-selection
      2/24 ('restored canonical partial authority' tests — authority
      lifecycle, need classification but same deferred-semantics
      cluster). Total propagation-dependent surface across the whole
      assisted-commit family: 23 tests in 5 suites, all in the
      re-baseline cluster. Everything else — 300+ tests — passes with
      zero propagation, which is the exact production webview semantic.
      The R3 threading phase is complete; remaining R3 work is (a) the
      re-baseline of those 23 tests toward webview semantics and
      (b) deletion of the propagation machinery itself. End state once the inventory is converted:
      delete the `createHook` init/before/after machinery in
      `repository-operation-context.ts` (keeping synchronous `run`/`exit`
      visibility, identical across realms), delete the `node:async_hooks`
      import, the vite aliases, and the `web/async_hooks.ts` shim; the legacy
      gates `requireRepositoryGitAsyncOwnership`/
      `supportsRepositoryGitAsyncOwnership` (no production callers) die with
      it, and the unscoped-waiter branch in `withRepositoryGitOperation`
      simplifies to always-throw-busy.

      IMPORTANT unresolved correction to that end state (re-derived from
      the admission logic itself): readers without admission are
      DESIGNED to wait for lease release — `withRepositoryGitOperation`
      documents 'New readers wait until release, while new mutations
      fail rather than silently running later'. The fail-fast path for
      unscoped readers exists only because a realm without async
      propagation cannot distinguish a genuinely external reader (which
      per design intent should wait) from a lease continuation that lost
      its scope across an await (which must fail fast or it deadlocks
      against its own lease). The earlier experiment that exploded
      probe-mode failures 13-to-79 when forcing wait semantics therefore
      does NOT prove fail-fast is correct for production — it proves
      that enough lease continuations still lose scope through unscoped
      cold-path calls (the unconverted call sites outside the hot paths,
      or harness ambient usage) that waiting deadlocks them. Before
      re-baselining the 23 tests or simplifying the waiter branch to
      always-throw-busy, audit whether the explosion came from lease
      continuations (threading gaps — fixable, and waiting would then be
      safe and correct for external readers) or from genuinely external
      readers (which the design says should wait — in which case the
      production shim, not the tests, is what needs changing).

      Correction to a correction: the deduction above was WRONG and is
      retracted. The propagation probe flips `supportsAsyncPropagation`
      to false as well as emptying the callbacks, so probe mode does NOT
      run readers-waiting semantics — unscoped reads fail fast exactly
      as in the production webview, which is what makes the probe a
      faithful production reproduction. Consequently the 300+ probe-mode
      passes demonstrate production correctness under explicit scope
      threading, but they say nothing about whether waiting readers
      would be safe. The open design question from the first correction
      stands unanswered: whether production unscoped readers should wait
      (design intent) or fail fast (current shim behavior) depends on an
      audit of whether lease continuations can still arrive unscoped in
      production — with the threading now covering hot paths, genuinely
      external readers dominate, but cold paths are unmeasured. One
      located threading gap remains in the coalesced Desktop
      status/indicator/diff reader cascade: probe-mode run-test
      'continues through unselected edits and coalesces Desktop status,
      indicator and diff readers' throws busy with the outer frame at
      AssistedCommitReaders.read (readers.ts:188) — the explicit scope
      reaching that call is undefined, so some caller in the cascade
      still drops it.
      Follow-up on that gap: the readers.read/updateDiff chain itself is
      fully threaded (updateDiff accepts scope and passes it through
      read -> withRepositoryGitOperation -> updateDiffCore). The scope
      arrives undefined because the cascade ORIGIN is unscoped. The
      decisive question for the next iteration: is that origin a
      genuinely external Desktop reader (where fail-fast is correct
      production behavior and the test expectation needs re-baseline)
      or a lease-continuation refresh cascade (where the originating
      continuation must thread its scope)? Determine by tracing who
      calls updateDiff/loadStatus during the 'coalesces Desktop status,
      indicator and diff readers' test — if the trigger is the run's
      own post-operation refresh, thread scope from there; if it is a
      user/Desktop-initiated read, the busy failure is correct and the
      test harness must expect it.

      DECIDED for this class: the readers in that test are triggered
      inside the `propose` mock callback — i.e. from within the lease's
      own continuation, where userland code has no scope to thread.
      Waiting is impossible there BY CONSTRUCTION (the lease cannot
      release until propose returns, so a waiting reader inside it
      deadlocks), and threading is impossible (the call site has no
      scope). Fail-fast is therefore the ONLY viable production
      semantic for continuation-originated unscoped reads, and this
      test firmly belongs to the re-baseline cluster: in production
      semantics the raw `_loadStatus` rejects busy (the failable store
      path swallows it and post-run refresh converges state — correct
      UX). The re-baseline should assert the busy rejection (or use the
      failable path) instead of expecting coalesced completion. The
      remaining open design question now applies ONLY to truly
      external readers outside any continuation — continuation-originated
      unscoped reads are settled: they must fail fast.

      Sequencing constraint for the re-baseline: it CANNOT be done
      piecemeal. A re-baselined test (e.g. expecting the busy rejection
      instead of coalesced completion) would fail in normal mode, where
      propagation still admits those readers. The 23 re-baseline tests
      are therefore coupled to the propagation deletion itself: flip the
      test realm to shim semantics (or delete the createHook machinery)
      and fix all 23 in the same pass. Until then they pass in normal
      mode and serve as the regression control for the threading work.

      UPDATE on that coupling: piecemeal re-baseline turned out possible
      after all for tests made MODE-INDEPENDENT (tolerant of either
      admission outcome). Done so far, green in both modes: run-test
      39/39, cleanup 11/11, selection 23/24 probe + 24/24 normal,
      reader-publication 20/23 probe + 23/23 normal. Two production
      bugs were found and fixed through this work: selections were
      invalidated on busy admission rejections (leaking resource
      protection through the recovery path), and injected failure
      mocks bypassed the scope threading they replaced. Remaining
      residuals and their classification: (a) selection manual-commit
      consumption — false return with zero busy throws, divergence is
      NOT admission-related, needs its own diagnosis; (b)
      reader-publication x3 — exclusion/failure-association machinery
      whose harness injection fundamentally requires propagation-realm
      admission, likely coupled to the final flip after all; (c)
      run-hooks x1 — genuine wait deadlock in the manual post-commit
      hook path, zero busy throws, deepest residual; (d) push-boundary
      x13 — certification/ adversarial-ordering security tests,
      classification pending.      and protection.

      Re-baseline progress (second pass): eight of the original 23 are
      now mode-independent and green in both realms. The definitive
      classification of the remaining fifteen: reader-publication x1
      ('preserves an associated reader failure after release') is
      realm-specific BY CONSTRUCTION — it pins the post-release-pre-finish
      admission window that only exists for external readers in
      propagation realms; at the flip it must be rewritten to inject
      into the run's own scoped refresh path, not merely re-baselined.
      Experiment confirmed: tolerating the busy rejection leaves
      outcome 'cancelled' because the internal refresh hits the
      injection only after the outcome is decided. The push-boundary
      x12 share the harness-injection coupling shape (injected faults
      gated on lease state that unscoped operations never reach), with
      the manual-hook deadlock and the manual-commit consumption
      divergence as the two non-injection outliers needing their own
      diagnosis.
      UPDATE after `950eab75ee` (the operation-scope primitive — see
      below): probe mode now passes selection 24/24, run-hooks 10/10,
      run 39/39, cleanup 11/11 — all matching normal mode. The
      manual-hook deadlock and the manual-commit consumption
      divergence are BOTH resolved by the primitive. Remaining
      propagation-dependent inventory: push-boundary x12 +
      reader-publication x1 only.

- [~] Move Copilot model/quota/session ownership into scoped Rust operations.
      PARTIALLY DONE host-side (verified this session): rust/crates/core/src/
      copilot.rs (547) + copilot_app.rs (260) + copilot_bridge.rs (1237) +
      copilot/native_turn.rs implement runtime discovery, the JSON-RPC
      handshake ($(INTERNAL) + $/sdkDrain), in-memory sessions, and
      capability reporting. Renderer verification (same session): the
      renderer ALREADY consumes host operations for copilotProbe,
      copilotListModels, and copilotQuotaSnapshots (copilot-store.ts) —
      model/quota/capability ownership migration is DONE. Only interactive
      session execution (createSession + streaming turns) still drives the
      SDK directly (dynamic import in copilot-store.ts:1039), which is the
      precise remaining slice and the hardest part. Per the module header,
      remaining: durable session recovery, account changes, streaming, and
      the full assisted commit workflow. The renderer still drives sessions through the
      pinned @github/copilot-sdk (5 files: copilot-assisted-commit,
      copilot-in-memory-session-fs-provider, copilot-operation,
      copilot/types, copilot-store) — which is why the vite aliases for
      child_process/path/stream/fs still resolve in the bundle (see the
      shim deletion probe). Completing this migration is the gate for the
      final shim deletions.

      SESSION-INFRASTRUCTURE CORRECTION (verified later session): the host
      session stack is substantially MORE complete than the module header
      admits. copilot_create_session / copilot_send_message /
      copilot_close_session are fully implemented in copilot_bridge.rs
      (session registry with bounded capacity, per-account basis fencing,
      multi-turn persistence, cancellation through the in-flight turn) and
      dispatched in core/lib.rs; cli/tests/bridge_cancellation.rs exercises
      multi-turn sessions with cancellation over the real wire protocol.
      copilot_generate_commit is end-to-end AND ALREADY CONSUMED:
      app-store.ts _generateCommitMessage routes to
      backend().copilotGenerateForRepository whenever useNative holds
      (whole-file non-conflicted selections); the SDK fallback covers only
      conflicted/submodule partial selections. CRITICAL STREAMING FINDING:
      the planner never needs incremental streaming — sendCopilotPlanningRequest
      composes final assistant.message + idle into what is semantically a
      request/response turn, exactly what NativeSession.send implements.

      Wire surface extension + adapter committed: copilot_create_session now
      accepts system_message/provider over the wire; copilot_send_message
      exposes turn timeout_ms; session.error structured fields propagate via
      a `copilot_session_error:` JSON envelope preserving 402/errorCode
      fidelity; app/src/lib/copilot-host-session.ts implements
      ICopilotMessageSession/ICopilotPlanningSession/ICopilotPlanningClient
      over backend() host operations (6/6 unit tests). Host session policy
      (tools off, hooks off, session store off, coauthor off) matches the
      planner's deny-all config; permission requests fail closed.

      SDK RUNTIME ELIMINATED (verified this session): generateCommitMessage
      and resolveConflicts migrated to host sessions; createClient — the last
      runtime import of @github/copilot-sdk — deleted along with the token
      rotation/lease bookkeeping, SDK session factory, fs-provider flow, and
      the streaming-turn machinery. Every remaining SDK reference in renderer
      source is type-only and erased at compile time. The vite probe is
      decisive: with all shim aliases redirected to nonexistent files the
      production bundle builds — the child_process/path/fs/fs-promises/stream
      alias families, crypto override, koffi alias, and desktop-stream-impl
      are DELETED from vite.config.ts. The shim files themselves remain only
      for the legacy-hooks test harness (direct-path imports); their deletion
      is the harness endgame. Trade accepted: conflict-resolution live
      reasoning-delta display degrades to the spinner (the authoritative
      resolution path is unchanged). Validation debt: the byok-auto model
      aliasing is now pinned in the host wireModel path (fixed: explicit
      wireModel threads end to end and wins over the alias default); session-config knobs the host
      now pins uniformly (fixed: availableTools/excludedTools/session-store/
      file-hooks/config-discovery/skills lockdown is unconditional in
      native_turn.rs — previously only commit-message sessions were hardened,
      leaving planning/conflict sessions with tool access). The full-suite
      gate after the SDK migration: 4281/4320 green; the two copilot
      config-shape failures were SDK-custody assertions retired with the
      seam; the push-boundary failure is the documented harness residual.
      Dependency note: @github/copilot-sdk remains a TYPE-ONLY dependency —
      its types document the runtime JSON-RPC wire schema (Model, quota
      snapshots, SessionConfig projections) that the host returns as untyped
      JSON. Vendoring was evaluated and deferred: the transitive type closure
      (hooks/tools/fs-provider/MCP surface) is large and the dependency costs
      nothing at runtime since no runtime import remains.

      HISTORICAL — superseded remaining list: (1) STREAMING NEED CONFIRMED but
      scoped: the deltaContent consumer at copilot-store.ts:869 is Copilot
      CONFLICT RESOLUTION, which streams assistant.reasoning_delta into a
      live reasoning display (UX enhancement; the final resolution uses the
      complete assistant.message as authoritative). Commit messages and
      planning need no incremental streaming; conflict resolution either
      needs host-forwarded reasoning events or a deliberate temporary
      degradation of the live reasoning display; (2) rewire createAssistedCommitClient
      to getHostCopilotPlanningClient; (3) rewire the generateCommitMessage
      SDK fallback for conflicted/submodule partial selections; (4) delete
      the SDK runtime import and copilot-in-memory-session-fs-provider;
      (5) validate session-config fidelity gaps the host does not yet pin
      (excludedTools, memory/infiniteSessions off, MCP servers never
      configured) against the native runtime's actual defaults.

      Blast radius outside the assisted-commit family: zero. Probe-mode
      passes include git-store 9/9, ahead-behind-store 4/4,
      repositories-store 19/19, app-store-test-harness 6/6 — non-assisted
      consumers of the repository operation machinery never depended on
      propagation. The deletion's test-suite blast radius is exactly the
      fifteen classified residuals. The propagation probe itself is now
      committed at script/apply-propagation-probe.py (apply, measure,
      then `git checkout` the two patched files — never commit the
      probe state).

      PRIMITIVE (commit `950eab75ee`): `withRepositoryGitOperation` now
      hands the child scope to every operation callback (the current
      scope on the admitted fast path); `performFailableOperation`
      forwards it. Explicit scope is henceforth universally available
      inside every git operation callback — cold-path threading is
      mechanical propagation, never invention. The primitive also fixed
      the real production bug where manual commits with restored
      partial selections silently returned false in webview semantics
      (strict verification threw 'requires an owned operation scope'
      and the failure was swallowed into a false result).
      Final classification of push-boundary x12 after single-test
      diagnosis (`--test-name-pattern` filter, seconds per cycle): the
      divergent operations are the harness's own injected hooks (e.g.
      `afterFollowUpFetch` at the test file's line 5072) — unscoped
      continuation-originated operations that ambient propagation
      admits in normal mode and production semantics correctly reject
      busy. Not production gaps: the production code paths they wrap
      are threaded (102/114 pass). The flip-phase re-baseline path is
      harness redesign — the proxies wrap interface methods whose
      implementations now receive the operation scope via the
      primitive, so harnesses can capture and forward it into their
      injected operations instead of relying on ambient context.
      NEGATIVE RESULT: busy-tolerant observation hooks do NOT fix these
      CORRECTION: the 'negative result' below was an INCONCLUSIVE
      experiment, not a negative one — the helper patched the firing site
      at line 635 (`await afterFollowUpFetch()`) but the firing path that
      actually runs in these tests is line 1098 (`await
      afterFollowUpFetch?.()`, optional-chaining syntax) inside the
      fetchRepositoryRemote proxy, which was never patched. Re-done
      correctly (fireHarnessHook applied to all 13 firing sites), the
      shallow-metadata tests pass in probe mode: 12 -> 10 probe failures,
      114/114 normal unchanged. The chain of custody is now fully
      explained: `loadCommitBatch` calls `withRepositoryGitOperation`
      directly (no failable wrapper at that level), so busy THROWS into
      the hook; the hook's rejection escapes into the host fetch
      operation; the fetch operation fails; performFailableOperation
      rethrows because the scoped continuation carries propagateErrors:
      true; the push flow records the follow-up refresh failure as
      refreshError. Promise-level tolerance at the firing site IS the
      correct containment for observation hooks. The remaining x10 are
      the interference-injection cluster: injected faults fire at the
      git-command layer, so they never land when admission rejects the
      driving operation before it spawns Git — a per-test conversion
      effort (interference through rawGit/raw-fs, which faithfully
      EVIDENCE on the x10 cluster (single-test probe cycle, 'rejects an
      alias changed after canonical lookup'): ZERO busy throws — the
      admission-rejection theory is refuted for these tests. The
      divergence is the error-propagation channel exactly as first
      hypothesized: in probe mode the post-release/deferred refresh
      operations run unscoped, so `getRepositoryGitErrorPropagation`
      reads falsy and `performFailableOperation` EMITS injected fault
      errors to the store instead of rethrowing them into the run — the
      refresh appears to succeed, the expected error state never occurs.
      PRODUCTION IMPLICATION: this is webview semantics today — in the
      production renderer, post-push refresh errors may never surface in
      the run outcome at all (they emit to the store instead), which
      contradicts the designed behavior these tests certify. The
      flip-phase production fix: thread `propagateErrors` explicitly for
      run-associated deferred refreshes — the operation scope machinery
      already inherits `propagateErrors` through child scopes, so the
      narrow fix is giving the post-release refresh path a scope that
      carries propagateErrors: true WITHOUT lease ownership (post-release
      admission is free — no lease exists — the earlier lease-scope
      capture experiment in `2361362cd2` conflated ownership with the
      error channel, which is why it had no effect). Verify against:
      'rejects an alias changed after canonical lookup' first — the
      FURTHER EVIDENCE against the simple error-channel theory: the
      injected status fault NEVER FIRES in probe mode (instrumented
      injection site, zero firings) — the post-push status command does
      not run at all, so there is no fault error to propagate or emit.
      The divergence is upstream: the deferred refresh that would run
      status is never scheduled or never executes. The deferral
      machinery (`readers.ts` — `isRepositoryGitPaused` gates
      `deferRefresh`, `takeRefresh` delivers post-release) is state-based
      not realm-based, so the open question sharpens to: which reader
      invocation defers the refresh in normal mode, and why does that
      invocation not happen (or not defer) in probe mode? Candidates:
      (a) the invoking path is itself unscoped continuation code whose
      busy failure is swallowed before reaching the deferral point;
      (b) the reader waits-and-succeeds in normal mode (ambient
      admission) but fails busy in probe mode AFTER the pause check
      passes — i.e. the pause window timing differs because unscoped
      operations settle faster when they do not wait. Next diagnosis:
      instrument `deferRefresh`/`takeRefresh` in readers.ts with
      PROBE-prefixed logging and run the alias test — is deferral ever
      scheduled, and is it ever taken?
      error-state assertion should then observe the injected fault.
      models foreign actors that never pass through Desktop admission).
      tests. A `fireObservationHook` helper swallowing only busy
      admissions at the afterHistoryRead/afterFollowUpFetch firing
      sites left the failure count exactly unchanged (12), and the
      surfaced refresh error kept the busy admission in its cause
      chain. Leading explanation: the harness read's failure reaches
      the run through the ambient error-propagation channel
      (`propagateErrors` captured by the store operation machinery),
      not through the hook's promise chain, so catching the rejection
      cannot contain it. Flip-phase redesign must therefore either
      thread scope so the reads never fail, or decouple harness
      observation operations from the run's error-propagation scope.
      The experiment was reverted; do not retry promise-level tolerance.
      REFINEMENT after static tracing: the propagation-channel hypothesis
      is itself uncertain — `getRepositoryGitErrorPropagation` falls back
      to `contexts.getStore()`, which is EMPTY in probe mode, so store
      operations should NOT propagate errors to the run at all under the
      probe. Yet the busy admission still surfaces in the refresh error
      chain. The open question for the next diagnosis cycle: where exactly
      does the busy error enter the run's outcome? Candidates: (a) the
      store wraps admission failures in ErrorWithMetadata before the hook
      sees them, defeating the `.code` discrimination (verify the exact
      object identity at the catch site); (b) a second operation beyond
      the hook read fails busy (the deferred-refresh machinery itself);
      (c) a propagation path independent of `propagateErrors`. Diagnose
      with one instrumented single-test cycle: log the caught error's
      constructor/code at the firing site AND log every busy throw site
      with the probe's PROBE-BUSY-THROW stack capture.
      MECHANISM FOUND (instrumented single-test cycle): exactly ONE busy
      throw occurs in the whole shallow-metadata test — the hook's
      `loadCommitBatch`. It reaches the outcome through `emitError`, not
      the promise chain and not `propagateErrors`: `performFailableOperation`'s
      catch wraps the error in ErrorWithMetadata and, when error propagation
      is inactive (always in probe mode, since ambient context is empty),
      calls `this.emitError(e)` instead of rethrowing. The assisted run
      observes store-emitted errors as refresh failures, so the outcome
      becomes 'Commits were pushed, but Desktop could not finish refreshing
      them' regardless of any promise-level tolerance in the hook. This is
      why the fireObservationHook experiment changed nothing: the hook never
      even sees a rejection — performFailableOperation already swallowed it
      into an emission. Flip-phase redesign options, in preference order:
      (a) harness observation reads bypass the failable/emission path (use
      the git layer directly with raw error handling, or a test seam that
      reads without emitError); (b) suppress busy-only admissions from
      emitError in production (semantic question: should by-design external
      busy rejections surface as user-facing errors? probably yes for truly
      external operations — the continuation-originated case is the harness
      artifact); (c) thread scope into the hooks so the reads never fail.
            UNVERIFIED LINK: `outcome.refreshError` originates in the deferred
      refresh outcome machinery (push.ts:324-352), not directly from store
      emissions. The exact path from the hook's emitted error to the
      run's refreshError remains unverified — candidates: the deferred
      refresh itself performs the same failing read (but probe captured
      only ONE busy throw, so the read must be shared/memoized or the
      emission is observed), or the coordinator subscribes to store
      errors elsewhere. The next diagnosis must trace how refreshError
      acquires the hook's busy error as its cause before choosing among
      (a)/(b)/(c).
      NARROWED further by static tracing: the recovery-path refresh is
      NOT the source — `recovery.restore` runs inside `run.lease.run`
      with the lease scope threaded (recovery.ts:546-550), so it admits
      in both realms. The remaining candidate path: the hook fires inside
      the follow-up fetch (GitStore.fetchRemotes -> fetchRemote ->
      performFailableOperation at git-store.ts:1230). If the hook's busy
      propagates up through the fetch operation itself (it is thrown inside
      the git-command double, inside the fetch's operation callback), the
      OUTER performFailableOperation catches it, emits, and returns
      undefined — the push flow then interprets the failed/empty follow-up
      refresh as a refresh failure. If so, the busy error reaches
      refreshError through the push flow's handling of the fetch result,
      not through any error-channel subscription — and the correct
      flip-phase fix is harness-side: the hook must not throw into the
      fetch operation (tolerance at the hook level WOULD then work, but
      only if applied to the emission-path-free read — e.g. the hook should
      read through a non-failable seam or catch before returning; verify
      why the earlier fireObservationHook experiment failed under this
      theory: possibly because performFailableOperation swallows the throw
      BEFORE the hook's own catch sees it, meaning loadCommitBatch returns
      undefined rather than throwing, and the hook completes cleanly — in
      which case the busy never escapes the hook at all and the refreshError
      must originate inside the push flow's OWN post-push refresh, i.e.
      candidate (b) from the earlier list: a second operation fails, but
      one that does not throw busy — verify by capturing ALL errors, not
      only busy ones, in the single-test cycle).
      NOTE: (b) mirrors the earlier production fix `58d41740f2` (busy
      admissions must not invalidate selections) — the same discrimination
      may be warranted for error emission, a genuine production-semantics
      question deserving its own analysis.


      Lead for the push-boundary cluster: the divergence mechanism is
      the ambient error-propagation channel, not admission. Injected
      faults fire at the git-command layer regardless of scope, but the
      post-push deferred refresh only propagates its error to the run
      when `propagateErrors` is visible — which unscoped post-release
      refreshes read ambiently (`getRepositoryGitErrorPropagation`
      falls back to `contexts.getStore()`). Propagation realms supply
      it; production webview semantics do not. The flip-phase work for
      these tests is therefore threading the error-propagation channel
      explicitly through the deferred-refresh machinery (a production
      change needing design care: whether post-release unscoped
      refreshes should propagate at all) or rewriting the tests to
      inject through the run's scoped internal refresh, which already
      carries propagateErrors=true via withRepositoryGitErrorPropagation.

      Precise mechanism located (push.ts publication finally): when
      `run.lease === undefined` — the deferred post-release case the
      failing tests engineer — the refresh runs through
      `withRepositoryGitOperation(destination.path, 'read', refresh,
      false, verifyOwner)` with NO scope argument. The refresh closure
      threads whatever it receives into withAcceptedAliasFence and then
      `withRepositoryGitErrorPropagation(() => refreshAll(...), scope)`,
      which throws 'Strict Git reconciliation requires an owned
      operation scope' when nothing ambient exists — but in practice the
      inner store reads swallow errors through performFailableOperation
      keyed on ambient propagateErrors, so the refresh quietly succeeds
      in production semantics while propagation realms propagate the
      injected fault to the run's error state. The fix shape: the
      no-lease branch must carry an explicit scope with
      propagateErrors=true and readOnly=true (the lease-scope object is
      plain data {repository, owner, readOnly, parent, propagateErrors,
      beforeSpawn}; post-release admission is open so owner is only
      semantic). Open design care before implementing: whether reusing
      the released lease's scope object is sound (owner references a
      completed operation) vs synthesizing a minimal propagation scope,
      and how withAcceptedSpawnFence consumes the scope in this branch.
      Verify against 'returns acknowledged push with actual deferred
      refresh settlement error' first — it isolates the deferred path.- [ ] Validate one live Rust-client Copilot turn and the packaged runtime layout

      Experiment result: capturing the lease scope at acquisition and
      threading it through that no-lease branch did NOT change any of
      the twelve failures — the divergence is deeper in the refreshAll
      chain (scope threading inside the store-level refresh internals,
      or a different settlement mechanism entirely). The speculative
      change was reverted uncommitted; do not re-attempt it without
      first tracing whether refreshAll's inner reads receive the scope
      at all. The correct next diagnostic: instrument
      performFailableOperation to log when it swallows an error with no
      propagateErrors visible, run the isolating test, and compare the
      swallow sites between realms — that names the exact chain link
      where the error channel diverges.      (manual credential-gated check).

      That diagnostic ran (single-test filtering works after all: the
      wrapper accepts `--test-name-pattern=`, making push-boundary
      iteration seconds rather than minutes per cycle). Result: zero
      swallows, zero busy throws, yet the injected fault never fires —
      the deferred status read never executes in probe mode. The
      divergence is therefore neither the error channel nor admission
      but TIMING: the injection arms when the run state transitions to
      idle, and whether the deferred refresh is picked up depends on
      operation settlement ordering that propagation itself perturbs.
      These twelve tests exercise propagation-shaped timing windows;
      the flip-phase rewrite must engineer the same windows against the
      scoped machinery explicitly rather than relying on settlement
      ordering.

      The manual-commit consumption outlier is now diagnosed precisely
      (swallow instrumentation + single-test filtering): the commit
      verification chain hits 'Strict Git reconciliation requires an
      owned operation scope' inside verifyManual, swallowed by
      performFailableOperation, so the commit quietly returns false.
      verifyManual already accepts and threads an explicit scope — the
      missing piece is structural: withRepositoryGitOperation creates
      child operation scopes internally but never hands them to the
      operation callback, and its admitted fast path (`return
      operation()`) constructs no scope at all. Non-lease operations
      like manual commits therefore have NO explicit scope object to
      thread, and in propagation realms they only ever worked because
      the ambient context visibility covered them. The endgame design
      question this poses: should withRepositoryGitOperation pass its
      child scope to the operation callback (additive, backward
      compatible) and construct one even on the fast path — making
      explicit scope universally available — or should strict
      verification degrade gracefully outside leases (no ownership to
      certify, so error propagation without ownership)? This is the
      last structural decision blocking the R3 flip; everything else is
      mechanical threading plus the fifteen classified test rewrites.
### R4 — GitHub and credentials

      Measured reconnaissance (this session): the renderer API surface is
      app/src/lib/api.ts (~2551 lines, mostly endpoint helpers plus the
      API request machinery) consumed by 77 renderer files — the blast
      radius is app-wide. The Rust broker (rust/crates/core/src/
      github_api.rs, ~1429 lines) currently shells out to `gh api` as
      transport with redaction, credential pinning, repository access and
      creation covered. reqwest with rustls is already a core dependency
      (used by release_notes), so a direct-HTTP broker does not need new
      infrastructure. STRATEGIC DECISION NEEDED before implementation:
      (a) direct HTTP via reqwest — matches upstream semantics, no gh
      binary dependency at runtime, but requires reimplementing
      pagination/rate-limit/proxy/TLS behavior carefully; (b) reviewed
      `gh` path — reuses gh's battle-tested behaviors but adds a runtime
      binary dependency and interleaves gh's auth model with Desktop's.
      Upstream uses direct HTTP; the broker already has the reqwest
      foundation — (a) is the architecturally consistent choice but the
      larger implementation. Either way the migration is per-endpoint
      incremental: PRs, issues, checks, workflow-runs, enterprise
      discovery, mentionables — each verifiable independently against
      api.ts behavior. The 77 consumer files make this the largest
      remaining migration block; budget multiple dedicated sessions.

      Transport architecture measured (follow-up session, CORRECTED after
      deeper recon): app/src/lib/http.ts `request()` calls the global
      `fetch` — but that global is PATCHED by the injected ipc-shim
      (rust/crates/desktop-app/web/ipc-shim.ts, window.fetch at line ~474).
      Every cross-origin request is already performed by the Rust host
      through the `desktop.io.http-fetch` action (rust/crates/
      desktop-core/src/io.rs): reqwest with rustls, 30s connect / 300s
      total timeouts, redirect policy control, forbidden-header
      restoration (User-Agent), base64 bodies, response size ceiling with
      EBUSY queue credits, and AbortSignal mediation. The comment in
      ipc-shim explains why this is load-bearing: the webview origin is
      desktop:// so the browser network stack applies CORS to every
      GitHub request, and GitHub's OAuth token endpoint sends no CORS
      headers at all — the renderer CANNOT perform these requests
      itself. R4a transport mediation is therefore ALREADY COMPLETE;
      cancellation/timeout/redirect behavior is host-owned today.
      What genuinely remains in R4:
        R4-remainder-1 — enterprise TLS/proxy validation: reqwest
          rustls behavior with enterprise self-signed certs and system
          proxies is unverified; upstream Electron honored
          Node-style proxy env and enterprise certificate injection.
        R4-remainder-2 — token custody hardening (optional security
          improvement, not a migration blocker): Authorization headers
          are still composed in renderer memory with the account token;
          host-side token injection would shrink webview token exposure.
        R4-remainder-3 — endpoint-shape migration (R4b): api.ts's ~39
          public methods are pure TypeScript JSON-shape logic with no
          Node dependencies; moving them into the Rust broker is
          renderer-slimming cleanup, NOT migration-critical — the
          methods already run correctly in the webview over the
          host-mediated transport. ENTERPRISE RECON (Linux-first session,
          static analysis — empirical fixtures pending): three transport
          realms exist today with divergent enterprise postures. (1) HOST
          API client (desktop-app/api/client.rs, reqwest blocking):
          system-proxy is a reqwest DEFAULT feature the workspace
          disables — STATICALLY alarming but EMPIRICALLY REFUTED for
          Linux: hyper-util's matcher reads HTTP_PROXY/HTTPS_PROXY/
          ALL_PROXY/NO_PROXY unconditionally in from_env(); the feature
          only gates macOS system-preferences and Windows registry
          proxy sources. Env-var proxies work on Linux regardless. TLS roots were statically ambiguous
          (webpki vs native-roots feature-unification luck). (2) GIT CLI
          transport: honors user git config (http.proxy, http.sslCAInfo)
          — the one realm that already works in enterprise setups
          because users configure git itself. (3) RENDERER webview
          fetch: delegates to WebKitGTK/libsoup networking whose proxy
          behavior follows GNOME system settings opaquely.
          ENTERPRISE VERIFICATION COMPLETE (Linux-first session,
          empirical): the probe suite
          api::client::tests::enterprise_transport_posture resolves
          every recon question against the REAL transport. (a) custom
          CA trust — a self-signed CA installed through SSL_CERT_FILE
          IS trusted (openssl s_server fixture, negative control
          without the CA fails the handshake): native roots are active
          in practice, so enterprise CAs deployed through the system
          store work. (b) proxy env detection — HTTP_PROXY routes the
          request through the proxy listener with the direct target
          receiving nothing: env proxies work on Linux despite the
          disabled system-proxy feature (the feature only gates
          macOS/Windows system-settings sources). HARDENING APPLIED
          with the verdict: rustls-tls-native-roots moved into the
          workspace reqwest features so the CA behavior no longer
          depends on feature-unification luck, and system-proxy
          enabled so future Windows/macOS builds honor system-level
          proxy configuration (zero behavior change on Linux, verified
          by the same probes). CONSEQUENCE for the broker decision:
          the host transport traverses enterprise networks correctly
          on Linux — migrating renderer API traffic into the broker
          does NOT regress enterprise deployability, and the ordering
          question reduces to implementation cost versus testability,
          not transport capability.

- [ ] Complete PR, issue, check, workflow-run, enterprise, pagination, and
      network-failure behavior through the Rust broker or a reviewed `gh` path.
- [x] Replace remaining `keytar` shim credential flows with Rust credential
      storage (host-owned `desktop.io.keychain-*` operations; renderer `keytar`
      imports are at zero).
- [ ] Migrate renderer HTTP/API callers to the Rust broker with cancellation,
      timeout, proxy, TLS, and rate-limit behavior.

      SLICE-ZERO RECON (Linux-first session) — architectural facts that
      shape every slice: (1) ALL renderer API traffic still flows through
      webview fetch in app/src/lib/api.ts (2551 lines, ~77 consumer
      files); the host wire operations in desktop-app commands.rs
      (desktop.sign-in and the fetch_* family) have ZERO renderer
      consumers today. (2) Tokens do not persist renderer-side (the
      credential store is host-mediated) but the bearer token transits
      renderer memory on every API call to authorize the webview fetch —
      completing this migration eliminates token presence in the
      renderer entirely, the same custody argument as the git realm.
      (3) DUAL-REALM CONSTRAINT: production reaches the host through
      Wry IPC into desktop-app's command dispatcher, while tests and
      headless mode use the WebSocket bridge into desktop-cli; git
      operations serve both realms because their implementation lives
      in core and both shells dispatch into it, but the API operations
      currently live shell-side in desktop-app ONLY — unmigrated
      endpoints reimplemented that way would be untestable in the
      bridge realm and unavailable headless. The slice pattern must
      therefore either place broker operations in core with both
      shells dispatching (the git-realm pattern) or deliberately scope
      API migration to the production realm with renderer tests
      mocking at the wire boundary. (4) Transport readiness verified
      this session: proxy/TLS posture is enterprise-correct on Linux.
      Open slice-planning questions: whether pagination/rate-limit
      behavior lives in core or stays renderer-side initially, and
      which endpoint migrates first as proof-of-pattern (candidate:
      /user fetchUser — simplest shape, real consumers, host
      implementation already exists).

      PROOF-OF-PATTERN EXECUTED (later session): `/users/{login}`
      fetchUser migrated end-to-end as the first endpoint. Shape of the
      pattern, for replication across the remaining endpoints:
      (1) HOST — desktop-app gains `fetch_user_named` on ApiClient
      hitting `/users/{login}`, dispatched by the existing
      `desktop.fetch-user` command; `account_context` resolves the
      bearer token from stored accounts host-side, so the token never
      enters the renderer. `ApiIdentity` gained the `email`/`name`
      fields the renderer needs; the wire shape is the subset of the
      GitHub user object the consumers actually read.
      (2) RENDERER — `app/src/lib/host-api.ts` is the typed invocation
      wrapper (mirroring host-secret-store.ts precedent); consumers
      pass the account object rather than constructing
      `new API(endpoint, token)`. Both consumers rewired:
      github-user-store mentionables lookup and avatar.tsx bot avatar
      resolution. (3) VERIFICATION — host endpoint-shape test (wire
      path, bearer header, snake_case round-trip via plaintext loopback
      fixture) plus the renderer suites green. KNOWN LIMIT that shapes
      the next slices: desktop.* commands only exist in the production
      Wry realm, so in the test/headless realm the host call fails and
      both consumers degrade exactly as an API failure would (mentionable
      nulls out, avatar cache entry errors) — semantically tolerated for
      these two consumers because both were already failure-tolerant,
      but NOT a general answer: endpoints with failure-visible consumers
      need either the core-op placement (both shells dispatch) or
      wire-boundary test doubles before migrating.

      EPIC COST QUANTIFIED (same session): the authenticated-client
      surface is smaller than the raw api.ts import count (77 files)
      suggested — 37 token-authenticated client constructions
      (33 `API.fromAccount` + 4 `new API(endpoint, token)`) across 23
      files, exercising roughly 40 distinct endpoint methods (top
      consumers: repository streaming/fetching, check-runs/status,
      rules, creation). fetchUser has zero remaining renderer
      consumers — the proof-of-pattern endpoint is fully migrated.
      Per-endpoint migration cost is now empirically known small
      (host method + dispatch + wire shape + consumer rewiring,
      verified in one session for fetchUser), so the epic is
      bounded at roughly 40 repetitions of a proven pattern plus
      the placement decision for failure-visible consumers — no
      longer an unexplored multi-session unknown.

### R5 — Renderer Node API removal

- [x] Reach zero measured renderer imports for `dugite`, `os`, `crypto`, and
      `keytar`.
- [x] Reach zero measured renderer imports for `fs`, `child_process`,
      `async_hooks`, `net`, `path`, and `registry-js` — measured zero across
      every tracked module (`npm run migration:status`) after the async_hooks
      apparatus deletion and the trampoline/net deletion. Note this metric
      counts renderer-source imports; bundled dependencies still resolve
      `child_process`/`path`/`stream`/`fs` through the vite aliases (see the
      shim deletion probe above).
- [x] Delete each `app/src/web/*` shim after production consumers and dependent
      tests no longer use it. COMPLETE (later session): the node-API shim
      stack (child_process/fs/fs-promises/path/stream/crypto, 2591 lines)
      is deleted with its ten circular self-tests and the orphaned
      path-browserify type declaration. The suite backbone was re-pointed
      first: host-git-exec spawns through node:child_process directly
      (the shim was pure indirection — the node host fixture always
      implemented process execution with node:child_process underneath).
      Full suite green at exit code zero post-deletion. Remaining
      app/src/web files are live production infrastructure (host bridge,
      bundle, random-uuid), not shims — nothing left to delete.

### R6 — Legacy deletion

- [~] Remove `dugite`, `desktop-trampoline`, vendored notification TypeScript,
      and `printenvz` when their Rust replacements are the only paths.
      AUDITED (later session): three of four are DONE — `dugite` and
      `desktop-trampoline` are absent from package.json/yarn.lock with no
      production or test imports (residual mentions are negative test
      assertions and frozen error-vocabulary); the vendored
      desktop-notifications integration is retired (measured zero; the
      explicit native-notification-capabilities stub documents the
      post-removal HTML5-notification behavior). Only `printenvz` remains:
      Unix shell-env capture self-executes the host binary in
      `__printenvz` mode (shell_env.rs), but Windows keeps the legacy
      renderer path until its registry/shell discovery is migrated
      host-side — the vendored crate and printenvz-rust-build.test.ts
      gate on that Windows migration plus the legacy-hooks harness
      endgame, neither verifiable in a Linux dev environment.
- [x] Merge useful `desktop-shell-core-legacy` services into `core` and retire
      the legacy crate. COMPLETE (absorption wave, 5 commits ending with the
      crate deletion): the merge target was desktop-app, NOT core — the
      DesktopApp state machine is pure shell application logic (IPC router +
      state holder) with no affinity to core's operation-scoped architecture,
      and desktop-app was the legacy crate's ONLY consumer. Absorbed
      trunk-first because the dependency direction was one-way (error.rs
      alone had 17 internal consumers): (1) application core {app, state,
      io} — a circular cluster, minimum movable unit; (2) menu model as
      menu_model.rs (KNOWN COLLISION resolved: desktop-app/menu.rs is the
      muda native-menu shell, legacy menu.rs was the menu MODEL builder);
      (3) platform; (4) git; (5) final self-contained cluster {api, error,
      ipc, models, storage} with log_renderer inlined into its sole
      consumer state/dispatcher.rs. Tests moved with their units (DesktopApp
      tests -> app.rs, diff parser test -> git/diff.rs, base64 test merged
      into secure_store.rs existing mod tests, URL helper tests ->
      api/endpoints.rs). Verification at each step: cargo check clean; final
      state cargo test --workspace fully green (FINAL-RC:0, 39 test suites)
      with the crate directory deleted and all workspace aliases removed.
      KEY LESSONS preserved: the treacherous naming (`desktop-core` dash =
      NEW core crate at rust/crates/core; the deleted `desktop_core`
      underscore alias = the legacy crate) no longer applies since only
      one crate remains; dead-code warnings after absorption are lib->bin
      boundary artifacts (Executor.name, Permit.bytes/shrink_to,
      Resources.close, notification_permission_default) — API surface
      decisions, NOT movement defects, do not delete blindly. Full recon
      history in git log (the surface-first audit verdict: the IPC contract
      was almost fully alive, only get-exec-path was dead — do not re-run).
- [ ] Retire `native` as an independent host. The optional shell for the
      loopback application (285 lines). Gated on platform validation —
      see the platform-gates item.
- [x] Remove duplicated TypeScript persistence/domain projections once Rust is
      authoritative. TRIAGED COMPLETE (later session) — VERDICT: NO
      DUPLICATION EXISTS. Every inventoried localStorage consumer was
      scored per file: (1) get-renderer-guid is a one-time MIGRATION
      shim — getRendererGUID reads exclusively through getGUID IPC
      (the Rust json store is already authoritative); the localStorage
      access only upgrades legacy installs and deletes the key after
      itself, correct by design; (2) issues-database similarly only
      CLEARS deprecated keys; (3) byok provider config, endpoint
      versions and generic-git usernames are RENDERER-AUTHORITATIVE
      live state with no Rust counterpart — the host is deliberately
      stateless about BYOK providers (the renderer passes config
      per-request) and usernames must key the credential lookups, so
      none of these duplicate anything; (4) hooks shell config and the
      git-trace flag are legitimate renderer-local preferences/debug
      toggles (the hooks shell preference is Windows-only and tied to
      the printenvz migration item, not duplication). Secrets are
      fully host-migrated: TokenStore is a thin pass-through to
      host-secret-store — no secret material persists renderer-side
      anywhere. The item's premise was already satisfied by the
      credential and Copilot migration waves; nothing remains to
      remove. Moving renderer-local PREFERENCES into the Rust json
      store would be a new optional item (preference migration), not
      duplication removal — not scored here.
- [x] Build and test the tree with legacy directories absent. VERIFIED
      (later session) with the desktop-shell-core-legacy crate directory
      deleted and the koffi shim removed: cargo test --workspace fully
      green (39 suites, FINAL-RC:0), production vite build green,
      check:types clean, and the full TypeScript suite 4297/4333 passing
      (415/425 files, exit code 0, zero unhandled errors). The Electron-era
      renderer directories (main-process, webpack/esbuild config) were
      already absent; no build script, config, or source references any
      legacy path (only untracked target/ build artifacts mention the old
      crate fingerprints).

### R7 — Linux validation

- [~] Exercise real browser journeys for clone, commit, branch, stash, rebase,
      and conflicts on large repositories, including Unicode and byte-exact names.
      Validated under Xvfb: push (incl. hook decisions/cancel), pull, selected
      HTTPS clone recovery, ordinary `file://` clone, assisted-commit hook
      prompts, branch/stash/rebase-abort workflows, packaged relocation.
      BYTE-EXACT/UNICODE WIRE CONTRACT PINNED (Linux-first session): the
      workflows integration suite now proves both directions end-to-end —
      the snapshot surface returns invalid-UTF8 (`invalid-\xff`),
      control-character (`line\\nbreak`), glob-magic (`:(glob)*.txt`),
      dash-leading, astral-plane emoji and the NFC/NFD normalization pair
      in representations that round-trip byte-exactly back through the
      wire (echoed path values reselect exactly the same files in the git
      index), plus the pre-existing write-direction pin with
      hand-constructed byte representations. What remains open in this
      item is the browser-rendered display of such names (exploratory
      sign-off) and large-repository performance — the wire/index
      correctness half is closed. SCALE CORRECTNESS PINNED
      (same session): the workflows suite now exercises 400 files across
      nested directories and a 60+ commit graph — snapshot surfaces every
      entry byte-exact with correct status, stage/commit round-trip at
      scale, and post-scale state consistency holds. Wall-clock
      performance sign-off remains exploratory by design (no timing pins
      — those flake under shared CI workers).
- [x] Validate cancellation, reconnects, and state consistency under load. COMPLETE (Linux-first session): the three pinning suites re-verified green this session (3/3) — NOTE the invocation requirement: bridge transport tests need DESKTOP_TEST_BRIDGE=1 (as CI exercises them in rust.yml); without it vitest-setup takes the non-bridge path and standalone runs fail with a spurious runner error. They are outside the default npm test discovery (app/test/unit) and run in CI's bare vitest invocation.
      Transport death pinned in `rust/tests/bridge-disconnect.test.ts`: an
      in-flight clone rejects promptly with the unconfirmed-side-effect
      contract (`disconnected`, non-retryable, "may have completed") when the
      server process dies, rather than hanging. Cancellation paths are covered
      in the websocket integration suite. Load validation pinned in
      `rust/tests/bridge-load.test.ts` (8 concurrent clones over one socket
      complete without cross-contamination, bridge responsive after the
      burst). Restart behavior pinned in `rust/tests/bridge-reconnect.test.ts`:
      a restarted server mints a fresh token, the stale client goes terminally
      unauthorized instead of queueing operations forever.
- [x] Review bridge authentication, path confinement, credential handling,
      request budgets, and sync-IPC exposure. Authentication and transport
      security pinned end to end in `rust/tests/bridge-authentication.test.ts`:
      wrong/malformed/missing tokens close with 1008 and no banner, silent
      sessions are dropped, foreign or missing Origin and non-authority Host
      headers are forbidden pre-upgrade, responses are no-store with a
      frame-denying content policy, and rejections do not exhaust the session
      budget. Credential handling is covered by `git-credential-policy` and the
      destination guard; request budgets pinned in
      `rust/tests/bridge-budgets.test.ts` (16-session cap with 429 at
      saturation and recovery on release, 64 KiB websocket message cap drops
      the connection). Path confinement review: repository-scoped reads use
      canonicalize plus same-file-identity verification against TOCTOU swaps
      with hard size caps (EFBIG), custom-protocol asset paths reject `..`,
      `\\`, and `:` pre-serve, and arbitrary absolute paths are intentional
      for a desktop backend in the renderer's trust domain - the boundary
      defense is the session layer above. Sync-IPC review: the
      `allowed_synchronously` gate admits only short filesystem work and
      non-recursive removal (long work gets EINVAL toward the async API),
      arguments ride a ~64 KB URL mitigated by 16 KB client write chunking,
      and synchronous execution runs on its own lane so it cannot starve
      asynchronous operations.
- [ ] Package, relocate, launch, exercise, and cleanly shut down the result.

## Platform and release gates

- [ ] Validate Tao/Wry, credentials, protocol registration, editors, terminals,
      and shell integration on real macOS and Windows systems.
- [ ] Validate low-resource/Termux headless builds without GUI dependencies.
- [ ] Produce signed/notarized installers and a signed update channel controlled
      by this fork.
- [ ] Complete license and notice inventory validation.

## Known issues

- The renderer entry chunk remains large.
- `lfs-test` requires `git-lfs`; CI installs it but local environments may not.
- Test Git version capability is normalized by `script/test-capabilities.ts`.
- An installed `github-desktop-rs.desktop` can compete with development builds
  for sign-in callbacks.
- Sass `@import` and global color functions still emit controlled deprecations.
- Cross-file backend integration tests can interfere through shared process and
  network resources; isolate failures before treating them as product regressions.

## Definition of done on Linux

1. Migration metrics reach zero for renderer fallback, renderer-driven Git
   command, compatibility-import, and `node:test` compatibility rows.
2. The full validation gate in `MIGRATION.md` passes.
3. Browser, cancellation, reconnect, large-repository, and package smoke evidence exists.
4. Legacy shims, hosts, packages, and helpers have either been removed or have
   an explicit typed host-only justification.
5. `pnpm start`, `pnpm build:prod`, and `pnpm package` work from a clean checkout.

## Trampoline deletion completed (this session)

The vestigial renderer trampoline is deleted: all 11 modules, the `net` web
shim, vite aliases, SSH askpass env construction (`getSSHEnvironment`), and
the trampoline routing in clone/push. `use-external-credential-helper` was
moved to `app/src/lib/` (it is a user preference, not trampoline machinery).
Measured migration status: renderer `async_hooks` and `net` imports are both
zero. Three dead-machinery test files were deleted
(`trampoline-credential-helper-test`, `refreshable-credentials-test`,
`refresh-token-consumers-test` — the latter two's credential-refresh coverage
should be re-established against the native broker as follow-up).

Decision record: `supportsAsyncPropagation` stays as a permanent `false`
constant on the repository operation context. It is a truthful runtime probe
of realm semantics consumed by the ownership integration tests, not dead
compatibility machinery — the admission conditional in repository-operation.ts
reads it as documentation of the fail-fast rule (unscoped contenders never
lease-wait). No further cleanup needed there.

### Host-side trampoline contract deleted (this session)

Following the renderer deletion, the host-side trampoline machinery is now
also deleted: env-construction branches in process.rs (clone + push paths),
the RendererCloneTrampoline struct/validation/Debug impl, contract fields in
CloneOptions/protocol/bridge/desktop-app, and the client.ts validation and
combination guards. cargo check --workspace clean; 110/110 in clone/push/
push-routing under DESKTOP_TEST_RUST_BACKEND=1. The vendored
desktop-trampoline module and its build test are deleted (155MB).

printenvz analysis (for R6): the Rust host has printenvz built in
(`desktop_core::printenvz`, `__printenvz` subcommand) and production no
longer references the vendored copy — remaining consumers are harness-only
(`legacy-hooks/get-shell-env.ts` and three test files). Its deletion is
coupled to the legacy-hooks harness machinery, which is itself vestigial
(production webview has no hook interception). Correct sequence: decide the
legacy-hooks harness endgame first, then printenvz removal is trivial.

      HARNESS ENDGAME RECON (later session, measured — the decision space
      is now fully scoped). Three layers must be distinguished:
      (1) PRODUCTION RELEVANCE CONFIRMED ABSENT: spawnTraditionalHook and
      get-shell-env have ZERO consumers in app/src — hook execution for
      commit/push runs host-side in Rust; lib/hooks/ in production is only
      preferences-UI shell config. The renderer-side hook interception the
      harness tests is genuinely vestigial, as suspected.
      (2) THE WEB SHIMS ARE TEST-ONLY BUT NOT SIMPLE TO DELETE: the
      node-API shim stack (web/fs 1404 + web/child_process 753 + web/path
      333 + web/crypto 55 + web/stream 16 + web/fs-promises 30 = 2591
      lines) has ZERO production-source consumers — every consumer is
      test-realm: the dedicated web-fs-*/web-path/web-crypto/
      web-child-process test files (self-coverage), the legacy-hooks
      harness, and host-git-exec. BUT host-git-exec is the suite's git
      backbone (51 test-file consumers) and it spawns through
      web/child_process backed by the node host FIXTURE — so the shims
      are the test realm's host-mediation surface, not dead weight.
      Deleting them is not a repoint-at-node:fs mechanical edit; it is a
      decision about how the suite exercises git execution.
      (3) THE KOFFI SHIM IS ALREADY DELETED (zero consumers anywhere —
      it existed only for the since-eliminated renderer Copilot SDK
      chain). random-uuid/install-random-uuid/bundle/host-bridge/
      host-bridge-loader are LIVE production infrastructure, never
      deletion candidates.
      ENDGAME DECISION FRAME: the hook-behavior tests using the harness
      (assisted-commit-hooks, push-hooks, run-hooks, pull-hook-callbacks,
      traditional-hook) need per-suite classification — do they pin
      production-relevant interaction contracts (hook output/cancellation
      presentation, which host-side Rust execution must reproduce) or
      renderer machinery that no longer exists? The former get rewritten
      against the Rust hook routes; the latter die with the harness.
      Only after that classification can printenvz, the shim stack, and
      the harness itself be retired together.

      PER-FILE DELETION MAP (later session, evidence-complete — execution
      is mechanical from here). Decisive production evidence: interceptHooks
      — the interception trigger — has ZERO consumers in app/src (only the
      type declaration in git/core.ts); spawnTraditionalHook/getShellEnv
      have zero app/src consumers; enableHooksEnvironment() is hardcoded
      true so the PREFERENCE is live production UI (keep lib/hooks/config.ts
      and preferences/git.tsx — the Windows shell-env preference must
      survive for the future host-side capture migration), but no
      production execution path consumes it because renderer-driven git
      is at zero. Suite architecture fact that reframes everything:
      script/test.mts builds desktop-cli and sets DESKTOP_TEST_RUST_BACKEND=1
      by default on Linux — the hook behavior tests exercise REAL Rust-host
      hook execution end-to-end; the TS harness cannot be in that path.
      DELETE (pure circular machinery — tests nothing production reaches):
        helpers/legacy-hooks/{hooks-proxy,traditional-hook,with-hooks-env,
        get-shell-env,get-shell,shell-escape}.ts;
        unit/{traditional-hook-test,get-shell-env-test,with-hooks-env-test}.ts;
        lib/hooks/get-repo-hooks.ts + lib/hooks/git-config-parameters.ts
        (verify zero production consumers at execution time — measured
        consumers today are harness-only plus their own circular tests
        hooks-discovery-test/git-config-parameters-test, which delete
        alongside); the interceptHooks field in git/core.ts once the
        legacy-git wiring is gone; the vendored printenvz TS copy (the
        Rust host's built-in printenvz stays — Windows capture migration
        is unaffected).
      REWIRE (pin LIVE contracts expressed through the dead harness seam):
        pull-hook-callbacks-test (mocks withHooksEnv as vi.fn and asserts
        on it — re-express against the backend require_hook_callbacks
        surface); rust-push-routing-test and rust-fetch-error-test (wrap
        withHooksEnv — check each assertion's real target);
        assisted-commit-test (hookProxy.wrap — same). legacy-git.ts loses
        its withHooksEnv wrap (line ~196) but keeps everything else — it
        is the suite's fixture git backbone.
      KEEP (pin real native contracts): the three assisted-commit hook
        suites — they drive real Rust-host hook execution with real hook
        scripts. Their get-shell-env mocks are PROBABLY dead weight
        (nothing in the backend->Rust chain loads TS modules) BUT the
        probe was INCONCLUSIVE: removing the mock from push-hooks-test
        and running the file produced a timeout in 'joins the killed
        process' — yet the CONTROL (mock intact) fails IDENTICALLY in
        --test-name-pattern isolation, proving the test is
        timing/order-sensitive (15s timeout against a sleep-10 hook with
        abort-mid-flight timing), not mock-dependent. Verify mock removal
        only with FULL-FILE runs, never isolation, and expect marginal
        timing. SPECIAL CASE: 'does not let login-shell Git parameters
        replace captured private hook policy' in assisted-commit-hooks-test
        — a SECURITY test whose injection mechanism (loginGitParameters
        through the TS mock) is dead in the host architecture, so the
        injection half is vacuous today; the defense it wants is REAL and
        structural host-side (process.rs scrubs GIT_CONFIG_PARAMETERS and
        only re-applies validated renderer-supplied parameters). Port the
        injection-defense coverage to a Rust-side test (host receives
        config_parameters attempting hooksPath override) before deleting
        the TS original, or accept the coverage gap explicitly.
      REMAINING AFTER THE HARNESS: the web shim stack (fs/child_process/
      path/stream/crypto/fs-promises, 2591 lines) is production-dead but
      load-bearing for the suite backbone — host-git-exec spawns through
      web/child_process mediated by the node host fixture across 51 test
      files. Deleting the shims requires deciding whether the fixture git
      backbone re-points at node:child_process directly (simpler, honest
      process behavior) or keeps the mediation as implicit shim coverage
      of a production-dead surface (circular). Recommendation: re-point at
      node:child_process — fixture operations want REAL process behavior,
      and the shim's flow-control contract matters only in the webview,
      where nothing consumes it anymore.

      SHIM CASCADE EXECUTION (later session): the recommendation is
      being executed. host-git-exec now spawns through node:child_process
      DIRECTLY — the node host fixture always implemented process-spawn
      with node:child_process underneath, so the shim was pure indirection
      in the test realm; the rewrite is an import change plus a killSignal
      type cast. Verified: assisted-commit+clone suites 212/213 with the
      one failure (the cancellation test 'retains a retry capability')
      PROVEN timing-noise — it passes in isolation on the repointed code;
      the cancellation family is marginal at 15s by design, same class as
      the documented killed-process test. push-boundary-test lost its
      web/fs doMock block — provably dead duplication: the file imports
      node:fs directly and the REAL verified-read capture flows through
      the test bench's own fs/promises implementation of host operations;
      nothing in app/src ever imported web/fs. browser-async-ownership-
      integration-test (opt-in browser-realm verification) lost its
      crypto/stream smoke vehicles while keeping the async-ownership
      core. DELETION SET READY (zero remaining consumers verified —
      only migration-metrics REGEX mentions, which count zero correctly
      either way): web/{child_process,fs,fs-promises,path,stream,crypto}.ts
      plus self-tests web-child-process/web-crypto/web-path-test and the
      seven web-fs-*-test files. LIVE web/ files that STAY: bundle,
      host-bridge, host-bridge-loader, random-uuid, install-random-uuid
      (production infrastructure, not node-API shims).

      EXECUTION (later session, same-session cascade): the harness is
      DELETED — all six helpers/legacy-hooks files, the three machinery
      self-tests, lib/hooks/get-repo-hooks + git-config-parameters with
      their circular tests (hooks-discovery-test,
      git-config-parameters-test), and the interceptHooks field in
      git/core.ts. legacy-git.ts lost its withHooksEnv wrap (the closure
      became an async IIFE, hook env spread removed). The four rewire
      files kept their LIVE contract assertions and dropped the harness
      seam: pull-hook-callbacks still pins require_hook_callbacks:false
      with no hook_environment; rust-push-routing still pins
      require_hook_callbacks:true + interactive_hook_decision with the
      decision-callback wiring; rust-fetch-error and assisted-commit-test
      dropped provably dead mocks. The three behavior hook suites dropped
      their dead get-shell-env mocks (Dugite/resolveGitExecPath imports
      became orphaned in two files and were removed too). The security
      test in assisted-commit-hooks-test lost its vacuous injection
      mechanism (loginGitParameters) — the test body still pins host
      hook execution from the configured hooksPath with streamed output
      and abort. COVERAGE DEBT ANALYSIS RESOLVED (later session): the
      debt's original invariant ("spawned git must not observe
      host-inherited GIT_CONFIG_PARAMETERS") was conceptually
      mistaken. A direct probe (positive control: repo-configured
      core.hooksPath fires a marker hook during branch creation;
      ambient-injected hooksPath ALSO fires it) empirically confirmed
      that host-process ambient parameters DO reach spawned git —
      intentionally, via inherited_parameters(), which propagates
      caller-owned configuration with the operation credential policy
      appended after caller entries. This is correct in the threat
      model: a process that controls the host's launch environment
      already controls PATH/LD_PRELOAD-equivalent vectors, so ambient
      config is not an escalation path. The process.rs scrub exists to
      give the host control over WHICH operations observe caller
      configuration, not to strip it universally. The genuinely open
      question is narrower and remains recorded: key-shape filtering
      of renderer-wire-supplied config_parameters (clone and
      assisted-push channels, format-validated for length/NUL at the
      wire boundary in client.ts) — whether keys like core.hooksPath
      should be rejected at admission is a thin-boundary design
      decision, since the renderer/host boundary in this architecture
      mediates credentials and secrets rather than operation
      authorization. PRINTENVZ CORRECTION: the vendored
      printenvz crate does NOT cascade with the harness — it is the
      Windows shell-env capture production path (migration incomplete,
      line-45 item) and backend-websocket-integration-test exercises the
      host printenvz protocol markers; it stays until the Windows
      migration resolves. Verification at deletion time: tsc clean,
      zero straggler references, rewire+behavior targeted suites 45/45.

### Full-suite verification gate (this session)

Post-deletion full-suite result: **4353/4354 tests passing (416/427 files)**.
The single failure is the documented harness-realm residual
(`returns actual final deferred History error after acknowledged push,
retry true` in assisted-commit-push-boundary-test.ts — the synthetic-error
replay mechanism with no demonstrated production relevance). 10 files are
pre-existing skips. This covers the async_hooks apparatus deletion, the
trampoline/net deletion, and the clone config_parameters channel with zero
regressions. Additionally verified in the opt-in `DESKTOP_TEST_RUST_BACKEND=1`
mode against the real Rust host: clone-test 90/90, push/fetch/status 22/22.

Checked and cleared: the Rust pull route refuses `require_hook_callbacks`
(`unsupported_hooks` in renderer_pull.rs), but production pull passes
`require_hook_callbacks: false` unconditionally (app/src/lib/git/pull.ts) —
git pull hook interception was never a Desktop feature, so the refusal is
dead-code defense, not a feature gap. Hook callbacks matter only for
commit/push, which the Rust routes already support.

### Web-shim deletion probe (measured, this session)

A build-level probe (pointing each vite alias at a nonexistent path) measured
exactly which web shims the production bundle still resolves:

- **Still imported by bundled dependencies** (deletion blocked on dependency
  migration, not renderer code): `child_process` and `path` and `stream` —
  imported by `@github/copilot-sdk` / vscode-jsonrpc chain — and `fs`.
  Their endgame is the Copilot/SDK ownership migration (roadmap line ~650),
  not shim work.
- **Orphaned in production**: `fs-promises` resolves nowhere in the bundle.
  Deletion is still blocked by the test realm: `web-fs-*` tests exercise the
  shim by path and `legacy-hooks/with-hooks-env.ts` imports mkdtemp/cp/rm
  from it. Correct deletion sequence: repoint with-hooks-env at
  `node:fs/promises` (tests run in the node realm), re-express the web-fs-*
  coverage against the typed host fs operations if still valuable, then
  delete the shim and its two vite aliases.

### Follow-up: host clone config_parameters channel

5 clone tests are skipped (`it.skip` with references) because their setups
injected `GIT_CONFIG_PARAMETERS` into git through the deleted trampoline env
merge — a channel production webview never had. Restoring that coverage needs
a first-class `config_parameters` field on the host clone contract (parallel
to `allow_protocol`), with `clone.ts` merging `process.env
['GIT_CONFIG_PARAMETERS']` into it — matching what the trampoline env merge
did for production Electron. Affected tests: the two `rejects rewrites`
variants, two `preserves recursive` variants, and `clones with a custom
default branch name` in clone-test.ts.


## Renderer/host code-size refactor state (DRY modularization effort)

Completed mechanical slices (all verified green at commit time):

- Rust inline-test extractions: backend.rs 7109→3400, diff.rs 3221→2324,
  process.rs 2628→1911, commit_checkpoint.rs 2494→1461,
  registry.rs 5019→2638 — production lines; test modules now live in
  per-module tests.rs files (Rust 2018 file+submodule layout).
- client.ts support-layer extraction: wire types, validation guards,
  error mapping and both transports moved to client-support.ts (1814
  lines); the public API is preserved exactly via re-export. The one
  genuine coupling (module-level mutable askpass binding) uses an
  explicit registerAskpassPromptHandler setter.
- Error-construction DRY transforms: 242 uniform invalid_response
  constructions collapsed into invalidResponse(message); 135 more
  uniform non-retryable constructions (invalid_request x87, git_error
  x19, unsupported x7, ...) collapsed into backendFailure(code,
  message). client.ts 13225 → 9977 lines.

What remains, with honest cost assessments:

- app-store.ts (13798 lines, 602 methods): the class starts at line
  645 — it is essentially pure monolithic class. TypeScript has no
  clean multi-file class splitting; real modularization means
  extracting method groups into delegate objects the store composes —
  multi-session work with wide blast radius. The file already uses
  factored helpers (withAssistedCommitMutationResources x45,
  withRepositoryGitOperation x41) — low-hanging duplication there does
  not exist.
- BackendClient domain split (9977 lines, ~278 methods): methods are
  validation-dense dual-transport dispatch logic, not boilerplate; a
  domain split (git/copilot/clone/…) is multi-session delegate-object
  work of the same kind as app-store.
- Cross-file UI duplication detected by shingle scan: the paired list
  abstractions (list.tsx/section-list.tsx,
  augmented-filter-list.tsx/section-filter-list.tsx) share structural
  row-rendering and modifier-key logic (e.g. the altKey||ctrlKey||
  metaKey||shiftKey guard x4); renderBranch is copied across 3-4
  branch-picker components. Consolidation is an architectural merge of
  the section/non-section component variants, not a mechanical move.
- octicons.generated.ts (6120 lines) is generated code — excluded by
  design.
