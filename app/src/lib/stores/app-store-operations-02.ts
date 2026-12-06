import { storePushAfterAssistedCommit } from './helpers/assisted-commit-push-storage'
import { type IRepositoryGitScope } from '../git/repository-operation'
import { GitStore } from '.'
import { isDotComAccount } from '../../models/account'
import { ICommitContext } from '../../models/commit'
import { DiffSelection, DiffSelectionType } from '../../models/diff'
import { hasWritePermission } from '../../models/github-repository'
import { Repository } from '../../models/repository'
import {
  CommittedFileChange,
  WorkingDirectoryFileChange,
  WorkingDirectoryStatus,
} from '../../models/status'
import { CommitMode } from '../../models/commit-mode'
import { AssistedCommitRunOutcome } from '../../models/assisted-commit-run'
import { ICopilotAssistedCommitRequest } from '../../models/copilot-assisted-commit'
import { storeCommitMode } from './helpers/commit-mode-storage'
import { updatePreferredAppMenuItemLabels } from '../../ui/main-process-proxy'
import {
  RepositorySectionTab,
  SelectionType,
  IRepositoryState,
  ChangesSelectionKind,
  IMultiCommitOperationState,
} from '../app-state'
import { getAccountForRepository } from '../get-account-for-repository'
import {
  getAuthorIdentity,
  getCommitDiff,
  isCoAuthoredByTrailer,
  getBranchesPointedAt,
  IStatusResult,
  listWorktrees,
} from '../git'
import { ForcePushBranchState, getCurrentBranchForcePushState } from '../rebase'
import { setBoolean } from '../local-storage'
import { selectWorkingDirectoryFiles } from './updates/changes-state'
import { StashedChangesLoadStates } from '../../models/stash-entry'
import { MenuLabelsEvent } from '../../models/menu-labels'
import { findRemoteBranchName } from './helpers/find-branch-name'
import { isAttributableEmailFor } from '../email'
import { MultiCommitOperationKind } from '../../models/multi-commit-operation'
import { UseWindowsOpenSSHKey } from '../ssh/ssh'
import { offsetFromNow } from '../offset-from'
import { findContributionTargetDefaultBranch } from '../branch'
import {
  showCommitLengthWarningKey,
  commitSpellcheckEnabledKey,
  repositoryIndicatorsEnabledKey,
} from './app-store-constants'
import { AppStoreOperations01 } from './app-store-operations-01'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations02 extends AppStoreOperations01 {
  /**
   * Update menu labels for the selected repository.
   *
   * If selected repository type is a `CloningRepository` or
   * `MissingRepository`, the menu labels will be updated but they will lack
   * the expected `IRepositoryState` and revert to the default values.
   */
  protected updateMenuLabelsForSelectedRepository() {
    const { selectedState } = this.getState()

    if (
      selectedState !== null &&
      selectedState.type === SelectionType.Repository
    ) {
      this.updateMenuItemLabels(selectedState.state)
    } else {
      this.updateMenuItemLabels(null)
    }
  }

  /**
   * Update the menus in the main process using the provided repository state
   *
   * @param state the current repository state, or `null` if the repository is
   *              being cloned or is missing
   */
  protected updateMenuItemLabels(state: IRepositoryState | null) {
    const {
      useCustomShell,
      selectedShell,
      selectedRepository,
      useCustomEditor,
      selectedExternalEditor,
      askForConfirmationOnRepositoryRemoval,
      askForConfirmationOnForcePush,
    } = this

    const labels: MenuLabelsEvent = {
      selectedShell: useCustomShell ? null : selectedShell,
      selectedExternalEditor: useCustomEditor ? null : selectedExternalEditor,
      askForConfirmationOnRepositoryRemoval,
      askForConfirmationOnForcePush,
    }

    if (state === null) {
      updatePreferredAppMenuItemLabels(labels)
      return
    }

    const { changesState, branchesState, aheadBehind } = state
    const { currentPullRequest } = branchesState

    let contributionTargetDefaultBranch: string | undefined
    if (selectedRepository instanceof Repository) {
      contributionTargetDefaultBranch =
        findContributionTargetDefaultBranch(selectedRepository, branchesState)
          ?.name ?? undefined
    }

    // From the menu, we'll offer to force-push whenever it's possible, regardless
    // of whether or not the user performed any action we know would be followed
    // by a force-push.
    const isForcePushForCurrentRepository =
      getCurrentBranchForcePushState(branchesState, aheadBehind) !==
      ForcePushBranchState.NotAvailable

    const isStashedChangesVisible =
      changesState.selection.kind === ChangesSelectionKind.Stash

    const askForConfirmationWhenStashingAllChanges =
      changesState.stashEntry !== null

    updatePreferredAppMenuItemLabels({
      ...labels,
      contributionTargetDefaultBranch,
      isForcePushForCurrentRepository,
      isStashedChangesVisible,
      hasCurrentPullRequest: currentPullRequest !== null,
      askForConfirmationWhenStashingAllChanges,
      isChangesFilterVisible: this.showChangesFilter,
    })
  }

  protected async getMergeConflictsTheirBranch(
    repository: Repository,
    isSquash: boolean,
    multiCommitOperationState: IMultiCommitOperationState | null
  ): Promise<string | undefined> {
    let theirBranch: string | undefined
    if (
      multiCommitOperationState !== null &&
      multiCommitOperationState.operationDetail.kind ===
        MultiCommitOperationKind.Merge &&
      multiCommitOperationState.operationDetail.sourceBranch !== null
    ) {
      theirBranch = multiCommitOperationState.operationDetail.sourceBranch.name
    }

    if (theirBranch === undefined && !isSquash) {
      const possibleTheirsBranches = await getBranchesPointedAt(
        repository,
        'MERGE_HEAD'
      )

      // null means we encountered an error
      if (possibleTheirsBranches === null) {
        return
      }

      theirBranch =
        possibleTheirsBranches.length === 1
          ? possibleTheirsBranches[0]
          : undefined
    }
    return theirBranch
  }

  /**
   * Changes the selection in the changes view to the working directory and
   * optionally selects one or more files from the working directory.
   *
   *  @param files An array of files to select when showing the working directory.
   *               If undefined this method will preserve the previously selected
   *               files or pick the first changed file if no selection exists.
   *
   * Note: This shouldn't be called directly. See `Dispatcher`.
   */
  public async _selectWorkingDirectoryFiles(
    repository: Repository,
    files?: ReadonlyArray<WorkingDirectoryFileChange>
  ): Promise<void> {
    this.repositoryStateCache.updateChangesState(repository, state =>
      selectWorkingDirectoryFiles(state, files)
    )

    this.updateMenuLabelsForSelectedRepository()
    this.emitUpdate()
    this.updateChangesWorkingDirectoryDiff(repository)
  }

  /**
   * Loads or re-loads (refreshes) the diff for the currently selected file
   * in the working directory. This operation is a noop if there's no currently
   * selected file.
   */
  protected updateChangesWorkingDirectoryDiff(
    repository: Repository
  ): Promise<void> {
    return this.assistedCommits.readers.updateDiff(repository)
  }

  public _hideStashedChanges(repository: Repository) {
    const { changesState } = this.repositoryStateCache.get(repository)

    // makes this safe to call even when the stash ui is not visible
    if (changesState.selection.kind !== ChangesSelectionKind.Stash) {
      return
    }

    this.repositoryStateCache.updateChangesState(repository, state => {
      const files = state.workingDirectory.files
      const selectedFileIds = files
        .filter(f => f.selection.getSelectionType() !== DiffSelectionType.None)
        .map(f => f.id)

      return {
        selection: {
          kind: ChangesSelectionKind.WorkingDirectory,
          diff: null,
          selectedFileIDs: selectedFileIds,
        },
      }
    })
    this.emitUpdate()

    this.updateMenuLabelsForSelectedRepository()
  }

  /**
   * Changes the selection in the changes view to the stash entry view and
   * optionally selects a particular file from the current stash entry.
   *
   *  @param file  A file to select when showing the stash entry.
   *               If undefined this method will preserve the previously selected
   *               file or pick the first changed file if no selection exists.
   *
   * Note: This shouldn't be called directly. See `Dispatcher`.
   */
  public async _selectStashedFile(
    repository: Repository,
    file?: CommittedFileChange | null
  ): Promise<void> {
    this.repositoryStateCache.update(repository, () => ({
      selectedSection: RepositorySectionTab.Changes,
    }))
    this.repositoryStateCache.updateChangesState(repository, state => {
      let selectedStashedFile: CommittedFileChange | null = null
      const { stashEntry, selection } = state

      const currentlySelectedFile =
        selection.kind === ChangesSelectionKind.Stash
          ? selection.selectedStashedFile
          : null

      const currentFiles =
        stashEntry !== null &&
        stashEntry.files.kind === StashedChangesLoadStates.Loaded
          ? stashEntry.files.files
          : []

      if (file === undefined) {
        if (currentlySelectedFile !== null) {
          // Ensure the requested file exists in the stash entry and
          // that we can use reference equality to figure out which file
          // is selected in the list. If we can't find it we'll pick the
          // first file available or null if no files have been loaded.
          selectedStashedFile =
            currentFiles.find(x => x.id === currentlySelectedFile.id) ||
            currentFiles[0] ||
            null
        } else {
          // No current selection, let's just pick the first file available
          // or null if no files have been loaded.
          selectedStashedFile = currentFiles[0] || null
        }
      } else if (file !== null) {
        // Look up the selected file in the stash entry, it's possible that
        // the stash entry or file list has changed since the consumer called
        // us. The working directory selection handles this by using IDs rather
        // than references.
        selectedStashedFile = currentFiles.find(x => x.id === file.id) || null
      }

      return {
        selection: {
          kind: ChangesSelectionKind.Stash,
          selectedStashedFile,
          selectedStashedFileDiff: null,
        },
      }
    })

    this.updateMenuLabelsForSelectedRepository()
    this.emitUpdate()
    this.updateChangesStashDiff(repository)

    if (!this.hasUserViewedStash) {
      // `hasUserViewedStash` is reset to false on every branch checkout
      // so we increment the metric before setting `hasUserViewedStash` to true
      // to make sure we only increment on the first view after checkout
      this.statsStore.increment('stashViewedAfterCheckoutCount')
      this.hasUserViewedStash = true
    }
  }

  protected async updateChangesStashDiff(repository: Repository) {
    const stateBeforeLoad = this.repositoryStateCache.get(repository)
    const changesStateBeforeLoad = stateBeforeLoad.changesState
    const selectionBeforeLoad = changesStateBeforeLoad.selection

    if (selectionBeforeLoad.kind !== ChangesSelectionKind.Stash) {
      return
    }

    const stashEntry = changesStateBeforeLoad.stashEntry

    if (stashEntry === null) {
      return
    }

    let file = selectionBeforeLoad.selectedStashedFile

    if (file === null) {
      if (stashEntry.files.kind === StashedChangesLoadStates.Loaded) {
        if (stashEntry.files.files.length > 0) {
          file = stashEntry.files.files[0]
        }
      }
    }

    if (file === null) {
      this.repositoryStateCache.updateChangesState(repository, () => ({
        selection: {
          kind: ChangesSelectionKind.Stash,
          selectedStashedFile: null,
          selectedStashedFileDiff: null,
        },
      }))
      this.emitUpdate()
      return
    }

    const diff = await getCommitDiff(repository, file, file.commitish)

    const stateAfterLoad = this.repositoryStateCache.get(repository)
    const changesStateAfterLoad = stateAfterLoad.changesState

    // Something has changed during our async getCommitDiff, bail
    if (
      changesStateAfterLoad.selection.kind !== ChangesSelectionKind.Stash ||
      changesStateAfterLoad.selection.selectedStashedFile !==
        selectionBeforeLoad.selectedStashedFile
    ) {
      return
    }

    this.repositoryStateCache.updateChangesState(repository, () => ({
      selection: {
        kind: ChangesSelectionKind.Stash,
        selectedStashedFile: file,
        selectedStashedFileDiff: diff,
      },
    }))
    this.emitUpdate()
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _prepareCopilotAssistedCommitRequest(
    repository: Repository,
    request: ICopilotAssistedCommitRequest
  ): Promise<ICopilotAssistedCommitRequest> {
    return this.assistedCommits.prepare(repository, request)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _createCopilotAssistedCommits(
    repository: Repository,
    request: ICopilotAssistedCommitRequest
  ): Promise<AssistedCommitRunOutcome> {
    return this.assistedCommits.create(repository, request)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _cancelCopilotAssistedCommits(
    repository: Repository,
    runId: string
  ): void {
    this.assistedCommits.state.cancel(repository, runId)
  }

  public _retryCopilotAssistedCommitPush(
    repository: Repository,
    runId: string
  ): Promise<AssistedCommitRunOutcome | undefined> {
    return this.assistedCommits.push.retry(repository, runId)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _retryCopilotAssistedCommitRecovery(
    repository: Repository,
    runId: string
  ): Promise<void> {
    return this.assistedCommits.recovery.retry(repository, runId)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _dismissCopilotAssistedCommitError(
    repository: Repository,
    runId: string
  ): void {
    this.assistedCommits.recovery.dismiss(repository, runId)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async _recordCommitStats(
    gitStore: GitStore,
    repository: Repository,
    repositoryState: IRepositoryState,
    context: ICommitContext,
    selectedFiles: readonly WorkingDirectoryFileChange[],
    isAmend: boolean,
    partialSelection?: boolean
  ) {
    await this.statsStore.recordCommit()

    const includedPartialSelections =
      partialSelection ??
      selectedFiles.some(
        file => file.selection.getSelectionType() === DiffSelectionType.Partial
      )
    if (includedPartialSelections) {
      this.statsStore.increment('partialCommits')
    }

    if (context.messageGeneratedByCopilot === true) {
      this.statsStore.increment('generateCommitMessageUsedVerbatimCount')
    }

    if (isAmend) {
      this.statsStore.recordAmendCommitSuccessful(selectedFiles.length > 0)
    }

    const { trailers } = context
    if (trailers !== undefined && trailers.some(isCoAuthoredByTrailer)) {
      this.statsStore.increment('coAuthoredCommits')
    }

    const account = getAccountForRepository(this.accounts, repository)
    if (repository.gitHubRepository !== null) {
      if (account !== null) {
        if (isDotComAccount(account)) {
          this.statsStore.increment('dotcomCommits')
        } else {
          this.statsStore.increment('enterpriseCommits')
        }

        const { commitAuthor } = repositoryState
        if (commitAuthor !== null) {
          if (!isAttributableEmailFor(account, commitAuthor.email)) {
            this.statsStore.increment('unattributedCommits')
          }
        }
      }

      const branchProtectionsFound =
        await this.repositoriesStore.hasBranchProtectionsConfigured(
          repository.gitHubRepository
        )

      if (branchProtectionsFound) {
        this.statsStore.increment('commitsToRepositoryWithBranchProtections')
      }

      const branchName = findRemoteBranchName(
        gitStore.tip,
        gitStore.currentRemote,
        repository.gitHubRepository
      )

      if (branchName !== null) {
        const { changesState } = this.repositoryStateCache.get(repository)
        if (changesState.currentBranchProtected) {
          this.statsStore.increment('commitsToProtectedBranch')
        }
      }

      if (
        repository.gitHubRepository !== null &&
        !hasWritePermission(repository.gitHubRepository)
      ) {
        this.statsStore.increment('commitsToRepositoryWithoutWriteAccess')
        this.statsStore.recordRepositoryCommitedInWithoutWriteAccess(
          repository.gitHubRepository.dbID
        )
      }
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _changeFileIncluded(
    repository: Repository,
    file:
      | WorkingDirectoryFileChange
      | ReadonlyArray<WorkingDirectoryFileChange>,
    include: boolean
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    const files = Array.isArray(file) ? file : [file]
    const modifiedIds = new Set<string>(files.map(f => f.id))

    this.repositoryStateCache.updateChangesState(repository, state => {
      const workingDirectory = WorkingDirectoryStatus.fromFiles(
        state.workingDirectory.files.map(f =>
          modifiedIds.has(f.id) ? f.withIncludeAll(include) : f
        )
      )

      return { workingDirectory }
    })

    this.emitUpdate()
    return Promise.resolve()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _changeFileLineSelection(
    repository: Repository,
    file: WorkingDirectoryFileChange,
    diffSelection: DiffSelection
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    this.assistedCommits.selections.recordLineSelection(
      repository,
      file,
      diffSelection
    )
    this.updateWorkingDirectoryFileSelection(repository, file, diffSelection)
    return Promise.resolve()
  }

  /**
   * Updates the selection for the given file in the working directory state and
   * emits an update event.
   */
  protected updateWorkingDirectoryFileSelection(
    repository: Repository,
    file: WorkingDirectoryFileChange,
    selection: DiffSelection
  ) {
    this.repositoryStateCache.updateChangesState(repository, state => {
      const newFiles = state.workingDirectory.files.map(f =>
        f.id === file.id ? f.withSelection(selection) : f
      )

      const workingDirectory = WorkingDirectoryStatus.fromFiles(newFiles)

      return { workingDirectory }
    })

    this.emitUpdate()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _changeIncludeAllFiles(
    repository: Repository,
    includeAll: boolean
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    this.repositoryStateCache.updateChangesState(repository, state => {
      const workingDirectory =
        state.workingDirectory.withIncludeAllFiles(includeAll)
      return { workingDirectory }
    })

    this.emitUpdate()

    return Promise.resolve()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  /**
   * Ask a worktree that exists on disk which worktree is the main one, or
   * undefined if git can't tell us.
   */
  protected findMainWorktreePath(path: string): Promise<string | undefined> {
    return listWorktrees(path)
      .then(worktrees => worktrees.find(wt => wt.type === 'main')?.path)
      .catch(e => {
        log.error(`Could not list worktrees in '${path}'`, e)
        return undefined
      })
  }

  protected async updateStashEntryCountMetric(
    repository: Repository,
    desktopStashEntryCount: number,
    stashEntryCount: number
  ) {
    const lastStashEntryCheck =
      await this.repositoriesStore.getLastStashCheckDate(repository)
    const threshold = offsetFromNow(-24, 'hours')
    // `lastStashEntryCheck` being equal to `null` means
    // we've never checked for the given repo
    if (lastStashEntryCheck == null || threshold > lastStashEntryCheck) {
      await this.repositoriesStore.updateLastStashCheckDate(repository)
      const numEntriesCreatedOutsideDesktop =
        stashEntryCount - desktopStashEntryCount
      this.statsStore.addStashEntriesCreatedOutsideDesktop(
        numEntriesCreatedOutsideDesktop
      )
    }
  }

  /**
   * Update the repository sidebar indicator for the repository
   */
  protected updateSidebarIndicator(
    repository: Repository,
    status: IStatusResult | null
  ): void {
    const lookup = this.localRepositoryStateLookup

    if (repository.missing) {
      lookup.delete(repository.id)
      return
    }

    if (status === null) {
      lookup.delete(repository.id)
      return
    }

    lookup.set(repository.id, {
      aheadBehind: status.branchAheadBehind || null,
      changedFilesCount: status.workingDirectory.files.length,
    })
  }

  protected getRepositoriesForIndicatorRefresh = () => {
    // The currently selected repository will get refreshed by both the
    // BackgroundFetcher and the refreshRepository call from the
    // focus event. No point in having the RepositoryIndicatorUpdater do
    // it as well.
    //
    // Repository-list reloads can create a different object for the selected
    // database row, so compare IDs rather than references. Cloning selections
    // aren't local repositories and must not exclude an entry with the same ID.
    //
    // Note that this method should never leak the actual repositories
    // instance since that's a mutable array. We should always return
    // a copy.
    const selectedRepositoryID =
      this.selectedRepository instanceof Repository
        ? this.selectedRepository.id
        : null
    return this.repositories.filter(x => x.id !== selectedRepositoryID)
  }

  public _setRepositoryIndicatorsEnabled(repositoryIndicatorsEnabled: boolean) {
    if (this.repositoryIndicatorsEnabled === repositoryIndicatorsEnabled) {
      return
    }

    setBoolean(repositoryIndicatorsEnabledKey, repositoryIndicatorsEnabled)
    this.repositoryIndicatorsEnabled = repositoryIndicatorsEnabled
    if (repositoryIndicatorsEnabled) {
      this.repositoryIndicatorUpdater.start()
    } else {
      this.repositoryIndicatorUpdater.stop()
    }

    this.emitUpdate()
  }

  public _setCommitSpellcheckEnabled(commitSpellcheckEnabled: boolean) {
    if (this.commitSpellcheckEnabled === commitSpellcheckEnabled) {
      return
    }

    setBoolean(commitSpellcheckEnabledKey, commitSpellcheckEnabled)
    this.commitSpellcheckEnabled = commitSpellcheckEnabled

    this.emitUpdate()
  }

  public _setUseWindowsOpenSSH(useWindowsOpenSSH: boolean) {
    setBoolean(UseWindowsOpenSSHKey, useWindowsOpenSSH)
    this.useWindowsOpenSSH = useWindowsOpenSSH

    this.emitUpdate()
  }

  public _setShowCommitLengthWarning(showCommitLengthWarning: boolean) {
    setBoolean(showCommitLengthWarningKey, showCommitLengthWarning)
    this.showCommitLengthWarning = showCommitLengthWarning
    this.emitUpdate()
  }

  public _setNotificationsEnabled(notificationsEnabled: boolean) {
    this.notificationsStore.setNotificationsEnabled(notificationsEnabled)
    this.emitUpdate()
  }

  public async _refreshAuthor(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    const commitAuthor =
      (await gitStore.performFailableOperation(
        () => getAuthorIdentity(repository),
        undefined,
        scope
      )) || null

    this.repositoryStateCache.update(repository, () => ({
      commitAuthor,
    }))
    this.emitUpdate()
  }

  protected async _refreshWorktrees(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    try {
      const worktrees = await listWorktrees(repository, scope)
      this.repositoryStateCache.update(repository, () => ({ worktrees }))
      this.statsStore.recordWorktreeCount(worktrees.length)

      // The presence of linked worktrees determines whether the worktree
      // dropdown is shown, which changes how the toolbar width is allocated.
      this.updateResizableConstraints()

      this.emitUpdate()
    } catch (e) {
      log.error('Failed to refresh worktrees', e)
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _setCommitMode(repository: Repository, commitMode: CommitMode): void {
    this.assistedCommits.state.assertAvailable(repository)
    storeCommitMode(repository, commitMode)
    this.repositoryStateCache.updateChangesState(repository, () => ({
      commitMode,
    }))
    this.emitUpdate()
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _setPushAfterAssistedCommit(
    repository: Repository,
    enabled: boolean
  ): void {
    this.assistedCommits.state.assertAvailable(repository)
    storePushAfterAssistedCommit(repository, enabled)
    this.repositoryStateCache.updateChangesState(repository, () => ({
      pushAfterAssistedCommit: enabled,
    }))
    this.emitUpdate()
  }
}
