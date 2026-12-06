import {
  type IRepositoryGitScope,
  verifyRepositoryGitSpawnFence,
} from '../git/repository-operation'
import { getInitialAction } from './app-store-utils'
import { Branch, IAheadBehind } from '../../models/branch'
import { Commit } from '../../models/commit'
import { Repository } from '../../models/repository'
import {
  CommittedFileChange,
  WorkingDirectoryFileChange,
} from '../../models/status'
import { TipState } from '../../models/tip'
import { withRepositoryGitOperation } from '../git/repository-operation'
import { PopupType } from '../../models/popup'
import {
  CompareAction,
  HistoryTabMode,
  ICompareBranch,
  ICompareToBranch,
  IDisplayHistory,
} from '../app-state'
import { assertNever } from '../fatal-error'
import {
  checkoutBranch,
  getChangedFiles,
  getCommitDiff,
  RebaseResult,
  getBranchAheadBehind,
  getCommitRangeDiff,
  getCommitRangeChangedFiles,
} from '../git'
import { RetryAction } from '../../models/retry-actions'
import { MergeTreeResult } from '../../models/merge'
import { setBoolean, setObject } from '../local-storage'
import { ManualConflictResolution } from '../../models/manual-conflict-resolution'
import { ComputedAction } from '../../models/computed-action'
import {
  abortCherryPick,
  CherryPickResult,
  continueCherryPick,
  getCherryPickSnapshot,
} from '../git/cherry-pick'
import { DragElement } from '../../models/drag-drop'
import { ILastThankYou } from '../../models/last-thank-you'
import { MultiCommitOperationKind } from '../../models/multi-commit-operation'
import { reorder } from '../git/reorder'
import { ICustomIntegration } from '../custom-integration'
import {
  hideWhitespaceInHistoryDiffKey,
  useCustomEditorKey,
  customEditorKey,
  useCustomShellKey,
  customShellKey,
} from './app-store-constants'
import { AppStoreOperations08 } from './app-store-operations-08'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations09 extends AppStoreOperations08 {
  public async _initializeCompare(
    repository: Repository,
    initialAction?: CompareAction,
    scope?: IRepositoryGitScope
  ) {
    return withRepositoryGitOperation(
      repository.path,
      'read',
      () => this.initializeCompareReadCore(repository, initialAction, scope),
      false,
      undefined,
      scope
    )
  }

  protected async initializeCompareReadCore(
    repository: Repository,
    initialAction?: CompareAction,
    scope?: IRepositoryGitScope
  ) {
    const state = this.repositoryStateCache.get(repository)

    const { branchesState, compareState } = state
    const { tip } = branchesState
    const currentBranch = tip.kind === TipState.Valid ? tip.branch : null

    const branches = branchesState.allBranches.filter(
      b => b.name !== currentBranch?.name && !b.isDesktopForkRemoteBranch
    )
    const recentBranches = currentBranch
      ? branchesState.recentBranches.filter(b => b.name !== currentBranch.name)
      : branchesState.recentBranches

    const cachedDefaultBranch = branchesState.defaultBranch

    // only include the default branch when comparing if the user is not on the default branch
    // and it also exists in the repository
    const defaultBranch =
      currentBranch != null &&
      cachedDefaultBranch != null &&
      currentBranch.name !== cachedDefaultBranch.name
        ? cachedDefaultBranch
        : null

    this.repositoryStateCache.updateCompareState(repository, () => ({
      branches,
      recentBranches,
      defaultBranch,
    }))

    const cachedState = compareState.formState
    const action =
      initialAction != null ? initialAction : getInitialAction(cachedState)
    await this._executeCompare(repository, action, scope)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _executeCompare(
    repository: Repository,
    action: CompareAction,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    return withRepositoryGitOperation(
      repository.path,
      'read',
      () => this.executeCompareReadCore(repository, action, scope),
      false,
      undefined,
      scope
    )
  }

  protected async executeCompareReadCore(
    repository: Repository,
    action: CompareAction,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    const kind = action.kind

    if (action.kind === HistoryTabMode.History) {
      const { tip } = gitStore

      let currentSha: string | null = null

      if (tip.kind === TipState.Valid) {
        currentSha = tip.branch.tip.sha
      } else if (tip.kind === TipState.Detached) {
        currentSha = tip.currentSha
      }

      const { compareState } = this.repositoryStateCache.get(repository)
      const { formState, commitSHAs } = compareState
      const previousTip = compareState.tip

      const tipIsUnchanged =
        currentSha !== null &&
        previousTip !== null &&
        currentSha === previousTip

      if (
        tipIsUnchanged &&
        formState.kind === HistoryTabMode.History &&
        commitSHAs.length > 0
      ) {
        // don't refresh the history view here because we know nothing important
        // has changed and we don't want to rebuild this state
        return
      }

      // load initial group of commits for current branch
      const commits = await gitStore.loadCommitBatch('HEAD', 0, scope)

      if (commits === null) {
        return
      }

      const newState: IDisplayHistory = {
        kind: HistoryTabMode.History,
      }

      this.repositoryStateCache.updateCompareState(repository, () => ({
        tip: currentSha,
        formState: newState,
        commitSHAs: commits,
        filterText: '',
        showBranchList: false,
      }))
      await this.updateOrSelectFirstCommit(repository, commits, scope)

      return this.emitUpdate()
    }

    if (action.kind === HistoryTabMode.Compare) {
      return this.updateCompareToBranch(repository, action, scope)
    }

    return assertNever(action, `Unknown action: ${kind}`)
  }

  protected async updateCompareToBranch(
    repository: Repository,
    action: ICompareToBranch,
    scope?: IRepositoryGitScope
  ) {
    const gitStore = this.gitStoreCache.get(repository)

    const comparisonBranch = action.branch
    const compare = await gitStore.getCompareCommits(
      comparisonBranch,
      action.comparisonMode,
      scope
    )

    this.statsStore.increment('branchComparisons')
    const { branchesState } = this.repositoryStateCache.get(repository)

    if (
      branchesState.defaultBranch !== null &&
      comparisonBranch.name === branchesState.defaultBranch.name
    ) {
      this.statsStore.increment('defaultBranchComparisons')
    }

    if (compare == null) {
      return
    }

    const { ahead, behind } = compare
    const aheadBehind = { ahead, behind }

    const commitSHAs = compare.commits.map(commit => commit.sha)

    const newState: ICompareBranch = {
      kind: HistoryTabMode.Compare,
      comparisonBranch,
      comparisonMode: action.comparisonMode,
      aheadBehind,
    }

    this.repositoryStateCache.updateCompareState(repository, () => ({
      formState: newState,
      filterText: comparisonBranch.name,
      commitSHAs,
    }))

    const tip = gitStore.tip

    const loadingMerge: MergeTreeResult = {
      kind: ComputedAction.Loading,
    }

    this.repositoryStateCache.updateCompareState(repository, () => ({
      mergeStatus: loadingMerge,
    }))

    this.emitUpdate()

    await this.updateOrSelectFirstCommit(repository, commitSHAs, scope)

    if (this.currentMergeTreePromise != null) {
      return this.currentMergeTreePromise
    }

    if (tip.kind === TipState.Valid && aheadBehind.behind > 0) {
      this.currentMergeTreePromise = this.setupMergabilityPromise(
        repository,
        tip.branch,
        action.branch
      )
        .then(mergeStatus => {
          this.repositoryStateCache.updateCompareState(repository, () => ({
            mergeStatus,
          }))

          this.emitUpdate()
        })
        .finally(() => {
          this.currentMergeTreePromise = null
        })

      return this.currentMergeTreePromise
    } else {
      this.repositoryStateCache.updateCompareState(repository, () => ({
        mergeStatus: null,
      }))

      return this.emitUpdate()
    }
  }

  public async _loadChangedFilesForCurrentSelection(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    return withRepositoryGitOperation(
      repository.path,
      'read',
      () => this.loadChangedFilesForCurrentSelectionReadCore(repository, scope),
      false,
      undefined,
      scope
    )
  }

  protected async loadChangedFilesForCurrentSelectionReadCore(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    const state = this.repositoryStateCache.get(repository)
    const { commitSelection } = state
    const { shas: currentSHAs, isContiguous } = commitSelection
    if (currentSHAs.length === 0 || (currentSHAs.length > 1 && !isContiguous)) {
      return
    }

    const gitStore = this.gitStoreCache.get(repository)
    const changesetData = await gitStore.performFailableOperation(
      () =>
        currentSHAs.length > 1
          ? getCommitRangeChangedFiles(
              repository,
              this.orderShasByHistory(repository, currentSHAs),
              false,
              scope
            )
          : getChangedFiles(repository, currentSHAs[0], scope),
      undefined,
      scope
    )
    if (!changesetData) {
      return
    }

    // The selection could have changed between when we started loading the
    // changed files and we finished. We might wanna store the changed files per
    // SHA/path.
    if (
      commitSelection.shas.length !== currentSHAs.length ||
      !commitSelection.shas.every((sha, i) => sha === currentSHAs[i])
    ) {
      return
    }

    // if we're selecting a commit for the first time, we should select the
    // first file in the commit and render the diff immediately

    const noFileSelected = commitSelection.file === null

    const firstFileOrDefault =
      noFileSelected && changesetData.files.length
        ? changesetData.files[0]
        : commitSelection.file

    await verifyRepositoryGitSpawnFence(scope)
    this.repositoryStateCache.updateCommitSelection(repository, () => ({
      file: firstFileOrDefault,
      changesetData,
      diff: null,
    }))

    this.emitUpdate()

    if (firstFileOrDefault !== null) {
      await this._changeFileSelection(repository, firstFileOrDefault, scope)
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _changeFileSelection(
    repository: Repository,
    file: CommittedFileChange,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    return withRepositoryGitOperation(
      repository.path,
      'read',
      () => this.changeFileSelectionReadCore(repository, file, scope),
      false,
      undefined,
      scope
    )
  }

  protected async changeFileSelectionReadCore(
    repository: Repository,
    file: CommittedFileChange,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    await verifyRepositoryGitSpawnFence(scope)
    this.repositoryStateCache.updateCommitSelection(repository, () => ({
      file,
      diff: null,
    }))
    this.emitUpdate()

    const stateBeforeLoad = this.repositoryStateCache.get(repository)
    const { shas, isContiguous } = stateBeforeLoad.commitSelection

    if (shas.length === 0) {
      if (__DEV__) {
        throw new Error(
          "No currently selected sha yet we've been asked to switch file selection"
        )
      } else {
        return
      }
    }

    if (shas.length > 1 && !isContiguous) {
      return
    }

    const diff =
      shas.length > 1
        ? await getCommitRangeDiff(
            repository,
            file,
            this.orderShasByHistory(repository, shas),
            this.hideWhitespaceInHistoryDiff
          )
        : await getCommitDiff(
            repository,
            file,
            shas[0],
            this.hideWhitespaceInHistoryDiff
          )

    const stateAfterLoad = this.repositoryStateCache.get(repository)
    const { shas: shasAfter } = stateAfterLoad.commitSelection
    // A whole bunch of things could have happened since we initiated the diff load
    if (
      shasAfter.length !== shas.length ||
      !shas.every((sha, i) => sha === shasAfter[i])
    ) {
      return
    }

    if (!stateAfterLoad.commitSelection.file) {
      return
    }
    if (stateAfterLoad.commitSelection.file.id !== file.id) {
      return
    }

    await verifyRepositoryGitSpawnFence(scope)
    this.repositoryStateCache.updateCommitSelection(repository, () => ({
      diff,
    }))

    this.emitUpdate()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  /**
   * Refresh all the data for the History section.
   *
   * This will be called automatically when appropriate.
   */
  protected async refreshHistorySection(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    const state = this.repositoryStateCache.get(repository)
    const tip = state.branchesState.tip

    if (tip.kind === TipState.Valid) {
      await gitStore.loadLocalCommits(tip.branch, undefined, scope)
    }

    return this.updateOrSelectFirstCommit(
      repository,
      state.compareState.commitSHAs,
      scope
    )
  }

  protected async onSuccessfulCheckout(repository: Repository, branch: Branch) {
    const repositoryState = this.repositoryStateCache.get(repository)
    const { stashEntry } = repositoryState.changesState
    const { defaultBranch } = repositoryState.branchesState

    this.clearBranchProtectionState(repository)

    // Make sure changes or suggested next step are visible after branch checkout
    await this._selectWorkingDirectoryFiles(repository)

    this._initializeCompare(repository, { kind: HistoryTabMode.History })

    if (defaultBranch !== null && branch.name !== defaultBranch.name) {
      this.statsStore.recordNonDefaultBranchCheckout()
    }

    if (stashEntry !== null && !this.hasUserViewedStash) {
      this.statsStore.increment('stashNotViewedAfterCheckoutCount')
    }

    this.hasUserViewedStash = false
  }

  public _setHideWhitespaceInHistoryDiff(
    hideWhitespaceInDiff: boolean,
    repository: Repository,
    file: CommittedFileChange | null
  ): Promise<void> {
    setBoolean(hideWhitespaceInHistoryDiffKey, hideWhitespaceInDiff)
    this.hideWhitespaceInHistoryDiff = hideWhitespaceInDiff

    if (file === null) {
      return this.updateChangesWorkingDirectoryDiff(repository)
    } else {
      return this._changeFileSelection(repository, file)
    }
  }

  /**
   * Checks for uncommitted changes
   *
   * If uncommitted changes exist, ask user to stash, retry provided retry
   * action and return true.
   *
   * If no uncommitted changes, return false.
   *
   * This shouldn't be called directly. See `Dispatcher`.
   */
  public _checkForUncommittedChanges(
    repository: Repository,
    retryAction: RetryAction
  ): boolean {
    const { changesState } = this.repositoryStateCache.get(repository)
    const hasChanges = changesState.workingDirectory.files.length > 0
    if (!hasChanges) {
      return false
    }

    this._showPopup({
      type: PopupType.LocalChangesOverwritten,
      repository,
      retryAction,
      files: changesState.workingDirectory.files.map(f => f.path),
    })

    return true
  }

  /**
   * Attempts to checkout target branch and return it's name after checkout.
   * This is useful if you want the local name when checking out a potentially
   * remote branch during an operation.
   *
   * Note: This does not do any existing changes checking like _checkout does.
   *
   * This shouldn't be called directly. See `Dispatcher`.
   */
  public async _checkoutBranchReturnName(
    repository: Repository,
    targetBranch: Branch
  ): Promise<string | undefined> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.checkoutBranchReturnNameCore(repository, targetBranch)
      )
    })
  }

  protected async checkoutBranchReturnNameCore(
    repository: Repository,
    targetBranch: Branch
  ): Promise<string | undefined> {
    const gitStore = this.gitStoreCache.get(repository)

    const checkoutSuccessful = await this.withRefreshedGitHubRepository(
      repository,
      repository => {
        return gitStore.performFailableOperation(() =>
          checkoutBranch(repository, targetBranch, gitStore.currentRemote)
        )
      }
    )

    if (checkoutSuccessful !== true) {
      return
    }

    const status = await gitStore.loadStatus()
    return status?.currentBranch
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _abortCherryPick(
    repository: Repository,
    sourceBranch: Branch | null
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.abortCherryPickCore(repository, sourceBranch)
      )
    })
  }

  protected async abortCherryPickCore(
    repository: Repository,
    sourceBranch: Branch | null
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)

    await gitStore.performFailableOperation(() => abortCherryPick(repository))

    await this.checkoutBranchIfNotNull(repository, sourceBranch)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _setCherryPickBranchCreated(
    repository: Repository,
    branchCreated: boolean
  ): void {
    const { multiCommitOperationState: opState } =
      this.repositoryStateCache.get(repository)

    if (
      opState === null ||
      opState.operationDetail.kind !== MultiCommitOperationKind.CherryPick
    ) {
      log.error(
        '[setCherryPickBranchCreated] - Not in cherry-pick operation state'
      )
      return
    }

    // An update is not emitted here because there is no need
    // to trigger a re-render at this point. (storing for later)
    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        operationDetail: { ...opState.operationDetail, branchCreated },
      })
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _continueCherryPick(
    repository: Repository,
    files: ReadonlyArray<WorkingDirectoryFileChange>,
    manualResolutions: ReadonlyMap<string, ManualConflictResolution>
  ): Promise<CherryPickResult> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.continueCherryPickCore(repository, files, manualResolutions)
      )
    })
  }

  protected async continueCherryPickCore(
    repository: Repository,
    files: ReadonlyArray<WorkingDirectoryFileChange>,
    manualResolutions: ReadonlyMap<string, ManualConflictResolution>
  ): Promise<CherryPickResult> {
    const progressCallback =
      this.getMultiCommitOperationProgressCallBack(repository)

    const gitStore = this.gitStoreCache.get(repository)
    const result = await gitStore.performFailableOperation(() =>
      continueCherryPick(repository, files, manualResolutions, progressCallback)
    )

    return result || CherryPickResult.Error
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _setCherryPickProgressFromState(repository: Repository) {
    const snapshot = await getCherryPickSnapshot(repository)
    if (snapshot === null) {
      return
    }

    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        progress: snapshot.progress,
      })
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async checkoutBranchIfNotNull(
    repository: Repository,
    sourceBranch: Branch | null
  ) {
    if (sourceBranch === null) {
      return
    }

    const gitStore = this.gitStoreCache.get(repository)
    await this.withRefreshedGitHubRepository(repository, async repository => {
      await gitStore.performFailableOperation(() =>
        checkoutBranch(repository, sourceBranch, gitStore.currentRemote)
      )
    })
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _setDragElement(dragElement: DragElement | null): Promise<void> {
    return this.uiChrome.setDragElement(dragElement)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _getBranchAheadBehind(
    repository: Repository,
    branch: Branch
  ): Promise<IAheadBehind | null> {
    return getBranchAheadBehind(repository, branch)
  }

  public _setLastThankYou(lastThankYou: ILastThankYou) {
    this.uiChrome.setLastThankYou(lastThankYou)
  }

  public _setUseCustomEditor(useCustomEditor: boolean) {
    setBoolean(useCustomEditorKey, useCustomEditor)
    this.useCustomEditor = useCustomEditor
    this.emitUpdate()
  }

  public _setCustomEditor(customEditor: ICustomIntegration) {
    setObject(customEditorKey, customEditor)
    this.customEditor = customEditor
    this.emitUpdate()
  }

  public _setUseCustomShell(useCustomShell: boolean) {
    setBoolean(useCustomShellKey, useCustomShell)
    this.useCustomShell = useCustomShell
    this.emitUpdate()
  }

  public _setCustomShell(customShell: ICustomIntegration) {
    setObject(customShellKey, customShell)
    this.customShell = customShell
    this.emitUpdate()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async reorderCommitsCore(
    repository: Repository,
    commitsToReorder: ReadonlyArray<Commit>,
    beforeCommit: Commit | null,
    lastRetainedCommitRef: string | null
  ): Promise<RebaseResult> {
    if (commitsToReorder.length === 0) {
      log.error('[_reorder] - Unable to reorder. No commits provided.')
      return RebaseResult.Error
    }

    const progressCallback =
      this.getMultiCommitOperationProgressCallBack(repository)
    const gitStore = this.gitStoreCache.get(repository)
    const result = await gitStore.performFailableOperation(() =>
      reorder(
        repository,
        commitsToReorder,
        beforeCommit,
        lastRetainedCommitRef,
        progressCallback
      )
    )

    return result || RebaseResult.Error
  }

  /** This shouldn't be called directly. See `Dispatcher`. */
}
