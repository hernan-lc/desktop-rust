import { Disposable } from 'event-kit'
import type {
  IRemoteBranchDeletionReview,
  IRemoteBranchDeletionResult,
} from '../../backend/client'
import { backend } from '../../backend/client'

import {
  IAPIOrganization,
  IAPIFullRepository,
  IAPICheckSuite,
  IAPIRepoRuleset,
  getDotComAPIEndpoint,
  IAPICreatePushProtectionBypassResponse,
} from '../../lib/api'
import {
  CompareAction,
  Foldout,
  FoldoutType,
  ICompareFormUpdate,
  RepositorySectionTab,
  RebaseConflictState,
  isRebaseConflictState,
  CherryPickConflictState,
  MultiCommitOperationConflictState,
  CommitOptions,
} from '../../lib/app-state'
import { assertNever, fatalError } from '../../lib/fatal-error'
import {
  setGenericPassword,
  setGenericUsername,
} from '../../lib/generic-git-auth'
import {
  RebaseResult,
  PushOptions,
  getCommitsBetweenCommits,
  getBranches,
  getRebaseSnapshot,
  IAddWorktreeOptions,
} from '../../lib/git'
import { URLActionType } from '../../lib/parse-app-url'
import { Shell } from '../../lib/shells'
import { ILaunchStats, StatsStore } from '../../lib/stats'
import { AppStore } from '../../lib/stores/app-store'
import type {
  CopilotFeature,
  CopilotModelSelectionsByAccount,
} from '../../lib/stores/copilot-store'
import type { IBYOKProvider } from '../../lib/copilot/byok'
import { RepositoryStateCache } from '../../lib/stores/repository-state-cache'
import { getTipSha } from '../../lib/tip'

import { Account, IAccountIdentity } from '../../models/account'
import { AppMenu, ExecutableMenuItem } from '../../models/app-menu'
import { Author, UnknownAuthor } from '../../models/author'
import { Branch, IAheadBehind } from '../../models/branch'
import { BranchesTab } from '../../models/branches-tab'
import { CloneRepositoryTab } from '../../models/clone-repository-tab'
import { CloningRepository } from '../../models/cloning-repository'
import { Commit, ICommitContext, CommitOneLine } from '../../models/commit'
import { ICommitMessage } from '../../models/commit-message'
import { CommitMode } from '../../models/commit-mode'
import { ICopilotAssistedCommitRequest } from '../../models/copilot-assisted-commit'
import { AssistedCommitRunOutcome } from '../../models/assisted-commit-run'
import { DiffSelection, ImageDiffType, ITextDiff } from '../../models/diff'
import { FetchType } from '../../models/fetch'
import { GitHubRepository } from '../../models/github-repository'
import { ManualConflictResolution } from '../../models/manual-conflict-resolution'
import { Popup, PopupType } from '../../models/popup'
import {
  PullRequest,
  PullRequestSuggestedNextAction,
} from '../../models/pull-request'
import {
  Repository,
  RepositoryWithGitHubRepository,
  getGitHubHtmlUrl,
  isRepositoryWithForkedGitHubRepository,
} from '../../models/repository'
import { RetryAction, RetryActionType } from '../../models/retry-actions'
import { CloneRepositoryOptions } from '../../models/clone-options'
import {
  CommittedFileChange,
  WorkingDirectoryFileChange,
  WorkingDirectoryStatus,
} from '../../models/status'
import { TipState, IValidBranch } from '../../models/tip'
import { Banner, BannerType } from '../../models/banner'

import { ApplicationTheme } from '../lib/application-theme'
import {
  executeMenuItem,
  moveToApplicationsFolder,
  isWindowFocused,
} from '../main-process-proxy'
import {
  CommitStatusStore,
  StatusCallBack,
} from '../../lib/stores/commit-status-store'
import { MergeTreeResult } from '../../models/merge'
import { UncommittedChangesStrategy } from '../../models/uncommitted-changes-strategy'
import { IStashEntry } from '../../models/stash-entry'
import { WorkflowPreferences } from '../../models/workflow-preferences'
import { DragElement } from '../../models/drag-drop'
import { ILastThankYou } from '../../models/last-thank-you'
import {
  MultiCommitOperationDetail,
  MultiCommitOperationKind,
  MultiCommitOperationStep,
  MultiCommitOperationStepKind,
} from '../../models/multi-commit-operation'
import { getMultiCommitOperationChooseBranchStep } from '../../lib/multi-commit-operation'
import { ICombinedRefCheck, IRefCheck } from '../../lib/ci-checks/ci-checks'
import { ValidNotificationPullRequestReviewState } from '../../lib/valid-notification-pull-request-review'
import { UnreachableCommitsTab } from '../history/unreachable-commits-dialog'
import { SignInResult } from '../../lib/stores/sign-in-store'
import { ICustomIntegration } from '../../lib/custom-integration'
import { CLIAction } from '../../lib/cli-action'
import { BypassReasonType } from '../secret-scanning/bypass-push-protection-dialog'
import {
  IConflictResolutionProgress,
  IFileResolution,
  ICopilotResolutionSummary,
} from '../../lib/copilot-conflict-resolution'
import {
  IDeferredCheckout,
  IDeleteWorktreeOptions,
  WorktreeEntry,
} from '../../models/worktree'
import { RepositoryNavigation } from './repository-navigation'
import { MultiCommitOperationFlows } from './multi-commit-operation-flows'
import { CherryPickFlows } from './cherry-pick-flows'

/**
 * An error handler function.
 *
 * If the returned {Promise} returns an error, it will be passed to the next
 * error handler. If it returns null, error propagation is halted.
 */
export type ErrorHandler = (
  error: Error,
  dispatcher: Dispatcher
) => Promise<Error | null>

/**
 * The Dispatcher acts as the hub for state. The StateHub if you will. It
 * decouples the consumer of state from where/how it is stored.
 */
export class Dispatcher {
  private readonly errorHandlers = new Array<ErrorHandler>()
  public incrementMetric: StatsStore['increment']
  private readonly repositoryNavigation: RepositoryNavigation
  private readonly multiCommitOperationFlows: MultiCommitOperationFlows
  private readonly cherryPickFlows: CherryPickFlows

  public constructor(
    private readonly appStore: AppStore,
    private readonly repositoryStateManager: RepositoryStateCache,
    private readonly statsStore: StatsStore,
    private readonly commitStatusStore: CommitStatusStore
  ) {
    this.incrementMetric = statsStore.increment.bind(statsStore)
    this.repositoryNavigation = new RepositoryNavigation(
      appStore,
      repositoryStateManager,
      repository => this.selectRepository(repository),
      popup => this.showPopup(popup),
      (repository, branch) => this.checkoutBranch(repository, branch),
      (repository, worktree) => this.switchWorktree(repository, worktree),
      tab => this.changeCloneRepositoriesTab(tab)
    )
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

  /** Load the initial state for the app. */
  public loadInitialState(): Promise<void> {
    return this.appStore.loadInitialState()
  }

  /**
   * Add the repositories at the given paths. If a path isn't a repository, then
   * this will post an error to that affect.
   */
  public addRepositories(
    paths: ReadonlyArray<string>
  ): Promise<ReadonlyArray<Repository>> {
    return this.appStore._addRepositories(paths)
  }

  /** Protect complete repository creation, including templates and initial commit. */
  public createRepository<T>(
    path: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return this.appStore._createRepository(path, operation)
  }

  /**
   * Add a tutorial repository.
   *
   * This method differs from the `addRepositories` method in that it
   * requires that the repository has been created on the remote and
   * set up to track it. Given that tutorial repositories are created
   * from the no-repositories blank slate it shouldn't be possible for
   * another repository with the same path to exist but in case that
   * changes in the future this method will set the tutorial flag on
   * the existing repository at the given path.
   */
  public addTutorialRepository(
    path: string,
    endpoint: string,
    apiRepository: IAPIFullRepository
  ) {
    return this.appStore._addTutorialRepository(path, endpoint, apiRepository)
  }

  /** Resume an already started onboarding tutorial */
  public resumeTutorial(repository: Repository) {
    return this.appStore._resumeTutorial(repository)
  }

  /** Suspend the onboarding tutorial and go to the no repositories blank slate view */
  public pauseTutorial(repository: Repository) {
    return this.appStore._pauseTutorial(repository)
  }

  /**
   * Remove the repositories represented by the given IDs from local storage.
   *
   * When `moveToTrash` is enabled, only the repositories that were successfully
   * deleted on disk are removed from the app. If some failed due to files being
   * open elsewhere, an error is thrown.
   */
  public async removeRepository(
    repository: Repository | CloningRepository,
    moveToTrash: boolean
  ): Promise<void> {
    return this.appStore._removeRepository(repository, moveToTrash)
  }

  /** Update the repository's `missing` flag. */
  public async updateRepositoryMissing(
    repository: Repository,
    missing: boolean
  ): Promise<Repository> {
    return this.appStore._updateRepositoryMissing(repository, missing)
  }

  /** Set and persist the preferred commit mode for this repository. */
  public setCommitMode(repository: Repository, commitMode: CommitMode): void {
    this.appStore._setCommitMode(repository, commitMode)
  }

  /** Persist this repository's assisted-push opt-in, independently of manual options. */
  public setPushAfterAssistedCommit(
    repository: Repository,
    enabled: boolean
  ): void {
    this.appStore._setPushAfterAssistedCommit(repository, enabled)
  }

  /** Freeze first-click intent and certify Desktop selections before warning dialogs. */
  public prepareCopilotAssistedCommitRequest(
    repository: Repository,
    request: ICopilotAssistedCommitRequest
  ): Promise<ICopilotAssistedCommitRequest> {
    return this.appStore._prepareCopilotAssistedCommitRequest(
      repository,
      request
    )
  }

  /** Plan, validate, and await one Desktop-owned local assisted commit transaction. */
  public createCopilotAssistedCommits(
    repository: Repository,
    request: ICopilotAssistedCommitRequest
  ): Promise<AssistedCommitRunOutcome> {
    return this.appStore._createCopilotAssistedCommits(repository, request)
  }

  /** Cancel only the identified run; its owner awaits Git and verified recovery. */
  public cancelCopilotAssistedCommits(
    repository: Repository,
    runId: string
  ): void {
    this.appStore._cancelCopilotAssistedCommits(repository, runId)
  }

  /** Retry retained recovery, never rerun the model or create more commits. */
  public retryCopilotAssistedCommitRecovery(
    repository: Repository,
    runId: string
  ): Promise<void> {
    return this.appStore._retryCopilotAssistedCommitRecovery(repository, runId)
  }

  /** Retry only the frozen push intent. Never plan, commit, or roll history back. */
  public retryCopilotAssistedCommitPush(
    repository: Repository,
    runId: string
  ): Promise<AssistedCommitRunOutcome | undefined> {
    return this.appStore._retryCopilotAssistedCommitPush(repository, runId)
  }

  /** Dismiss a settled error, but never abandon unresolved recovery ownership. */
  public dismissCopilotAssistedCommitError(
    repository: Repository,
    runId: string
  ): void {
    this.appStore._dismissCopilotAssistedCommitError(repository, runId)
  }

  public updateCommitOptions(
    repository: Repository,
    options: Partial<CommitOptions>
  ) {
    this.appStore._updateCommitOptions(repository, options)
  }

  /** Load the next batch of history for the repository. */
  public loadNextCommitBatch(repository: Repository): Promise<void> {
    return this.appStore._loadNextCommitBatch(repository)
  }

  /** Load the changed files for the current history selection. */
  public loadChangedFilesForCurrentSelection(
    repository: Repository
  ): Promise<void> {
    return this.appStore._loadChangedFilesForCurrentSelection(repository)
  }

  /**
   * Change the selected commit in the history view.
   *
   * @param repository The currently active repository instance
   *
   * @param sha The object id of one of the commits currently
   *            the history list, represented as a SHA-1 hash
   *            digest. This should match exactly that of Commit.Sha
   */
  public changeCommitSelection(
    repository: Repository,
    shas: ReadonlyArray<string>,
    isContiguous: boolean
  ): void {
    return this.appStore._changeCommitSelection(repository, shas, isContiguous)
  }

  /** Update the shas that should be highlighted */
  public updateShasToHighlight(
    repository: Repository,
    shasToHighlight: ReadonlyArray<string>
  ) {
    this.appStore._updateShasToHighlight(repository, shasToHighlight)
  }

  /**
   * Change the selected changed file in the history view.
   *
   * @param repository The currently active repository instance
   *
   * @param file A FileChange instance among those available in
   *            IHistoryState.changedFiles
   */
  public changeFileSelection(
    repository: Repository,
    file: CommittedFileChange
  ): Promise<void> {
    return this.appStore._changeFileSelection(repository, file)
  }

  /** Set the repository filter text. */
  public setRepositoryFilterText(text: string): Promise<void> {
    return this.appStore._setRepositoryFilterText(text)
  }

  /** Select the repository. */
  public selectRepository(
    repository: Repository | CloningRepository
  ): Promise<Repository | null> {
    return this.appStore._selectRepository(repository)
  }

  /** Change the selected section in the repository. */
  public changeRepositorySection(
    repository: Repository,
    section: RepositorySectionTab
  ): Promise<void> {
    return this.appStore._changeRepositorySection(repository, section)
  }

  /**
   * Changes the selection in the changes view to the working directory and
   * optionally selects one or more files from the working directory.
   *
   *  @param files An array of files to select when showing the working directory.
   *               If undefined this method will preserve the previously selected
   *               files or pick the first changed file if no selection exists.
   */
  public selectWorkingDirectoryFiles(
    repository: Repository,
    selectedFiles?: WorkingDirectoryFileChange[]
  ): Promise<void> {
    return this.appStore._selectWorkingDirectoryFiles(repository, selectedFiles)
  }

  /**
   * Changes the selection in the changes view to the stash entry view and
   * optionally selects a particular file from the current stash entry.
   *
   *  @param file  A file to select when showing the stash entry.
   *               If undefined this method will preserve the previously selected
   *               file or pick the first changed file if no selection exists.
   */
  public selectStashedFile(
    repository: Repository,
    file?: CommittedFileChange | null
  ): Promise<void> {
    return this.appStore._selectStashedFile(repository, file)
  }

  /**
   * Commit the changes which were marked for inclusion, using the given commit
   * summary and description and optionally any number of commit message trailers
   * which will be merged into the final commit message.
   */
  public async commitIncludedChanges(
    repository: Repository,
    context: ICommitContext
  ): Promise<boolean> {
    return this.appStore._commitIncludedChanges(repository, context)
  }

  /** Change the file's includedness. */
  public changeFileIncluded(
    repository: Repository,
    file:
      | WorkingDirectoryFileChange
      | ReadonlyArray<WorkingDirectoryFileChange>,
    include: boolean
  ): Promise<void> {
    return this.appStore._changeFileIncluded(repository, file, include)
  }

  /** Change the file's line selection state. */
  public changeFileLineSelection(
    repository: Repository,
    file: WorkingDirectoryFileChange,
    diffSelection: DiffSelection
  ): Promise<void> {
    return this.appStore._changeFileLineSelection(
      repository,
      file,
      diffSelection
    )
  }

  /** Change the Include All state. */
  public changeIncludeAllFiles(
    repository: Repository,
    includeAll: boolean
  ): Promise<void> {
    return this.appStore._changeIncludeAllFiles(repository, includeAll)
  }

  /**
   * Refresh the repository. This would be used, e.g., when the app gains focus.
   */
  public refreshRepository(repository: Repository): Promise<void> {
    return this.appStore._refreshOrRecoverRepository(repository)
  }

  /**
   * Refresh the commit author of a repository. Required after changing git's
   * user name or email address.
   */
  public async refreshAuthor(repository: Repository): Promise<void> {
    return this.appStore._refreshAuthor(repository)
  }

  /** Show the popup. This will close any current popup. */
  public showPopup(popup: Popup): Promise<void> {
    return this.appStore._showPopup(popup)
  }

  /**
   * Close the current popup, if found
   *
   * @param popupType only close the popup if it matches this `PopupType`
   */
  public closePopup(popupType?: PopupType) {
    return this.appStore._closePopup(popupType)
  }

  /**
   * Close the popup with given id.
   */
  public closePopupById(popupId: number) {
    return this.appStore._closePopupById(popupId)
  }

  /** Show the foldout. This will close any current popup. */
  public showFoldout(foldout: Foldout): Promise<void> {
    return this.appStore._showFoldout(foldout)
  }

  /** Close the current foldout. If opening a new foldout use closeFoldout instead. */
  public closeCurrentFoldout(): Promise<void> {
    return this.appStore._closeCurrentFoldout()
  }

  /** Close the specified foldout */
  public closeFoldout(foldout: FoldoutType): Promise<void> {
    return this.appStore._closeFoldout(foldout)
  }

  /** Show the worktrees foldout */
  public showWorktreesFoldout(): Promise<void> {
    return this.showFoldout({ type: FoldoutType.Worktree })
  }

  /** Close the worktrees foldout */
  public closeWorktreesFoldout(): Promise<void> {
    return this.closeFoldout(FoldoutType.Worktree)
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

  /**
   * Create a new branch from the given starting point and check it out.
   *
   * If the startPoint argument is omitted the new branch will be created based
   * off of the current state of HEAD.
   */
  public createBranch(
    repository: Repository,
    name: string,
    startPoint: string | null,
    noTrackOption: boolean = false
  ): Promise<Branch | undefined> {
    return this.appStore._createBranch(
      repository,
      name,
      startPoint,
      noTrackOption
    )
  }

  /**
   * Create a new tag on the given target commit.
   */
  public createTag(
    repository: Repository,
    name: string,
    targetCommitSha: string
  ): Promise<void> {
    return this.appStore._createTag(repository, name, targetCommitSha)
  }

  /**
   * Deletes the passed tag.
   */
  public deleteTag(repository: Repository, name: string): Promise<void> {
    return this.appStore._deleteTag(repository, name)
  }

  /**
   * Show the tag creation dialog.
   */
  public showCreateTagDialog(
    repository: Repository,
    targetCommitSha: string,
    localTags: Map<string, string> | null,
    initialName?: string
  ): Promise<void> {
    return this.showPopup({
      type: PopupType.CreateTag,
      repository,
      targetCommitSha,
      initialName,
      localTags,
    })
  }

  /**
   * Show the confirmation dialog to delete a tag.
   */
  public showDeleteTagDialog(
    repository: Repository,
    tagName: string
  ): Promise<void> {
    return this.showPopup({
      type: PopupType.DeleteTag,
      repository,
      tagName,
    })
  }

  /** Check out the given branch. */
  public checkoutBranch(
    repository: Repository,
    branch: Branch,
    strategy?: UncommittedChangesStrategy
  ): Promise<Repository> {
    return this.appStore._checkoutBranch(repository, branch, strategy)
  }

  /** Check out the given commit. */
  public checkoutCommit(
    repository: Repository,
    commit: CommitOneLine
  ): Promise<Repository> {
    return this.appStore._checkoutCommit(repository, commit)
  }

  /** Push the current branch. */
  public push(repository: Repository): Promise<void> {
    return this.appStore._push(repository)
  }

  private pushWithOptions(repository: Repository, options?: PushOptions) {
    if (options !== undefined && options.forceWithLease) {
      this.dropCurrentBranchFromForcePushList(repository)
    }

    return this.appStore._push(repository, options)
  }

  /** Pull the current branch. */
  public pull(repository: Repository): Promise<void> {
    return this.appStore._pull(repository)
  }

  /** Fetch a specific refspec for the repository. */
  public fetchRefspec(
    repository: Repository,
    fetchspec: string
  ): Promise<void> {
    return this.appStore._fetchRefspec(repository, fetchspec)
  }

  /** Fetch all refs for the repository */
  public fetch(repository: Repository, fetchType: FetchType): Promise<void> {
    return this.appStore._fetch(repository, fetchType)
  }

  /** Publish the repository to GitHub with the given properties. */
  public publishRepository(
    repository: Repository,
    name: string,
    description: string,
    private_: boolean,
    account: Account,
    org: IAPIOrganization | null
  ): Promise<Repository> {
    return this.appStore._publishRepository(
      repository,
      name,
      description,
      private_,
      account,
      org
    )
  }

  /**
   * Post the given error. This will send the error through the standard error
   * handler machinery.
   */
  public async postError(error: Error): Promise<void> {
    let currentError: Error | null = error
    for (let i = this.errorHandlers.length - 1; i >= 0; i--) {
      const handler = this.errorHandlers[i]
      currentError = await handler(currentError, this)

      if (!currentError) {
        break
      }
    }

    if (currentError) {
      fatalError(
        `Unhandled error ${currentError}. This shouldn't happen! All errors should be handled, even if it's just by the default handler.`
      )
    }
  }

  /**
   * Post the given error. Note that this bypasses the standard error handler
   * machinery. You probably don't want that. See `Dispatcher.postError`
   * instead.
   */
  public presentError(error: Error): Promise<void> {
    return this.appStore._pushError(error)
  }

  /**
   * Clone a missing repository to the previous path, and update it's
   * state in the repository list if the clone completes without error.
   */
  public cloneAgain(url: string, path: string): Promise<void> {
    return this.appStore._cloneAgain(url, path)
  }

  /** Clone the repository to the path. */
  public async clone(
    url: string,
    path: string,
    options?: CloneRepositoryOptions
  ): Promise<Repository | null> {
    return this.appStore._completeOpenInDesktop(async () => {
      const { promise, repository } = this.appStore._clone(url, path, options)
      await this.selectRepository(repository)
      const success = await promise
      // TODO: this exit condition is not great, bob
      if (!success) {
        return null
      }

      const addedRepositories = await this.addRepositories([path])

      if (addedRepositories.length < 1) {
        return null
      }

      const addedRepository = addedRepositories[0]
      await this.selectRepository(addedRepository)

      if (isRepositoryWithForkedGitHubRepository(addedRepository)) {
        this.showPopup({
          type: PopupType.ChooseForkSettings,
          repository: addedRepository,
        })
      }

      return addedRepository
    })
  }

  /** Changes the repository alias to a new name. */
  public changeRepositoryAlias(
    repository: Repository,
    newAlias: string | null
  ): Promise<void> {
    return this.appStore._changeRepositoryAlias(repository, newAlias)
  }

  /** Rename the branch to a new name. */
  public renameBranch(
    repository: Repository,
    branch: Branch,
    newName: string
  ): Promise<void> {
    return this.appStore._renameBranch(repository, branch, newName)
  }

  /**
   * Delete the branch. This will delete both the local branch and the remote
   * branch if includeUpstream is true, and then check out the default branch.
   */
  public deleteLocalBranch(
    repository: Repository,
    branch: Branch,
    includeUpstream?: boolean
  ): Promise<void> {
    return this.appStore._deleteBranch(repository, branch, includeUpstream)
  }

  /** Review every push destination before deleting an upstream branch. */
  public previewRemoteBranchDeletion(
    repository: Repository,
    branch: Branch
  ): Promise<IRemoteBranchDeletionReview> {
    return this.appStore._previewRemoteBranchDeletion(repository, branch)
  }

  /** Apply the exact branch and destination review confirmed by the user. */
  public deleteReviewedRemoteBranch(
    repository: Repository,
    review: IRemoteBranchDeletionReview
  ): Promise<IRemoteBranchDeletionResult> {
    return this.appStore._deleteReviewedRemoteBranch(repository, review)
  }

  /** Discard the changes to the given files. */
  public discardChanges(
    repository: Repository,
    files: ReadonlyArray<WorkingDirectoryFileChange>,
    reviewBasis?: string
  ): Promise<void> {
    return this.appStore._discardChanges(repository, files, reviewBasis)
  }

  /** Discard the changes from the given diff selection. */
  public discardChangesFromSelection(
    repository: Repository,
    filePath: string,
    diff: ITextDiff,
    selection: DiffSelection
  ): Promise<void> {
    return this.appStore._discardChangesFromSelection(
      repository,
      filePath,
      diff,
      selection
    )
  }

  public undoRepositoryDiscard(
    repository: Repository,
    undoId: string
  ): Promise<void> {
    return this.appStore._undoRepositoryDiscard(repository, undoId)
  }

  public recoverPublishedCommitCheckpoint(
    repository: Repository,
    id: string
  ): Promise<void> {
    return this.appStore._recoverPublishedCommitCheckpoint(repository, id)
  }

  public closeUnchangedCommitCheckpoint(
    repository: Repository,
    id: string
  ): Promise<void> {
    return this.appStore._closeUnchangedCommitCheckpoint(repository, id)
  }

  public forgetPreparedCommitCheckpoint(
    repository: Repository,
    id: string
  ): Promise<void> {
    return this.appStore._forgetPreparedCommitCheckpoint(repository, id)
  }

  public forgetRepositoryDiscard(
    repository: Repository,
    undoId: string
  ): Promise<void> {
    return this.appStore._forgetRepositoryDiscard(repository, undoId)
  }

  /** Start amending the most recent commit. */
  public async startAmendingRepository(
    repository: Repository,
    commit: Commit,
    isLocalCommit: boolean,
    continueWithForcePush: boolean = false
  ) {
    this.appStore._startAmendingRepository(
      repository,
      commit,
      isLocalCommit,
      continueWithForcePush
    )
  }

  /** Stop amending the most recent commit. */
  public async stopAmendingRepository(repository: Repository) {
    this.appStore._stopAmendingRepository(repository)
  }

  /** Undo the given commit. */
  public undoCommit(
    repository: Repository,
    commit: Commit,
    showConfirmationDialog: boolean = true
  ): Promise<void> {
    return this.appStore._undoCommit(repository, commit, showConfirmationDialog)
  }

  /** Reset to a given commit. */
  public resetToCommit(
    repository: Repository,
    commit: Commit,
    showConfirmationDialog: boolean = true
  ): Promise<void> {
    this.statsStore.increment('resetToCommitCount')
    return this.appStore._resetToCommit(
      repository,
      commit,
      showConfirmationDialog
    )
  }

  /** Revert the commit with the given SHA */
  public revertCommit(repository: Repository, commit: Commit): Promise<void> {
    return this.appStore._revertCommit(repository, commit)
  }

  /**
   * Set the width of the repository sidebar to the given
   * value. This affects the changes and history sidebar
   * as well as the first toolbar section which contains
   * repo selection on all platforms and repo selection and
   * app menu on Windows.
   */
  public setSidebarWidth(width: number): Promise<void> {
    return this.appStore._setSidebarWidth(width)
  }

  /**
   * Set the width of the Branch toolbar button to the given value.
   * This affects the toolbar button and its dropdown element.
   *
   * @param width The value for the width of Branch button
   */
  public setBranchDropdownWidth(width: number): Promise<void> {
    return this.appStore._setBranchDropdownWidth(width)
  }

  /**
   * Reset the width of the Branch toolbar button to its default value.
   */
  public resetBranchDropdownWidth(): Promise<void> {
    return this.appStore._resetBranchDropdownWidth()
  }

  public setWorktreeDropdownWidth(width: number): Promise<void> {
    return this.appStore._setWorktreeDropdownWidth(width)
  }

  public resetWorktreeDropdownWidth(): Promise<void> {
    return this.appStore._resetWorktreeDropdownWidth()
  }

  /**
   * Switch the repository to a different worktree path.
   *
   * If the target path is already registered as a separate repository, that
   * repository is selected instead.
   */
  public async switchWorktree(
    repository: Repository,
    worktree: WorktreeEntry
  ): Promise<void> {
    await this.appStore
      ._switchWorktree(repository, worktree)
      .catch(e => this.postError(e))
  }

  /** Create, read back and switch to a worktree as one tracked user operation. */
  public async addWorktreeAndSwitch(
    repository: Repository,
    path: string,
    options: IAddWorktreeOptions
  ): Promise<boolean> {
    return this.appStore
      ._addWorktreeAndSwitch(repository, path, options)
      .then(() => true)
      .catch(error => {
        this.postError(error)
        return false
      })
  }

  /** Update the local name/email pair without admitting an assisted run between writes. */
  public updateRepositoryCommitter(
    repository: Repository,
    name: string | null | undefined,
    email: string | null | undefined
  ): Promise<void> {
    return this.appStore._updateRepositoryCommitter(repository, name, email)
  }

  /**
   * Rename (move) a worktree to a new path and keep the worktree list in sync.
   * If the worktree being renamed is the currently selected one, the repository
   * is switched to its new path.
   *
   * Returns a value indicating whether the rename succeeded. On failure the
   * error is surfaced to the user via `postError`.
   */
  public async moveWorktree(
    repository: Repository,
    worktreePath: string,
    newPath: string
  ): Promise<boolean> {
    return this.appStore
      ._moveWorktree(repository, worktreePath, newPath)
      .then(() => true)
      .catch(e => {
        this.postError(e)
        return false
      })
  }

  /**
   * Delete a worktree. If the worktree being deleted is the currently selected
   * one, the repository is switched to the main worktree first.
   */
  public async deleteWorktree(
    repository: Repository,
    worktreePath: string,
    options?: IDeleteWorktreeOptions
  ): Promise<void> {
    await this.appStore
      ._deleteWorktree(repository, worktreePath, options)
      .catch(e => this.postError(e))
  }

  /**
   * Request deletion of a worktree, showing a confirmation dialog if the
   * user's preferences require it.
   */
  public requestDeleteWorktree(
    repository: Repository,
    worktreePath: string,
    checkout?: IDeferredCheckout
  ): void {
    this.appStore._requestDeleteWorktree(repository, worktreePath, checkout)
  }

  /**
   * Set the width of the Push/Push toolbar button to the given value.
   * This affects the toolbar button and its dropdown element.
   *
   * @param width The value for the width of Push/Pull button
   */
  public setPushPullButtonWidth(width: number): Promise<void> {
    return this.appStore._setPushPullButtonWidth(width)
  }

  /**
   * Reset the width of the Push/Pull toolbar button to its default
   * value.
   */
  public resetPushPullButtonWidth(): Promise<void> {
    return this.appStore._resetPushPullButtonWidth()
  }

  /**
   * Set the update banner's visibility
   */
  public setUpdateBannerVisibility(isVisible: boolean) {
    return this.appStore._setUpdateBannerVisibility(isVisible)
  }

  /**
   * Set the update show case visibility
   */
  public setUpdateShowCaseVisibility(isVisible: boolean) {
    return this.appStore._setUpdateShowCaseVisibility(isVisible)
  }

  /**
   * Set the banner state for the application
   */
  public setBanner(state: Banner) {
    return this.appStore._setBanner(state)
  }

  /**
   * Close the current banner, if found.
   *
   * @param bannerType only close the banner if it matches this `BannerType`
   */
  public clearBanner(bannerType?: BannerType) {
    return this.appStore._clearBanner(bannerType)
  }

  /**
   * Reset the width of the repository sidebar to its default
   * value. This affects the changes and history sidebar
   * as well as the first toolbar section which contains
   * repo selection on all platforms and repo selection and
   * app menu on Windows.
   */
  public resetSidebarWidth(): Promise<void> {
    return this.appStore._resetSidebarWidth()
  }

  /**
   * Set the width of the commit summary column in the
   * history view to the given value.
   */
  public setCommitSummaryWidth(width: number): Promise<void> {
    return this.appStore._setCommitSummaryWidth(width)
  }

  /**
   * Reset the width of the commit summary column in the
   * history view to its default value.
   */
  public resetCommitSummaryWidth(): Promise<void> {
    return this.appStore._resetCommitSummaryWidth()
  }

  /** Update the repository's issues from GitHub. */
  public refreshIssues(repository: Repository): Promise<void> {
    return this.appStore._refreshIssues(repository)
  }

  /** End the Welcome flow. */
  public endWelcomeFlow(): Promise<void> {
    return this.appStore._endWelcomeFlow()
  }

  /** Set the commit message input's focus. */
  public setCommitMessageFocus(focus: boolean) {
    this.appStore._setCommitMessageFocus(focus)
  }

  /**
   * Set the commit summary and description for a work-in-progress
   * commit in the changes view for a particular repository.
   */
  public setCommitMessage(
    repository: Repository,
    message: ICommitMessage
  ): Promise<void> {
    return this.appStore._setCommitMessage(repository, message)
  }

  public promptOverrideWithGeneratedCommitMessage(
    repository: Repository,
    filesSelected: ReadonlyArray<WorkingDirectoryFileChange>
  ) {
    return this.appStore._promptOverrideWithGeneratedCommitMessage(
      repository,
      filesSelected
    )
  }

  public updateCommitMessageGenerationDisclaimerLastSeen() {
    return this.appStore._updateCommitMessageGenerationDisclaimerLastSeen()
  }

  public generateCommitMessage(
    repository: Repository,
    filesSelected: ReadonlyArray<WorkingDirectoryFileChange>
  ) {
    return this.appStore._generateCommitMessage(repository, filesSelected)
  }

  public cancelGenerateCommitMessage(repository: Repository) {
    return this.appStore._cancelGenerateCommitMessage(repository)
  }

  /**
   * Use Copilot to analyze and suggest resolutions for conflicts
   * from merge, rebase, or cherry-pick operations.
   */
  public resolveConflictsWithCopilot(
    repository: Repository,
    onProgress?: (progress: IConflictResolutionProgress) => void
  ): Promise<{
    readonly resolutions: ReadonlyArray<IFileResolution>
    readonly summary: ICopilotResolutionSummary
  } | null> {
    return this.appStore._resolveConflictsWithCopilot(repository, onProgress)
  }

  /**
   * Start the full Copilot conflict resolution flow: call the API and
   * transition to the result dialog.
   */
  public startCopilotConflictResolution(repository: Repository): Promise<void> {
    return this.appStore._startCopilotConflictResolution(repository)
  }

  /**
   * Cancel the in-flight Copilot conflict resolution, tearing down the
   * underlying SDK turn immediately rather than letting it run to completion.
   */
  public abortCopilotConflictResolution(repository: Repository): void {
    return this.appStore._abortCopilotConflictResolution(repository)
  }

  /**
   * User-facing entry point invoked from the manual conflicts dialog's
   * "Resolve with Copilot" button. Handles account-availability check,
   * first-click tracking, and the AI-tool disclaimer popup before
   * transitioning to the loading interstitial.
   */
  public attemptCopilotConflictResolution(
    repository: Repository
  ): Promise<void> {
    return this.appStore._attemptCopilotConflictResolution(repository)
  }

  public updateCopilotConflictResolutionDisclaimerLastSeen() {
    return this.appStore._updateCopilotConflictResolutionDisclaimerLastSeen()
  }

  /**
   * Write Copilot-resolved file contents to disk and stage them.
   * Called when the user confirms the resolutions from the result dialog.
   */
  public applyCopilotConflictResolutions(
    repository: Repository
  ): Promise<void> {
    return this.appStore._applyCopilotConflictResolutions(repository)
  }

  /** Remove the given account from the app. */
  public removeAccount(account: Account): Promise<void> {
    return this.appStore._signOutAccount(account)
  }

  /** Explicitly change the account assigned to a local repository. */
  public updateRepositoryAccount(repository: Repository, login: string | null) {
    return this.appStore._updateRepositoryAccount(repository, login)
  }

  /** Resolve an account, prompting only for a user-initiated operation. */
  public ensureRepositoryAccount(repository: Repository) {
    return this.appStore._ensureRepositoryAccount(repository)
  }

  /**
   * Associate a repository without a GitHub association with the endpoint Git
   * is asking credentials for, if its default remote is on that endpoint.
   */
  public associateRepositoryWithEndpoint(
    repository: Repository,
    endpoint: string
  ) {
    return this.appStore._associateRepositoryWithEndpoint(repository, endpoint)
  }

  /** Sign back into a specific account without replacing other accounts. */
  public async showAccountSignInDialog(
    endpoint: string,
    login: string,
    resultCallback?: (result: SignInResult) => void
  ): Promise<void> {
    this.appStore._beginSignInForAccount(endpoint, login, resultCallback)
    await this.appStore._showPopup({ type: PopupType.SignIn })
  }

  /**
   * Ask the dispatcher to apply a transformation function to the current
   * state of the application menu.
   *
   * Since the dispatcher is asynchronous it's possible for components
   * utilizing the menu state to have an out-of-date view of the state
   * of the app menu which is why they're not allowed to transform it
   * directly.
   *
   * To work around potential race conditions consumers instead pass a
   * delegate which receives the updated application menu and allows
   * them to perform the necessary state transitions. The AppMenu instance
   * is itself immutable but does offer transformation methods and in
   * order for the state to be properly updated the delegate _must_ return
   * the latest transformed instance of the AppMenu.
   */
  public setAppMenuState(update: (appMenu: AppMenu) => AppMenu): Promise<void> {
    return this.appStore._setAppMenuState(update)
  }

  /**
   * Tell the main process to execute (i.e. simulate a click of) the given menu item.
   */
  public executeMenuItem(item: ExecutableMenuItem): Promise<void> {
    executeMenuItem(item)
    return Promise.resolve()
  }

  /**
   * Set whether or not to to add a highlight class to the app menu toolbar icon.
   * Used to highlight the button when the Alt key is pressed.
   *
   * Only applicable on non-macOS platforms.
   */
  public setAccessKeyHighlightState(highlight: boolean): Promise<void> {
    return this.appStore._setAccessKeyHighlightState(highlight)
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

  /** Record the given launch stats. */
  public recordLaunchStats(stats: ILaunchStats): Promise<void> {
    return this.appStore._recordLaunchStats(stats)
  }

  /** Report any stats if needed. */
  public reportStats(): Promise<void> {
    return this.appStore._reportStats()
  }

  /** Send the current stats without affecting the daily reporting schedule. */
  public sendStats(): Promise<boolean> {
    return this.appStore._sendStats()
  }

  /** Changes the URL for the remote that matches the given name  */
  public setRemoteURL(
    repository: Repository,
    name: string,
    url: string
  ): Promise<void> {
    return this.appStore._setRemoteURL(repository, name, url)
  }

  /** Open the URL in a browser */
  public openInBrowser(url: string): Promise<boolean> {
    return this.appStore._openInBrowser(url)
  }

  /** Add the pattern to the repository's gitignore. */
  public appendIgnoreRule(
    repository: Repository,
    pattern: string | string[]
  ): Promise<void> {
    return this.appStore._appendIgnoreRule(repository, pattern)
  }

  /**
   * Convenience method to add the given file path(s) to the repository's gitignore.
   *
   * The file path will be escaped before adding.
   */
  public appendIgnoreFile(
    repository: Repository,
    filePath: string | string[]
  ): Promise<void> {
    return this.appStore._appendIgnoreFile(repository, filePath)
  }

  /** Opens a Git-enabled terminal setting the working directory to the repository path */
  public async openShell(
    path: string,
    ignoreWarning: boolean = false,
    repository?: Repository
  ): Promise<void> {
    let gitFound = ignoreWarning
    if (!gitFound) {
      try {
        await backend().gitVersion()
        gitFound = true
      } catch {
        gitFound = false
      }
    }
    if (gitFound || ignoreWarning) {
      await this.appStore._openShell(path, repository)
    } else {
      this.appStore._showPopup({
        type: PopupType.InstallGit,
        path,
        repository,
      })
    }
  }

  /**
   * Opens a path in the external editor selected by the user.
   */
  public async openInExternalEditor(fullPath: string): Promise<void> {
    return this.appStore._openInExternalEditor(fullPath)
  }

  /** Open a repository-relative file in the configured external editor. */
  public async openRepositoryFileInExternalEditor(
    repository: Repository,
    path: string
  ): Promise<void> {
    return this.appStore._openRepositoryFileInExternalEditor(repository, path)
  }

  /** Open the selected checkout in the GitHub Copilot app. */
  public async openInCopilotApp(repositoryPath: string): Promise<void> {
    this.statsStore.increment('openInCopilotAppCount')

    try {
      await this.appStore._openInCopilotApp(repositoryPath)
    } catch (error) {
      await this.postError(error)
    }
  }

  /** Set the configured GitHub Copilot app path used for repository handoff. */
  public setCopilotAppPath(path: string | null): Promise<void> {
    return this.appStore._setCopilotAppPath(path)
  }

  /**
   * Opens a path in a selected external editor without changing preferences.
   */
  public async openInSelectedExternalEditor(
    fullPath: string,
    selectedEditor: string | null,
    customEditor: ICustomIntegration | null
  ): Promise<void> {
    return this.appStore._openInSelectedExternalEditor(
      fullPath,
      selectedEditor,
      customEditor
    )
  }

  /**
   * Persist the given content to the repository's root .gitignore.
   *
   * If the repository root doesn't contain a .gitignore file one
   * will be created, otherwise the current file will be overwritten.
   */
  public saveGitIgnore(repository: Repository, text: string): Promise<void> {
    return this.appStore._saveGitIgnore(repository, text)
  }

  /** Set whether the user has opted out of stats reporting. */
  public setStatsOptOut(
    optOut: boolean,
    userViewedPrompt: boolean
  ): Promise<void> {
    return this.appStore.setStatsOptOut(optOut, userViewedPrompt)
  }

  public setUseExternalCredentialHelper(useExternalCredentialHelper: boolean) {
    return this.appStore._setUseExternalCredentialHelper(
      useExternalCredentialHelper
    )
  }

  /** Moves the app to the /Applications folder on macOS. */
  public moveToApplicationsFolder() {
    return moveToApplicationsFolder()
  }

  /**
   * Clear any in-flight sign in state and return to the
   * initial (no sign-in) state.
   */
  public resetSignInState() {
    return this.appStore._resetSignInState()
  }

  /**
   * Initiate a sign in flow for a GitHub Enterprise instance. This will
   * put the store in the EndpointEntry step ready to receive the url
   * to the enterprise instance.
   */
  public beginEnterpriseSignIn(
    resultCallback?: (result: SignInResult) => void
  ) {
    this.appStore._beginEnterpriseSignIn(resultCallback)
  }

  /**
   * Select an endpoint from the entry or existing-account step.
   *
   * Set isEndpointFromGit for endpoints supplied by Git so that browser
   * authentication explains how to verify unfamiliar servers.
   */
  public setSignInEndpoint(
    url: string,
    isEndpointFromGit = false
  ): Promise<void> {
    return this.appStore._setSignInEndpoint(url, isEndpointFromGit)
  }

  public beginDotComSignIn(resultCallback: (result: SignInResult) => void) {
    this.appStore._beginDotComSignIn(resultCallback)
  }

  public beginBrowserBasedSignIn(
    endpoint: string,
    resultCallback?: (result: SignInResult) => void
  ) {
    if (
      endpoint === getDotComAPIEndpoint() ||
      new URL(endpoint).hostname === 'github.com'
    ) {
      this.appStore._beginDotComSignIn(resultCallback)
      this.requestBrowserAuthentication()
    } else {
      this.appStore._beginEnterpriseSignIn(resultCallback)
      this.appStore
        ._setSignInEndpoint(endpoint)
        .then(() => this.requestBrowserAuthentication())
        .catch(e => log.error(`Error setting sign in endpoint`, e))
    }
  }

  /**
   * Initiate an OAuth sign in using the system configured browser.
   * This method must only be called when the store is in the authentication
   * step or an error will be thrown.
   *
   * The promise returned will only resolve once the user has successfully
   * authenticated. If the user terminates the sign-in process by closing
   * their browser before the protocol handler is invoked, by denying the
   * protocol handler to execute or by providing the wrong credentials
   * this promise will never complete.
   */
  public requestBrowserAuthentication() {
    this.appStore._requestBrowserAuthentication()
  }

  /**
   * Initiate an OAuth sign in using the system configured browser to GitHub.com.
   *
   * The promise returned will only resolve once the user has successfully
   * authenticated. If the user terminates the sign-in process by closing
   * their browser before the protocol handler is invoked, by denying the
   * protocol handler to execute or by providing the wrong credentials
   * this promise will never complete.
   */
  public requestBrowserAuthenticationToDotcom(
    resultCallback?: (result: SignInResult) => void
  ) {
    this.appStore._beginDotComSignIn(resultCallback)
    this.requestBrowserAuthentication()
  }

  /**
   * Launch a sign in dialog for authenticating a user with
   * GitHub.com.
   */
  public async showDotComSignInDialog(
    resultCallback?: (result: SignInResult) => void
  ): Promise<void> {
    this.appStore._beginDotComSignIn(resultCallback)
    this.appStore._showPopup({ type: PopupType.SignIn })
  }

  /**
   * Launch a sign in dialog for authenticating a user with
   * a GitHub Enterprise instance.
   * Optionally, you can provide an endpoint URL.
   */
  public async showEnterpriseSignInDialog(
    endpoint?: string,
    resultCallback?: (result: SignInResult) => void
  ): Promise<void> {
    this.appStore._beginEnterpriseSignIn(resultCallback)

    if (endpoint !== undefined) {
      this.appStore._setSignInEndpoint(endpoint)
    }

    this.appStore._showPopup({ type: PopupType.SignIn })
  }

  /**
   * Show a dialog that helps the user create a fork of
   * their local repo.
   */
  public async showCreateForkDialog(
    repository: RepositoryWithGitHubRepository
  ): Promise<void> {
    await this.appStore._showCreateForkDialog(repository)
  }

  public async showUnknownAuthorsCommitWarning(
    authors: ReadonlyArray<UnknownAuthor>,
    onCommitAnyway: () => void
  ) {
    return this.appStore._showPopup({
      type: PopupType.UnknownAuthors,
      authors,
      onCommit: onCommitAnyway,
    })
  }

  /**
   * Register a new error handler.
   *
   * Error handlers are called in order starting with the most recently
   * registered handler. The error which the returned {Promise} resolves to is
   * passed to the next handler, etc. If the handler's {Promise} resolves to
   * null, error propagation is halted.
   */
  public registerErrorHandler(handler: ErrorHandler): Disposable {
    this.errorHandlers.push(handler)

    return new Disposable(() => {
      const i = this.errorHandlers.indexOf(handler)
      if (i >= 0) {
        this.errorHandlers.splice(i, 1)
      }
    })
  }

  /**
   * Update the location of an existing repository and clear the missing flag.
   */
  public relocateRepository(repository: Repository): Promise<void> {
    return this.appStore._relocateRepository(repository)
  }

  /**
   * Change the workflow preferences for the specified repository.
   *
   * @param repository            The repository to update.
   * @param workflowPreferences   The object with the workflow settings to use.
   */
  public async updateRepositoryWorkflowPreferences(
    repository: Repository,
    workflowPreferences: WorkflowPreferences
  ) {
    await this.appStore._updateRepositoryWorkflowPreferences(
      repository,
      workflowPreferences
    )
  }

  public async setAppFocusState(isFocused: boolean): Promise<void> {
    await this.appStore._setAppFocusState(isFocused)

    if (isFocused) {
      this.commitStatusStore.startBackgroundRefresh()
    } else {
      this.commitStatusStore.stopBackgroundRefresh()
    }
  }

  public async initializeAppFocusState(): Promise<void> {
    const isFocused = await isWindowFocused()
    this.setAppFocusState(isFocused)
  }

  public async dispatchCLIAction(action: CLIAction) {
    return this.repositoryNavigation.dispatchCLIAction(action)
  }

  public async dispatchURLAction(action: URLActionType): Promise<void> {
    return this.repositoryNavigation.dispatchURLAction(action)
  }

  /**
   * Sets the user's preference so that moving the app to /Applications is not asked
   */
  public setAskToMoveToApplicationsFolderSetting(
    value: boolean
  ): Promise<void> {
    return this.appStore._setAskToMoveToApplicationsFolderSetting(value)
  }

  /**
   * Sets the user's preference so that confirmation to remove repo is not asked
   */
  public setConfirmRepoRemovalSetting(value: boolean): Promise<void> {
    return this.appStore._setConfirmRepositoryRemovalSetting(value)
  }

  /**
   * Sets the user's preference so that confirmation to discard changes is not asked
   */
  public setConfirmDiscardChangesSetting(value: boolean): Promise<void> {
    return this.appStore._setConfirmDiscardChangesSetting(value)
  }

  /**
   * Sets the user's preference so that confirmation to retry discard changes
   * after failure is not asked
   */
  public setConfirmDiscardChangesPermanentlySetting(
    value: boolean
  ): Promise<void> {
    return this.appStore._setConfirmDiscardChangesPermanentlySetting(value)
  }

  /**
   * Sets the user's preference for handling uncommitted changes when switching branches
   */
  public setUncommittedChangesStrategySetting(
    value: UncommittedChangesStrategy
  ): Promise<void> {
    return this.appStore._setUncommittedChangesStrategySetting(value)
  }

  /**
   * Sets the user's preference for an external program to open repositories in.
   */
  public setExternalEditor(editor: string): Promise<void> {
    return this.appStore._setExternalEditor(editor)
  }

  /**
   * Sets the user's preferred shell.
   */
  public setShell(shell: Shell): Promise<void> {
    return this.appStore._setShell(shell)
  }

  public async openOrAddRepository(path: string): Promise<Repository | null> {
    return this.repositoryNavigation.openOrAddRepository(path)
  }

  /** Save the generic git credentials. */
  public async saveGenericGitCredentials(
    hostname: string,
    username: string,
    password: string
  ): Promise<void> {
    log.info(`storing generic credentials for '${hostname}' and '${username}'`)
    setGenericUsername(hostname, username)

    try {
      await setGenericPassword(hostname, username, password)
    } catch (e) {
      log.error(
        `Error saving generic git credentials: ${username}@${hostname}`,
        e
      )

      this.postError(e)
    }
  }

  /** Perform the given retry action. */
  public async performRetry(retryAction: RetryAction): Promise<void> {
    switch (retryAction.type) {
      case RetryActionType.Push:
        return this.push(retryAction.repository)

      case RetryActionType.Pull:
        return this.pull(retryAction.repository)

      case RetryActionType.Fetch:
        return this.fetch(retryAction.repository, FetchType.UserInitiatedTask)

      case RetryActionType.Clone:
        await this.clone(retryAction.url, retryAction.path, retryAction.options)
        break

      case RetryActionType.Checkout:
        await this.checkoutBranch(retryAction.repository, retryAction.branch)
        break

      case RetryActionType.Merge:
        return this.mergeBranch(
          retryAction.repository,
          retryAction.theirBranch,
          null
        )

      case RetryActionType.Rebase:
        return this.rebase(
          retryAction.repository,
          retryAction.baseBranch,
          retryAction.targetBranch
        )
      case RetryActionType.CherryPick:
        return this.cherryPick(
          retryAction.repository,
          retryAction.targetBranch,
          retryAction.commits,
          retryAction.sourceBranch
        )
      case RetryActionType.CreateBranchForCherryPick:
        return this.startCherryPickWithBranchName(
          retryAction.repository,
          retryAction.targetBranchName,
          retryAction.startPoint,
          retryAction.noTrackOption,
          retryAction.commits,
          retryAction.sourceBranch
        )
      case RetryActionType.Squash:
        return this.squash(
          retryAction.repository,
          retryAction.toSquash,
          retryAction.squashOnto,
          retryAction.lastRetainedCommitRef,
          retryAction.commitContext
        )
      case RetryActionType.Reorder:
        return this.reorderCommits(
          retryAction.repository,
          retryAction.commitsToReorder,
          retryAction.beforeCommit,
          retryAction.lastRetainedCommitRef
        )
      case RetryActionType.DiscardChanges:
        return this.discardChanges(retryAction.repository, retryAction.files)
      case RetryActionType.PopStash:
        return this.popStash(retryAction.repository, retryAction.stashEntry)
      default:
        return assertNever(retryAction, `Unknown retry action: ${retryAction}`)
    }
  }

  /** Change the selected image diff type. */
  public changeImageDiffType(type: ImageDiffType): Promise<void> {
    return this.appStore._changeImageDiffType(type)
  }

  /** Change the hide whitespace in changes diff setting */
  public onHideWhitespaceInChangesDiffChanged(
    hideWhitespaceInDiff: boolean,
    repository: Repository
  ): Promise<void> {
    return this.appStore._setHideWhitespaceInChangesDiff(
      hideWhitespaceInDiff,
      repository
    )
  }

  /** Change the hide whitespace in history diff setting */
  public onHideWhitespaceInHistoryDiffChanged(
    hideWhitespaceInDiff: boolean,
    repository: Repository,
    file: CommittedFileChange | null = null
  ): Promise<void> {
    return this.appStore._setHideWhitespaceInHistoryDiff(
      hideWhitespaceInDiff,
      repository,
      file
    )
  }

  /** Change the hide whitespace in pull request diff setting */
  public onHideWhitespaceInPullRequestDiffChanged(
    hideWhitespaceInDiff: boolean,
    repository: Repository,
    file: CommittedFileChange | null = null
  ) {
    this.appStore._setHideWhitespaceInPullRequestDiff(
      hideWhitespaceInDiff,
      repository,
      file
    )
  }

  /** Change the side by side diff setting */
  public onShowSideBySideDiffChanged(showSideBySideDiff: boolean) {
    return this.appStore._setShowSideBySideDiff(showSideBySideDiff)
  }

  /** Install the global Git LFS filters. */
  public installGlobalLFSFilters(force: boolean): Promise<void> {
    return this.appStore._installGlobalLFSFilters(force)
  }

  /** Install the LFS filters */
  public installLFSHooks(
    repositories: ReadonlyArray<Repository>
  ): Promise<void> {
    return this.appStore._installLFSHooks(repositories)
  }

  /** Change the selected Clone Repository tab. */
  public changeCloneRepositoriesTab(tab: CloneRepositoryTab): Promise<void> {
    return this.appStore._changeCloneRepositoriesTab(tab)
  }

  /** Remember the account picked in the GitHub tab of Clone Repository. */
  public changeCloneRepositoriesAccount(account: IAccountIdentity): void {
    this.appStore._changeCloneRepositoriesAccount(account)
  }

  /**
   * Request a refresh of the list of repositories that
   * the provided account has explicit permissions to access.
   * See ApiRepositoriesStore for more details.
   */
  public refreshApiRepositories(account: Account) {
    return this.appStore._refreshApiRepositories(account)
  }

  /** Change the selected Branches foldout tab. */
  public changeBranchesTab(tab: BranchesTab): Promise<void> {
    return this.appStore._changeBranchesTab(tab)
  }

  /**
   * Open the Explore page at the GitHub instance of this repository
   */
  public showGitHubExplore(repository: Repository): Promise<void> {
    return this.appStore._showGitHubExplore(repository)
  }

  /**
   * Open the Create Pull Request page on GitHub after verifying ahead/behind.
   *
   * Note that this method will present the user with a dialog in case the
   * current branch in the repository is ahead or behind the remote.
   * The dialog lets the user choose whether get in sync with the remote
   * or open the PR anyway. This is distinct from the
   * openCreatePullRequestInBrowser method which immediately opens the
   * create pull request page without showing a dialog.
   */
  public createPullRequest(
    repository: Repository,
    baseBranch?: Branch
  ): Promise<void> {
    return this.appStore._createPullRequest(repository, baseBranch)
  }

  /**
   * Show the current pull request on github.com
   */
  public showPullRequest(repository: Repository): Promise<void> {
    return this.appStore._showPullRequest(repository)
  }

  /**
   * Open a browser and navigate to the provided pull request
   */
  public async showPullRequestByPR(pr: PullRequest): Promise<void> {
    return this.appStore._showPullRequestByPR(pr)
  }

  /**
   * Immediately open the Create Pull Request page on GitHub.
   *
   * See the createPullRequest method for more details.
   */
  public openCreatePullRequestInBrowser(
    repository: Repository,
    branch: Branch
  ): Promise<void> {
    return this.appStore._openCreatePullRequestInBrowser(repository, branch)
  }

  /**
   * Update the existing `upstream` remote to point to the repository's parent.
   */
  public updateExistingUpstreamRemote(repository: Repository): Promise<void> {
    return this.appStore._updateExistingUpstreamRemote(repository)
  }

  /** Ignore the existing `upstream` remote. */
  public ignoreExistingUpstreamRemote(repository: Repository): Promise<void> {
    return this.appStore._ignoreExistingUpstreamRemote(repository)
  }

  /** Checks out a PR whose ref exists locally or in a forked repo. */
  public async checkoutPullRequest(
    repository: RepositoryWithGitHubRepository,
    pullRequest: PullRequest
  ): Promise<void> {
    if (pullRequest.head.gitHubRepository.cloneURL === null) {
      return
    }

    return this.appStore._checkoutPullRequest(
      repository,
      pullRequest.pullRequestNumber,
      pullRequest.head.gitHubRepository.owner.login,
      pullRequest.head.gitHubRepository.cloneURL,
      pullRequest.head.ref
    )
  }

  /**
   * Set whether the user has chosen to hide or show the
   * co-authors field in the commit message component
   *
   * @param repository Co-author settings are per-repository
   */
  public setShowCoAuthoredBy(
    repository: Repository,
    showCoAuthoredBy: boolean
  ) {
    return this.appStore._setShowCoAuthoredBy(repository, showCoAuthoredBy)
  }

  /**
   * Update the per-repository co-authors list
   *
   * @param repository Co-author settings are per-repository
   * @param coAuthors  Zero or more authors
   */
  public setCoAuthors(
    repository: Repository,
    coAuthors: ReadonlyArray<Author>
  ) {
    return this.appStore._setCoAuthors(repository, coAuthors)
  }

  /**
   * Initialize the compare state for the current repository.
   */
  public initializeCompare(
    repository: Repository,
    initialAction?: CompareAction
  ) {
    return this.appStore._initializeCompare(repository, initialAction)
  }

  /**
   * Update the compare state for the current repository
   */
  public executeCompare(repository: Repository, action: CompareAction) {
    return this.appStore._executeCompare(repository, action)
  }

  /** Update the compare form state for the current repository */
  public updateCompareForm<K extends keyof ICompareFormUpdate>(
    repository: Repository,
    newState: Pick<ICompareFormUpdate, K>
  ) {
    return this.appStore._updateCompareForm(repository, newState)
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

  public setConfirmDiscardStashSetting(value: boolean) {
    return this.appStore._setConfirmDiscardStashSetting(value)
  }

  public setConfirmCheckoutCommitSetting(value: boolean) {
    return this.appStore._setConfirmCheckoutCommitSetting(value)
  }

  public setConfirmForcePushSetting(value: boolean) {
    return this.appStore._setConfirmForcePushSetting(value)
  }

  public setConfirmUndoCommitSetting(value: boolean) {
    return this.appStore._setConfirmUndoCommitSetting(value)
  }

  public setConfirmCommitFilteredChanges(value: boolean) {
    return this.appStore._setConfirmCommitFilteredChanges(value)
  }

  public setConfirmCommitMessageOverrideSetting(value: boolean) {
    return this.appStore._setConfirmCommitMessageOverrideSetting(value)
  }

  public setConfirmWorktreeRemovalSetting(value: boolean) {
    return this.appStore._setConfirmWorktreeRemovalSetting(value)
  }

  /**
   * Converts a local repository to use the given fork
   * as its default remote and associated `GitHubRepository`.
   */
  public async convertRepositoryToFork(
    repository: RepositoryWithGitHubRepository,
    fork: IAPIFullRepository
  ): Promise<Repository> {
    return this.appStore._convertRepositoryToFork(repository, fork)
  }

  /**
   * Increments the `mergeIntoCurrentBranchMenuCount` metric
   */
  public recordMenuInitiatedMerge(isSquash: boolean = true) {
    return this.statsStore.recordMenuInitiatedMerge(isSquash)
  }

  /**
   * Set the application-wide theme
   */
  public setSelectedTheme(theme: ApplicationTheme) {
    return this.appStore._setSelectedTheme(theme)
  }

  /**
   * Set the application-wide tab size
   */
  public setSelectedTabSize(tabSize: number) {
    return this.appStore._setSelectedTabSize(tabSize)
  }

  /**
   * Increments either the `repoWithIndicatorClicked` or
   * the `repoWithoutIndicatorClicked` metric
   */
  public recordRepoClicked(repoHasIndicator: boolean) {
    return this.statsStore.recordRepoClicked(repoHasIndicator)
  }

  public recordWelcomeWizardInitiated() {
    return this.statsStore.recordWelcomeWizardInitiated()
  }

  public recordCreateRepository() {
    this.statsStore.recordCreateRepository()
  }

  public recordAddExistingRepository() {
    this.statsStore.recordAddExistingRepository()
  }

  // TODO: more rebase-related actions

  /**
   * Refresh the list of open pull requests for the given repository.
   */
  public refreshPullRequests(repository: Repository): Promise<void> {
    return this.appStore._refreshPullRequests(repository)
  }

  /**
   * Attempt to retrieve a commit status for a particular
   * ref. If the ref doesn't exist in the cache this function returns null.
   *
   * Useful for component who wish to have a value for the initial render
   * instead of waiting for the subscription to produce an event.
   */
  public tryGetCommitStatus(
    repository: GitHubRepository,
    localRepository: Repository,
    ref: string,
    branchName?: string
  ): ICombinedRefCheck | null {
    return this.commitStatusStore.tryGetStatus(
      repository,
      localRepository,
      ref,
      branchName
    )
  }

  /**
   * Subscribe to commit status updates for a particular ref.
   *
   * @param repository The GitHub repository to use when looking up commit status.
   * @param localRepository The local repository providing the account assignment.
   * @param ref        The commit ref (can be a SHA or a Git ref) for which to
   *                   fetch status.
   * @param callback   A callback which will be invoked whenever the
   *                   store updates a commit status for the given ref.
   * @param branchName If we want to retrieve action workflow checks with the
   *                   sub, we provide the branch name for it.
   */
  public subscribeToCommitStatus(
    repository: GitHubRepository,
    localRepository: Repository,
    ref: string,
    callback: StatusCallBack,
    branchName?: string
  ): Disposable {
    return this.commitStatusStore.subscribe(
      repository,
      localRepository,
      ref,
      callback,
      branchName
    )
  }

  /**
   * Invoke a manual refresh of the status for a particular ref
   */
  public manualRefreshSubscription(
    repository: GitHubRepository,
    localRepository: Repository,
    ref: string,
    pendingChecks: ReadonlyArray<IRefCheck>
  ): Promise<void> {
    return this.commitStatusStore.manualRefreshSubscription(
      repository,
      localRepository,
      ref,
      pendingChecks
    )
  }

  /**
   * Triggers GitHub to rerequest a list of check suites, without pushing new
   * code to a repository.
   */
  public async rerequestCheckSuites(
    repository: GitHubRepository,
    localRepository: Repository,
    checkRuns: ReadonlyArray<IRefCheck>,
    failedOnly: boolean
  ): Promise<ReadonlyArray<boolean>> {
    if ((await this.ensureRepositoryAccount(localRepository)) === undefined) {
      return []
    }
    localRepository = await this.appStore._getCurrentRepository(localRepository)

    const promises = new Array<Promise<boolean>>()

    // If it is one and in actions check, we can rerun it individually.
    if (checkRuns.length === 1 && checkRuns[0].actionsWorkflow !== undefined) {
      promises.push(
        this.commitStatusStore.rerunJob(
          repository,
          localRepository,
          checkRuns[0].id
        )
      )
      return Promise.all(promises)
    }

    const checkSuiteIds = new Set<number>()
    const workflowRunIds = new Set<number>()
    for (const cr of checkRuns) {
      if (failedOnly && cr.actionsWorkflow !== undefined) {
        workflowRunIds.add(cr.actionsWorkflow.id)
        continue
      }

      // There could still be failed ones that are not action and only way to
      // rerun them is to rerun their whole check suite
      if (cr.checkSuiteId !== null) {
        checkSuiteIds.add(cr.checkSuiteId)
      }
    }

    for (const id of workflowRunIds) {
      promises.push(
        this.commitStatusStore.rerunFailedJobs(repository, localRepository, id)
      )
    }

    for (const id of checkSuiteIds) {
      promises.push(
        this.commitStatusStore.rerequestCheckSuite(
          repository,
          localRepository,
          id
        )
      )
    }

    return Promise.all(promises)
  }

  /**
   * Gets a single check suite using its id
   */
  public async fetchCheckSuite(
    repository: GitHubRepository,
    localRepository: Repository,
    checkSuiteId: number
  ): Promise<IAPICheckSuite | null> {
    return this.commitStatusStore.fetchCheckSuite(
      repository,
      localRepository,
      checkSuiteId
    )
  }

  /**
   * Creates a stash for the current branch. Note that this will
   * override any stash that already exists for the current branch.
   *
   * @param repository
   * @param showConfirmationDialog  Whether to show a confirmation dialog if an
   *                                existing stash exists (defaults to true).
   */
  public createStashForCurrentBranch(
    repository: Repository,
    showConfirmationDialog: boolean = true
  ) {
    return this.appStore._createStashForCurrentBranch(
      repository,
      showConfirmationDialog
    )
  }

  /** Drops the given stash in the given repository */
  public dropStash(repository: Repository, stashEntry: IStashEntry) {
    return this.appStore._dropStashEntry(repository, stashEntry)
  }

  /** Pop the given stash in the given repository */
  public popStash(repository: Repository, stashEntry: IStashEntry) {
    return this.appStore._popStashEntry(repository, stashEntry)
  }

  /**
   * Set the width of the commit summary column in the
   * history view to the given value.
   */
  public setStashedFilesWidth = (width: number): Promise<void> => {
    return this.appStore._setStashedFilesWidth(width)
  }

  /**
   * Reset the width of the commit summary column in the
   * history view to its default value.
   */
  public resetStashedFilesWidth = (): Promise<void> => {
    return this.appStore._resetStashedFilesWidth()
  }

  /** Hide the diff for stashed changes */
  public hideStashedChanges(repository: Repository) {
    return this.appStore._hideStashedChanges(repository)
  }

  /** Call when the user opts to skip the pick editor step of the onboarding tutorial */
  public skipPickEditorTutorialStep(repository: Repository) {
    return this.appStore._skipPickEditorTutorialStep(repository)
  }

  /**
   * Call when the user has either created a pull request or opts to
   * skip the create pull request step of the onboarding tutorial
   */
  public markPullRequestTutorialStepAsComplete(repository: Repository) {
    return this.appStore._markPullRequestTutorialStepAsComplete(repository)
  }

  public markTutorialCompletionAsAnnounced(repository: Repository) {
    return this.appStore._markTutorialCompletionAsAnnounced(repository)
  }

  /**
   * Create a tutorial repository using the given account. The account
   * determines which host (i.e. GitHub.com or a GHES instance) that
   * the tutorial repository should be created on.
   *
   * @param account The account (and thereby the GitHub host) under
   *                which the repository is to be created created
   */
  public createTutorialRepository(account: Account) {
    return this.appStore._createTutorialRepository(account)
  }

  /** Open the issue creation page for a GitHub repository in a browser */
  public async openIssueCreationPage(repository: Repository): Promise<boolean> {
    // Default to creating issue on parent repo
    // See https://github.com/desktop/desktop/issues/9232 for rationale
    const url = getGitHubHtmlUrl(repository)
    if (url !== null) {
      this.statsStore.increment('issueCreationWebpageOpenedCount')
      return this.appStore._openInBrowser(`${url}/issues/new/choose`)
    } else {
      return false
    }
  }

  public setRepositoryIndicatorsEnabled(repositoryIndicatorsEnabled: boolean) {
    this.appStore._setRepositoryIndicatorsEnabled(repositoryIndicatorsEnabled)
  }

  public setCommitSpellcheckEnabled(commitSpellcheckEnabled: boolean) {
    this.appStore._setCommitSpellcheckEnabled(commitSpellcheckEnabled)
  }

  public setUseWindowsOpenSSH(useWindowsOpenSSH: boolean) {
    this.appStore._setUseWindowsOpenSSH(useWindowsOpenSSH)
  }

  public setShowCommitLengthWarning(showCommitLengthWarning: boolean) {
    this.appStore._setShowCommitLengthWarning(showCommitLengthWarning)
  }

  public setNotificationsEnabled(notificationsEnabled: boolean) {
    this.appStore._setNotificationsEnabled(notificationsEnabled)
  }

  /** Method to set the drag element */
  public setDragElement(dragElement: DragElement): void {
    this.appStore._setDragElement(dragElement)
  }

  /** Method to clear the drag element */
  public clearDragElement(): void {
    this.appStore._setDragElement(null)
  }

  /** Gets a branches ahead behind remote or null if doesn't exist on remote */
  public async getBranchAheadBehind(
    repository: Repository,
    branch: Branch
  ): Promise<IAheadBehind | null> {
    return this.appStore._getBranchAheadBehind(repository, branch)
  }

  /** Set whether thank you is in order for external contributions */
  public setLastThankYou(lastThankYou: ILastThankYou) {
    this.appStore._setLastThankYou(lastThankYou)
  }

  /** Set whether or not the user wants to use a custom external editor */
  public setUseCustomEditor(useCustomEditor: boolean) {
    this.appStore._setUseCustomEditor(useCustomEditor)
  }

  /** Set the custom external editor info */
  public setCustomEditor(customEditor: ICustomIntegration) {
    this.appStore._setCustomEditor(customEditor)
  }

  /** Set whether or not the user wants to use a custom shell */
  public setUseCustomShell(useCustomShell: boolean) {
    this.appStore._setUseCustomShell(useCustomShell)
  }

  /** Set the custom shell info */
  public setCustomShell(customShell: ICustomIntegration) {
    this.appStore._setCustomShell(customShell)
  }

  /** Opens conflicts found banner for part of multi commit operation */
  public onConflictsFoundBanner = (
    repository: Repository,
    operationDescription: string | JSX.Element,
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

  public setShowCIStatusPopover(showCIStatusPopover: boolean) {
    this.appStore._setShowCIStatusPopover(showCIStatusPopover)
    if (showCIStatusPopover) {
      this.statsStore.increment('opensCheckRunsPopover')
    }
  }

  public _toggleCIStatusPopover() {
    this.appStore._toggleCIStatusPopover()
  }

  public recordPullRequestReviewDialogSwitchToPullRequest(
    reviewType: ValidNotificationPullRequestReviewState
  ) {
    this.statsStore.recordPullRequestReviewDialogSwitchToPullRequest(reviewType)
  }

  public showUnreachableCommits(selectedTab: UnreachableCommitsTab) {
    this.statsStore.increment(
      'multiCommitDiffUnreachableCommitsDialogOpenedCount'
    )

    this.showPopup({
      type: PopupType.UnreachableCommits,
      selectedTab,
    })
  }

  public startPullRequest(repository: Repository) {
    return this.appStore._startPullRequest(repository)
  }

  /**
   * Change the selected changed file of the current pull request state.
   */
  public changePullRequestFileSelection(
    repository: Repository,
    file: CommittedFileChange
  ): Promise<void> {
    return this.appStore._changePullRequestFileSelection(repository, file)
  }

  /**
   * Set the width of the file list column in the pull request files changed
   */
  public setPullRequestFileListWidth(width: number): Promise<void> {
    return this.appStore._setPullRequestFileListWidth(width)
  }

  /**
   * Reset the width of the file list column in the pull request files changed
   */
  public resetPullRequestFileListWidth(): Promise<void> {
    return this.appStore._resetPullRequestFileListWidth()
  }

  public updatePullRequestBaseBranch(repository: Repository, branch: Branch) {
    this.appStore._updatePullRequestBaseBranch(repository, branch)
  }

  /**
   * Attempts to quit the app if it's not updating, unless requested to quit
   * even if it is updating.
   *
   * @param evenIfUpdating Whether to quit even if the app is updating.
   */
  public quitApp(evenIfUpdating: boolean) {
    this.appStore._quitApp(evenIfUpdating)
  }

  /**
   * Cancels quitting the app. This could be needed if, on macOS, the user tries
   * to quit the app while an update is in progress, but then after being
   * informed about the issues that could cause they decided to not close the
   * app yet.
   */
  public cancelQuittingApp() {
    this.appStore._cancelQuittingApp()
  }

  /**
   * Sets the user's preference for which pull request suggested next action to
   * use
   */
  public setPullRequestSuggestedNextAction(
    value: PullRequestSuggestedNextAction
  ) {
    return this.appStore._setPullRequestSuggestedNextAction(value)
  }

  public appFocusedElementChanged() {
    this.appStore._appFocusedElementChanged()
  }

  public updateCachedRepoRulesets(rulesets: Array<IAPIRepoRuleset | null>) {
    this.appStore._updateCachedRepoRulesets(rulesets)
  }

  public onChecksFailedNotification(
    repository: RepositoryWithGitHubRepository,
    pullRequest: PullRequest,
    checks: ReadonlyArray<IRefCheck>
  ) {
    this.appStore.onChecksFailedNotification(repository, pullRequest, checks)
  }

  public setUnderlineLinksSetting(underlineLinks: boolean) {
    return this.appStore._updateUnderlineLinks(underlineLinks)
  }

  public setDiffCheckMarksSetting(diffCheckMarks: boolean) {
    return this.appStore._updateShowDiffCheckMarks(diffCheckMarks)
  }

  /** Set whether the worktree list is shown even without linked worktrees. */
  public setAlwaysShowWorktreeList(alwaysShowWorktreeList: boolean) {
    return this.appStore._setAlwaysShowWorktreeList(alwaysShowWorktreeList)
  }

  public setPreferAbsoluteDates(value: boolean) {
    return this.appStore._setPreferAbsoluteDates(value)
  }

  public testPruneBranches() {
    return this.appStore._testPruneBranches()
  }

  /** Read the current account's token-expiration metadata for the test dialog. */
  public getAccountTokenExpirationForTesting(account: Account) {
    return this.appStore._getAccountTokenExpirationForTesting(account)
  }

  /** Change local token expiry for testing, or reset it by passing undefined. */
  public setAccountTokenExpirationForTesting(
    account: Account,
    expiresAt: number | undefined
  ) {
    return this.appStore._setAccountTokenExpirationForTesting(
      account,
      expiresAt
    )
  }

  public editGlobalGitConfig() {
    return this.appStore._editGlobalGitConfig()
  }

  public setChangesListFilterText(repository: Repository, filterText: string) {
    return this.appStore._setChangesListFilterText(repository, filterText)
  }
  public setIncludedChangesInCommitFilter(
    repository: Repository,
    isIncludedInCommit: boolean
  ) {
    return this.appStore._setIncludedChangesInCommitFilter(
      repository,
      isIncludedInCommit
    )
  }

  public setFilterNewFiles(repository: Repository, isNewFile: boolean) {
    return this.appStore._setFilterNewFiles(repository, isNewFile)
  }

  public setFilterModifiedFiles(
    repository: Repository,
    isModifiedFile: boolean
  ) {
    return this.appStore._setFilterModifiedFiles(repository, isModifiedFile)
  }

  public setFilterDeletedFiles(repository: Repository, isDeletedFile: boolean) {
    return this.appStore._setFilterDeletedFiles(repository, isDeletedFile)
  }

  public setFilterExcludedFiles(
    repository: Repository,
    isExcludedFromCommit: boolean
  ) {
    return this.appStore._setFilterExcludedFiles(
      repository,
      isExcludedFromCommit
    )
  }

  public async createPushProtectionBypass(
    reason: BypassReasonType,
    placeholderId: string,
    bypassURL: string
  ): Promise<IAPICreatePushProtectionBypassResponse | null> {
    return this.appStore._createPushProtectionBypass(
      reason,
      placeholderId,
      bypassURL
    )
  }

  public toggleChangesFilterVisibility() {
    this.appStore._toggleChangesFilterVisibility()
  }

  /** Set the selected Copilot model for a specific feature. */
  public setSelectedCopilotModel(
    account: Account,
    feature: CopilotFeature,
    model: string | null
  ) {
    return this.appStore._setSelectedCopilotModel(account, feature, model)
  }

  /** Replace all account-scoped Copilot model selections at once. */
  public setSelectedCopilotModelsByAccount(
    modelsByAccount: CopilotModelSelectionsByAccount
  ) {
    return this.appStore._setSelectedCopilotModelsByAccount(modelsByAccount)
  }

  public setAlwaysUseCopilotForConflictResolution(value: boolean): void {
    this.appStore._setAlwaysUseCopilotForConflictResolution(value)
  }

  /** Fetch the list of available Copilot models from the SDK. */
  public fetchCopilotModels(): Promise<void> {
    return this.appStore._fetchCopilotModels()
  }

  /** Fetch Copilot quota usage snapshots from the SDK. */
  public fetchCopilotQuotaSnapshots(): Promise<void> {
    return this.appStore._fetchCopilotQuotaSnapshots()
  }

  /**
   * Add a new BYOK Copilot provider. The secret (API key / bearer token)
   * is stored separately in the OS keychain.
   */
  public async addCopilotBYOKProvider(
    provider: IBYOKProvider,
    secret: string | null
  ): Promise<void> {
    try {
      await this.appStore._addCopilotBYOKProvider(provider, secret)
    } catch (e) {
      log.error(`Error adding BYOK Copilot provider '${provider.name}'`, e)
      this.postError(e)
    }
  }

  /**
   * Update a BYOK Copilot provider. Pass `secret = undefined` to leave the
   * stored secret untouched, `null` to clear it, or a string to overwrite it.
   */
  public async updateCopilotBYOKProvider(
    provider: IBYOKProvider,
    secret: string | null | undefined
  ): Promise<void> {
    try {
      await this.appStore._updateCopilotBYOKProvider(provider, secret)
    } catch (e) {
      log.error(`Error updating BYOK Copilot provider '${provider.name}'`, e)
      this.postError(e)
    }
  }

  /** Remove a BYOK Copilot provider and its stored secret. */
  public async deleteCopilotBYOKProvider(id: string): Promise<void> {
    try {
      await this.appStore._deleteCopilotBYOKProvider(id)
    } catch (e) {
      log.error(`Error deleting BYOK Copilot provider '${id}'`, e)
      this.postError(e)
    }
  }
}
