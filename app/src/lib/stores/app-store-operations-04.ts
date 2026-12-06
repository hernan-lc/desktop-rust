import { type IRepositoryGitScope } from '../git/repository-operation'
import { type ResizableWidthKey } from './resizable-widths-state'
import { getDeletedSideFromStatus } from './app-store-utils'
import { backend, type IRemoteBranchDeletionReview } from '../../backend/client'
import { AppMenu, IMenu } from '../../models/app-menu'
import { Branch, BranchType } from '../../models/branch'
import { CloningRepository } from '../../models/cloning-repository'
import { Commit } from '../../models/commit'
import { GitHubRepository } from '../../models/github-repository'
import {
  Repository,
  isRepositoryWithGitHubRepository,
} from '../../models/repository'
import { WorkingDirectoryFileChange } from '../../models/status'
import { TipState } from '../../models/tip'
import { ICommitMessage } from '../../models/commit-message'
import { withRepositoryGitOperation } from '../git/repository-operation'
import { Progress } from '../../models/progress'
import { API } from '../api'
import {
  IRepositoryState,
  isRebaseConflictState,
  isCherryPickConflictState,
  isMergeConflictState,
  IMultiCommitOperationState,
  ConflictState,
} from '../app-state'
import { assertNever } from '../fatal-error'
import {
  getAccountForCopilotConflictResolution,
  getAccountForRepository,
} from '../get-account-for-repository'
import {
  abortMerge,
  abortRebase,
  PushOptions,
  getBranchesDifferingFromUpstream,
  deleteLocalBranch,
  fastForwardBranches,
  setConfigValue,
  removeConfigValue,
} from '../git'
import { toAnonymousMatch, remoteMatchesEndpoint } from '../repository-matching'
import { setNumber, setBoolean } from '../local-storage'
import { enableCopilotConflictResolution } from '../feature-flag'
import { parseRemote } from '../../lib/remote-parsing'
import { MultiCommitOperationKind } from '../../models/multi-commit-operation'
import * as ipcRenderer from '../ipc-renderer'
import { offsetFromNow } from '../offset-from'
import { startTimer } from '../../ui/lib/timing'
import {
  buildConflictContext,
  gatherCommitContext,
  IConflictContextCommit,
  IConflictContextPullRequest,
  IConflictResolutionContext,
} from '../copilot-conflict-context'
import {
  extractPullRequestNumbersFromCommits,
  findPullRequestsByNumbers,
} from '../pull-request-refs'
import {
  MaxPullRequestLookups,
  commitMessageGenerationDisclaimerLastSeenKey,
  commitMessageGenerationButtonClickedKey,
  copilotConflictResolutionDisclaimerLastSeenKey,
  copilotConflictResolutionClickCountKey,
  alwaysUseCopilotForConflictResolutionKey,
} from './app-store-constants'
import { AppStoreOperations03 } from './app-store-operations-03'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations04 extends AppStoreOperations03 {
  protected wireupIpcEventHandlers() {
    ipcRenderer.on('window-state-changed', (_, windowState) => {
      this.windowState = windowState
      this.emitUpdate()
    })

    ipcRenderer.on('zoom-factor-changed', (event: any, zoomFactor: number) => {
      this.onWindowZoomFactorChanged(zoomFactor)
    })

    ipcRenderer.on('app-menu', (_, menu) => this.setAppMenu(menu))
  }

  public async _changeRepositoryAlias(
    repository: Repository,
    newAlias: string | null
  ): Promise<void> {
    return this.repositoriesStore.updateRepositoryAlias(repository, newAlias)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _previewRemoteBranchDeletion(
    repository: Repository,
    branch: Branch
  ): Promise<IRemoteBranchDeletionReview> {
    if (branch.type === BranchType.Remote) {
      if (branch.remoteName === null)
        throw new Error('Cannot determine the remote for this branch')
      return backend().previewRemoteBranchDeletion(
        repository.path,
        branch.remoteName,
        branch.nameWithoutRemote
      )
    }
    if (
      branch.upstreamRemoteName === null ||
      branch.upstreamWithoutRemote === null
    )
      throw new Error('This branch has no remote upstream')
    const target = this.getBranchToCheckoutAfterDelete(branch, repository)
    return backend().previewCombinedBranchDeletion(
      repository.path,
      branch.name,
      branch.tip.sha,
      target?.name ?? null,
      branch.upstreamRemoteName,
      branch.upstreamWithoutRemote
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  /**
   * Deletes the local branch. If the parameter `includeUpstream` is true, the
   * upstream branch will be deleted also.
   */
  protected async deleteLocalBranchAndUpstreamBranch(
    repository: Repository,
    branch: Branch,
    includeUpstream?: boolean
  ): Promise<void> {
    if (includeUpstream === true) {
      throw new Error(
        'Review each push destination before deleting a remote branch'
      )
    }
    await deleteLocalBranch(repository, branch.name, branch.tip.sha)
  }

  protected getBranchToCheckoutAfterDelete(
    branchToDelete: Branch,
    repository: Repository
  ): Branch | null {
    const { branchesState } = this.repositoryStateCache.get(repository)
    const tip = branchesState.tip
    const currentBranch = tip.kind === TipState.Valid ? tip.branch : null
    // if current branch is not the branch being deleted, no need to switch
    // branches
    if (currentBranch !== null && branchToDelete.name !== currentBranch.name) {
      return null
    }

    // If the default branch is null, use the most recent branch excluding the branch
    // the branch to delete as the branch to checkout.
    const branchToCheckout =
      branchesState.defaultBranch ??
      branchesState.recentBranches.find(x => x.name !== branchToDelete.name)

    if (branchToCheckout === undefined) {
      throw new Error(
        `It's not possible to delete the only existing branch in a repository.`
      )
    }

    return branchToCheckout
  }

  protected updatePushPullFetchProgress(
    repository: Repository,
    pushPullFetchProgress: Progress | null
  ) {
    this.repositoryStateCache.update(repository, () => ({
      pushPullFetchProgress,
    }))
    if (this.isSelectedRepository(repository)) {
      this.emitUpdate()
    }
  }

  protected getBranchToPush(
    repository: Repository,
    options?: PushOptions
  ): Branch | undefined {
    if (options?.branch !== undefined) {
      return options?.branch
    }

    const state = this.repositoryStateCache.get(repository)

    const { tip } = state.branchesState

    if (tip.kind === TipState.Unborn) {
      throw new Error('The current branch is unborn.')
    }

    if (tip.kind === TipState.Detached) {
      throw new Error('The current repository is in a detached HEAD state.')
    }

    if (tip.kind === TipState.Valid) {
      return tip.branch
    }

    return
  }

  protected async fastForwardBranches(
    repository: Repository,
    assistedCommit: boolean = false,
    scope?: IRepositoryGitScope
  ) {
    try {
      const eligibleBranches = await getBranchesDifferingFromUpstream(
        repository,
        scope
      )

      await fastForwardBranches(
        repository,
        eligibleBranches,
        !assistedCommit,
        scope
      )
    } catch (e) {
      log.error('Branch fast-forwarding failed', e)
      if (assistedCommit) {
        throw e
      }
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  /**
   * Give a repository without a GitHub association an anonymous one for the
   * endpoint Git is asking credentials for, if its default remote is on that
   * endpoint.
   *
   * Selecting and refreshing a repository only does this for known GitHub
   * hosts. Other GitHub Enterprise Server hosts are recognized when Git asks
   * for credentials, which is also when a remote added outside Desktop is
   * first noticed.
   *
   * This shouldn't be called directly. See `Dispatcher`.
   */
  public async _associateRepositoryWithEndpoint(
    repository: Repository,
    endpoint: string
  ): Promise<Repository> {
    const current = (await this.repositoriesStore.getAll()).find(
      r => r.id === repository.id
    )
    if (current === undefined || current.gitHubRepository !== null) {
      return current ?? repository
    }
    const gitStore = this.gitStoreCache.get(current)
    await gitStore.loadRemotes()
    const remote = gitStore.defaultRemote
    const parsed = remote === null ? null : parseRemote(remote.url)
    if (parsed === null || !remoteMatchesEndpoint(parsed, endpoint)) {
      return current
    }
    return this.setRefreshedGitHubRepository(
      current,
      await this.repositoriesStore.upsertGitHubRepositoryFromMatch(
        toAnonymousMatch(endpoint, parsed.owner, parsed.name)
      )
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _removeCloningRepository(repository: CloningRepository) {
    this.cloningRepositoriesStore.remove(repository)
  }

  public async _closeUnchangedCommitCheckpoint(
    repository: Repository,
    id: string
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    await this.assistedCommits.state.withDestruction(repository.path, () =>
      withRepositoryGitOperation(repository.path, 'mutation', async () => {
        this.assistedCommits.state.assertAvailable(repository)
        await backend().closeUnchangedCommitCheckpoint(repository.path, id)
      })
    )
  }

  public async _forgetPreparedCommitCheckpoint(
    repository: Repository,
    id: string
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    await this.assistedCommits.state.withDestruction(repository.path, () =>
      withRepositoryGitOperation(repository.path, 'mutation', async () => {
        this.assistedCommits.state.assertAvailable(repository)
        await backend().forgetCommitCheckpoint(repository.path, id)
      })
    )
  }

  protected async stopAmendingRepositoryCore(repository: Repository) {
    this.setRepositoryCommitToAmend(repository, null)
  }

  protected setRepositoryCommitToAmend(
    repository: Repository,
    commit: Commit | null
  ) {
    this.repositoryStateCache.update(repository, () => {
      return {
        commitToAmend: commit,
      }
    })

    this.emitUpdate()
  }

  public _endWelcomeFlow(): Promise<void> {
    return this.uiChrome.endWelcomeFlow()
  }

  public _setCommitMessageFocus(focus: boolean) {
    this.uiChrome.setCommitMessageFocus(focus)
  }

  protected setResizableWidth(
    key: ResizableWidthKey,
    width: number
  ): Promise<void> {
    this.resizableWidths.setWidth(key, width)
    this.emitUpdate()

    return Promise.resolve()
  }

  protected resetResizableWidth(key: ResizableWidthKey): Promise<void> {
    this.resizableWidths.resetWidth(key)
    this.emitUpdate()

    return Promise.resolve()
  }

  public _setSidebarWidth(width: number): Promise<void> {
    return this.setResizableWidth('sidebar', width)
  }

  public _resetSidebarWidth(): Promise<void> {
    return this.resetResizableWidth('sidebar')
  }

  public _setBranchDropdownWidth(width: number): Promise<void> {
    return this.setResizableWidth('branchDropdown', width)
  }

  public _resetBranchDropdownWidth(): Promise<void> {
    return this.resetResizableWidth('branchDropdown')
  }

  protected async updateRepositoryCommitterValue(
    repository: Repository,
    key: 'user.name' | 'user.email',
    value: string | null | undefined
  ): Promise<void> {
    if (value === null) {
      await removeConfigValue(repository, key)
    } else if (value !== undefined) {
      await setConfigValue(repository, key, value)
    }
  }

  public _setWorktreeDropdownWidth(width: number): Promise<void> {
    return this.setResizableWidth('worktreeDropdown', width)
  }

  public _resetWorktreeDropdownWidth(): Promise<void> {
    return this.resetResizableWidth('worktreeDropdown')
  }

  public _setPushPullButtonWidth(width: number): Promise<void> {
    return this.setResizableWidth('pushPullButton', width)
  }

  public _resetPushPullButtonWidth(): Promise<void> {
    return this.resetResizableWidth('pushPullButton')
  }

  public _setCommitSummaryWidth(width: number): Promise<void> {
    return this.setResizableWidth('commitSummary', width)
  }

  public _resetCommitSummaryWidth(): Promise<void> {
    return this.resetResizableWidth('commitSummary')
  }

  public _setCommitMessage(
    repository: Repository,
    message: ICommitMessage
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    return gitStore.setCommitMessage(message)
  }

  public _updateCommitMessageGenerationDisclaimerLastSeen(): void {
    this.commitMessageGenerationDisclaimerLastSeen = Date.now()
    setNumber(
      commitMessageGenerationDisclaimerLastSeenKey,
      this.commitMessageGenerationDisclaimerLastSeen
    )
    this.emitUpdate()
  }

  public _setCommitMessageGenerationButtonClicked(): void {
    if (!this.commitMessageGenerationButtonClicked) {
      this.commitMessageGenerationButtonClicked = true
      setBoolean(commitMessageGenerationButtonClickedKey, true)
      this.emitUpdate()
    }
  }

  public _updateCopilotConflictResolutionDisclaimerLastSeen(): void {
    this.copilotConflictResolutionDisclaimerLastSeen = Date.now()
    setNumber(
      copilotConflictResolutionDisclaimerLastSeenKey,
      this.copilotConflictResolutionDisclaimerLastSeen
    )
    this.emitUpdate()
  }

  public _incrementCopilotConflictResolutionClickCount(): void {
    this.copilotConflictResolutionClickCount++
    setNumber(
      copilotConflictResolutionClickCountKey,
      this.copilotConflictResolutionClickCount
    )
    this.emitUpdate()
  }

  public _setAlwaysUseCopilotForConflictResolution(value: boolean): void {
    this.alwaysUseCopilotForConflictResolution = value
    setBoolean(alwaysUseCopilotForConflictResolutionKey, value)
    this.emitUpdate()
  }

  protected shouldAutoRouteToCopilotConflictResolution(
    repository: Repository
  ): boolean {
    return (
      this.alwaysUseCopilotForConflictResolution &&
      enableCopilotConflictResolution() &&
      getAccountForCopilotConflictResolution(this.accounts, repository) !== null
    )
  }

  protected isCopilotConflictDisclaimerFresh(): boolean {
    return (
      this.copilotConflictResolutionDisclaimerLastSeen !== null &&
      offsetFromNow(-30, 'days') <=
        this.copilotConflictResolutionDisclaimerLastSeen
    )
  }

  public async _cancelGenerateCommitMessage(
    repository: Repository
  ): Promise<void> {
    const state = this.repositoryStateCache.get(repository)
    const abortController = state.commitMessageGenerationAbortController
    if (!state.isGeneratingCommitMessage || abortController === null) {
      return
    }

    abortController.abort()
  }

  /**
   * Extract display labels and git refs for both sides of a conflict.
   */
  protected async getConflictLabelsAndRefs(
    repository: Repository,
    conflictState: ConflictState,
    multiCommitOperationState: IMultiCommitOperationState | null
  ): Promise<{
    readonly ourLabel: string
    readonly theirLabel: string
    readonly ourRef: string | undefined
    readonly theirRef: string | undefined
  }> {
    if (isMergeConflictState(conflictState)) {
      const theirBranch = await this.getMergeConflictsTheirBranch(
        repository,
        false,
        multiCommitOperationState
      )
      return {
        ourLabel: conflictState.currentBranch,
        ourRef: conflictState.currentBranch,
        theirLabel: theirBranch ?? 'incoming branch',
        theirRef: theirBranch,
      }
    }

    if (isRebaseConflictState(conflictState)) {
      return {
        ourLabel: conflictState.baseBranch ?? 'current branch',
        ourRef: conflictState.baseBranch,
        theirLabel: conflictState.targetBranch,
        theirRef: conflictState.targetBranch,
      }
    }

    if (isCherryPickConflictState(conflictState)) {
      const sourceBranch =
        multiCommitOperationState !== null &&
        multiCommitOperationState.operationDetail.kind ===
          MultiCommitOperationKind.CherryPick &&
        multiCommitOperationState.operationDetail.sourceBranch !== null
          ? multiCommitOperationState.operationDetail.sourceBranch.name
          : undefined

      return {
        ourLabel: conflictState.targetBranchName,
        ourRef: conflictState.targetBranchName,
        theirLabel: sourceBranch ?? 'cherry-picked commit',
        theirRef: sourceBranch,
      }
    }

    return assertNever(conflictState, 'Unsupported conflict kind')
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  /**
   * Gather the full, display-ready context for a Copilot conflict
   * resolution in a single pass: the conflicted file hunks, the recent
   * commits from both sides (with remote-reachability and github.com
   * links), and the pull requests we can associate with each side.
   *
   * This is the one place context is collected. The same object feeds the
   * Copilot prompt *and* the dialog's summary card, so there's no second
   * pass to re-hydrate the model's cited references.
   *
   * Pull requests are resolved local-cache-first; only numbers we can't
   * find locally are fetched from the API (capped, best-effort) so a
   * merged PR's title and body still reach the prompt.
   */
  protected async gatherConflictResolutionContext(
    repository: Repository,
    labels: {
      readonly ourLabel: string
      readonly theirLabel: string
      readonly ourRef: string | undefined
      readonly theirRef: string | undefined
    },
    conflictedFiles: ReadonlyArray<WorkingDirectoryFileChange>,
    state: IRepositoryState
  ): Promise<IConflictResolutionContext> {
    // Enrich file entries with delete-vs-modify metadata so
    // buildConflictContext includes them instead of skipping.
    const filesWithDeleteInfo = conflictedFiles.map(f => {
      const deletedSide = getDeletedSideFromStatus(f)
      return deletedSide !== undefined
        ? { path: f.path, deletedSide }
        : { path: f.path }
    })

    const contextTimer = startTimer('build conflict context', repository)
    const fileContext = await buildConflictContext(
      labels.ourLabel,
      labels.theirLabel,
      repository.path,
      filesWithDeleteInfo
    )
    contextTimer.done()

    // Best-effort enrichment — never block resolution on these.
    const commitContextTimer = startTimer('gather commit context', repository)
    const commitContext =
      labels.ourRef && labels.theirRef
        ? await gatherCommitContext(
            repository,
            labels.ourRef,
            labels.theirRef
          ).catch(() => null)
        : null
    commitContextTimer.done()

    const ghRepo = isRepositoryWithGitHubRepository(repository)
      ? repository.gitHubRepository
      : null

    // Treat a commit as "on the remote" when it isn't in the git store's
    // local-only set. localCommitSHAs tracks current-branch commits that
    // haven't been pushed yet, so anything else (most notably theirs-side
    // commits that arrived via fetch) is safe to link to github.com.
    const localShas = new Set(
      this.gitStoreCache.get(repository).localCommitSHAs
    )
    const toContextCommit = (commit: Commit): IConflictContextCommit => ({
      sha: commit.sha,
      shortSha: commit.shortSha,
      summary: commit.summary,
      isOnRemote: !localShas.has(commit.sha),
    })

    const currentPullRequest = state.branchesState.currentPullRequest
    const seededPullRequests = new Map<number, IConflictContextPullRequest>()
    if (currentPullRequest !== null) {
      // The current branch's own PR is authoritative from app state and may
      // be merged/closed (and thus absent from the open-PR cache), so seed
      // it directly rather than looking it up.
      seededPullRequests.set(currentPullRequest.pullRequestNumber, {
        number: currentPullRequest.pullRequestNumber,
        title: currentPullRequest.title,
        body: currentPullRequest.body,
      })
    }

    // Mine PR references from *both* sides' commits. Ours-vs-theirs is not a
    // reliable proxy for "which side carries the PRs" — a rebase, for
    // instance, makes ours the branch you're landing onto — so we gather
    // symmetrically and let the model decide what's material.
    const allPrNumbers = new Set<number>([
      ...seededPullRequests.keys(),
      ...extractPullRequestNumbersFromCommits(commitContext?.ourCommits ?? []),
      ...extractPullRequestNumbersFromCommits(
        commitContext?.theirCommits ?? []
      ),
    ])

    const resolved = await this.resolvePullRequestContexts(
      repository,
      ghRepo,
      [...allPrNumbers],
      seededPullRequests
    )

    // Build a deterministic flat list from the input number order.
    const pullRequests = [...allPrNumbers]
      .map(n => resolved.get(n))
      .filter((pr): pr is IConflictContextPullRequest => pr !== undefined)

    return {
      ...fileContext,
      pullRequests,
      ourCommits: (commitContext?.ourCommits ?? []).map(toContextCommit),
      theirCommits: (commitContext?.theirCommits ?? []).map(toContextCommit),
    }
  }

  /**
   * Resolve a set of pull-request numbers into display-ready context,
   * preferring the local cache and falling back to the API for any missing
   * (e.g. merged PRs no longer in the open-PR cache). Capped and
   * best-effort: failures are logged or skipped. `seeded` entries are
   * treated as already resolved and never re-fetched.
   */
  protected async resolvePullRequestContexts(
    repository: Repository,
    ghRepo: GitHubRepository | null,
    numbers: ReadonlyArray<number>,
    seeded: ReadonlyMap<number, IConflictContextPullRequest>
  ): Promise<Map<number, IConflictContextPullRequest>> {
    const byNumber = new Map<number, IConflictContextPullRequest>(seeded)

    const lookups = numbers
      .filter(n => !byNumber.has(n))
      .slice(0, MaxPullRequestLookups)
    if (lookups.length === 0 || !isRepositoryWithGitHubRepository(repository)) {
      return byNumber
    }

    try {
      const allPRs =
        await this.pullRequestCoordinator.getAllPullRequests(repository)
      for (const pr of findPullRequestsByNumbers(lookups, allPRs)) {
        byNumber.set(pr.pullRequestNumber, {
          number: pr.pullRequestNumber,
          title: pr.title,
          body: pr.body,
        })
      }
    } catch (e) {
      log.warn('AppStore: failed to read conflict-side PRs from local cache', e)
    }

    // Fetch anything still missing from the API so merged PRs (no longer in
    // the open-PR cache) still contribute their title and body.
    const missing = lookups.filter(n => !byNumber.has(n))
    if (missing.length > 0 && ghRepo) {
      const account = getAccountForRepository(this.accounts, repository)
      if (account !== null) {
        const api = API.fromAccount(account)
        await Promise.all(
          missing.map(async prNumber => {
            try {
              const apiPr = await api.fetchPullRequest(
                ghRepo.owner.login,
                ghRepo.name,
                String(prNumber)
              )
              if (apiPr) {
                byNumber.set(prNumber, {
                  number: prNumber,
                  title: apiPr.title,
                  body: apiPr.body,
                })
              }
            } catch {
              // Best-effort — skip PRs we can't fetch.
            }
          })
        )
      }
    }

    return byNumber
  }

  /**
   * Cancel the in-flight Copilot conflict resolution for the given repository,
   * if one is running. Fires the stored AbortController so the underlying SDK
   * turn is torn down immediately rather than running to completion in the
   * background.
   *
   * This shouldn't be called directly. See `Dispatcher`.
   */
  public _abortCopilotConflictResolution(repository: Repository): void {
    const state = this.repositoryStateCache.get(repository)
    const controller =
      state.multiCommitOperationState?.copilotResolutionAbortController ?? null

    if (controller !== null) {
      controller.abort()
      this.statsStore.increment('copilotConflictResolutionStoppedCount')
    }
  }

  /**
   * Set the global application menu.
   *
   * This is called in response to the main process emitting an event signalling
   * that the application menu has changed in some way like an item being
   * added/removed or an item having its visibility toggled.
   *
   * This method should not be called by the renderer in any other circumstance
   * than as a directly result of the main-process event.
   *
   */
  protected setAppMenu(menu: IMenu): Promise<void> {
    return this.uiChrome.setAppMenu(menu)
  }

  public _setAppMenuState(
    update: (appMenu: AppMenu) => AppMenu
  ): Promise<void> {
    return this.uiChrome.setAppMenuState(update)
  }

  public _setAccessKeyHighlightState(highlight: boolean): Promise<void> {
    return this.uiChrome.setAccessKeyHighlightState(highlight)
  }

  protected onHookProgress = (repository: Repository) =>
    this.assistedCommits.dialogs.hookProgress(repository)

  protected onHookFailure = (onAborted: () => void) =>
    this.assistedCommits.dialogs.ordinaryHookFailure(onAborted)

  public _setConflictsResolved(repository: Repository) {
    const { multiCommitOperationState } =
      this.repositoryStateCache.get(repository)

    // the operation has already completed.
    if (multiCommitOperationState === null) {
      return
    }

    // an update is not emitted here because there is no need
    // to trigger a re-render at this point

    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        userHasResolvedConflicts: true,
      })
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async abortRebaseCore(repository: Repository) {
    const gitStore = this.gitStoreCache.get(repository)
    return await gitStore.performFailableOperation(() =>
      abortRebase(repository)
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async abortMergeCore(repository: Repository): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    return await gitStore.performFailableOperation(() => abortMerge(repository))
  }

  /** This shouldn't be called directly. See `Dispatcher`. */
}
