import { type IRepositoryGitScope } from '../git/repository-operation'
import { getCopilotAccountCacheKey } from './copilot-store'
import { getConflictResolutionModelDisplay } from '../copilot/conflict-resolution-model'
import { Repository } from '../../models/repository'
import { TipState } from '../../models/tip'
import { PopupType } from '../../models/popup'
import {
  isRebaseConflictState,
  isCherryPickConflictState,
  isMergeConflictState,
} from '../app-state'
import { assertNever } from '../fatal-error'
import { getAccountForCopilotConflictResolution } from '../get-account-for-repository'
import { IStatusResult, getRepositoryType } from '../git'
import { updateConflictState } from './updates/changes-state'
import { BannerType } from '../../models/banner'
import { sendNonFatalException } from '../helpers/non-fatal-exception'
import { CopilotConflictResolutionError } from '../copilot-conflict-resolution-error'
import { ErrorWithMetadata } from '../error-with-metadata'
import {
  MultiCommitOperationKind,
  MultiCommitOperationStepKind,
} from '../../models/multi-commit-operation'
import { isConflictsFlow } from '../multi-commit-operation'
import { offsetFromNow } from '../offset-from'
import { AppStoreOperations11 } from './app-store-operations-11'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations12 extends AppStoreOperations11 {
  public async _loadStatus(
    repository: Repository,
    clearPartialState: boolean = false,
    propagateErrors: boolean = false,
    scope?: IRepositoryGitScope
  ): Promise<IStatusResult | null> {
    return this.assistedCommits.readers.loadStatus(
      repository,
      clearPartialState,
      propagateErrors,
      async () => {
        const status = await this.gitStoreCache
          .get(repository)
          .loadStatus({ propagateErrors, scope })
        this.updateSidebarIndicator(repository, status)
        if (status === null) {
          this.emitUpdate()
        }
        return status
      },
      status => this.publishRepositoryStatus(repository, status),
      false,
      scope
    )
  }

  protected async publishRepositoryStatus(
    repository: Repository,
    status: IStatusResult
  ): Promise<void> {
    this.repositoryStateCache.updateChangesState(repository, state => ({
      conflictState: updateConflictState(state, status, this.statsStore),
    }))

    this.updateMultiCommitOperationConflictsIfFound(repository)
    await this.initializeMultiCommitOperationIfConflictsFound(
      repository,
      status
    )

    if (this.isSelectedRepository(repository)) {
      this._triggerConflictsFlow(repository, status)
    }

    this.emitUpdate()
  }

  protected async _triggerConflictsFlow(
    repository: Repository,
    status: IStatusResult
  ) {
    const state = this.repositoryStateCache.get(repository)
    const {
      changesState: { conflictState },
      multiCommitOperationState,
    } = state

    if (conflictState === null) {
      this.clearConflictsFlowVisuals(state)
      return
    }

    if (multiCommitOperationState === null) {
      return
    }

    const displayingBanner =
      this.uiChrome.currentBanner !== null &&
      this.uiChrome.currentBanner.type === BannerType.ConflictsFound

    if (
      displayingBanner ||
      isConflictsFlow(
        this.popupManager.areTherePopupsOfType(PopupType.MultiCommitOperation),
        multiCommitOperationState
      )
    ) {
      return
    }

    const { manualResolutions } = conflictState
    let ourBranch, theirBranch

    if (isMergeConflictState(conflictState)) {
      theirBranch = await this.getMergeConflictsTheirBranch(
        repository,
        status.squashMsgFound,
        multiCommitOperationState
      )
      ourBranch = conflictState.currentBranch
    } else if (isRebaseConflictState(conflictState)) {
      theirBranch = conflictState.targetBranch
      ourBranch = conflictState.baseBranch
    } else if (isCherryPickConflictState(conflictState)) {
      if (
        multiCommitOperationState !== null &&
        multiCommitOperationState.operationDetail.kind ===
          MultiCommitOperationKind.CherryPick &&
        multiCommitOperationState.operationDetail.sourceBranch !== null
      ) {
        theirBranch =
          multiCommitOperationState.operationDetail.sourceBranch.name
      }
      ourBranch = conflictState.targetBranchName
    } else {
      assertNever(conflictState, `Unsupported conflict kind`)
    }

    this.statsStore.increment('mergeConflictFromExplicitMergeCount')

    const mcoConflictState = {
      kind: 'multiCommitOperation' as const,
      manualResolutions,
      ourBranch,
      theirBranch,
    }

    const useCopilot = multiCommitOperationState.useCopilotConflictResolution
    const autoRoute =
      !useCopilot && this.shouldAutoRouteToCopilotConflictResolution(repository)

    if (autoRoute && this.isCopilotConflictDisclaimerFresh()) {
      // Global pref is on and disclaimer is fresh — go straight to Copilot.
      this._setMultiCommitOperationStepWithCopilotResolution(
        repository,
        {
          kind: MultiCommitOperationStepKind.ShowCopilotConflictsLoading,
          conflictState: mcoConflictState,
        },
        true
      )

      this._showPopup({
        type: PopupType.MultiCommitOperation,
        repository,
      })

      await this._startCopilotConflictResolution(repository)
    } else if (useCopilot) {
      this._setMultiCommitOperationStep(repository, {
        kind: MultiCommitOperationStepKind.ShowCopilotConflictsLoading,
        conflictState: mcoConflictState,
      })

      this._showPopup({
        type: PopupType.MultiCommitOperation,
        repository,
      })

      // Auto-route to Copilot: the user previously opted into Copilot
      // resolution during this operation, so skip the manual dialog.
      await this._startCopilotConflictResolution(repository)
    } else {
      this._setMultiCommitOperationStep(repository, {
        kind: MultiCommitOperationStepKind.ShowConflicts,
        conflictState: mcoConflictState,
      })

      this._showPopup({
        type: PopupType.MultiCommitOperation,
        repository,
      })

      if (autoRoute) {
        // Global pref is on but disclaimer is stale — show conflicts first
        // and then trigger the attempt which will show the disclaimer popup.
        await this._attemptCopilotConflictResolution(repository)
      }
    }
  }

  protected async recoverMissingRepository(
    repository: Repository
  ): Promise<Repository> {
    if (!repository.missing) {
      return repository
    }

    const type = await getRepositoryType(repository.path)

    const foundRepository =
      type.kind === 'regular' && (await this._loadStatus(repository)) !== null

    if (foundRepository) {
      let recovered = await this._updateRepositoryMissing(repository, false)
      if (type.kind === 'regular' && recovered.gitDir !== type.gitDir) {
        recovered = await this.repositoriesStore.updateRepositoryGitDir(
          recovered,
          type.gitDir
        )
        this.adoptRepository(recovered)
      }
      return recovered
    }

    const recoveredWorktree = await this.recoverMissingWorktree(repository)
    if (recoveredWorktree !== null) {
      return recoveredWorktree
    }

    return repository
  }

  /**
   * Refresh all the data for the Changes section.
   *
   * This will be called automatically when appropriate.
   */
  protected async refreshChangesSection(
    repository: Repository,
    options: {
      includingStatus: boolean
      clearPartialState: boolean
      scope?: IRepositoryGitScope
    }
  ): Promise<void> {
    if (options.includingStatus) {
      await this._loadStatus(
        repository,
        options.clearPartialState,
        undefined,
        options.scope
      )
    }

    const gitStore = this.gitStoreCache.get(repository)
    const state = this.repositoryStateCache.get(repository)

    if (state.branchesState.tip.kind === TipState.Valid) {
      const currentBranch = state.branchesState.tip.branch
      await gitStore.loadLocalCommits(currentBranch, undefined, options.scope)
    } else if (state.branchesState.tip.kind === TipState.Unborn) {
      await gitStore.loadLocalCommits(null, undefined, options.scope)
    }
  }

  /**
   * Pre-flight entry point for Copilot conflict resolution invoked from
   * the manual conflicts dialog's "Resolve with Copilot" button.
   *
   * Verifies a Copilot-enabled account exists, sets the first-click flag,
   * and gates on the AI-tool disclaimer (shown on first use and again
   * every 30 days). On clean pass, transitions the multi-commit-operation
   * step to the loading interstitial and kicks off
   * `_startCopilotConflictResolution`.
   *
   * This shouldn't be called directly. See `Dispatcher`.
   */
  public async _attemptCopilotConflictResolution(
    repository: Repository
  ): Promise<void> {
    const state = this.repositoryStateCache.get(repository)
    const { multiCommitOperationState } = state
    if (multiCommitOperationState === null) {
      return
    }

    const { step } = multiCommitOperationState
    if (step.kind !== MultiCommitOperationStepKind.ShowConflicts) {
      return
    }

    const account = getAccountForCopilotConflictResolution(
      this.accounts,
      repository
    )

    if (!account) {
      return
    }

    // Track that the user has clicked the entry point so we can hide the
    // "New" call-to-action bubble and nudge after 5 uses.
    this._incrementCopilotConflictResolutionClickCount()

    // First-use disclaimer + periodic re-confirmation. Mirrors the
    // commit-message-generation pattern.
    if (
      !this.copilotConflictResolutionDisclaimerLastSeen ||
      offsetFromNow(-30, 'days') >
        this.copilotConflictResolutionDisclaimerLastSeen
    ) {
      await this._showPopup({
        type: PopupType.CopilotConflictResolutionDisclaimer,
        repository,
      })
      return
    }

    // Nudge the user to enable "always use Copilot" after 5 clicks.
    if (
      !this.alwaysUseCopilotForConflictResolution &&
      this.copilotConflictResolutionClickCount === 5
    ) {
      await this._showPopup({
        type: PopupType.CopilotConflictResolutionAlwaysNudge,
        repository,
      })
      return
    }

    // Transition to the loading interstitial and start the resolution.
    const { conflictState } = step
    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        step: {
          kind: MultiCommitOperationStepKind.ShowCopilotConflictsLoading,
          conflictState,
        },
        useCopilotConflictResolution: true,
      })
    )
    this.emitUpdate()

    return this._startCopilotConflictResolution(repository)
  }

  /**
   * Orchestrate Copilot conflict resolution: call the API, emit progress
   * updates, and transition to the result dialog on success. File writes are
   * deferred until the user confirms (see _applyCopilotConflictResolutions).
   *
   * This shouldn't be called directly. See `Dispatcher`.
   */
  public async _startCopilotConflictResolution(
    repository: Repository
  ): Promise<void> {
    const state = this.repositoryStateCache.get(repository)
    const { multiCommitOperationState } = state
    if (multiCommitOperationState === null) {
      return
    }

    const { step } = multiCommitOperationState
    if (
      step.kind !== MultiCommitOperationStepKind.ShowCopilotConflictsLoading
    ) {
      return
    }

    const { conflictState } = step
    const account = getAccountForCopilotConflictResolution(
      this.accounts,
      repository
    )
    if (!account) {
      return
    }

    // Controller used to actually cancel the in-flight SDK turn when the user
    // clicks "Stop" (see _abortCopilotConflictResolution).
    const abortController = new AbortController()
    const copilotModels =
      this.copilotModelsProjection.byAccount.get(
        getCopilotAccountCacheKey(account)
      ) ?? null
    const copilotResolutionModel = getConflictResolutionModelDisplay(
      this.copilotSelections.getSelected(account)['conflict-resolution'] ??
        null,
      copilotModels,
      this.copilotByok.all
    )
    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        copilotResolutionAbortController: abortController,
        copilotResolutionModel,
      })
    )

    // Only the run that owns this controller may mutate Copilot resolution
    // state. Guards against a stale run (still unwinding after the user
    // cancelled and restarted) clobbering the controller, progress, or result
    // of the newer run.
    const ownsCurrentRun = () =>
      this.repositoryStateCache.get(repository).multiCommitOperationState
        ?.copilotResolutionAbortController === abortController

    this.statsStore.increment('initiateResolveConflictsWithCopilotCount')
    const resolveStartTime = performance.now()

    try {
      const result = await this._resolveConflictsWithCopilot(
        repository,
        progress => {
          // Bail if user cancelled while the request was in-flight, or if a
          // newer run has taken over.
          const current = this.repositoryStateCache.get(repository)
          const mcoState = current.multiCommitOperationState
          if (
            mcoState === null ||
            mcoState.step.kind !==
              MultiCommitOperationStepKind.ShowCopilotConflictsLoading ||
            !ownsCurrentRun()
          ) {
            return
          }
          if (__DEV__ && progress.reasoningSnippet !== undefined) {
            log.info(
              `[Copilot SDK] app-store progress snippet: ${progress.reasoningSnippet}`
            )
          }
          this.repositoryStateCache.updateMultiCommitOperationState(
            repository,
            () => ({ copilotResolutionProgress: progress })
          )
          this.emitUpdate()
        },
        abortController.signal
      )

      // The user stopped the resolution. The loading dialog has already
      // navigated back to the conflicts list, so just clear the in-flight
      // state without surfacing an error.
      if (abortController.signal.aborted) {
        if (ownsCurrentRun()) {
          this.repositoryStateCache.updateMultiCommitOperationState(
            repository,
            () => ({
              copilotResolutionProgress: null,
              copilotResolutionAbortController: null,
            })
          )
          this.emitUpdate()
        }
        return
      }

      // A newer run took over while we were awaiting — let it own the outcome.
      if (!ownsCurrentRun()) {
        return
      }

      // Re-check state: user may have cancelled during the await
      const currentState = this.repositoryStateCache.get(repository)
      const currentMco = currentState.multiCommitOperationState
      if (currentMco === null) {
        return
      }

      // The user can navigate to ConfirmAbort while we're awaiting the
      // resolution. If they came from the loading step, we still want
      // the resolution to be available when they click "Return to
      // conflicts" — store the result and rewrite the return target
      // so they land on the result dialog rather than an empty
      // ShowCopilotConflicts step.
      const currentStep = currentMco.step
      const isStillLoading =
        currentStep.kind ===
        MultiCommitOperationStepKind.ShowCopilotConflictsLoading
      const isConfirmAbortFromLoading =
        currentStep.kind === MultiCommitOperationStepKind.ConfirmAbort &&
        currentStep.returnToStepKind ===
          MultiCommitOperationStepKind.ShowCopilotConflictsLoading

      if (!isStillLoading && !isConfirmAbortFromLoading) {
        return
      }

      if (result === null) {
        this.repositoryStateCache.updateMultiCommitOperationState(
          repository,
          () => ({
            step: {
              kind: MultiCommitOperationStepKind.ShowConflicts,
              conflictState,
            },
            useCopilotConflictResolution: false,
            copilotResolutionProgress: null,
            copilotResolutionAbortController: null,
          })
        )
        this.emitUpdate()
        return
      }

      if (isConfirmAbortFromLoading) {
        // Stash the result and update the return target so the user
        // lands on the result dialog if they cancel the abort.
        this.repositoryStateCache.updateMultiCommitOperationState(
          repository,
          () => ({
            step: {
              kind: MultiCommitOperationStepKind.ConfirmAbort,
              conflictState,
              returnToStepKind:
                MultiCommitOperationStepKind.ShowCopilotConflicts,
            },
            copilotResolutions: result.resolutions,
            copilotResolutionSummary: result.summary,
            copilotSkippedFiles: result.skippedFiles,
            copilotResolutionProgress: null,
            copilotResolutionAbortController: null,
          })
        )

        this.emitUpdate()
        return
      }

      // Store resolutions and transition to the result dialog.
      // Files are NOT written to disk yet — that happens when the user
      // clicks "Continue Merge" (see _applyCopilotConflictResolutions).
      this.repositoryStateCache.updateMultiCommitOperationState(
        repository,
        () => ({
          step: {
            kind: MultiCommitOperationStepKind.ShowCopilotConflicts,
            conflictState,
          },
          copilotResolutions: result.resolutions,
          copilotResolutionSummary: result.summary,
          copilotSkippedFiles: result.skippedFiles,
          copilotResolutionProgress: null,
          copilotResolutionAbortController: null,
        })
      )

      this.emitUpdate()

      // Record resolution timing buckets
      const elapsedSeconds = (performance.now() - resolveStartTime) / 1000
      if (elapsedSeconds > 15) {
        this.statsStore.increment('copilotConflictResolutionOver15sCount')
      }
      if (elapsedSeconds > 30) {
        this.statsStore.increment('copilotConflictResolutionOver30sCount')
      }
      if (elapsedSeconds > 60) {
        this.statsStore.increment('copilotConflictResolutionOver60sCount')
      }
      if (elapsedSeconds > 120) {
        this.statsStore.increment('copilotConflictResolutionOver120sCount')
      }
    } catch (e) {
      log.warn('AppStore: Copilot conflict resolution flow failed', e)

      // A stale run shouldn't surface errors or reset a newer run's state.
      if (!ownsCurrentRun()) {
        return
      }

      this.statsStore.increment('copilotConflictResolutionErrorCount')

      const failure =
        e instanceof CopilotConflictResolutionError
          ? e
          : new CopilotConflictResolutionError(e, 'unknown')
      sendNonFatalException('copilotConflictResolution', failure)

      // Surface the error to the user so they understand why they were
      // routed back to manual conflict resolution. Mirrors the pattern
      // used by `_generateCommitMessage`.
      this.emitError(
        new ErrorWithMetadata(failure.underlyingError, { repository })
      )

      // Transition back to manual conflict resolution
      this.repositoryStateCache.updateMultiCommitOperationState(
        repository,
        () => ({
          step: {
            kind: MultiCommitOperationStepKind.ShowConflicts,
            conflictState,
          },
          useCopilotConflictResolution: false,
          copilotResolutions: null,
          copilotResolutionSummary: null,
          copilotSkippedFiles: null,
          copilotResolutionProgress: null,
          copilotResolutionAbortController: null,
        })
      )

      this.emitUpdate()
    }
  }
}
