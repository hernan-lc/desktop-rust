import {
  IMultiCommitOperationState,
  isRebaseConflictState,
  RebaseConflictState,
} from '../../lib/app-state'
import { assertNever } from '../../lib/fatal-error'
import { RebaseResult } from '../../lib/git'
import { sendNonFatalException } from '../../lib/helpers/non-fatal-exception'
import { StatsStore } from '../../lib/stats'
import { AppStore } from '../../lib/stores/app-store'
import { RepositoryStateCache } from '../../lib/stores/repository-state-cache'
import { getTipSha } from '../../lib/tip'
import { Banner, BannerType } from '../../models/banner'
import { Branch } from '../../models/branch'
import { Commit, CommitOneLine, ICommitContext } from '../../models/commit'
import {
  MultiCommitOperationDetail,
  MultiCommitOperationKind,
  MultiCommitOperationStep,
  MultiCommitOperationStepKind,
} from '../../models/multi-commit-operation'
import { Popup, PopupType } from '../../models/popup'
import { Repository } from '../../models/repository'
import { RetryAction, RetryActionType } from '../../models/retry-actions'
import { WorkingDirectoryStatus } from '../../models/status'
import { IValidBranch, TipState } from '../../models/tip'

/** Rebase, reorder, squash, and merge operation workflows. */
export class MultiCommitOperationFlows {
  public constructor(
    private readonly appStore: AppStore,
    private readonly repositoryStateManager: RepositoryStateCache,
    private readonly statsStore: StatsStore,
    private readonly addBranchToForcePushList: (
      repository: Repository,
      tipWithBranch: IValidBranch,
      beforeChangeSha: string
    ) => void,
    private readonly changeCommitSelection: (
      repository: Repository,
      shas: ReadonlyArray<string>,
      isContiguous: boolean
    ) => void,
    private readonly closePopup: (popupType?: PopupType) => void,
    private readonly refreshRepository: (
      repository: Repository
    ) => Promise<void>,
    private readonly setBanner: (banner: Banner) => void,
    private readonly showPopup: (popup: Popup) => Promise<void>,
    private readonly warnAboutRemoteCommits: (
      repository: Repository,
      targetBranch: Branch,
      oldestCommitRef: string | null
    ) => Promise<boolean>
  ) {}

  /** Starts a rebase for the given base and target branch */
  public async rebase(
    repository: Repository,
    baseBranch: Branch,
    targetBranch: Branch
  ): Promise<void> {
    const { branchesState, multiCommitOperationState } =
      this.repositoryStateManager.get(repository)

    if (
      multiCommitOperationState == null ||
      multiCommitOperationState.operationDetail.kind !==
        MultiCommitOperationKind.Rebase
    ) {
      return
    }
    const { commits } = multiCommitOperationState.operationDetail

    const beforeSha = getTipSha(branchesState.tip)

    log.info(
      `[rebase] starting rebase for ${targetBranch.name} at ${beforeSha}`
    )
    log.info(
      `[rebase] to restore the previous state if this completed rebase is unsatisfactory:`
    )
    log.info(`[rebase] - git checkout ${targetBranch.name}`)
    log.info(`[rebase] - git reset ${beforeSha} --hard`)

    const result = await this.appStore._rebase(
      repository,
      baseBranch,
      targetBranch
    )

    await this.appStore._loadStatus(repository)

    const stateAfter = this.repositoryStateManager.get(repository)
    const { tip } = stateAfter.branchesState
    const afterSha = getTipSha(tip)

    log.info(
      `[rebase] completed rebase - got ${result} and on tip ${afterSha} - kind ${tip.kind}`
    )

    if (result === RebaseResult.ConflictsEncountered) {
      const { conflictState } = stateAfter.changesState
      if (conflictState === null) {
        log.warn(
          `[rebase] conflict state after rebase is null - unable to continue`
        )
        return
      }

      if (!isRebaseConflictState(conflictState)) {
        log.warn(
          `[rebase] conflict state after rebase is not rebase conflicts - unable to continue`
        )
        return
      }

      return this.startMultiCommitOperationConflictFlow(
        MultiCommitOperationKind.Rebase,
        repository,
        baseBranch.name,
        targetBranch.name
      )
    } else if (result === RebaseResult.AlreadyUpToDate) {
      if (tip.kind !== TipState.Valid) {
        log.warn(
          `[rebase] tip after already up to date is ${tip.kind} but this should be a valid tip if the rebase completed without error`
        )
        return
      }

      const { operationDetail } = multiCommitOperationState
      const { sourceBranch } = operationDetail

      const ourBranch = targetBranch !== null ? targetBranch.name : ''
      const theirBranch = sourceBranch !== null ? sourceBranch.name : ''

      const banner: Banner = {
        type: BannerType.BranchAlreadyUpToDate,
        ourBranch,
        theirBranch,
      }

      this.statsStore.increment('rebaseWithBranchAlreadyUpToDateCount')

      this.setBanner(banner)
      this.endMultiCommitOperation(repository)
      await this.refreshRepository(repository)
    } else if (result === RebaseResult.CompletedWithoutError) {
      if (tip.kind !== TipState.Valid) {
        log.warn(
          `[rebase] tip after completing rebase is ${tip.kind} but this should be a valid tip if the rebase completed without error`
        )
        return
      }

      this.statsStore.increment('rebaseSuccessWithoutConflictsCount')
      await this.completeMultiCommitOperation(repository, commits.length)
    } else if (result === RebaseResult.Error) {
      // we were unable to successfully start the rebase, and an error should
      // be shown through the default error handling infrastructure, so we can
      // just abandon the rebase for now
      this.endMultiCommitOperation(repository)
    }
  }

  /** Abort the current rebase and refreshes the repository status */
  public async abortRebase(repository: Repository) {
    await this.appStore._abortRebase(repository)
    await this.appStore._loadStatus(repository)
    await this.refreshRepository(repository)
  }

  /**
   * Continue with the rebase after the user has resolved all conflicts with
   * tracked files in the working directory.
   */
  public async continueRebase(
    kind: MultiCommitOperationKind,
    repository: Repository,
    workingDirectory: WorkingDirectoryStatus,
    conflictsState: RebaseConflictState
  ): Promise<RebaseResult> {
    const stateBefore = this.repositoryStateManager.get(repository)
    const { manualResolutions } = conflictsState

    const beforeSha = getTipSha(stateBefore.branchesState.tip)

    log.info(`[continueRebase] continuing rebase for ${beforeSha}`)

    const result = await this.appStore._continueRebase(
      repository,
      workingDirectory,
      manualResolutions
    )

    // At this point, given continueRebase was invoked, we can assume that the
    // rebase encountered some conflicts and they have been resolved. Getting
    // now a CompletedWithoutError result means that the rebase has completed
    // successfully and there aren't more conflicts to resolve, therefore we can
    // track this as a successful rebase with conflicts.
    if (result === RebaseResult.CompletedWithoutError) {
      this.statsStore.recordOperationSuccessfulWithConflicts(kind)
    }

    await this.appStore._loadStatus(repository)

    const stateAfter = this.repositoryStateManager.get(repository)
    const { tip } = stateAfter.branchesState
    const afterSha = getTipSha(tip)

    log.info(
      `[continueRebase] completed rebase - got ${result} and on tip ${afterSha} - kind ${tip.kind}`
    )

    return result
  }

  public async reorderCommits(
    repository: Repository,
    commitsToReorder: ReadonlyArray<Commit>,
    beforeCommit: Commit | null,
    lastRetainedCommitRef: string | null,
    continueWithForcePush: boolean = false
  ) {
    const retry: RetryAction = {
      type: RetryActionType.Reorder,
      repository,
      commitsToReorder,
      beforeCommit,
      lastRetainedCommitRef,
    }

    if (this.appStore._checkForUncommittedChanges(repository, retry)) {
      return
    }

    const stateBefore = this.repositoryStateManager.get(repository)
    const { tip } = stateBefore.branchesState

    if (tip.kind !== TipState.Valid) {
      log.info(`[reorder] - invalid tip state - could not perform reorder.`)
      return
    }

    this.statsStore.increment('reorderStartedCount')

    if (commitsToReorder.length > 1) {
      this.statsStore.increment('reorderMultipleCommitsCount')
    }

    this.appStore._initializeMultiCommitOperation(
      repository,
      {
        kind: MultiCommitOperationKind.Reorder,
        lastRetainedCommitRef,
        beforeCommit,
        commits: commitsToReorder,
        currentTip: tip.branch.tip.sha,
      },
      tip.branch,
      commitsToReorder,
      tip.branch.tip.sha
    )

    this.showPopup({
      type: PopupType.MultiCommitOperation,
      repository,
    })

    this.appStore._setMultiCommitOperationUndoState(repository, tip)

    const { askForConfirmationOnForcePush } = this.appStore.getState()

    if (askForConfirmationOnForcePush && !continueWithForcePush) {
      const showWarning = await this.warnAboutRemoteCommits(
        repository,
        tip.branch,
        lastRetainedCommitRef
      )

      if (showWarning) {
        this.setMultiCommitOperationStep(repository, {
          kind: MultiCommitOperationStepKind.WarnForcePush,
          targetBranch: tip.branch,
          baseBranch: tip.branch,
          commits: commitsToReorder,
        })
        return
      }
    }

    const result = await this.appStore._reorderCommits(
      repository,
      commitsToReorder,
      beforeCommit,
      lastRetainedCommitRef
    )

    this.logHowToRevertMultiCommitOperation(
      MultiCommitOperationKind.Reorder,
      tip
    )

    return this.processMultiCommitOperationRebaseResult(
      MultiCommitOperationKind.Reorder,
      repository,
      result,
      commitsToReorder.length,
      tip.branch.name,
      `${MultiCommitOperationKind.Reorder.toLowerCase()} commit`
    )
  }

  /**
   * Starts a squash
   *
   * @param toSquash - commits to squash onto another commit
   * @param squashOnto  - commit to squash the `toSquash` commits onto
   * @param lastRetainedCommitRef - commit ref of commit before commits in
   * squash or null if a commit to squash is root (first in history) of the
   * branch
   * @param commitContext - to build the commit message from
   */
  public async squash(
    repository: Repository,
    toSquash: ReadonlyArray<Commit>,
    squashOnto: Commit,
    lastRetainedCommitRef: string | null,
    commitContext: ICommitContext,
    continueWithForcePush: boolean = false
  ): Promise<void> {
    const retry: RetryAction = {
      type: RetryActionType.Squash,
      repository,
      toSquash,
      squashOnto,
      lastRetainedCommitRef,
      commitContext,
    }

    if (this.appStore._checkForUncommittedChanges(repository, retry)) {
      return
    }

    const stateBefore = this.repositoryStateManager.get(repository)
    const { tip } = stateBefore.branchesState

    if (tip.kind !== TipState.Valid) {
      log.info(`[squash] - invalid tip state - could not perform squash.`)
      return
    }

    if (toSquash.length > 1) {
      this.statsStore.increment('squashMultipleCommitsInvokedCount')
    }

    this.initializeMultiCommitOperation(
      repository,
      {
        kind: MultiCommitOperationKind.Squash,
        lastRetainedCommitRef,
        commitContext,
        targetCommit: squashOnto,
        commits: toSquash,
        currentTip: tip.branch.tip.sha,
      },
      tip.branch,
      toSquash,
      tip.branch.tip.sha
    )

    this.closePopup(PopupType.CommitMessage)
    this.showPopup({
      type: PopupType.MultiCommitOperation,
      repository,
    })

    this.appStore._setMultiCommitOperationUndoState(repository, tip)

    const { askForConfirmationOnForcePush } = this.appStore.getState()

    if (askForConfirmationOnForcePush && !continueWithForcePush) {
      const showWarning = await this.warnAboutRemoteCommits(
        repository,
        tip.branch,
        lastRetainedCommitRef
      )

      if (showWarning) {
        this.setMultiCommitOperationStep(repository, {
          kind: MultiCommitOperationStepKind.WarnForcePush,
          targetBranch: tip.branch,
          baseBranch: tip.branch,
          commits: toSquash,
        })
        return
      }
    }

    const result = await this.appStore._squash(
      repository,
      toSquash,
      squashOnto,
      lastRetainedCommitRef,
      commitContext
    )

    this.logHowToRevertMultiCommitOperation(
      MultiCommitOperationKind.Squash,
      tip
    )

    return this.processMultiCommitOperationRebaseResult(
      MultiCommitOperationKind.Squash,
      repository,
      result,
      toSquash.length + 1,
      tip.branch.name,
      `${MultiCommitOperationKind.Squash.toLowerCase()} commit`
    )
  }

  public initializeMultiCommitOperation(
    repository: Repository,
    operationDetail: MultiCommitOperationDetail,
    targetBranch: Branch | null,
    commits: ReadonlyArray<Commit | CommitOneLine>,
    originalBranchTip: string | null
  ) {
    this.appStore._initializeMultiCommitOperation(
      repository,
      operationDetail,
      targetBranch,
      commits,
      originalBranchTip
    )
  }

  private logHowToRevertMultiCommitOperation(
    kind: MultiCommitOperationKind,
    tip: IValidBranch
  ) {
    const operation = kind.toLocaleLowerCase()
    const beforeSha = getTipSha(tip)
    log.info(
      `[${operation}] starting rebase for ${tip.branch.name} at ${beforeSha}`
    )
    log.info(
      `[${operation}] to restore the previous state if this completed rebase is unsatisfactory:`
    )
    log.info(`[${operation}] - git checkout ${tip.branch.name}`)
    log.info(`[${operation}] - git reset ${beforeSha} --hard`)
  }

  /**
   * Processes the multi commit operation result
   *  1. Completes the operation with banner if successful.
   *  2. Moves operation flow to conflicts handler.
   *  3. Handles errors.
   *
   * @param totalNumberOfCommits  Total number of commits involved in the
   *                              operation. For example, if you squash one
   *                              commit onto another, there are 2 commits
   *                              involved.
   */
  public async processMultiCommitOperationRebaseResult(
    kind: MultiCommitOperationKind,
    repository: Repository,
    result: RebaseResult,
    totalNumberOfCommits: number,
    ourBranch: string,
    theirBranch: string
  ): Promise<void> {
    // This will update the conflict state of the app. This is needed to start
    // conflict flow if squash results in conflict.
    const status = await this.appStore._loadStatus(repository)
    switch (result) {
      case RebaseResult.AlreadyUpToDate:
        sendNonFatalException(
          'rebaseConflictsWithBranchAlreadyUpToDate',
          new Error(
            `processMultiCommitOperationRebaseResult was invoked (which means Desktop went into a conflicts-found state) but the branch was already up-to-date, so there couldn't be any conflicts at all`
          )
        )
        break
      case RebaseResult.CompletedWithoutError:
        if (status !== null && status.currentTip !== undefined) {
          // This sets the history to the current tip
          // TODO: Look at history back to last retained commit and search for
          // squashed commit based on new commit message ... if there is more
          // than one, just take the most recent. (not likely?)
          await this.changeCommitSelection(
            repository,
            [status.currentTip],
            true
          )
        }

        await this.completeMultiCommitOperation(
          repository,
          totalNumberOfCommits
        )
        break
      case RebaseResult.ConflictsEncountered:
        await this.refreshRepository(repository)
        this.startMultiCommitOperationConflictFlow(
          kind,
          repository,
          ourBranch,
          theirBranch
        )
        break
      default:
        // TODO: clear state
        this.appStore._closePopup()
    }
  }

  /**
   * Obtains the current app conflict state and switches multi commit operation
   * to show conflicts step
   */
  private startMultiCommitOperationConflictFlow(
    kind: MultiCommitOperationKind,
    repository: Repository,
    ourBranch: string,
    theirBranch: string
  ): void {
    const {
      changesState: { conflictState },
    } = this.repositoryStateManager.get(repository)

    if (conflictState === null) {
      log.error(
        '[startMultiCommitOperationConflictFlow] - conflict state was null - unable to continue'
      )
      this.endMultiCommitOperation(repository)
      return
    }

    const { manualResolutions } = conflictState
    this.setMultiCommitOperationStep(repository, {
      kind: MultiCommitOperationStepKind.ShowConflicts,
      conflictState: {
        kind: 'multiCommitOperation',
        manualResolutions,
        ourBranch,
        theirBranch,
      },
    })

    this.statsStore.recordOperationConflictsEncounteredCount(kind)

    this.showPopup({
      type: PopupType.MultiCommitOperation,
      repository,
    })
  }

  /**
   * Wrap multi commit operation actions
   * - closes popups
   * - refreshes repo (so changes appear in history)
   * - sets success banner
   * - end operation state
   */
  public async completeMultiCommitOperation(
    repository: Repository,
    count: number
  ): Promise<void> {
    this.closePopup()

    const {
      branchesState: { tip },
      multiCommitOperationState: mcos,
    } = this.repositoryStateManager.get(repository)

    if (mcos === null) {
      log.error(
        '[completeMultiCommitOperation] - No multi commit operation to complete.'
      )
      return
    }

    const { operationDetail, originalBranchTip } = mcos
    const { kind } = operationDetail
    const banner = this.getMultiCommitOperationSuccessBanner(
      repository,
      count,
      mcos
    )

    this.setBanner(banner)

    if (
      tip.kind === TipState.Valid &&
      originalBranchTip !== null &&
      kind !== MultiCommitOperationKind.CherryPick
    ) {
      this.addBranchToForcePushList(repository, tip, originalBranchTip)
    }

    this.statsStore.recordOperationSuccessful(kind)

    this.endMultiCommitOperation(repository)
    await this.refreshRepository(repository)
  }

  private getMultiCommitOperationSuccessBanner(
    repository: Repository,
    count: number,
    mcos: IMultiCommitOperationState
  ): Banner {
    const { operationDetail, targetBranch } = mcos
    const { kind } = operationDetail

    const bannerBase = {
      count,
      onUndo: () => {
        this.undoMultiCommitOperation(mcos, repository, count)
      },
    }

    let banner: Banner
    switch (kind) {
      case MultiCommitOperationKind.Squash:
        banner = { ...bannerBase, type: BannerType.SuccessfulSquash }
        break
      case MultiCommitOperationKind.Reorder:
        banner = { ...bannerBase, type: BannerType.SuccessfulReorder }
        break
      case MultiCommitOperationKind.CherryPick:
        banner = {
          ...bannerBase,
          type: BannerType.SuccessfulCherryPick,
          targetBranchName: targetBranch !== null ? targetBranch.name : '',
        }
        break
      case MultiCommitOperationKind.Rebase:
        const { sourceBranch } = operationDetail
        banner = {
          type: BannerType.SuccessfulRebase,
          targetBranch: targetBranch !== null ? targetBranch.name : '',
          baseBranch: sourceBranch !== null ? sourceBranch.name : undefined,
        }
        break
      case MultiCommitOperationKind.Merge:
        throw new Error(`Unexpected multi commit operation kind ${kind}`)
      default:
        assertNever(kind, `Unsupported multi operation kind ${kind}`)
    }

    return banner
  }

  /**
   * This method will perform a hard reset back to the tip of the branch before
   * the multi commit operation happened.
   */
  private async undoMultiCommitOperation(
    mcos: IMultiCommitOperationState,
    repository: Repository,
    commitsCount: number
  ): Promise<boolean> {
    const result = await this.appStore._undoMultiCommitOperation(
      mcos,
      repository,
      commitsCount
    )

    if (result) {
      this.statsStore.recordOperationUndone(mcos.operationDetail.kind)
    }

    return result
  }

  public handleConflictsDetectedOnError(
    repository: Repository,
    currentBranch: string,
    theirBranch: string
  ) {
    return this.appStore._handleConflictsDetectedOnError(
      repository,
      currentBranch,
      theirBranch
    )
  }

  /**
   * This method is to update the multi operation state to move it along in
   * steps.
   */
  public setMultiCommitOperationStep(
    repository: Repository,
    step: MultiCommitOperationStep
  ): Promise<void> {
    return this.appStore._setMultiCommitOperationStep(repository, step)
  }

  /**
   * Atomically transition the multi commit operation step and set the
   * useCopilotConflictResolution flag in a single store update.
   */
  public setMultiCommitOperationStepWithCopilotResolution(
    repository: Repository,
    step: MultiCommitOperationStep,
    useCopilotConflictResolution: boolean
  ): void {
    this.appStore._setMultiCommitOperationStepWithCopilotResolution(
      repository,
      step,
      useCopilotConflictResolution
    )
  }

  /** Method to clear multi commit operation state. */
  public endMultiCommitOperation(repository: Repository) {
    this.appStore._endMultiCommitOperation(repository)
  }

  public startMergeBranchOperation(
    repository: Repository,
    isSquash: boolean = false,
    initialBranch?: Branch | null
  ) {
    const { branchesState } = this.repositoryStateManager.get(repository)
    const { defaultBranch, allBranches, recentBranches, tip } = branchesState
    let currentBranch: Branch | null = null

    if (tip.kind === TipState.Valid) {
      currentBranch = tip.branch
    } else {
      throw new Error(
        'Tip is not in a valid state, which is required to start the merge operation'
      )
    }

    this.initializeMergeOperation(repository, isSquash, null)

    this.setMultiCommitOperationStep(repository, {
      kind: MultiCommitOperationStepKind.ChooseBranch,
      defaultBranch,
      currentBranch,
      allBranches,
      recentBranches,
      initialBranch: initialBranch !== null ? initialBranch : undefined,
    })

    this.showPopup({
      type: PopupType.MultiCommitOperation,
      repository,
    })
  }

  /** Records the squash that a squash has been invoked by either drag and drop or context menu */
  public recordSquashInvoked(isInvokedByContextMenu: boolean): void {
    if (isInvokedByContextMenu) {
      this.statsStore.increment('squashViaContextMenuInvokedCount')
    } else {
      this.statsStore.increment('squashViaDragAndDropInvokedCount')
    }
  }

  public initializeMergeOperation(
    repository: Repository,
    isSquash: boolean,
    sourceBranch: Branch | null
  ) {
    const {
      branchesState: { tip },
    } = this.repositoryStateManager.get(repository)

    let currentBranch: Branch | null = null

    if (tip.kind === TipState.Valid) {
      currentBranch = tip.branch
    } else {
      throw new Error(
        'Tip is not in a valid state, which is required to initialize the merge operation'
      )
    }

    this.initializeMultiCommitOperation(
      repository,
      {
        kind: MultiCommitOperationKind.Merge,
        isSquash,
        sourceBranch,
      },
      currentBranch,
      [],
      currentBranch.tip.sha
    )
  }
}
