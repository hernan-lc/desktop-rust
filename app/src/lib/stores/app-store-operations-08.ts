import { type IRepositoryGitScope } from '../git/repository-operation'
import { joinUserHostPath } from '../path-basename'
import {
  getDeletedSideFromStatus,
  isLocalChangesOverwrittenError,
} from './app-store-utils'
import { backend } from '../../backend/client'
import { batchIndexPaths } from '../git/checkout-index'
import { Account } from '../../models/account'
import { Branch } from '../../models/branch'
import { CommitOneLine } from '../../models/commit'
import { IRemote } from '../../models/remote'
import {
  Repository,
  RepositoryWithGitHubRepository,
} from '../../models/repository'
import {
  WorkingDirectoryStatus,
  isConflictedFileStatus,
} from '../../models/status'
import { TipState } from '../../models/tip'
import { withRepositoryGitOperation } from '../git/repository-operation'
import { IMultiCommitOperationProgress } from '../../models/progress'
import { PopupType } from '../../models/popup'
import { IAPIFullRepository } from '../api'
import { forceUnwrap } from '../fatal-error'
import { continueRebase, rebase, RebaseResult, GitError } from '../git'
import { RetryActionType } from '../../models/retry-actions'
import { ManualConflictResolution } from '../../models/manual-conflict-resolution'
import {
  createDesktopStashEntry,
  getLastDesktopStashEntryForBranch,
  popStashEntry,
  dropDesktopStashEntry,
} from '../git/stash'
import { UncommittedChangesStrategy } from '../../models/uncommitted-changes-strategy'
import { IStashEntry } from '../../models/stash-entry'
import { getUntrackedFiles, hasUnresolvedConflicts } from '../status'
import { createTutorialRepository } from './helpers/create-tutorial-repository'
import { sendNonFatalException } from '../helpers/non-fatal-exception'
import { getDefaultDir } from '../../ui/lib/default-dir'
import { MultiCommitOperationStepKind } from '../../models/multi-commit-operation'
import { compare } from '../compare'
import { verifyCopilotConflictBases } from '../copilot-conflict-resolution'
import { resolveWithin } from '../path'
import { AppStoreOperations07 } from './app-store-operations-07'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations08 extends AppStoreOperations07 {
  public _changeCommitSelection(
    repository: Repository,
    shas: ReadonlyArray<string>,
    isContiguous: boolean
  ): void {
    const { commitSelection, commitLookup, compareState } =
      this.repositoryStateCache.get(repository)

    if (
      commitSelection.shas.length === shas.length &&
      commitSelection.shas.every((sha, i) => sha === shas[i])
    ) {
      return
    }

    const shasInDiff = this.getShasInDiff(
      this.orderShasByHistory(repository, shas),
      isContiguous,
      commitLookup
    )

    if (shas.length > 1 && isContiguous) {
      this.recordMultiCommitDiff(shas, shasInDiff, compareState)
    }

    this.repositoryStateCache.updateCommitSelection(repository, () => ({
      shas,
      shasInDiff,
      isContiguous,
      file: null,
      changesetData: { files: [], linesAdded: 0, linesDeleted: 0 },
      diff: null,
    }))

    this.emitUpdate()
  }

  protected async updateOrSelectFirstCommit(
    repository: Repository,
    commitSHAs: ReadonlyArray<string>,
    scope?: IRepositoryGitScope
  ) {
    const state = this.repositoryStateCache.get(repository)
    let selectedSHA =
      state.commitSelection.shas.length > 0
        ? state.commitSelection.shas[0]
        : null

    if (selectedSHA != null) {
      const index = commitSHAs.findIndex(sha => sha === selectedSHA)
      if (index < 0) {
        // selected SHA is not in this list
        // -> clear the selection in the app state
        selectedSHA = null
        this.clearSelectedCommit(repository)
      }
    }

    if (selectedSHA === null && commitSHAs.length > 0) {
      this._changeCommitSelection(repository, [commitSHAs[0]], true)
      await this.assistedCommits.readers.loadHistory(repository, scope)
    }
    await this.assistedCommits.readers.resumeHistory(
      repository,
      undefined,
      scope
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected checkoutImplementation(
    repository: Repository,
    branch: Branch,
    strategy: UncommittedChangesStrategy
  ) {
    const { currentRemote } = this.gitStoreCache.get(repository)

    if (strategy === UncommittedChangesStrategy.StashOnCurrentBranch) {
      return this.checkoutAndLeaveChanges(repository, branch, currentRemote)
    } else if (strategy === UncommittedChangesStrategy.MoveToNewBranch) {
      return this.checkoutAndBringChanges(repository, branch, currentRemote)
    } else {
      return this.checkoutIgnoringChanges(repository, branch, currentRemote)
    }
  }

  /** Checkout the given branch without taking local changes into account */

  /**
   * Checkout the given branch and leave any local changes on the current branch
   *
   * Note that this will ovewrite any existing stash enty on the current branch.
   */
  protected async checkoutAndLeaveChanges(
    repository: Repository,
    branch: Branch,
    currentRemote: IRemote | null
  ) {
    const repositoryState = this.repositoryStateCache.get(repository)
    const { workingDirectory } = repositoryState.changesState
    const { tip } = repositoryState.branchesState

    if (tip.kind === TipState.Valid && workingDirectory.files.length > 0) {
      await this.createStashAndDropPreviousEntry(repository, tip.branch)
      this.statsStore.increment('stashCreatedOnCurrentBranchCount')
    }

    return this.checkoutIgnoringChanges(repository, branch, currentRemote)
  }

  /**
   * Checkout the given branch and move any local changes along.
   *
   * Will attempt to simply check out the branch and if that fails due to
   * local changes risking being overwritten it'll create a transient stash
   * entry, switch branches, and pop said stash entry.
   *
   * Note that the transient stash entry will not overwrite any current stash
   * entry for the target branch.
   */
  protected async checkoutAndBringChanges(
    repository: Repository,
    branch: Branch,
    currentRemote: IRemote | null
  ) {
    try {
      await this.checkoutIgnoringChanges(repository, branch, currentRemote)
    } catch (checkoutError) {
      if (!isLocalChangesOverwrittenError(checkoutError)) {
        throw checkoutError
      }

      const stash = (await this.createStashEntry(repository, branch))
        ? await getLastDesktopStashEntryForBranch(repository, branch)
        : null

      // Failing to stash the changes when we know that there are changes
      // preventing a checkout is very likely due to assume-unchanged or
      // skip-worktree. So instead of showing a "could not create stash" error
      // we'll show the checkout error to the user and let them figure it out.
      if (stash === null) {
        throw checkoutError
      }

      await this.checkoutIgnoringChanges(repository, branch, currentRemote)
      await popStashEntry(repository, stash.stashSha)

      this.statsStore.increment('changesTakenToNewBranchCount')
    }
  }

  /**
   * Write Copilot-resolved file contents to disk and stage them.
   * Called when the user clicks "Continue Merge" from the Copilot conflicts
   * result dialog.
   *
   * This shouldn't be called directly. See `Dispatcher`.
   */
  public async _applyCopilotConflictResolutions(
    repository: Repository
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(
        repository.path,
        'mutation',
        async () => {
          const original =
            this.repositoryStateCache.get(repository).multiCommitOperationState
              ?.copilotResolutions
          try {
            await this.applyCopilotConflictResolutionsCore(repository)
          } finally {
            const current =
              this.repositoryStateCache.get(
                repository
              ).multiCommitOperationState
            if (original != null && current?.copilotResolutions === original) {
              this.repositoryStateCache.updateMultiCommitOperationState(
                repository,
                () => ({ copilotResolutions: null })
              )
              this.emitUpdate()
            }
          }
        }
      )
    })
  }

  protected async applyCopilotConflictResolutionsCore(
    repository: Repository
  ): Promise<void> {
    const state = this.repositoryStateCache.get(repository)
    const { multiCommitOperationState } = state
    if (multiCommitOperationState === null) {
      return
    }

    const { copilotResolutions, step } = multiCommitOperationState
    if (copilotResolutions === null || copilotResolutions.length === 0) {
      return
    }

    // Respect any manual overrides the user chose in the result dialog
    const manualResolutions =
      step.kind === MultiCommitOperationStepKind.ShowCopilotConflicts
        ? step.conflictState.manualResolutions
        : new Map<string, ManualConflictResolution>()

    this.statsStore.increment('copilotConflictResolutionAcceptedCount')
    if (manualResolutions.size > 0) {
      this.statsStore.increment('copilotConflictResolutionWithOverridesCount')
    }

    // A native certificate is captured from the conflict used for generation.
    // Recheck every automatic suggestion before starting the native write path;
    // this does not replace an atomic native publication.
    await verifyCopilotConflictBases(
      copilotResolutions,
      new Set(manualResolutions.keys()),
      async resolution =>
        (
          await backend().repositoryCopilotConflictBasis(
            repository.path,
            resolution.path,
            resolution.deleteConflictAction === undefined ? 10_485_760 : null,
            resolution.deleteConflictAction !== undefined
          )
        ).basis
    )

    const pathsToStage: string[] = []

    for (const resolution of copilotResolutions) {
      if (manualResolutions.has(resolution.path)) {
        continue
      }

      // Delete-vs-modify conflicts are resolved by setting a manual
      // resolution (ours/theirs) rather than writing file content.
      // The existing stageManualConflictResolution flow handles the
      // actual git checkout --ours/--theirs and staging at commit time.
      if (resolution.deleteConflictAction !== undefined) {
        const file = state.changesState.workingDirectory.files.find(
          f => f.path === resolution.path
        )
        if (file === undefined) {
          continue
        }
        const deletedSide = getDeletedSideFromStatus(file)
        if (deletedSide === undefined) {
          continue
        }
        // "keep" → choose the non-deleted side, "delete" → choose the deleted side
        const manualChoice =
          resolution.deleteConflictAction === 'keep'
            ? deletedSide === 'ours'
              ? ManualConflictResolution.theirs
              : ManualConflictResolution.ours
            : deletedSide === 'ours'
              ? ManualConflictResolution.ours
              : ManualConflictResolution.theirs
        this._updateManualConflictResolution(
          repository,
          resolution.path,
          manualChoice
        )
        continue
      }

      const absolutePath = await resolveWithin(repository.path, resolution.path)
      if (absolutePath === null) {
        log.warn(
          `Copilot resolution skipped: path outside repository: ${resolution.path}`
        )
        continue
      }

      // If the user resolved this file externally (e.g. in their editor) while
      // the result dialog was open, git status will report it with no remaining
      // conflict markers. Overwriting it with Copilot's stored content would
      // silently clobber their work, so skip it and let their resolution stand.
      // This mirrors how the manual conflicts dialog determines a file is
      // resolved (`hasUnresolvedConflicts`).
      const onDiskFile = state.changesState.workingDirectory.files.find(
        f => f.path === resolution.path
      )
      if (
        onDiskFile !== undefined &&
        isConflictedFileStatus(onDiskFile.status) &&
        !hasUnresolvedConflicts(onDiskFile.status)
      ) {
        continue
      }

      await withRepositoryGitOperation(
        repository.path,
        'mutation',
        () =>
          backend().repositoryWriteWorkingFile(
            repository.path,
            resolution.path,
            resolution.resolvedContent
          ),
        true
      )
      pathsToStage.push(resolution.path)
    }

    if (pathsToStage.length > 0) {
      const batches = batchIndexPaths(pathsToStage)
      await withRepositoryGitOperation(
        repository.path,
        'mutation',
        async () => {
          for (const selected of batches) {
            await backend().repositoryUpdateIndex(
              repository.path,
              selected,
              false
            )
          }
        },
        true
      )
    }
  }

  public async _rebase(
    repository: Repository,
    baseBranch: Branch,
    targetBranch: Branch
  ): Promise<RebaseResult> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.rebaseCore(repository, baseBranch, targetBranch)
      )
    })
  }

  protected async rebaseCore(
    repository: Repository,
    baseBranch: Branch,
    targetBranch: Branch
  ): Promise<RebaseResult> {
    const progressCallback =
      this.getMultiCommitOperationProgressCallBack(repository)
    const gitStore = this.gitStoreCache.get(repository)
    const tip = gitStore.tip
    const expected =
      tip.kind === TipState.Valid
        ? { head: tip.branch.tip.sha, branch: tip.branch.ref }
        : tip.kind === TipState.Detached
          ? { head: tip.currentSha, branch: null }
          : undefined
    const result = await gitStore.performFailableOperation(
      () =>
        rebase(
          repository,
          baseBranch,
          targetBranch,
          progressCallback,
          expected
        ),
      {
        retryAction: {
          type: RetryActionType.Rebase,
          repository,
          baseBranch,
          targetBranch,
        },
      }
    )

    return result || RebaseResult.Error
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _continueRebase(
    repository: Repository,
    workingDirectory: WorkingDirectoryStatus,
    manualResolutions: ReadonlyMap<string, ManualConflictResolution>
  ): Promise<RebaseResult> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.continueRebaseCore(repository, workingDirectory, manualResolutions)
      )
    })
  }

  protected async continueRebaseCore(
    repository: Repository,
    workingDirectory: WorkingDirectoryStatus,
    manualResolutions: ReadonlyMap<string, ManualConflictResolution>
  ): Promise<RebaseResult> {
    const progressCallback =
      this.getMultiCommitOperationProgressCallBack(repository)

    const gitStore = this.gitStoreCache.get(repository)
    const result = await gitStore.performFailableOperation(() =>
      continueRebase(repository, workingDirectory.files, manualResolutions, {
        progressCallback,
      })
    )

    return result || RebaseResult.Error
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async createStashAndDropPreviousEntry(
    repository: Repository,
    branch: Branch
  ) {
    const entry = await getLastDesktopStashEntryForBranch(repository, branch)
    const gitStore = this.gitStoreCache.get(repository)

    const createdStash = await gitStore.performFailableOperation(() =>
      this.createStashEntry(repository, branch)
    )

    if (createdStash === true && entry !== null) {
      const { stashSha, branchName } = entry
      await gitStore.performFailableOperation(async () => {
        await dropDesktopStashEntry(repository, stashSha)
        log.info(`Dropped stash '${stashSha}' associated with ${branchName}`)
      })
    }

    return createdStash === true
  }

  protected async createStashEntry(repository: Repository, branch: Branch) {
    const { changesState } = this.repositoryStateCache.get(repository)
    const { workingDirectory } = changesState
    const untrackedFiles = getUntrackedFiles(workingDirectory)

    return createDesktopStashEntry(repository, branch, untrackedFiles)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _dropStashEntry(
    repository: Repository,
    stashEntry: IStashEntry
  ) {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.dropStashEntryCore(repository, stashEntry)
      )
    })
  }

  protected async dropStashEntryCore(
    repository: Repository,
    stashEntry: IStashEntry
  ) {
    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.performFailableOperation(() => {
      return dropDesktopStashEntry(repository, stashEntry.stashSha)
    })
    log.info(
      `[AppStore. _dropStashEntry] dropped stash with commit id ${stashEntry.stashSha}`
    )

    this.statsStore.increment('stashDiscardCount')
    await gitStore.loadStashEntries()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _setStashedFilesWidth(width: number): Promise<void> {
    return this.setResizableWidth('stashedFiles', width)
  }

  public _resetStashedFilesWidth(): Promise<void> {
    return this.resetResizableWidth('stashedFiles')
  }

  public async _testPruneBranches() {
    if (this.currentBranchPruner === null) {
      return
    }

    await this.currentBranchPruner.testPrune()
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _getAccountTokenExpirationForTesting(account: Account) {
    return this.accountsStore.getTokenExpirationForTesting(account)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _setAccountTokenExpirationForTesting(
    account: Account,
    expiresAt: number | undefined
  ) {
    return this.accountsStore.setTokenExpirationForTesting(account, expiresAt)
  }

  /**
   * Converts a local repository to use the given fork
   * as its default remote and associated `GitHubRepository`.
   */
  public async _convertRepositoryToFork(
    repository: RepositoryWithGitHubRepository,
    fork: IAPIFullRepository
  ): Promise<Repository> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.convertRepositoryToForkCore(repository, fork)
      )
    })
  }

  protected async convertRepositoryToForkCore(
    repository: RepositoryWithGitHubRepository,
    fork: IAPIFullRepository
  ): Promise<Repository> {
    const gitStore = this.gitStoreCache.get(repository)
    const defaultRemoteName = gitStore.defaultRemote?.name
    const remoteUrl = gitStore.defaultRemote?.url
    const { endpoint } = repository.gitHubRepository

    // make sure there is a default remote (there should be)
    if (defaultRemoteName !== undefined && remoteUrl !== undefined) {
      // update default remote
      if (await gitStore.setRemoteURL(defaultRemoteName, fork.clone_url)) {
        await gitStore.ensureUpstreamRemoteURL(remoteUrl)
        // update associated github repo
        return this.setRefreshedGitHubRepository(
          repository,
          await this.repositoriesStore.upsertGitHubRepository(
            endpoint,
            fork,
            repository.login ?? undefined
          )
        )
      }
    }
    return repository
  }

  /**
   * Create a tutorial repository using the given account. The account
   * determines which host (i.e. GitHub.com or a GHES instance) that
   * the tutorial repository should be created on.
   *
   * @param account The account (and thereby the GitHub host) under
   *                which the repository is to be created created
   */
  public async _createTutorialRepository(account: Account) {
    try {
      await this.statsStore.recordTutorialStarted()

      const name = 'desktop-tutorial'
      const path = joinUserHostPath(await getDefaultDir(), name)

      const apiRepository = await createTutorialRepository(
        account,
        name,
        path,
        (title, value, description) => {
          if (
            this.popupManager.currentPopup?.type ===
            PopupType.CreateTutorialRepository
          ) {
            this.popupManager.updatePopup({
              ...this.popupManager.currentPopup,
              progress: { kind: 'generic', title, value, description },
            })
            this.emitUpdate()
          }
        }
      )

      await this._addTutorialRepository(
        path,
        account.endpoint,
        apiRepository,
        account
      )
      await this.statsStore.recordTutorialRepoCreated()
    } catch (err) {
      sendNonFatalException('tutorialRepoCreation', err)

      if (err instanceof GitError) {
        this.emitError(err)
      } else {
        this.emitError(
          new Error(
            `Failed creating the tutorial repository.\n\n${err.message}`
          )
        )
      }
    } finally {
      this._closePopup(PopupType.CreateTutorialRepository)
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _initializeCherryPickProgress(
    repository: Repository,
    commits: ReadonlyArray<CommitOneLine>
  ) {
    // This shouldn't happen... but in case throw error.
    const lastCommit = forceUnwrap(
      'Unable to initialize cherry-pick progress. No commits provided.',
      commits.at(-1)
    )

    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        progress: {
          kind: 'multiCommitOperation',
          value: 0,
          position: 1,
          totalCommitCount: commits.length,
          currentCommitSummary: lastCommit.summary,
        },
      })
    )

    this.emitUpdate()
  }

  protected getMultiCommitOperationProgressCallBack(repository: Repository) {
    return (progress: IMultiCommitOperationProgress) => {
      this.repositoryStateCache.updateMultiCommitOperationState(
        repository,
        () => ({
          progress,
        })
      )
      this.emitUpdate()
    }
  }

  /**
   * Multi selection on the commit list can give an order of 1, 5, 3 if that is
   * how the user selected them. However, we want to main chronological ordering
   * of the commits to reduce the chance of conflicts during interact rebasing.
   * Thus, assuming 1 is the first commit made by the user and 5 is the last. We
   * want the order to be, 1, 3, 5.
   */
  protected orderCommitsByHistory(
    repository: Repository,
    commits: ReadonlyArray<CommitOneLine>
  ) {
    const { compareState } = this.repositoryStateCache.get(repository)
    const { commitSHAs } = compareState
    const commitIndexBySha = new Map(commitSHAs.map((sha, i) => [sha, i]))

    return commits.toSorted((a, b) =>
      compare(commitIndexBySha.get(b.sha), commitIndexBySha.get(a.sha))
    )
  }

  /**
   * Multi selection on the commit list can give an order of 1, 5, 3 if that is
   * how the user selected them. However, sometimes we want them in
   * chronological ordering of the commits such as when get a range files
   * changed. Thus, assuming 1 is the first commit made by the user and 5 is the
   * last. We want the order to be, 1, 3, 5.
   */
  protected orderShasByHistory(
    repository: Repository,
    commits: ReadonlyArray<string>
  ) {
    const { compareState } = this.repositoryStateCache.get(repository)
    const { commitSHAs } = compareState
    const commitIndexBySha = new Map(commitSHAs.map((sha, i) => [sha, i]))

    return commits.toSorted((a, b) =>
      compare(commitIndexBySha.get(b), commitIndexBySha.get(a))
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */
}
