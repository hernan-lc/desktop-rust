import { AppStore } from '../../lib/stores/app-store'
import { RepositoryStateCache } from '../../lib/stores/repository-state-cache'
import { StatsStore } from '../../lib/stats'
import { CommitStatusStore } from '../../lib/stores/commit-status-store'
import {
  RebaseConflictState,
  isRebaseConflictState,
  CherryPickConflictState,
  MultiCommitOperationConflictState,
} from '../../lib/app-state'
import {
  RebaseResult,
  PushOptions,
  getCommitsBetweenCommits,
  getBranches,
  getRebaseSnapshot,
} from '../../lib/git'
import { getTipSha } from '../../lib/tip'
import { Branch } from '../../models/branch'
import { Commit, ICommitContext, CommitOneLine } from '../../models/commit'
import { ManualConflictResolution } from '../../models/manual-conflict-resolution'
import { PopupType } from '../../models/popup'
import { PullRequest } from '../../models/pull-request'
import {
  Repository,
  RepositoryWithGitHubRepository,
} from '../../models/repository'
import {
  WorkingDirectoryFileChange,
  WorkingDirectoryStatus,
} from '../../models/status'
import { TipState, IValidBranch } from '../../models/tip'
import { Banner, BannerType } from '../../models/banner'
import { MergeTreeResult } from '../../models/merge'
import {
  MultiCommitOperationDetail,
  MultiCommitOperationKind,
  MultiCommitOperationStep,
  MultiCommitOperationStepKind,
} from '../../models/multi-commit-operation'
import { getMultiCommitOperationChooseBranchStep } from '../../lib/multi-commit-operation'
import { MultiCommitOperationFlows } from './multi-commit-operation-flows'
import { CherryPickFlows } from './cherry-pick-flows'
import { DispatcherChanges } from './dispatcher-changes'

/** Rebase, cherry-pick, merge, squash, reorder, and force-push dispatch actions. */
export abstract class DispatcherHistoryOperations extends DispatcherChanges {
  private readonly multiCommitOperationFlows: MultiCommitOperationFlows

  private readonly cherryPickFlows: CherryPickFlows

  public constructor(
    appStore: AppStore,
    repositoryStateManager: RepositoryStateCache,
    statsStore: StatsStore,
    commitStatusStore: CommitStatusStore
  ) {
    super(appStore, repositoryStateManager, statsStore, commitStatusStore)
    this.multiCommitOperationFlows = new MultiCommitOperationFlows(
      appStore,
      repositoryStateManager,
      statsStore,
      (repository, tipWithBranch, beforeChangeSha) =>
        this.addBranchToForcePushList(
          repository,
          tipWithBranch,
          beforeChangeSha
        ),
      (repository, shas, isContiguous) =>
        this.changeCommitSelection(repository, shas, isContiguous),
      popupType => this.closePopup(popupType),
      repository => this.refreshRepository(repository),
      banner => this.setBanner(banner),
      popup => this.showPopup(popup),
      (repository, targetBranch, oldestCommitRef) =>
        this.warnAboutRemoteCommits(repository, targetBranch, oldestCommitRef)
    )
    this.cherryPickFlows = new CherryPickFlows(
      appStore,
      repositoryStateManager,
      statsStore,
      (repository, shas, isContiguous) =>
        this.changeCommitSelection(repository, shas, isContiguous),
      repository => this.refreshRepository(repository),
      popup => this.showPopup(popup),
      (repository, count) =>
        this.multiCommitOperationFlows.completeMultiCommitOperation(
          repository,
          count
        ),
      repository =>
        this.multiCommitOperationFlows.endMultiCommitOperation(repository),
      (repository, operationDetail, targetBranch, commits, originalBranchTip) =>
        this.multiCommitOperationFlows.initializeMultiCommitOperation(
          repository,
          operationDetail,
          targetBranch,
          commits,
          originalBranchTip
        ),
      (repository, step) =>
        this.multiCommitOperationFlows.setMultiCommitOperationStep(
          repository,
          step
        )
    )
  }

  /** Starts a rebase for the given base and target branch. */
  public async rebase(
    repository: Repository,
    baseBranch: Branch,
    targetBranch: Branch
  ): Promise<void> {
    return this.multiCommitOperationFlows.rebase(
      repository,
      baseBranch,
      targetBranch
    )
  }

  public async abortRebase(repository: Repository) {
    return this.multiCommitOperationFlows.abortRebase(repository)
  }

  public async continueRebase(
    kind: MultiCommitOperationKind,
    repository: Repository,
    workingDirectory: WorkingDirectoryStatus,
    conflictsState: RebaseConflictState
  ): Promise<RebaseResult> {
    return this.multiCommitOperationFlows.continueRebase(
      kind,
      repository,
      workingDirectory,
      conflictsState
    )
  }

  public initializeMultiCommitOperationStateCherryPick(
    repository: Repository,
    targetBranch: Branch,
    commits: ReadonlyArray<CommitOneLine>,
    sourceBranch: Branch | null
  ): void {
    return this.cherryPickFlows.initializeMultiCommitOperationStateCherryPick(
      repository,
      targetBranch,
      commits,
      sourceBranch
    )
  }

  public async cherryPick(
    repository: Repository,
    targetBranch: Branch,
    commits: ReadonlyArray<CommitOneLine>,
    sourceBranch: Branch | null
  ): Promise<void> {
    return this.cherryPickFlows.cherryPick(
      repository,
      targetBranch,
      commits,
      sourceBranch
    )
  }

  public async startCherryPickWithBranchName(
    repository: Repository,
    targetBranchName: string,
    startPoint: string | null,
    noTrackOption: boolean = false,
    commits: ReadonlyArray<CommitOneLine>,
    sourceBranch: Branch | null
  ): Promise<void> {
    return this.cherryPickFlows.startCherryPickWithBranchName(
      repository,
      targetBranchName,
      startPoint,
      noTrackOption,
      commits,
      sourceBranch
    )
  }

  public async startCherryPickWithBranch(
    repository: Repository,
    targetBranch: Branch
  ): Promise<void> {
    return this.cherryPickFlows.startCherryPickWithBranch(
      repository,
      targetBranch
    )
  }

  public async startCherryPickWithPullRequest(
    repository: RepositoryWithGitHubRepository,
    pullRequest: PullRequest
  ) {
    return this.cherryPickFlows.startCherryPickWithPullRequest(
      repository,
      pullRequest
    )
  }

  public async continueCherryPick(
    repository: Repository,
    files: ReadonlyArray<WorkingDirectoryFileChange>,
    conflictsState: CherryPickConflictState,
    commits: ReadonlyArray<CommitOneLine>,
    sourceBranch: Branch | null
  ): Promise<void> {
    return this.cherryPickFlows.continueCherryPick(
      repository,
      files,
      conflictsState,
      commits,
      sourceBranch
    )
  }

  public async abortCherryPick(
    repository: Repository,
    sourceBranch: Branch | null
  ) {
    return this.cherryPickFlows.abortCherryPick(repository, sourceBranch)
  }

  public async switchMultiCommitOperationToShowProgress(
    repository: Repository
  ) {
    return this.cherryPickFlows.switchMultiCommitOperationToShowProgress(
      repository
    )
  }

  public setCherryPickProgressFromState(repository: Repository) {
    return this.cherryPickFlows.setCherryPickProgressFromState(repository)
  }

  public async setCherryPickCreateBranchFlowStep(
    repository: Repository,
    targetBranchName: string,
    commits: ReadonlyArray<CommitOneLine>,
    sourceBranch: Branch | null
  ): Promise<void> {
    return this.cherryPickFlows.setCherryPickCreateBranchFlowStep(
      repository,
      targetBranchName,
      commits,
      sourceBranch
    )
  }

  public setMultiCommitOperationTargetBranch(
    repository: Repository,
    targetBranch: Branch
  ): void {
    return this.cherryPickFlows.setMultiCommitOperationTargetBranch(
      repository,
      targetBranch
    )
  }

  public setCherryPickBranchCreated(
    repository: Repository,
    branchCreated: boolean
  ): void {
    return this.cherryPickFlows.setCherryPickBranchCreated(
      repository,
      branchCreated
    )
  }

  public async reorderCommits(
    repository: Repository,
    commitsToReorder: ReadonlyArray<Commit>,
    beforeCommit: Commit | null,
    lastRetainedCommitRef: string | null,
    continueWithForcePush: boolean = false
  ) {
    return this.multiCommitOperationFlows.reorderCommits(
      repository,
      commitsToReorder,
      beforeCommit,
      lastRetainedCommitRef,
      continueWithForcePush
    )
  }

  public async squash(
    repository: Repository,
    toSquash: ReadonlyArray<Commit>,
    squashOnto: Commit,
    lastRetainedCommitRef: string | null,
    commitContext: ICommitContext,
    continueWithForcePush: boolean = false
  ): Promise<void> {
    return this.multiCommitOperationFlows.squash(
      repository,
      toSquash,
      squashOnto,
      lastRetainedCommitRef,
      commitContext,
      continueWithForcePush
    )
  }

  public initializeMultiCommitOperation(
    repository: Repository,
    operationDetail: MultiCommitOperationDetail,
    targetBranch: Branch | null,
    commits: ReadonlyArray<Commit | CommitOneLine>,
    originalBranchTip: string | null
  ) {
    return this.multiCommitOperationFlows.initializeMultiCommitOperation(
      repository,
      operationDetail,
      targetBranch,
      commits,
      originalBranchTip
    )
  }

  public async processMultiCommitOperationRebaseResult(
    kind: MultiCommitOperationKind,
    repository: Repository,
    result: RebaseResult,
    totalNumberOfCommits: number,
    ourBranch: string,
    theirBranch: string
  ): Promise<void> {
    return this.multiCommitOperationFlows.processMultiCommitOperationRebaseResult(
      kind,
      repository,
      result,
      totalNumberOfCommits,
      ourBranch,
      theirBranch
    )
  }

  public handleConflictsDetectedOnError(
    repository: Repository,
    currentBranch: string,
    theirBranch: string
  ) {
    return this.multiCommitOperationFlows.handleConflictsDetectedOnError(
      repository,
      currentBranch,
      theirBranch
    )
  }

  public setMultiCommitOperationStep(
    repository: Repository,
    step: MultiCommitOperationStep
  ): Promise<void> {
    return this.multiCommitOperationFlows.setMultiCommitOperationStep(
      repository,
      step
    )
  }

  public setMultiCommitOperationStepWithCopilotResolution(
    repository: Repository,
    step: MultiCommitOperationStep,
    useCopilotConflictResolution: boolean
  ): void {
    return this.multiCommitOperationFlows.setMultiCommitOperationStepWithCopilotResolution(
      repository,
      step,
      useCopilotConflictResolution
    )
  }

  public endMultiCommitOperation(repository: Repository) {
    return this.multiCommitOperationFlows.endMultiCommitOperation(repository)
  }

  public startMergeBranchOperation(
    repository: Repository,
    isSquash: boolean = false,
    initialBranch?: Branch | null
  ) {
    return this.multiCommitOperationFlows.startMergeBranchOperation(
      repository,
      isSquash,
      initialBranch
    )
  }

  public recordSquashInvoked(isInvokedByContextMenu: boolean): void {
    return this.multiCommitOperationFlows.recordSquashInvoked(
      isInvokedByContextMenu
    )
  }

  public initializeMergeOperation(
    repository: Repository,
    isSquash: boolean,
    sourceBranch: Branch | null
  ) {
    return this.multiCommitOperationFlows.initializeMergeOperation(
      repository,
      isSquash,
      sourceBranch
    )
  }

  /**
   * Check for remote commits that could affect an rebase operation.
   *
   * @param targetBranch    The branch where the rebase takes place.
   * @param oldestCommitRef Ref of the oldest commit involved in the interactive
   *                        rebase, or tip of the base branch in a regular
   *                        rebase. If it's null, the root of the branch will be
   *                        considered.
   */
  private async warnAboutRemoteCommits(
    repository: Repository,
    targetBranch: Branch,
    oldestCommitRef: string | null
  ): Promise<boolean> {
    if (targetBranch.upstream === null) {
      return false
    }

    // if the branch is tracking a remote branch
    const upstreamBranchesMatching = await getBranches(
      repository,
      undefined,
      `refs/remotes/${targetBranch.upstream}`
    )

    if (upstreamBranchesMatching.length === 0) {
      return false
    }

    // At this point, the target branch has an upstream. Therefore, if the
    // rebase goes up to the root commit of the branch, remote commits that will
    // require a force push after the rebase do exist.
    if (oldestCommitRef === null) {
      return true
    }

    // and the remote branch has commits that don't exist on the base branch
    const remoteCommits = await getCommitsBetweenCommits(
      repository,
      oldestCommitRef,
      targetBranch.upstream
    )

    return remoteCommits !== null && remoteCommits.length > 0
  }

  /** Initialize rebase flow to choose branch step **/
  public async showRebaseDialog(
    repository: Repository,
    initialBranch?: Branch | null
  ) {
    const repositoryState = this.repositoryStateManager.get(repository)
    const initialStep = getMultiCommitOperationChooseBranchStep(
      repositoryState,
      initialBranch
    )

    const { tip } = repositoryState.branchesState
    let currentBranch: Branch | null = null

    if (tip.kind === TipState.Valid) {
      currentBranch = tip.branch
    } else {
      throw new Error(
        'Tip is not in a valid state, which is required to start the rebase flow'
      )
    }

    this.initializeMultiCommitOperation(
      repository,
      {
        kind: MultiCommitOperationKind.Rebase,
        sourceBranch: null,
        commits: [],
        currentTip: tip.branch.tip.sha,
      },
      currentBranch,
      [],
      currentBranch.tip.sha
    )

    this.setMultiCommitOperationStep(repository, initialStep)

    this.showPopup({
      type: PopupType.MultiCommitOperation,
      repository,
    })
  }

  /** Initialize and start the rebase operation */
  public async startRebase(
    repository: Repository,
    baseBranch: Branch,
    targetBranch: Branch,
    commits: ReadonlyArray<CommitOneLine>,
    options?: { continueWithForcePush: boolean }
  ): Promise<void> {
    const { askForConfirmationOnForcePush } = this.appStore.getState()

    const hasOverriddenForcePushCheck =
      options !== undefined && options.continueWithForcePush

    const { branchesState } = this.repositoryStateManager.get(repository)
    const originalBranchTip = getTipSha(branchesState.tip)

    this.appStore._initializeMultiCommitOperation(
      repository,
      {
        kind: MultiCommitOperationKind.Rebase,
        commits,
        currentTip: baseBranch.tip.sha,
        sourceBranch: baseBranch,
      },
      targetBranch,
      commits,
      originalBranchTip
    )

    if (askForConfirmationOnForcePush && !hasOverriddenForcePushCheck) {
      const showWarning = await this.warnAboutRemoteCommits(
        repository,
        baseBranch,
        targetBranch.tip.sha
      )

      if (showWarning) {
        this.setMultiCommitOperationStep(repository, {
          kind: MultiCommitOperationStepKind.WarnForcePush,
          targetBranch,
          baseBranch,
          commits,
        })
        return
      }
    }

    await this.rebase(repository, baseBranch, targetBranch)
  }

  /**
   * Initialize and launch the rebase flow for a conflicted repository
   */
  public async launchRebaseOperation(
    repository: Repository,
    targetBranch: string
  ) {
    await this.appStore._loadStatus(repository)

    const repositoryState = this.repositoryStateManager.get(repository)
    const { conflictState } = repositoryState.changesState

    if (conflictState === null || !isRebaseConflictState(conflictState)) {
      return
    }

    const updatedConflictState = {
      ...conflictState,
      targetBranch,
    }

    this.repositoryStateManager.updateChangesState(repository, () => ({
      conflictState: updatedConflictState,
    }))

    const snapshot = await getRebaseSnapshot(repository)
    if (snapshot === null) {
      return
    }

    const { progress, commits } = snapshot
    this.initializeMultiCommitOperation(
      repository,
      {
        kind: MultiCommitOperationKind.Rebase,
        sourceBranch: null,
        commits,
        currentTip: '',
      },
      null,
      commits,
      targetBranch
    )

    this.repositoryStateManager.updateMultiCommitOperationState(
      repository,
      () => ({
        progress,
      })
    )

    const { manualResolutions } = conflictState
    this.setMultiCommitOperationStep(repository, {
      kind: MultiCommitOperationStepKind.ShowConflicts,
      conflictState: {
        kind: 'multiCommitOperation',
        manualResolutions,
        ourBranch: targetBranch,
        theirBranch: undefined,
      },
    })

    this.showPopup({
      type: PopupType.MultiCommitOperation,
      repository,
    })
  }

  private pushWithOptions(repository: Repository, options?: PushOptions) {
    if (options !== undefined && options.forceWithLease) {
      this.dropCurrentBranchFromForcePushList(repository)
    }

    return this.appStore._push(repository, options)
  }

  /** Merge the named branch into the current branch. */
  public mergeBranch(
    repository: Repository,
    branch: Branch,
    mergeStatus: MergeTreeResult | null,
    isSquash: boolean = false
  ): Promise<void> {
    return this.appStore._mergeBranch(repository, branch, mergeStatus, isSquash)
  }

  /**
   * Update the per-repository list of branches that can be force-pushed
   * after a rebase or amend is completed.
   */
  private addBranchToForcePushList = (
    repository: Repository,
    tipWithBranch: IValidBranch,
    beforeChangeSha: string
  ) => {
    this.appStore._addBranchToForcePushList(
      repository,
      tipWithBranch,
      beforeChangeSha
    )
  }

  private dropCurrentBranchFromForcePushList = (repository: Repository) => {
    const currentState = this.repositoryStateManager.get(repository)
    const { forcePushBranches: rebasedBranches, tip } =
      currentState.branchesState

    if (tip.kind !== TipState.Valid) {
      return
    }

    const updatedMap = new Map<string, string>(rebasedBranches)
    updatedMap.delete(tip.branch.nameWithoutRemote)

    this.repositoryStateManager.updateBranchesState(repository, () => ({
      forcePushBranches: updatedMap,
    }))
  }

  /**
   * Update the rebase state to indicate the user has resolved conflicts in the
   * current repository.
   */
  public setConflictsResolved(repository: Repository) {
    return this.appStore._setConflictsResolved(repository)
  }

  /** aborts an in-flight merge and refreshes the repository's status */
  public async abortMerge(repository: Repository) {
    await this.appStore._abortMerge(repository)
    await this.appStore._loadStatus(repository)
  }

  /** aborts an in-flight merge and refreshes the repository's status */
  public async abortSquashMerge(repository: Repository) {
    await this.appStore._abortSquashMerge(repository)
    return this.appStore._refreshRepository(repository)
  }

  /**
   * commits an in-flight merge and shows a banner if successful
   *
   * @param repository
   * @param workingDirectory
   * @param successfulMergeBannerState information for banner to be displayed if merge is successful
   */
  public async finishConflictedMerge(
    repository: Repository,
    workingDirectory: WorkingDirectoryStatus,
    successfulMergeBanner: Banner,
    isSquash: boolean
  ) {
    // get manual resolutions in case there are manual conflicts
    const repositoryState = this.repositoryStateManager.get(repository)
    const { conflictState } = repositoryState.changesState
    if (conflictState === null) {
      // if this doesn't exist, something is very wrong and we shouldn't proceed 😢
      log.error(
        'Conflict state missing during finishConflictedMerge. No merge will be committed.'
      )
      return
    }
    const result = await this.appStore._finishConflictedMerge(
      repository,
      workingDirectory,
      conflictState.manualResolutions
    )
    if (result !== undefined) {
      this.setBanner(successfulMergeBanner)
      if (isSquash) {
        // Squash merge will not hit the normal recording of successful merge in
        // app-store._mergeBranch because it only records there when there are
        // no conflicts. Thus, recordSquashMergeSuccessful is done here in order
        // to capture all successful squash merges under this metric.
        this.statsStore.increment('squashMergeSuccessfulCount')
        this.statsStore.increment('squashMergeSuccessfulWithConflictsCount')
      }
    }
  }

  /**
   *  update the manual resolution method for a file
   */
  public updateManualConflictResolution(
    repository: Repository,
    path: string,
    manualResolution: ManualConflictResolution | null
  ) {
    return this.appStore._updateManualConflictResolution(
      repository,
      path,
      manualResolution
    )
  }

  public async confirmOrForcePush(repository: Repository) {
    const { askForConfirmationOnForcePush } = this.appStore.getState()

    const { branchesState } = this.repositoryStateManager.get(repository)
    const { tip } = branchesState

    if (tip.kind !== TipState.Valid) {
      log.warn(`Could not find a branch to perform force push`)
      return
    }

    const { upstream } = tip.branch

    if (upstream === null) {
      log.warn(`Could not find an upstream branch which will be pushed`)
      return
    }

    if (askForConfirmationOnForcePush) {
      this.showPopup({
        type: PopupType.ConfirmForcePush,
        repository,
        upstreamBranch: upstream,
      })
    } else {
      await this.performForcePush(repository)
    }
  }

  public async performForcePush(repository: Repository) {
    await this.pushWithOptions(repository, {
      forceWithLease: true,
    })

    await this.appStore._loadStatus(repository)
  }

  /** Opens conflicts found banner for part of multi commit operation */
  public onConflictsFoundBanner = (
    repository: Repository,
    operationDescription: string | React.JSX.Element,
    multiCommitOperationConflictState: MultiCommitOperationConflictState
  ) => {
    this.setBanner({
      type: BannerType.ConflictsFound,
      operationDescription,
      onOpenConflictsDialog: async () => {
        const { changesState, multiCommitOperationState } =
          this.repositoryStateManager.get(repository)
        const { conflictState } = changesState

        if (conflictState == null) {
          log.error(
            '[onConflictsFoundBanner] App is in invalid state to so conflicts dialog.'
          )
          return
        }

        if (
          multiCommitOperationState !== null &&
          multiCommitOperationState.operationDetail.kind ===
            MultiCommitOperationKind.CherryPick
        ) {
          // TODO: expanded to other types - not functionally necessary; makes
          // progress dialog more accurate; likely only regular rebase has the
          // state data to also do this; need to evaluate it's importance
          await this.setCherryPickProgressFromState(repository)
        }

        const { manualResolutions } = conflictState

        this.setMultiCommitOperationStep(repository, {
          kind: MultiCommitOperationStepKind.ShowConflicts,
          conflictState: {
            ...multiCommitOperationConflictState,
            manualResolutions,
          },
        })

        this.showPopup({
          type: PopupType.MultiCommitOperation,
          repository,
        })
      },
    })
  }
}
