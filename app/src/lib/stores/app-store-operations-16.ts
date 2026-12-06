import { platformPathBasename } from '../path-basename'
import { RepositoriesStore } from '.'
import { backend, BackendError } from '../../backend/client'
import { Branch } from '../../models/branch'
import { Commit } from '../../models/commit'
import { FetchType } from '../../models/fetch'
import { IRemote } from '../../models/remote'
import { Repository, getRepositoryStateKey } from '../../models/repository'
import { TipState } from '../../models/tip'
import {
  assertRepositoryGitAvailable,
  withRepositoryGitOperation,
  canonicalMutationPath,
} from '../git/repository-operation'
import { PopupType } from '../../models/popup'
import { RepositorySectionTab } from '../app-state'
import {
  GitResetMode,
  reset,
  getRepositoryType,
  RepositoryType,
  listWorktrees,
  addWorktree,
  IAddWorktreeOptions,
  removeWorktree,
  moveWorktree,
} from '../git'
import { UncommittedChangesStrategy } from '../../models/uncommitted-changes-strategy'
import { CheckoutError } from '../error-with-metadata'
import {
  IDeferredCheckout,
  IDeleteWorktreeOptions,
  WorktreeEntry,
} from '../../models/worktree'
import { AppStoreOperations15 } from './app-store-operations-15'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations16 extends AppStoreOperations15 {
  public async _createBranch(
    repository: Repository,
    name: string,
    startPoint: string | null,
    noTrackOption: boolean = false,
    checkoutBranch: boolean = true
  ): Promise<Branch | undefined> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.createBranchCore(
          repository,
          name,
          startPoint,
          noTrackOption,
          checkoutBranch
        )
      )
    })
  }

  protected async createBranchCore(
    repository: Repository,
    name: string,
    startPoint: string | null,
    noTrackOption: boolean = false,
    checkoutBranch: boolean = true
  ): Promise<Branch | undefined> {
    const gitStore = this.gitStoreCache.get(repository)
    const branch = await gitStore.createBranch(name, startPoint, noTrackOption)

    if (branch !== undefined && checkoutBranch) {
      await this._checkoutBranch(repository, branch)
    }

    return branch
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  /**
   * Checkout the given branch, using given stashing strategy or the default.
   *
   * When `explicitStrategy` is undefined we'll use the default strategy
   * configurable by the user in preferences. Without an explicit strategy
   * this method will take care of presenting the user with any necessary
   * confirmation dialogs and choices depending on the state of their
   * repository.
   *
   * When provided with an explicit strategy other than `AskForConfirmation`
   * we assume the user has been informed of any risks of overwritten stashes
   * and such. In other words the only consumers who should pass an explicit
   * strategy are dialogs and other confirmation constructs where the user
   * has made an explicit choice about how to proceed.
   *
   * Note: This shouldn't be called directly. See `Dispatcher`.
   */
  public async _checkoutBranch(
    repository: Repository,
    branch: Branch,
    explicitStrategy?: UncommittedChangesStrategy
  ): Promise<Repository> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.checkoutBranchCore(repository, branch, explicitStrategy)
      )
    })
  }

  protected async checkoutBranchCore(
    repository: Repository,
    branch: Branch,
    explicitStrategy?: UncommittedChangesStrategy
  ): Promise<Repository> {
    const repositoryState = this.repositoryStateCache.get(repository)
    const { changesState, branchesState } = repositoryState
    const { currentBranchProtected, stashEntry } = changesState
    const { tip } = branchesState
    let hasChanges = changesState.workingDirectory.files.length > 0

    // No point in checking out the currently checked out branch.
    if (tip.kind === TipState.Valid && tip.branch.name === branch.name) {
      return repository
    }

    // If the branch is checked out in another worktree, switch to that worktree
    // instead of checking out the branch in the current worktree. Git considers
    // a branch held by a worktree whose folder has gone to still be in use, so
    // that worktree has to be removed before the branch can be checked out.
    await this._refreshWorktrees(repository)
    const wt = this.repositoryStateCache
      .get(repository)
      .worktrees.find(wt => wt.branch === branch.ref)

    if (wt) {
      if (wt.isPrunable) {
        this._requestDeleteWorktree(repository, wt.path, {
          branch,
          strategy: explicitStrategy,
        })
        return repository
      }

      return this._switchWorktree(repository, wt)
    }

    const review = await backend().reviewBranchCheckout(
      repository.path,
      branch.ref,
      branch.tip.sha
    )
    if (review !== null) {
      if (
        tip.kind === TipState.Valid &&
        (review.sourceBranch !== tip.branch.name ||
          review.sourceHead !== tip.branch.tip.sha)
      ) {
        throw new Error(
          'The current branch changed; refresh the repository before switching'
        )
      }
      hasChanges = review.dirty
    }
    let strategy = explicitStrategy ?? this.uncommittedChangesStrategy

    // The user hasn't been presented with an explicit choice
    if (explicitStrategy === undefined) {
      // Even if the user has chosen to "always stash on current branch" in
      // preferences we still want to let them know changes might be lost
      if (strategy === UncommittedChangesStrategy.StashOnCurrentBranch) {
        if (
          hasChanges &&
          (review !== null ? review.sourceStash !== null : stashEntry !== null)
        ) {
          const type = PopupType.ConfirmOverwriteStash
          this._showPopup({ type, repository, branchToCheckout: branch })
          return repository
        }
      }
    }

    // An explicit choice may have been made before a different stash appeared.
    // Refresh and require a new choice if it was not the one the UI showed.
    if (
      review !== null &&
      explicitStrategy === UncommittedChangesStrategy.StashOnCurrentBranch &&
      hasChanges &&
      review.sourceStash !== null &&
      review.sourceStash !== stashEntry?.stashSha
    ) {
      await this._refreshRepository(repository)
      throw new Error('Saved changes changed; review the branch switch again')
    }

    // Always move changes to new branch if we're on a detached head, unborn
    // branch, or a protected branch.
    if (tip.kind !== TipState.Valid || currentBranchProtected) {
      strategy = UncommittedChangesStrategy.MoveToNewBranch
    }

    if (strategy === UncommittedChangesStrategy.AskForConfirmation) {
      if (hasChanges) {
        const type = PopupType.StashAndSwitchBranch
        this._showPopup({ type, branchToCheckout: branch, repository })
        return repository
      }
    }

    return this.withRefreshedGitHubRepository(repository, repository => {
      // We always want to end with refreshing the repository regardless of
      // whether the checkout succeeded or not in order to present the most
      // up-to-date information to the user.
      if (review !== null)
        this.updateCheckoutProgress(repository, {
          kind: 'checkout',
          title: `Checking out branch ${branch.name}`,
          description: 'Switching branches',
          value: 0,
          target: branch.name,
        })
      const checkout =
        review === null
          ? this.checkoutImplementation(repository, branch, strategy)
          : backend().checkoutReviewedBranch(
              repository.path,
              branch.ref,
              review.basis,
              strategy,
              strategy === UncommittedChangesStrategy.StashOnCurrentBranch &&
                explicitStrategy !== undefined &&
                review.sourceStash !== null
            )
      return checkout
        .then(() => this.onSuccessfulCheckout(repository, branch))
        .catch(async e => {
          this.emitError(new CheckoutError(e, repository, branch))
        })
        .then(() => this.refreshAfterCheckout(repository, branch.name))
        .finally(() => this.updateCheckoutProgress(repository, null))
    })
  }

  /** Invoke the best checkout implementation for the selected strategy */

  public async _startAmendingRepository(
    repository: Repository,
    commit: Commit,
    isLocalCommit: boolean,
    continueWithForcePush: boolean = false
  ) {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.startAmendingRepositoryCore(
          repository,
          commit,
          isLocalCommit,
          continueWithForcePush
        )
      )
    })
  }

  protected async startAmendingRepositoryCore(
    repository: Repository,
    commit: Commit,
    isLocalCommit: boolean,
    continueWithForcePush: boolean = false
  ) {
    const repositoryState = this.repositoryStateCache.get(repository)
    const { tip } = repositoryState.branchesState
    const { askForConfirmationOnForcePush } = this.getState()

    if (
      askForConfirmationOnForcePush &&
      !continueWithForcePush &&
      !isLocalCommit &&
      tip.kind === TipState.Valid
    ) {
      return this._showPopup({
        type: PopupType.WarnForcePush,
        operation: 'Amend',
        onBegin: () => {
          this._startAmendingRepository(repository, commit, isLocalCommit, true)
        },
      })
    }

    await this._changeRepositorySection(
      repository,
      RepositorySectionTab.Changes
    )

    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.prepareToAmendCommit(commit)

    this.setRepositoryCommitToAmend(repository, commit)

    this.statsStore.increment('amendCommitStartedCount')
  }

  public async _undoCommit(
    repository: Repository,
    commit: Commit,
    showConfirmationDialog: boolean
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.undoCommitCore(repository, commit, showConfirmationDialog)
      )
    })
  }

  protected async undoCommitCore(
    repository: Repository,
    commit: Commit,
    showConfirmationDialog: boolean
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    const repositoryState = this.repositoryStateCache.get(repository)
    const { changesState } = repositoryState
    const isWorkingDirectoryClean =
      changesState.workingDirectory.files.length === 0

    // Warn the user if there are changes in the working directory
    // This warning can be disabled, except when the user tries to undo
    // a merge commit.
    if (
      showConfirmationDialog &&
      ((this.confirmUndoCommit && !isWorkingDirectoryClean) ||
        commit.isMergeCommit)
    ) {
      return this._showPopup({
        type: PopupType.WarnLocalChangesBeforeUndo,
        repository,
        commit,
        isWorkingDirectoryClean,
      })
    }

    // Make sure we show the changes after undoing the commit
    await this._changeRepositorySection(
      repository,
      RepositorySectionTab.Changes,
      true
    )

    await gitStore.undoCommit(commit)

    this.statsStore.recordCommitUndone(isWorkingDirectoryClean)

    return this._refreshRepository(repository)
  }

  public async _resetToCommit(
    repository: Repository,
    commit: Commit,
    showConfirmationDialog: boolean
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.resetToCommitCore(repository, commit, showConfirmationDialog)
      )
    })
  }

  protected async resetToCommitCore(
    repository: Repository,
    commit: Commit,
    showConfirmationDialog: boolean
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    const repositoryState = this.repositoryStateCache.get(repository)
    const { changesState } = repositoryState
    const isWorkingDirectoryClean =
      changesState.workingDirectory.files.length === 0

    // Warn the user if there are changes in the working directory
    if (showConfirmationDialog && !isWorkingDirectoryClean) {
      return this._showPopup({
        type: PopupType.WarningBeforeReset,
        repository,
        commit,
      })
    }

    // Make sure we show the changes after resetting to the commit
    await this._changeRepositorySection(
      repository,
      RepositorySectionTab.Changes
    )

    const tip = gitStore.tip
    const expected =
      tip.kind === TipState.Valid
        ? { head: tip.branch.tip.sha, branch: tip.branch.ref, undo: false }
        : tip.kind === TipState.Detached
          ? { head: tip.currentSha, branch: null, undo: false }
          : undefined
    await gitStore.performFailableOperation(() =>
      reset(repository, GitResetMode.Mixed, commit.sha, expected)
    )

    // this.statsStore.recordCommitUndone(isWorkingDirectoryClean)

    return this._refreshRepository(repository)
  }

  /**
   * Fetch a specific refspec for the repository.
   *
   * As this action is required to complete when viewing a Pull Request from
   * a fork, it does not opt-in to checks that prevent multiple concurrent
   * network actions. This might require some rework in the future to chain
   * these actions.
   *
   */
  public async _fetchRefspec(
    repository: Repository,
    refspec: string
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.fetchRefspecCore(repository, refspec)
      )
    })
  }

  protected async fetchRefspecCore(
    repository: Repository,
    refspec: string
  ): Promise<void> {
    return this.withRefreshedGitHubRepository(repository, async repository => {
      const gitStore = this.gitStoreCache.get(repository)
      await gitStore.fetchRefspec(refspec)

      return this._refreshRepository(repository)
    })
  }

  /**
   * Fetch a particular remote in a repository.
   *
   * Note that this method will not perform the fetch of the specified remote
   * if _any_ fetches or pulls are currently in-progress.
   */
  protected _fetchRemote(
    repository: Repository,
    remote: IRemote,
    fetchType: FetchType
  ): Promise<void> {
    return this.withRefreshedGitHubRepository(repository, repository => {
      return this.performFetch(repository, fetchType, [remote])
    })
  }

  /**
   * Switch the repository to a different worktree. This shouldn't be called
   * directly. See `Dispatcher`.
   *
   * If the target worktree path is already registered as a separate repository,
   * that repository is selected instead of modifying the current one.
   */
  public async _switchWorktree(
    repository: Repository,
    worktree: WorktreeEntry
  ): Promise<Repository> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.switchWorktreeCore(repository, worktree)
      )
    })
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _addWorktreeAndSwitch(
    repository: Repository,
    path: string,
    options: IAddWorktreeOptions
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, () =>
      this.assistedCommits.state.withDestruction(path, async () => {
        const canonicalPath = await canonicalMutationPath(path)
        await addWorktree(repository, canonicalPath, options)
        const worktree = (await listWorktrees(repository)).find(
          worktree => worktree.path === canonicalPath
        )
        if (worktree === undefined) {
          throw new Error('Failed to find the newly created worktree')
        }
        this.statsStore.increment('worktreeCreatedCount')
        await this._switchWorktree(repository, worktree)
      })
    )
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  protected async switchWorktreeCore(
    repository: Repository,
    worktree: WorktreeEntry
  ): Promise<Repository> {
    const selectionRevision = ++this.repositorySelectionRevision
    this.requestedRepositorySelection = this.selectedRepository
    const type = await getRepositoryType(worktree.path).catch(e => {
      log.error('Could not determine repository type', e)
      return { kind: 'missing' } as RepositoryType
    })

    if (type.kind !== 'regular' && type.kind !== 'unsafe') {
      throw new Error(
        `The worktree path '${worktree.path}' does not appear to be a valid Git repository.`
      )
    }

    // If the repository path isn't trusted we'll mark the repository as
    // missing. The missing repository view knows how to add a path to the
    // allow list.
    const missing = type.kind === 'unsafe'
    const gitDir = type.kind === 'regular' ? type.gitDir : undefined

    // Record the main worktree while the worktree set is still readable.
    // Removing a worktree can take its git metadata with it, leaving nothing to
    // resolve it from afterwards. Only attempted for a regular repository —
    // git won't run at all in one it considers unsafe — and `switchWorktree`
    // keeps the previously recorded path when this is undefined.
    const mainWorktreePath =
      type.kind === 'regular'
        ? await this.findMainWorktreePath(worktree.path)
        : undefined

    const key = getRepositoryStateKey(repository)
    const ownsSuppression = !this.movingWorktrees.has(key)
    if (ownsSuppression) this.movingWorktrees.add(key)
    let result: Awaited<ReturnType<RepositoriesStore['switchWorktree']>>
    try {
      result = await this.repositoriesStore.switchWorktree(
        repository,
        worktree.path,
        missing,
        gitDir,
        mainWorktreePath
      )
    } finally {
      if (ownsSuppression) this.movingWorktrees.delete(key)
    }

    // A store kept from when this worktree was last selected may predate an
    // account change, so it's adopted before seeding the current data.
    this.adoptRepository(result.repository)
    this.repositoryStateCache.seedFromWorktree(
      result.repository,
      repository,
      worktree
    )

    if (this.repositorySelectionRevision === selectionRevision)
      await this._selectRepository(result.repository)

    this.statsStore.increment('worktreeSwitchCount')

    return result.repository
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _requestDeleteWorktree(
    repository: Repository,
    worktreePath: string,
    checkout?: IDeferredCheckout
  ): void {
    const wt = this.repositoryStateCache
      .get(repository)
      .worktrees.find(wt => wt.path === worktreePath)
    const options = { isMissing: wt?.isPrunable === true, checkout }

    if (this.confirmWorktreeRemoval || options.isMissing) {
      this._showPopup({
        type: PopupType.DeleteWorktree,
        repository,
        worktreePath,
        options,
      })
    } else {
      this._deleteWorktree(repository, worktreePath, options).catch(e =>
        this.emitError(e)
      )
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _deleteWorktree(
    repository: Repository,
    worktreePath: string,
    options: IDeleteWorktreeOptions = {}
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    assertRepositoryGitAvailable(worktreePath)
    return this.assistedCommits.state.withDestruction(worktreePath, () =>
      withRepositoryGitOperation(repository.path, 'mutation', () =>
        withRepositoryGitOperation(worktreePath, 'mutation', () =>
          this.deleteWorktreeCore(repository, worktreePath, options)
        )
      )
    )
  }

  protected async deleteWorktreeCore(
    repository: Repository,
    worktreePath: string,
    options: IDeleteWorktreeOptions
  ): Promise<void> {
    if (options.isMissing === true) {
      const worktrees = await listWorktrees(repository)

      if (!worktrees.some(wt => wt.path === worktreePath && wt.isPrunable)) {
        await this._refreshWorktrees(repository)

        if (options.checkout === undefined) {
          const name = platformPathBasename(worktreePath)
          this.emitError(
            new Error(
              `The worktree ${name} is available again and was left in place.`
            )
          )
        }

        return this.checkoutAfterRemoval(repository, options)
      }
    }

    const isDeletingCurrentWorktree = repository.path === worktreePath
    let originalWorktree: WorktreeEntry | null = null

    if (isDeletingCurrentWorktree) {
      const worktrees = await listWorktrees(repository)
      const main = worktrees.find(wt => wt.type === 'main')
      originalWorktree =
        worktrees.find(wt => wt.path === repository.path) ?? null

      if (main === undefined) {
        throw new Error('Could not find main worktree')
      }

      // Switch to the main worktree before deleting the current one since the
      // current worktree path will be deleted after the switch. Use the
      // resulting repository (with the updated path) for the subsequent
      // remove and refresh calls.
      repository = await this._switchWorktree(repository, main)
    }

    try {
      await removeWorktree(repository.path, worktreePath, options.force)
    } catch (e) {
      if (
        e instanceof BackendError &&
        (e.code === 'worktree_outcome_uncertain' ||
          e.code === 'worktree_review_failed')
      ) {
        this.emitError(e)
        return
      }
      this._closePopup(PopupType.DeleteWorktree)
      this._closePopup(PopupType.DeleteWorktreeFailed)
      this._showPopup({
        type: PopupType.DeleteWorktreeFailed,
        repository,
        worktreePath,
        error: e,
        originalWorktree,
        options,
      })
      return
    }

    await this._refreshWorktrees(repository)
    this.statsStore.increment('worktreeDeletedCount')
    await this.checkoutAfterRemoval(repository, options)
  }

  protected async checkoutAfterRemoval(
    repository: Repository,
    { checkout }: IDeleteWorktreeOptions
  ): Promise<void> {
    if (checkout !== undefined) {
      await this._checkoutBranch(
        repository,
        checkout.branch,
        checkout.strategy
      ).catch(e => this.emitError(e))
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  protected async moveCurrentWorktree(
    repository: Repository,
    worktreePath: string,
    newPath: string
  ): Promise<void> {
    const selectionRevision = this.repositorySelectionRevision
    await moveWorktree(repository, worktreePath, newPath)

    // The worktree being renamed is the currently selected one, so switch to
    // its new path so that the subsequent refresh (and any further git calls)
    // operate on the renamed directory rather than the now non-existing one.
    let result: Awaited<ReturnType<RepositoriesStore['switchWorktree']>>
    try {
      result = await this.repositoriesStore.switchWorktree(repository, newPath)
    } catch (error) {
      throw new Error(
        'The worktree moved, but its saved repository could not be updated. Inspect the new location before retrying.',
        { cause: error }
      )
    }

    // Renaming changes the repository's path, which is part of the key used
    // by the state and GitStore caches. Carry the existing state over to the
    // new path so we don't reset the UI (e.g. a typed commit message) just
    // because the worktree was renamed.
    this.repositoryStateCache.transferState(repository, result.repository)
    this.gitStoreCache.transfer(repository, result.repository)
    this.adoptRepository(result.repository)

    if (
      this.repositorySelectionRevision === selectionRevision &&
      this.selectedRepository instanceof Repository &&
      this.selectedRepository.id === repository.id &&
      this.selectedRepository.path === repository.path
    ) {
      await this._selectRepository(result.repository)
    }
    await this._refreshWorktrees(result.repository)
  }
}
