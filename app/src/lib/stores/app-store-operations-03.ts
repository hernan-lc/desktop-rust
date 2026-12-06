import { type IRepositoryGitScope } from '../git/repository-operation'
import { GitStore } from '.'
import { getRepositoryAssociation } from './app-store-utils'
import { Branch } from '../../models/branch'
import { CloningRepository } from '../../models/cloning-repository'
import { CommitOneLine } from '../../models/commit'
import {
  GitHubRepository,
  hasWritePermission,
} from '../../models/github-repository'
import { IRemote, remoteEquals } from '../../models/remote'
import {
  Repository,
  getRepositoryStateKey,
  isRepositoryWithGitHubRepository,
} from '../../models/repository'
import { TipState, tipEquals } from '../../models/tip'
import { ICheckoutProgress } from '../../models/progress'
import { Popup, PopupType } from '../../models/popup'
import { API, IAPIRepoRuleset } from '../api'
import {
  Foldout,
  FoldoutType,
  ChangesSelectionKind,
  CommitOptions,
} from '../app-state'
import { getAccountForRepository } from '../get-account-for-repository'
import {
  checkoutBranch,
  getRepositoryType,
  RepositoryType,
  listWorktrees,
  resolveMainWorktreePath,
  checkoutCommit,
} from '../git'
import {
  IMatchedGitHubRepository,
  matchGitHubRepository,
  toAnonymousMatch,
  getEndpointForRemote,
} from '../repository-matching'
import { isDotCom, isGHE } from '../endpoint-capabilities'
import { findRemoteBranchName } from './helpers/find-branch-name'
import { updateRemoteUrl } from './updates/update-remote-url'
import { isBranchPushable } from '../helpers/push-control'
import {
  findAssociatedPullRequest,
  isPullRequestAssociatedWithBranch,
} from '../helpers/pull-request-matching'
import { parseRemote } from '../../lib/remote-parsing'
import { parseRepoRules, useRepoRulesLogic } from '../helpers/repo-rules'
import { RepoRulesInfo } from '../../models/repo-rules'
import { AppStoreOperations02 } from './app-store-operations-02'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations03 extends AppStoreOperations02 {
  protected onShowInstallingUpdate = () => {
    this._showPopup({
      type: PopupType.InstallingUpdate,
    })
  }

  protected onGitStoreUpdated(repository: Repository, gitStore: GitStore) {
    const prevRepositoryState = this.repositoryStateCache.get(repository)

    this.repositoryStateCache.updateBranchesState(repository, state => {
      let { currentPullRequest } = state
      const { tip, currentRemote: remote } = gitStore

      // If the tip has changed we need to re-evaluate whether or not the
      // current pull request is still valid. Note that we're not using
      // updateCurrentPullRequest here because we know for certain that
      // the list of open pull requests haven't changed so we can find
      // a happy path where the tip has changed but the current PR is
      // still valid which doesn't require us to iterate through the
      // list of open PRs.
      if (
        !tipEquals(state.tip, tip) ||
        !remoteEquals(prevRepositoryState.remote, remote)
      ) {
        if (tip.kind !== TipState.Valid || remote === null) {
          // The tip isn't a branch so or the current branch doesn't have a remote
          // so there can't be a current pull request.
          currentPullRequest = null
        } else {
          const { branch } = tip

          if (
            !currentPullRequest ||
            !isPullRequestAssociatedWithBranch(
              branch,
              currentPullRequest,
              remote
            )
          ) {
            // Either we don't have a current pull request or the current pull
            // request no longer matches the tip, let's go hunting for a new one.
            const prs = state.openPullRequests
            currentPullRequest = findAssociatedPullRequest(branch, prs, remote)
          }

          if (
            tip.kind === TipState.Valid &&
            state.tip.kind === TipState.Valid &&
            tip.branch.name !== state.tip.branch.name
          ) {
            this.refreshBranchProtectionState(repository)
          }
        }
      }

      return {
        tip: gitStore.tip,
        defaultBranch: gitStore.defaultBranch,
        upstreamDefaultBranch: gitStore.upstreamDefaultBranch,
        allBranches: gitStore.allBranches,
        recentBranches: gitStore.recentBranches,
        pullWithRebase: gitStore.pullWithRebase,
        currentPullRequest,
      }
    })

    let selectWorkingDirectory = false
    let selectStashEntry = false

    this.repositoryStateCache.updateChangesState(repository, state => {
      const stashEntry = gitStore.currentBranchStashEntry

      // Figure out what selection changes we need to make as a result of this
      // change.
      if (state.selection.kind === ChangesSelectionKind.Stash) {
        if (state.stashEntry !== null) {
          if (stashEntry === null) {
            // We're showing a stash now and the stash entry has just disappeared
            // so we need to switch back over to the working directory.
            selectWorkingDirectory = true
          } else if (state.stashEntry.stashSha !== stashEntry.stashSha) {
            // The current stash entry has changed from underneath so we must
            // ensure we have a valid selection.
            selectStashEntry = true
          }
        }
      }

      return {
        commitMessage: gitStore.commitMessage,
        showCoAuthoredBy: gitStore.showCoAuthoredBy,
        coAuthors: gitStore.coAuthors,
        stashEntry,
      }
    })

    this.repositoryStateCache.update(repository, () => ({
      commitLookup: gitStore.commitLookup,
      localCommitSHAs: gitStore.localCommitSHAs,
      localTags: gitStore.localTags,
      aheadBehind: gitStore.aheadBehind,
      tagsToPush: gitStore.tagsToPush,
      remote: gitStore.currentRemote,
      lastFetched: gitStore.lastFetched,
    }))

    // _selectWorkingDirectoryFiles and _selectStashedFile will
    // emit updates by themselves.
    if (selectWorkingDirectory) {
      this._selectWorkingDirectoryFiles(repository)
    } else if (selectStashEntry) {
      this._selectStashedFile(repository)
    } else {
      this.emitUpdate()
    }
  }

  protected async refreshBranchProtectionState(repository: Repository) {
    if (!this.isCurrentAssociation(repository)) {
      return
    }

    const { tip, currentRemote } = this.gitStoreCache.get(repository)

    if (tip.kind !== TipState.Valid || repository.gitHubRepository === null) {
      return
    }

    const gitHubRepo = repository.gitHubRepository
    const branchName = findRemoteBranchName(tip, currentRemote, gitHubRepo)

    if (branchName !== null) {
      const account = getAccountForRepository(this.accounts, repository)

      if (account === null) {
        return
      }

      // If the user doesn't have write access to the repository
      // it doesn't matter if the branch is protected or not and
      // we can avoid the API call. See the `showNoWriteAccess`
      // prop in the `CommitMessage` component where we specifically
      // test for this scenario and show a message specifically
      // about write access before showing a branch protection
      // warning.
      if (!hasWritePermission(gitHubRepo)) {
        if (!this.isCurrentAssociation(repository)) {
          return
        }
        this.repositoryStateCache.updateChangesState(repository, () => ({
          currentBranchProtected: false,
          currentRepoRulesInfo: new RepoRulesInfo(),
        }))
        this.emitUpdate()
        return
      }

      const name = gitHubRepo.name
      const owner = gitHubRepo.owner.login
      const api = API.fromAccount(account)
      const cachedRepoRulesets = this.cachedRepoRulesets

      const pushControl = await api.fetchPushControl(owner, name, branchName)
      const currentBranchProtected = !isBranchPushable(pushControl)

      let currentRepoRulesInfo = new RepoRulesInfo()
      if (useRepoRulesLogic(account, repository)) {
        const slimRulesets = await api.fetchAllRepoRulesets(owner, name)

        // ultimate goal here is to fetch all rulesets that apply to the repo
        // so they're already cached when needed later on
        if (slimRulesets?.length) {
          const rulesetIds = slimRulesets.map(r => r.id)

          const calls: Promise<IAPIRepoRuleset | null>[] = []
          for (const id of rulesetIds) {
            // check the cache and don't re-query any that are already in there
            if (!cachedRepoRulesets.has(id)) {
              calls.push(api.fetchRepoRuleset(owner, name, id))
            }
          }

          if (calls.length > 0) {
            const rulesets = await Promise.all(calls)
            if (cachedRepoRulesets !== this.cachedRepoRulesets) {
              return
            }
            this._updateCachedRepoRulesets(rulesets)
          }
        }

        const branchRules = await api.fetchRepoRulesForBranch(
          owner,
          name,
          branchName
        )

        if (branchRules.length > 0) {
          currentRepoRulesInfo = await parseRepoRules(
            branchRules,
            cachedRepoRulesets,
            repository
          )
        }
      }

      if (
        cachedRepoRulesets !== this.cachedRepoRulesets ||
        !this.isCurrentAssociation(repository)
      ) {
        return
      }
      this.repositoryStateCache.updateChangesState(repository, () => ({
        currentBranchProtected,
        currentRepoRulesInfo,
      }))
      this.emitUpdate()
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async recoverMissingWorktree(
    repository: Repository
  ): Promise<Repository | null> {
    const mainWorktreePath = await resolveMainWorktreePath(repository).catch(
      e => {
        log.error('Could not resolve the main worktree path', e)
        return null
      }
    )

    if (mainWorktreePath === null) {
      return null
    }

    const type = await getRepositoryType(mainWorktreePath).catch(e => {
      log.error('Could not determine main worktree repository type', e)
      return { kind: 'missing' } as RepositoryType
    })

    if (type.kind !== 'regular') {
      return null
    }

    const result = await this.repositoriesStore.switchWorktree(
      repository,
      type.topLevelWorkingDirectory,
      false,
      type.gitDir,
      type.topLevelWorkingDirectory
    )

    this.adoptRepository(result.repository)

    if (!result.existingRepository) {
      // The main worktree exists, so its own worktree list is readable even
      // when the metadata belonging to the removed worktree isn't.
      const mainWorktree = await listWorktrees(type.topLevelWorkingDirectory)
        .then(worktrees => worktrees.find(wt => wt.type === 'main'))
        .catch(e => {
          log.error('Could not list worktrees from the main worktree', e)
          return undefined
        })

      if (mainWorktree !== undefined) {
        this.repositoryStateCache.seedFromWorktree(
          result.repository,
          repository,
          mainWorktree
        )
      }
    }

    return result.repository
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _updateCommitOptions(
    repository: Repository,
    commitOptions: Partial<CommitOptions>
  ): void {
    this.assistedCommits.state.assertAvailable(repository)
    this.repositoryStateCache.update(repository, state => ({
      skipCommitHooks: state.skipCommitHooks,
      signOffCommits: state.signOffCommits,
      allowEmptyCommit: state.allowEmptyCommit,
      ...commitOptions,
    }))
    this.emitUpdate()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _showPopup(popup: Popup): Promise<void> {
    // Always close the app menu when showing a pop up. This is only
    // applicable on Windows where we draw a custom app menu.
    this._closeFoldout(FoldoutType.AppMenu)

    this.popupManager.addPopup(popup)
    this.notifyRemovedPopups()
    this.emitUpdate()
  }

  /**
   * Show a popup and call `onRemoved` once it leaves the stack. If the popup
   * can't be shown (one of the same type is already open) `onRemoved` is
   * called right away.
   */
  protected showPopupUntilRemoved(popup: Popup, onRemoved: () => void) {
    this._closeFoldout(FoldoutType.AppMenu)

    const added = this.popupManager.addPopup(popup)
    if (added.id === undefined) {
      onRemoved()
      return
    }

    this.popupRemovedCallbacks.set(added.id, onRemoved)
    this.notifyRemovedPopups()
    this.emitUpdate()
  }

  protected notifyRemovedPopups() {
    if (this.popupRemovedCallbacks.size === 0) {
      return
    }

    const ids = new Set(this.popupManager.allPopups.map(p => p.id))
    for (const [id, onRemoved] of this.popupRemovedCallbacks) {
      if (!ids.has(id)) {
        this.popupRemovedCallbacks.delete(id)
        onRemoved()
      }
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _closePopupById(popupId: number) {
    if (this.popupManager.currentPopup === null) {
      return
    }
    this.assistedCommits.dialogs.settleDismissed(popupId)

    this.popupManager.removePopupById(popupId)
    this.notifyRemovedPopups()
    this.assistedCommits.dialogs.presentNextFailure()
    this.emitUpdate()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _showFoldout(foldout: Foldout): Promise<void> {
    return this.uiChrome.showFoldout(foldout)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _closeCurrentFoldout(): Promise<void> {
    return this.uiChrome.closeCurrentFoldout()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _closeFoldout(foldout: FoldoutType): Promise<void> {
    return this.uiChrome.closeFoldout(foldout)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async createTagCore(
    repository: Repository,
    name: string,
    sha: string
  ) {
    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.createTag(name, sha)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async deleteTagCore(repository: Repository, name: string) {
    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.deleteTag(name)
  }

  protected updateCheckoutProgress(
    repository: Repository,
    checkoutProgress: ICheckoutProgress | null
  ) {
    this.repositoryStateCache.update(repository, () => ({
      checkoutProgress,
    }))

    if (
      this.selectedRepository instanceof Repository &&
      this.selectedRepository.id === repository.id
    ) {
      this.emitUpdate()
    }
  }

  protected async checkoutIgnoringChanges(
    repository: Repository,
    branch: Branch,
    currentRemote: IRemote | null
  ) {
    await checkoutBranch(repository, branch, currentRemote, progress => {
      this.updateCheckoutProgress(repository, progress)
    })
  }

  protected async checkoutCommitDefaultBehaviour(
    repository: Repository,
    commit: CommitOneLine,
    currentRemote: IRemote | null
  ) {
    await checkoutCommit(repository, commit, currentRemote, progress => {
      this.updateCheckoutProgress(repository, progress)
    })
  }

  /**
   * refetches the associated GitHub remote repository, if possible
   *
   * if refetching fails, will return the given `repository` with
   * the same info it was passed in with
   *
   * @param repository
   * @returns repository model (hopefully with fresh `gitHubRepository` info)
   */
  protected async repositoryWithRefreshedGitHubRepository(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<Repository> {
    const repoStore = this.repositoriesStore
    repository =
      (await repoStore.getAll()).find(r => r.id === repository.id) ?? repository
    const gitStore = this.gitStoreCache.get(repository)
    if (gitStore.defaultRemote === null) {
      await gitStore.loadRemotes(scope)
    }
    const remote = gitStore.defaultRemote
    const parsed = remote === null ? null : parseRemote(remote.url)
    if (
      remote !== null &&
      parsed === null &&
      repository.gitHubRepository !== null
    ) {
      return this.clearGitHubRepository(repository)
    }
    if (parsed !== null) {
      // Prefer the current association, so it survives its account being
      // signed out, then the signed-in accounts' endpoints.
      const knownEndpoints = this.accounts.map(a => a.endpoint)
      const endpoint = getEndpointForRemote(
        parsed,
        repository.gitHubRepository === null
          ? knownEndpoints
          : [repository.gitHubRepository.endpoint, ...knownEndpoints]
      )
      if (
        repository.gitHubRepository !== null &&
        repository.gitHubRepository.endpoint !== endpoint
      ) {
        repository = await this.clearGitHubRepository(repository)
      }
      if (
        endpoint !== null &&
        repository.gitHubRepository === null &&
        (isDotCom(endpoint) ||
          isGHE(endpoint) ||
          knownEndpoints.includes(endpoint))
      ) {
        repository = await this.setRefreshedGitHubRepository(
          repository,
          await repoStore.upsertGitHubRepositoryFromMatch(
            toAnonymousMatch(endpoint, parsed.owner, parsed.name)
          )
        )
      }
    }
    const match = await this.matchGitHubRepository(repository)

    // TODO: We currently never clear GitHub repository associations (see
    // https://github.com/desktop/desktop/issues/1144). So we can bail early at
    // this point.
    if (!match) {
      return repository
    }

    const { account, owner, name } = match
    const { endpoint } = account
    const api = API.fromAccount(account)
    const apiRepo = await api.fetchRepository(owner, name)
    const current = (await repoStore.getAll()).find(r => r.id === repository.id)
    if (
      current === undefined ||
      current.login !== repository.login ||
      current.gitHubRepository?.dbID !== repository.gitHubRepository?.dbID
    ) {
      return current ?? repository
    }

    if (apiRepo === null) {
      // If the request fails, we want to preserve the existing GitHub
      // repository info. But if we didn't have a GitHub repository already or
      // the endpoint changed, the skeleton repository is better than nothing.
      if (endpoint !== repository.gitHubRepository?.endpoint) {
        const ghRepo = await repoStore.upsertGitHubRepositoryFromMatch(match)
        return this.setRefreshedGitHubRepository(repository, ghRepo)
      }

      return repository
    }

    if (repository.gitHubRepository) {
      const gitStore = this.gitStoreCache.get(repository)
      await updateRemoteUrl(gitStore, repository.gitHubRepository, apiRepo)
    }

    const ghRepo = await repoStore.upsertGitHubRepository(
      endpoint,
      apiRepo,
      account.login
    )
    const freshRepo = await this.setRefreshedGitHubRepository(
      repository,
      ghRepo
    )

    await this.refreshBranchProtectionState(freshRepo)
    return freshRepo
  }

  /** Clear the GitHub association, keeping the repository's in-memory state. */

  protected async clearGitHubRepository(repository: Repository) {
    const updated =
      await this.repositoriesStore.clearGitHubRepository(repository)
    this.adoptRepository(updated)
    return updated
  }

  /** Set refreshed GitHub metadata, keeping the repository's in-memory state. */

  protected async setRefreshedGitHubRepository(
    repository: Repository,
    gitHubRepository: GitHubRepository
  ) {
    const updated = await this.repositoriesStore.setGitHubRepository(
      repository,
      gitHubRepository
    )
    this.adoptRepository(updated)
    return updated
  }

  /** Store the latest repositories and adopt them, see `adoptRepository`. */

  protected setRepositories(repositories: ReadonlyArray<Repository>) {
    this.repositories = repositories
    for (const repository of repositories) {
      this.adoptRepository(repository)
    }
  }

  /**
   * Make the given repository the current snapshot of its working directory.
   *
   * In-memory state and the GitStore are keyed by the working directory, so
   * they're kept when the repository's account or GitHub metadata changes.
   * The GitStore adopts the new snapshot so later operations use its account.
   *
   * When the account or GitHub repository changes, data loaded with the
   * previous account (pull requests and branch protection) is cleared and any
   * results still in flight for it are discarded, see `isCurrentAssociation`.
   */
  protected adoptRepository(repository: Repository) {
    this.gitStoreCache.setRepository(repository)

    const key = getRepositoryStateKey(repository)
    const association = getRepositoryAssociation(repository)
    const previous = this.repositoryAssociations.get(key)
    this.repositoryAssociations.set(key, association)
    this.assistedCommits.context.abortUnauthorized()

    if (previous === undefined || previous === association) {
      return
    }

    if (this.repositoryStateCache.has(repository)) {
      this.repositoryStateCache.updateBranchesState(repository, () => ({
        openPullRequests: [],
        currentPullRequest: null,
        isLoadingPullRequests: false,
      }))
      this.clearBranchProtectionState(repository)
    }
  }

  /**
   * Whether the repository still has the account and GitHub repository that
   * are current for its working directory.
   *
   * Results loaded with a previous account must not be written to the state
   * of the working directory after its account changed.
   */
  protected isCurrentAssociation(repository: Repository) {
    const current = this.repositoryAssociations.get(
      getRepositoryStateKey(repository)
    )
    return (
      current === undefined || current === getRepositoryAssociation(repository)
    )
  }

  /**
   * Whether an operation that uses the repository's working directory or
   * GitStore is in progress.
   */
  protected isRepositoryBusy(repository: Repository) {
    const state = this.repositoryStateCache.get(repository)
    return (
      state.isPushPullFetchInProgress ||
      state.isCommitting ||
      state.isGeneratingCommitMessage ||
      state.checkoutProgress !== null ||
      state.revertProgress !== null
    )
  }

  /** Whether the repository's worktree is being renamed. */

  protected isWorktreeMoving(repository: Repository) {
    return this.movingWorktrees.has(getRepositoryStateKey(repository))
  }

  /** Whether the repository refers to the selected working directory. */

  protected isSelectedRepository(repository: Repository) {
    const selected = this.selectedRepository
    return (
      selected instanceof Repository &&
      getRepositoryStateKey(selected) === getRepositoryStateKey(repository)
    )
  }

  /**
   * Refreshes the GitHub repository information for the currently selected
   * repository when the active account changes. This ensures that permission
   * information is updated after signing in/out.
   */
  protected async refreshSelectedRepositoryAfterAccountChange() {
    const repository = this.selectedRepository

    if (repository === null || repository instanceof CloningRepository) {
      return
    }

    if (!isRepositoryWithGitHubRepository(repository)) {
      return
    }

    this.stopPullRequestUpdater()
    this.startPullRequestUpdater(repository)
    this.clearBranchProtectionState(repository)
    await this.repositoryWithRefreshedGitHubRepository(repository)
  }

  protected async updateBranchProtectionsFromAPI(repository: Repository) {
    if (repository.gitHubRepository === null) {
      return
    }

    const { owner, name } = repository.gitHubRepository

    const account = getAccountForRepository(this.accounts, repository)

    if (account === null) {
      return
    }

    const api = API.fromAccount(account)

    const branches = await api.fetchProtectedBranches(owner.login, name)
    if (branches === null) {
      return
    }

    await this.repositoriesStore.updateBranchProtections(
      repository.gitHubRepository,
      branches
    )
  }

  protected async matchGitHubRepository(
    repository: Repository
  ): Promise<IMatchedGitHubRepository | null> {
    const gitStore = this.gitStoreCache.get(repository)

    if (!gitStore.defaultRemote) {
      await gitStore.loadRemotes()
    }

    const remote = gitStore.defaultRemote
    const account = getAccountForRepository(this.accounts, repository)
    return remote !== null
      ? matchGitHubRepository(account === null ? [] : [account], remote.url)
      : null
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _pushError(error: Error): Promise<void> {
    this.popupManager.addErrorPopup(error)
    this.notifyRemovedPopups()
    this.emitUpdate()

    return Promise.resolve()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */
}
