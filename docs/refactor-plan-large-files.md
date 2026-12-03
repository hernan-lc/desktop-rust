# Architectural decomposition plan: app-store.ts and BackendClient

Status: APPROVED FOR EXECUTION (user-commissioned multi-session epic).
Mechanical phase already complete — see the closing section of
`rust/ROADMAP.md` for what was done (client.ts 13225→9977, all Rust
files halved). This plan covers the remaining non-mechanical work.

## Guiding constraints

1. **Pure-move slices only** — every step relocates logic without
   behavior change; semantic changes are out of scope entirely.
2. **Public API preservation** — no call site outside the refactored
   file may need changes. Delegation shims are acceptable permanent
   residents: a one-line delegate is not duplication, it is a seam.
3. **One domain per slice, full verification per slice** — tsc clean,
   vite build green, targeted suites green, periodic full gates.
4. **Lowest-coupling-first ordering** — pilot domains prove the pattern
   on small surfaces before the large ones commit to it.

## Part 1 — BackendClient (app/src/backend/client.ts, 9977 lines, ~240 methods)

### Architecture

Every method already funnels through a handful of transport
primitives: `request`, `repositoryRead`, `repositoryRendererRequest`,
`selectBrowserRepository`, plus the error helpers in client-support.
The decomposition unit is therefore the **domain module**: a class
receiving those primitives as constructor-injected bound callbacks
(never the whole client — that would recreate the coupling), owning
the validation logic for its endpoints. BackendClient composes the
modules and keeps one-line delegation methods so the public API is
frozen.

```
backend/
  client.ts            — class + delegation shims + singletons
  client-support.ts    — (done) types, guards, transports
  client-copilot.ts    — pilot domain (10 methods)
  client-commit.ts     — 74 methods, largest
  client-repository.ts — 82 methods, largest
  client-branch.ts     — 17 methods
  client-clone.ts      — 5 methods + recovery surface
  ...                  — remaining small domains batch by affinity
```

### Method inventory (measured)

repository×82, commit×74, branch×17, copilot×10, clone×5,
stash×4, rebase×4, merge×4, remote×4, fetch×3, checkout×2, other×27.

### Slice order

1. **Pilot: copilot** (10 methods, cohesive, few cross-calls). Proves
   the injection shape: which primitives each domain actually needs —
   expected `request` + `repositoryRendererRequest` + copilot helpers
   already in support (`copilotDeadline`, `isCopilotCommitDiff`).
   Exit: client.ts loses the copilot method bodies; delegates remain.
2. **clone** (5 methods but a distinct recovery surface) — validates
   the pattern on stateful multi-step workflows.
3. **branch + stash + rebase + merge + remote + checkout** batched as
   the "git-plumbing" group (34 methods) — same primitive profile.
4. **commit** (74) and **repository** (82) last — largest surfaces,
   highest validation density, attempted only after the pattern is
   proven and the injection interface has stabilized.
5. Final shape estimate: client.ts ~2-3k lines of composition +
   delegates; domain modules 0.5-2k lines each.

### Per-slice verification

tsc clean → vite build → backend-client-session/websocket/browser
suites (196 tests) → commit. Full vitest gate every third slice.

## Part 2 — AppStore (app/src/lib/stores/app-store.ts, 13798 lines, ~485 methods)

### Architecture

The file already demonstrates its own decomposition pattern:
`this.assistedCommits` — a composed sub-object owning a domain's
state and operations, with the store delegating. The plan generalizes
that precedent. AppStore is not a wire client but a **stateful
coordinator**: extraction units must take their dependencies
(gitStoreCache, repositoryStateCache, emitter hooks) explicitly and
expose state slices back through the existing TypedBaseStore shape.

### Method inventory (measured)

commit×64, repository×48, branch×35, copilot×31, pull×24,
refresh×20, fetch×15, stash×13, checkout×9, remote×8, merge×7,
diff×7, discard×7, other×137 (the long tail of UI coordination:
menus, banners, popups, tutorial, windowing — these are inherently
central and may legitimately stay).

### Slice order

1. **Pilot: tutorial** (small, self-contained, already quasi-separable
   — `_resumeTutorial`/`_pauseTutorial`/`_skipPickEditor`/
   `_markPullRequestTutorialStep`/`_markTutorialCompletion` cluster).
2. **copilot** (31 methods — substantial but cohesive; benefits from
   the BackendClient copilot extraction being done first).
3. **conflict-resolution/multi-commit-operation** — the
   updateMultiCommitOperationState cluster (22 repetition sites show
   it is already a de-facto subdomain).
4. **stash / discard / checkout** — medium git-workflow domains.
5. **refresh/pull/fetch** — the repository-refresh pipeline (59
   methods combined) — highest coupling to caches, attempted late.
6. The `other`×137 UI-coordination tail is assessed after the domain
   extractions: what remains is legitimately central orchestration;
   the file is expected to converge at 4-6k lines of genuine
   coordination, not zero.

### Per-slice verification

tsc clean → vite build → app-store-adjacent unit suites → commit.
Full vitest gate every second slice (the store's blast radius is
app-wide).

## Risk controls

- Any slice that cannot keep the public API frozen is rejected and
  redesigned — API drift is how these refactors die.
- If a domain's extraction reveals cyclic dependencies (domain logic
  calling back into central store/client methods beyond the injected
  primitives), the cycle is broken by widening the injected interface
  — never by importing the parent class.
- Progress is tracked per-slice in `rust/ROADMAP.md` with measured
  line counts at each commit, same as the mechanical phase.


## Commit-domain extraction attempt — rejected per risk controls (redesign spec)

A full-cluster extraction of the 72 commit methods was attempted and **reverted**
per this plan's risk controls. The attempt produced precise measurements of the
blocking couplings — this is the redesign spec for the dedicated session:

### Measured coupling inventory

1. **Shared mutable concurrency state**: `comparisonTurn` (private promise-chain
   turn-taker) is used BOTH by extracted commit methods AND by non-commit
   comparison methods remaining in client.ts. It cannot move with the domain and
   cannot be a function primitive. Redesign: extract the turn machinery into a
   small `ComparisonTurnGate` class instantiated once in client.ts, injected by
   reference into CommitBackend — shared ownership of a synchronization object
   is legitimate; shared ownership of validation logic is not.
2. **16 inline dual-realm dispatch sites**: commit methods access `this.transport`
   / `this.wry` directly instead of funneling through `request`/`repositoryRead`.
   Injecting transport itself would leak plumbing into the domain layer.
   Redesign: first refactor those sites onto narrow primitives (hand-work,
   ~16 sites), THEN extract. This pre-refactor is valuable independently.
3. **`repositoryRendererRequest`**: generic private request helper — a natural
   primitive, injectable exactly like `repositoryReadFn` (no redesign needed).
4. **Cross-domain call into `checkoutBackend`**: commit methods call the already
   -extracted checkout backend. Redesign: inject the specific checkout operation
   as a narrow function primitive, never the backend object.
5. **`BackendClient.hostPathResult` static**: pure validation helper. Resolved
   cleanly by promoting to a free function in client-support.ts (this part of
   the attempt was correct and is preserved in the redesign).

### Tooling fixes banked from the attempt (in /tmp/extract-domain.py)

- Scanner now regex-literal-aware (`/pattern/` no longer corrupts brace counting)
- Constructor-parameter comma generation fixed
- Static-helper removal must skip return-type object literals when locating the
  body brace (the corruption source in the attempt)

### Recommendation

Do not retry commit extraction until items 1 and 2 are pre-refactored inside
client.ts as standalone slices. Estimated ordering: (a) ComparisonTurnGate
extraction — small, self-contained; (b) transport-dispatch narrowing — 16 sites,
mechanical-ish but needs care; (c) then the cluster extraction becomes the same
shape as the eight already-landed domains.


## Execution status update — BackendClient decomposition complete

The BackendClient decomposition is now executed end-to-end. Final state:

```
client.ts   13.225 -> 5.050 lines (-62%)

extracted modules:
  client-support.ts             types, guards, transports, error helpers
  client-copilot.ts             copilot domain
  client-clone.ts               clone domain
  client-branch.ts              branch lifecycle domain
  client-stash.ts               stash domain
  client-checkout.ts            checkout domain
  client-merge.ts               merge domain
  client-rebase.ts              rebase domain
  client-remote.ts              remote/push/pull/fetch domain
  client-host-integration.ts    terminals/editors/git-config (19 methods)
  client-comparison-session.ts  comparison mutex + snapshot protocol
  client-commit.ts              commit domain — 72 methods, largest cluster
  client-renderer.ts            renderer-scoped ops + renderer dispatch primitive
```

What remains in client.ts is legitimately central: transport plumbing,
repository selection, the request/repositoryRead primitives, wiring
composition, and thin frozen-API delegates (~122 one-line forwarders —
composition, not duplication).

### Hard-won mechanical lessons (for app-store work)

1. Dependency analysis must distinguish real methods from existing delegates
   — the assisted-commit false-positive cluster was a sweep of already-
   extracted delegate forwarders. Filter delegates before clustering.
2. Test spies on internal seams break silently when the call graph moves —
   the fix is uniform: point spies at the extracted instance where the real
   internal calls happen. Assertions on spy call counts are what catch
   vacuous-pass regressions.
3. Private methods swept into a cluster must not receive client delegates.
4. Cross-domain methods captured by name-prefix matching (e.g.
   checkoutDetachedCommit in the commit sweep) must be returned to their
   own backend.
5. Static helpers referenced as `ClassName.staticMethod` create circular
   module references — promote them to free functions in the support module.

### app-store.ts — next target (13.798 lines)

Key discovery: the file already demonstrates its own decomposition pattern —
`tutorialAssessor` (OnboardingTutorialAssessor), `assistedCommits`
(AssistedCommitCoordinator), `gitStoreCache`, `repositoryIndicatorUpdater`
are composed sub-objects. The plan's pilot (tutorial) is already done upstream.
Viable next slices must be chosen by measuring fan-in of candidate method
clusters against the stores/services already injected in the constructor.


## app-store.ts — extraction begun, copilot vertical spec

First slice landed: `copilot-model-selections.ts` (persistence/migration/
scrubbing as pure functions; state ownership stays in AppStore). This is
the proven low-risk shape for this file: extract pure transformations,
keep state central, thin delegates preserve behavior exactly.

### Measured inventory (489 true methods incl. underscore-prefixed)

- Biggest mass is large orchestration methods, not countable clusters:
  loadInitialState(260), _startCopilotConflictResolution(260),
  _generateCommitMessage(249), constructor(186), _commitIncludedChanges(185),
  performPushBranch(173), undoMultiCommitOperationCore(163),
  _resolveConflictsWithCopilot(162), applyCopilotConflictResolutionsCore(150)
- 56 `*Core` workflow methods ≈ 2.249 lines (16% of file) — the assisted-
  commit workflow implementations; AssistedCommitCoordinator already exists
  as their natural composition seam
- Copilot vertical ≈ 1.200+ lines total: 18 cluster methods + the big
  orchestrators above — the most cohesive vertical slice in the file

### Copilot sub-store design spec (next big slice)

State to migrate: selectedCopilotModelsByAccount, copilotModelsByAccount,
copilotQuotaSnapshotsByAccount, byokProviders.
Injected deps: emitUpdate closure, copilotStore reference, accounts accessor.
Frozen projection: getState must emit the identical AppState snapshot shape —
external consumers (app-state.ts, preferences/copilot.tsx, app.tsx) read the
projected fields, never the store internals.
Risk control: migrate state+methods in ONE slice per state field group rather
than all at once; small pure-function extractions of already-thin methods are
NOT worth their churn (measured: syncCopilotModelsFromCache et al are already
minimal delegates of cache reads).


## Copilot vertical state migration — complete (4 slices)

All copilot state ownership is now outside AppStore:

```
copilot-quota-projection.ts     quota snapshot mirror + sync/update/fetch
copilot-models-projection.ts    model-list mirror + sync/update/fetch
copilot-selections-state.ts     selections map + mutation + migration + scrub
copilot-byok-state.ts           BYOK provider list + CRUD with keychain ordering
copilot-model-selections.ts     pure persistence/migration/scrub functions
```

Proven migration pattern (reusable for other app-store verticals):
1. State field moves into a state-owning class with constructor-injected
   accessors (lazy closures, never snapshots) and emitUpdate callback
2. Dispatcher-facing public methods stay as one-line delegates — frozen API
3. getState projection rewires to the state object's getter — snapshot shape
   frozen for external consumers
4. Test fixtures/stubs migrate to the state object (`store['copilotByok']['providers']`)
5. Initialization order in loadInitialState is preserved exactly

### What remains in the copilot vertical (app-store)

The orchestration layer: _startCopilotConflictResolution (~260),
_generateCommitMessage (~249), _resolveConflictsWithCopilot (~162),
applyCopilotConflictResolutionsCore (~150), resolveCopilotModelRequest —
deeply interactive with repository flow, popup stack, and assisted-commit
coordinator. These are the hardest extraction candidates in the file;
they now consume the extracted state objects, so their coupling surface
is smaller than before the migration, but extraction requires careful
per-method reading rather than mechanical transformation.

### app-store overall status

13.798 -> 13.484 lines. The remaining mass is ~490 methods of UI
orchestration. Next viable verticals by the same pattern: repository
state/projection fields, popup management, width/layout preferences
(the loadInitialState repetitive block is idiomatic upstream — do NOT
table-drive it, it fights codebase conventions).
