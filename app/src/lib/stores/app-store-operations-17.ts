import { RepositoriesStore } from '.'
import { Account, isSameAccount } from '../../models/account'
import { Branch, BranchType } from '../../models/branch'
import { Commit } from '../../models/commit'
import { FetchType } from '../../models/fetch'
import { GitHubRepository } from '../../models/github-repository'
import { forkPullRequestRemoteName } from '../../models/remote'
import {
  Repository,
  getRepositoryStateKey,
  isRepositoryWithGitHubRepository,
  RepositoryWithGitHubRepository,
} from '../../models/repository'
import { TipState } from '../../models/tip'
import {
  assertRepositoryGitAvailable,
  withRepositoryGitOperation,
} from '../git/repository-operation'
import { API, getEndpointForRepository } from '../api'
import { getAccountForRepository } from '../get-account-for-repository'
import {
  addRemote,
  getRemotes,
  saveGitIgnore,
  appendIgnoreRule,
  MergeResult,
  appendIgnoreFile,
  moveWorktree,
} from '../git'
import {
  chooseAccountForRemoteRepository,
  urlMatchesRemote,
} from '../repository-matching'
import { MergeTreeResult } from '../../models/merge'
import { setBoolean } from '../local-storage'
import { BannerType } from '../../models/banner'
import { ComputedAction } from '../../models/computed-action'
import { popStashEntry } from '../git/stash'
import { IStashEntry } from '../../models/stash-entry'
import { parseRemote } from '../../lib/remote-parsing'
import { MultiCommitOperationKind } from '../../models/multi-commit-operation'
import { hideWhitespaceInChangesDiffKey } from './app-store-constants'
import { AppStoreOperations16 } from './app-store-operations-16'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations17 extends AppStoreOperations16 {
  public async fetchPullRequest(repoUrl: string, pr: string) {
    const remoteUrl = parseRemote(repoUrl)
    if (remoteUrl === null) {
      log.warn(`Unable to parse pull request repository URL: ${repoUrl}`)
      return null
    }

    const endpoint = getEndpointForRepository(repoUrl)
    const matches = (repository: GitHubRepository) =>
      repository.endpoint === endpoint &&
      repository.owner.login.toLowerCase() === remoteUrl.owner.toLowerCase() &&
      repository.name.toLowerCase() === remoteUrl.name.toLowerCase()
    const repositories = (await this.repositoriesStore.getAll()).filter(
      isRepositoryWithGitHubRepository
    )
    const matchingRepositories = repositories.filter(
      repository =>
        matches(repository.gitHubRepository) ||
        (repository.gitHubRepository.parent !== null &&
          matches(repository.gitHubRepository.parent))
    )
    const localRepository =
      matchingRepositories.find(
        repository => repository.id === this.selectedRepository?.id
      ) ?? matchingRepositories[0]

    const account =
      localRepository !== undefined
        ? await this._ensureRepositoryAccount(localRepository)
        : (
            await chooseAccountForRemoteRepository(
              await this.accountsStore.getAll(),
              repoUrl,
              repoUrl,
              (repository, accounts) =>
                this._chooseRepositoryAccount(repository, accounts)
            )
          )?.account

    if (account === undefined || account.endpoint !== endpoint) {
      return null
    }

    return API.fromAccount(account).fetchPullRequest(
      remoteUrl.owner,
      remoteUrl.name,
      pr
    )
  }

  public async _moveWorktree(
    repository: Repository,
    worktreePath: string,
    newPath: string
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    assertRepositoryGitAvailable(worktreePath)
    const isCurrentWorktree = repository.path === worktreePath
    const key = getRepositoryStateKey(repository)
    const selectionRevision = this.repositorySelectionRevision
    const savedWorktree = this.repositories.find(
      candidate => candidate.path === worktreePath
    )
    const savedKey =
      savedWorktree === undefined
        ? undefined
        : getRepositoryStateKey(savedWorktree)
    if (
      isCurrentWorktree &&
      (this.isRepositoryBusy(repository) || this.movingWorktrees.has(key))
    ) {
      throw new Error(
        'The worktree cannot be renamed while an operation is in progress. Please try again once it has finished.'
      )
    }
    if (isCurrentWorktree) {
      this.movingWorktrees.add(key)
    }
    if (savedKey !== undefined) this.movingWorktrees.add(savedKey)
    try {
      return await this.assistedCommits.state.withDestruction(
        worktreePath,
        () =>
          this.assistedCommits.state.withDestruction(newPath, () =>
            withRepositoryGitOperation(repository.path, 'mutation', () =>
              withRepositoryGitOperation(worktreePath, 'mutation', () =>
                this.moveWorktreeCore(repository, worktreePath, newPath)
              )
            )
          )
      )
    } finally {
      if (isCurrentWorktree) {
        this.movingWorktrees.delete(key)
      }
      if (savedKey !== undefined) this.movingWorktrees.delete(savedKey)
      if (this.repositorySelectionRevision === selectionRevision)
        this.updateRepositorySelectionAfterRepositoriesChanged()
    }
  }

  protected async moveWorktreeCore(
    repository: Repository,
    worktreePath: string,
    newPath: string
  ): Promise<void> {
    if (repository.path !== worktreePath) {
      const saved = this.repositories.find(
        candidate => candidate.path === worktreePath
      )
      if (
        saved !== undefined &&
        this.repositories.some(
          candidate => candidate.path === newPath && candidate.id !== saved.id
        )
      ) {
        throw new Error(
          'The destination is already saved as another repository. Remove that saved entry before moving the worktree.'
        )
      }
      await moveWorktree(repository, worktreePath, newPath)
      if (saved !== undefined) {
        const current = this.repositories.find(
          candidate => candidate.id === saved.id
        )
        if (current !== undefined && current.path !== worktreePath) {
          throw new Error(
            'The worktree moved, but its saved repository changed. Inspect the new location before retrying.'
          )
        }
        if (current !== undefined) {
          const selectionRevision = this.repositorySelectionRevision
          let result: Awaited<ReturnType<RepositoriesStore['switchWorktree']>>
          try {
            result = await this.repositoriesStore.switchWorktree(
              current,
              newPath
            )
          } catch (error) {
            throw new Error(
              'The worktree moved, but its saved repository could not be updated. Inspect the new location before retrying.',
              { cause: error }
            )
          }
          if (result.existingRepository)
            throw new Error(
              'The worktree moved, but the destination has another saved repository. Inspect both entries before retrying.'
            )
          this.repositoryStateCache.transferState(current, result.repository)
          this.gitStoreCache.transfer(current, result.repository)
          this.adoptRepository(result.repository)
          if (
            this.repositorySelectionRevision === selectionRevision &&
            this.selectedRepository instanceof Repository &&
            this.selectedRepository.id === current.id &&
            this.selectedRepository.path === current.path
          ) {
            await this._selectRepository(result.repository)
          }
        }
      }
      await this._refreshWorktrees(repository)
      return
    }

    await this.moveCurrentWorktree(repository, worktreePath, newPath)
  }

  public async _mergeBranch(
    repository: Repository,
    sourceBranch: Branch,
    mergeStatus: MergeTreeResult | null,
    isSquash: boolean = false
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.mergeBranchCore(repository, sourceBranch, mergeStatus, isSquash)
      )
    })
  }

  protected async mergeBranchCore(
    repository: Repository,
    sourceBranch: Branch,
    mergeStatus: MergeTreeResult | null,
    isSquash: boolean = false
  ): Promise<void> {
    const { multiCommitOperationState: opState } =
      this.repositoryStateCache.get(repository)

    if (
      opState === null ||
      opState.operationDetail.kind !== MultiCommitOperationKind.Merge
    ) {
      log.error('[mergeBranch] - Not in merge operation state')
      return
    }

    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        operationDetail: { ...opState.operationDetail, sourceBranch },
      })
    )

    const gitStore = this.gitStoreCache.get(repository)

    if (isSquash) {
      this.statsStore.increment('squashMergeInvokedCount')
    }

    if (mergeStatus !== null) {
      if (mergeStatus.kind === ComputedAction.Clean) {
        this.statsStore.increment('mergedWithCleanMergeHintCount')
      } else if (mergeStatus.kind === ComputedAction.Conflicts) {
        this.statsStore.increment('mergedWithConflictWarningHintCount')
      } else if (mergeStatus.kind === ComputedAction.Loading) {
        this.statsStore.increment('mergedWithLoadingHintCount')
      }
    }

    let aborted = false
    const mergeResult = await gitStore.merge(sourceBranch, {
      squash: isSquash,
      onHookFailure: this.onHookFailure(() => (aborted = true)),
    })

    if (aborted) {
      return this._refreshRepository(repository)
    }

    const { tip } = gitStore

    if (mergeResult === MergeResult.Success && tip.kind === TipState.Valid) {
      this._setBanner({
        type: BannerType.SuccessfulMerge,
        ourBranch: tip.branch.name,
        theirBranch: sourceBranch.name,
      })
      if (isSquash) {
        // This code will only run when there are no conflicts.
        // Thus recordSquashMergeSuccessful is done here and when merge finishes
        // successfully after conflicts in `dispatcher.finishConflictedMerge`.
        this.statsStore.increment('squashMergeSuccessfulCount')
      }
      this._endMultiCommitOperation(repository)
    } else if (
      mergeResult === MergeResult.AlreadyUpToDate &&
      tip.kind === TipState.Valid
    ) {
      this._setBanner({
        type: BannerType.BranchAlreadyUpToDate,
        ourBranch: tip.branch.name,
        theirBranch: sourceBranch.name,
      })
      this._endMultiCommitOperation(repository)
    }

    return this._refreshRepository(repository)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _saveGitIgnore(
    repository: Repository,
    text: string
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.saveGitIgnoreCore(repository, text)
      )
    })
  }

  protected async saveGitIgnoreCore(
    repository: Repository,
    text: string
  ): Promise<void> {
    await saveGitIgnore(repository, text)
    return this._refreshRepository(repository)
  }

  /** Set whether the user has opted out of stats reporting. */

  public _setHideWhitespaceInChangesDiff(
    hideWhitespaceInDiff: boolean,
    repository: Repository
  ): Promise<void> {
    setBoolean(hideWhitespaceInChangesDiffKey, hideWhitespaceInDiff)
    this.hideWhitespaceInChangesDiff = hideWhitespaceInDiff

    return this.refreshChangesSection(repository, {
      includingStatus: true,
      clearPartialState: true,
    })
  }

  public async _appendIgnoreRule(
    repository: Repository,
    pattern: string | string[]
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.appendIgnoreRuleCore(repository, pattern)
      )
    })
  }

  protected async appendIgnoreRuleCore(
    repository: Repository,
    pattern: string | string[]
  ): Promise<void> {
    await appendIgnoreRule(repository, pattern)
    return this._refreshRepository(repository)
  }

  public async _appendIgnoreFile(
    repository: Repository,
    filePath: string | string[]
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.appendIgnoreFileCore(repository, filePath)
      )
    })
  }

  protected async appendIgnoreFileCore(
    repository: Repository,
    filePath: string | string[]
  ): Promise<void> {
    await appendIgnoreFile(repository, filePath)
    return this._refreshRepository(repository)
  }

  public async _updateRepositoryAccount(
    repository: Repository,
    login: string | null
  ): Promise<Repository> {
    const current = (await this.repositoriesStore.getAll()).find(
      r => r.id === repository.id
    )
    if (
      current === undefined ||
      current.gitHubRepository?.endpoint !==
        repository.gitHubRepository?.endpoint
    ) {
      throw new Error(
        'The repository changed while choosing its account. Please try again.'
      )
    }
    const { gitHubRepository } = current
    if (
      login !== null &&
      !this.accounts.some(
        a =>
          gitHubRepository !== null &&
          isSameAccount(a, { endpoint: gitHubRepository.endpoint, login })
      )
    ) {
      throw new Error('The selected repository account is not signed in.')
    }
    const updated = await this.repositoriesStore.updateRepositoryAccount(
      current,
      login
    )
    this.adoptRepository(updated)
    this.setRepositories(await this.repositoriesStore.getAll())
    this.updateRepositorySelectionAfterRepositoriesChanged()
    this.emitUpdate()
    return updated
  }

  /** Show account choices in order, since only one account dialog can be open. */

  public async _ensureRepositoryAccount(
    repository: Repository
  ): Promise<Account | undefined> {
    const current = (await this.repositoriesStore.getAll()).find(
      r => r.id === repository.id
    )
    if (current === undefined || !isRepositoryWithGitHubRepository(current)) {
      return undefined
    }
    const account = getAccountForRepository(this.accounts, current)
    if (account !== null) {
      return account
    }
    const pending = this.repositoryAccountPrompts.get(current.id)
    if (pending !== undefined) {
      return pending
    }
    const prompt = (
      current.login === null
        ? this.promptForUnassignedRepositoryAccount(current)
        : this._chooseRepositoryAccount(current)
    ).then(async selected => {
      if (selected === undefined) {
        return undefined
      }
      const accounts = await this.accountsStore.getAll()
      const signedInAccount = accounts.find(a =>
        isSameAccount(a, {
          endpoint: current.gitHubRepository.endpoint,
          login: selected.login,
        })
      )
      if (signedInAccount === undefined) {
        throw new Error(
          'The selected repository account is no longer signed in.'
        )
      }
      this.accounts = accounts
      await this._updateRepositoryAccount(current, signedInAccount.login)
      return signedInAccount
    })
    this.repositoryAccountPrompts.set(current.id, prompt)
    try {
      return await prompt
    } finally {
      this.repositoryAccountPrompts.delete(current.id)
    }
  }

  public async _cloneAgain(url: string, path: string): Promise<void> {
    // Clone with the repository's assigned account rather than discovering
    // one, and never change the assignment here. A signed-out assigned
    // account goes through the usual prompt first.
    const existing = this.repositories.find(r => r.path === path)
    const assigned =
      existing !== undefined &&
      existing.login !== null &&
      isRepositoryWithGitHubRepository(existing)
        ? await this._ensureRepositoryAccount(existing)
        : null
    if (assigned === undefined) {
      return
    }

    const { promise, repository } = this._clone(
      url,
      path,
      assigned === null
        ? {}
        : { account: { endpoint: assigned.endpoint, login: assigned.login } }
    )
    await this._selectRepository(repository)
    const success = await promise
    this.cloningRepositoriesStore.takeCompletedAssignment(path)
    if (!success) {
      return
    }

    const repositories = this.repositories
    const found = repositories.find(r => r.path === path)

    if (found) {
      const updatedRepository = await this._updateRepositoryMissing(
        found,
        false
      )
      await this._selectRepository(updatedRepository)
    }
  }

  public async _revertCommit(
    repository: Repository,
    commit: Commit
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.revertCommitCore(repository, commit)
      )
    })
  }

  protected async revertCommitCore(
    repository: Repository,
    commit: Commit
  ): Promise<void> {
    return this.withRefreshedGitHubRepository(repository, async repository => {
      const gitStore = this.gitStoreCache.get(repository)

      let failed = false
      let failure: unknown
      try {
        await gitStore.revertCommit(repository, commit, progress => {
          this.updateRevertProgress(repository, progress)
        })
      } catch (error) {
        failed = true
        failure = error
      }

      try {
        try {
          this.updateRevertProgress(repository, null)
        } finally {
          await this._refreshRepository(repository)
        }
      } catch (error) {
        if (!failed) {
          throw error
        }
        log.error('Failed to clean up after reverting a commit', error)
      }
      if (failed) {
        throw failure
      }
    })
  }

  public async _refreshPullRequests(repository: Repository): Promise<void> {
    if (isRepositoryWithGitHubRepository(repository)) {
      const account = await this._ensureRepositoryAccount(repository)
      if (account !== undefined) {
        const current = await this._getCurrentRepository(repository)
        // The repository may have been reassigned while we were prompting.
        if (
          !isRepositoryWithGitHubRepository(current) ||
          current.login === null ||
          !isSameAccount(account, {
            endpoint: current.gitHubRepository.endpoint,
            login: current.login,
          })
        ) {
          return
        }
        await this.pullRequestCoordinator.refreshPullRequests(current, account)
      }
    }
  }

  public async _updateExistingUpstreamRemote(
    repository: Repository
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.updateExistingUpstreamRemoteCore(repository)
      )
    })
  }

  protected async updateExistingUpstreamRemoteCore(
    repository: Repository
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.updateExistingUpstreamRemote()

    return this._refreshRepository(repository)
  }

  public async _checkoutPullRequest(
    repository: RepositoryWithGitHubRepository,
    prNumber: number,
    headRepoOwner: string,
    headCloneUrl: string,
    headRefName: string
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.checkoutPullRequestCore(
          repository,
          prNumber,
          headRepoOwner,
          headCloneUrl,
          headRefName
        )
      )
    })
  }

  protected async checkoutPullRequestCore(
    repository: RepositoryWithGitHubRepository,
    prNumber: number,
    headRepoOwner: string,
    headCloneUrl: string,
    headRefName: string
  ): Promise<void> {
    const prBranch = await this._findPullRequestBranch(
      repository,
      prNumber,
      headRepoOwner,
      headCloneUrl,
      headRefName
    )
    if (prBranch !== undefined) {
      await this._checkoutBranch(repository, prBranch)
      this.statsStore.increment('prBranchCheckouts')
    }
  }

  public async _findPullRequestBranch(
    repository: RepositoryWithGitHubRepository,
    prNumber: number,
    headRepoOwner: string,
    headCloneUrl: string,
    headRefName: string
  ): Promise<Branch | undefined> {
    const gitStore = this.gitStoreCache.get(repository)
    const remotes = await getRemotes(repository)

    // Find an existing remote (regardless if set up by us or outside of
    // Desktop).
    let remote = remotes.find(r => urlMatchesRemote(headCloneUrl, r))

    // If we can't find one we'll create a Desktop fork remote.
    if (remote === undefined) {
      try {
        const forkRemoteName = forkPullRequestRemoteName(headRepoOwner)
        remote = await addRemote(repository, forkRemoteName, headCloneUrl)
      } catch (e) {
        this.emitError(
          new Error(
            `Couldn't find PR branch, adding remote failed: ${e.message}`
          )
        )
        return
      }
    }

    const remoteRef = `${remote.name}/${headRefName}`

    // Start by trying to find a local branch that is tracking the remote ref.
    let existingBranch = gitStore.allBranches.find(
      x => x.type === BranchType.Local && x.upstream === remoteRef
    )

    // If we found one, let's check it out and get out of here, quick
    if (existingBranch !== undefined) {
      return existingBranch
    }

    const findRemoteBranch = (name: string) =>
      gitStore.allBranches.find(
        x => x.type === BranchType.Remote && x.name === name
      )

    // No such luck, let's see if we can at least find the remote branch then
    existingBranch = findRemoteBranch(remoteRef)

    // It's quite possible that the PR was created after our last fetch of the
    // remote so let's fetch it and then try again.
    if (existingBranch === undefined) {
      try {
        await this._fetchRemote(repository, remote, FetchType.UserInitiatedTask)
        existingBranch = findRemoteBranch(remoteRef)
      } catch (e) {
        log.error(`Failed fetching remote ${remote?.name}`, e)
      }
    }

    if (existingBranch === undefined) {
      this.emitError(
        new Error(
          `Couldn't find branch '${headRefName}' in remote '${remote.name}'. ` +
            `A common reason for this is that the PR author has deleted their ` +
            `branch or their forked repository.`
        )
      )
      return
    }

    // For fork remotes we checkout the ref as pr/[123] instead of using the
    // head ref name since many PRs from forks are created from their default
    // branch so we'll have a very high likelihood of a conflicting local branch
    const isForkRemote =
      remote.name !== gitStore.defaultRemote?.name &&
      remote.name !== gitStore.upstreamRemote?.name

    if (isForkRemote) {
      return await this._createBranch(
        repository,
        `pr/${prNumber}`,
        remoteRef,
        false
      )
    }

    return existingBranch
  }

  public async _popStashEntry(repository: Repository, stashEntry: IStashEntry) {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.popStashEntryCore(repository, stashEntry)
      )
    })
  }

  protected async popStashEntryCore(
    repository: Repository,
    stashEntry: IStashEntry
  ) {
    await popStashEntry(repository, stashEntry.stashSha)
    log.info(
      `[AppStore. _popStashEntry] popped stash with commit id ${stashEntry.stashSha}`
    )

    this.statsStore.increment('stashRestoreCount')
    await this._refreshRepository(repository)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */
}
