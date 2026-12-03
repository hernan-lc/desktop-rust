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
