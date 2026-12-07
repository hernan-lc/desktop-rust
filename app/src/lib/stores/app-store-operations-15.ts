import {
  AssistedCommitPushOutcome as PushBranchOutcome,
  IAssistedCommitPushObserver,
} from '../assisted-commit/types'
import { withRepositoryGitSpawnFence } from '../git/repository-operation'
import { joinRepositoryFilePath } from '../path-basename'
import { backend } from '../../backend/client'
import {
  discardBatchWithoutDialog,
  discardReviewedSelection,
} from '../git/reviewed-discard'
import { Account } from '../../models/account'
import { Branch, BranchType } from '../../models/branch'
import { DiffSelection, ITextDiff } from '../../models/diff'
import { IRemote } from '../../models/remote'
import { Repository } from '../../models/repository'
import {
  WorkingDirectoryFileChange,
  AppFileStatusKind,
} from '../../models/status'
import { TipState } from '../../models/tip'
import {
  withoutRepositoryGitAccess,
  withRepositoryGitOperation,
} from '../git/repository-operation'
import { PopupType } from '../../models/popup'
import { API, IAPIOrganization } from '../api'
import { getAccountForRepository } from '../get-account-for-repository'
import {
  addRemote,
  checkoutBranch,
  getMergeBase,
  pull as pullRepo,
  push as pushRepo,
  PushOptions,
  updateRemoteHEAD,
} from '../git'
import { suppressUnsafePushRetry } from '../git/push'
import { RetryAction, RetryActionType } from '../../models/retry-actions'
import { GitErrorContext } from '../git-error-context'
import { BannerType } from '../../models/banner'
import { sendNonFatalException } from '../helpers/non-fatal-exception'
import { AppStoreOperations14 } from './app-store-operations-14'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations15 extends AppStoreOperations14 {
  public async _deleteBranch(
    repository: Repository,
    branch: Branch,
    includeUpstream?: boolean,
    toCheckout?: Branch | null
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.deleteBranchCore(repository, branch, includeUpstream, toCheckout)
      )
    })
  }

  protected async deleteBranchCore(
    repository: Repository,
    branch: Branch,
    includeUpstream?: boolean,
    toCheckout?: Branch | null
  ): Promise<void> {
    if (branch.type === BranchType.Remote || includeUpstream === true) {
      throw new Error(
        'Review each push destination before deleting a remote branch'
      )
    }
    return this.withRefreshedGitHubRepository(repository, async repository => {
      const gitStore = this.gitStoreCache.get(repository)

      // If a local branch, user may have the branch to delete checked out and
      // we need to switch to a different branch (default or recent).
      const branchToCheckout =
        toCheckout ?? this.getBranchToCheckoutAfterDelete(branch, repository)

      if (branchToCheckout !== null) {
        await gitStore.performFailableOperation(() =>
          checkoutBranch(repository, branchToCheckout, gitStore.currentRemote)
        )
      }

      await gitStore.performFailableOperation(() => {
        return this.deleteLocalBranchAndUpstreamBranch(
          repository,
          branch,
          includeUpstream
        )
      })

      return this._refreshRepository(repository)
    })
  }

  public async _push(
    repository: Repository,
    options?: PushOptions
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, () =>
      this.withRefreshedGitHubRepository(repository, repository =>
        this.performPush(repository, options)
      )
    )
  }

  protected async performPush(
    repository: Repository,
    options?: PushOptions
  ): Promise<void> {
    const state = this.repositoryStateCache.get(repository)
    const { remote } = state
    if (remote === null) {
      this._showPopup({
        type: PopupType.PublishRepository,
        repository,
      })

      return
    }

    return this.withPushPullFetch(repository, async () => {
      const branch = this.getBranchToPush(repository, options)

      if (branch === undefined) {
        return
      }

      const remoteName = branch.upstreamRemoteName || remote.name

      const retryAction: RetryAction = {
        type: RetryActionType.Push,
        repository,
      }
      const pushErrorMetadata: { retryAction?: RetryAction } = { retryAction }

      // This is most likely not necessary and is only here out of
      // an abundance of caution. We're introducing support for
      // automatically configuring Git proxies based on system
      // proxy settings and therefore need to pass along the remote
      // url to functions such as push, pull, fetch etc.
      //
      // Prior to this we relied primarily on the `branch.remote`
      // property and used the `remote.name` as a fallback in case the
      // branch object didn't have a remote name (i.e. if it's not
      // published yet).
      //
      // The remote.name is derived from the current tip first and falls
      // back to using the defaultRemote if the current tip isn't valid
      // or if the current branch isn't published. There's however no
      // guarantee that they'll be refreshed at the exact same time so
      // there's a theoretical possibility that `branch.remote` and
      // `remote.name` could be out of sync. I have no reason to suspect
      // that's the case and if it is then we already have problems as
      // the `fetchRemotes` call after the push already relies on the
      // `remote` and not the `branch.remote`. All that said this is
      // a critical path in the app and somehow breaking pushing would
      // be near unforgivable so I'm introducing this `safeRemote`
      // temporarily to ensure that there's no risk of us using an
      // out of sync remote name while still providing envForRemoteOperation
      // with an url to use when resolving proxies.
      //
      // I'm also adding a non fatal exception if this ever happens
      // so that we can confidently remove this safeguard in a future
      // release.
      const safeRemote: IRemote = { name: remoteName, url: remote.url }

      if (safeRemote.name !== remote.name) {
        sendNonFatalException(
          'remoteNameMismatch',
          new Error('The current remote name differs from the branch remote')
        )
      }

      const gitStore = this.gitStoreCache.get(repository)
      await gitStore.performFailableOperation(async () => {
        const outcome = await this.performPushBranch(
          repository,
          branch,
          safeRemote,
          options
        )
        if (outcome.kind === 'error') {
          suppressUnsafePushRetry(pushErrorMetadata, outcome.error, false)
          throw outcome.error
        }
        if (outcome.kind === 'pushed' && outcome.refreshError !== undefined) {
          suppressUnsafePushRetry(pushErrorMetadata, outcome.refreshError, true)
          throw outcome.refreshError
        }
      }, pushErrorMetadata)

      this.updatePushPullFetchProgress(repository, null)

      this.updateMenuLabelsForSelectedRepository()

      // Note that we're using `getAccountForRepository` here instead
      // of the `account` instance we've got and that's because recordPush
      // needs to be able to differentiate between a GHES account and a
      // generic account and it can't do that only based on the endpoint.
      this.statsStore.recordPush(
        getAccountForRepository(this.accounts, repository),
        options
      )
    })
  }

  /** Shared native push pipeline with acknowledgement separate from fallible presentation. */

  protected async performPushBranch(
    repository: Repository,
    branch: Branch,
    remote: IRemote,
    options?: PushOptions,
    assistedObserver?: IAssistedCommitPushObserver
  ): Promise<PushBranchOutcome> {
    const gitStore = this.gitStoreCache.get(repository)
    const pushTitle = `Pushing to ${remote.name}`
    const pushWeight = (2.5 / 3.5) * 0.9
    const fetchWeight = (1 / 3.5) * 0.9
    const observerErrors: unknown[] = []
    const observe = (action: () => void) => {
      if (options?.assistedCommit === undefined) {
        action()
        return
      }
      try {
        withoutRepositoryGitAccess(action)
      } catch (error) {
        observerErrors.push(error)
      }
    }
    observe(() =>
      this.updatePushPullFetchProgress(repository, {
        kind: 'push',
        title: pushTitle,
        value: 0,
        remote: remote.name,
        branch: branch.name,
      })
    )
    let aborted = false
    const hookFailure =
      options?.onHookFailure ?? this.onHookFailure(() => (aborted = true))
    try {
      await pushRepo(
        repository,
        remote,
        branch.name,
        branch.upstreamWithoutRemote,
        gitStore.tagsToPush,
        {
          ...options,
          onHookFailure: async (name, output) => {
            try {
              const resolution = await hookFailure(name, output)
              if (
                options?.assistedCommit !== undefined &&
                resolution === 'abort'
              ) {
                aborted = true
              }
              return resolution
            } catch (error) {
              if (options?.assistedCommit !== undefined) {
                observerErrors.push(error)
              }
              throw error
            }
          },
          onHookProgress: progress =>
            observe(() => options?.onHookProgress?.(progress)),
          onTerminalOutputAvailable: subscribe =>
            observe(() => options?.onTerminalOutputAvailable?.(subscribe)),
        },
        progress => {
          observe(() =>
            this.updatePushPullFetchProgress(repository, {
              ...progress,
              title: pushTitle,
              value: pushWeight * progress.value,
            })
          )
          observe(() => assistedObserver?.onProgress(progress))
        }
      )
    } catch (error) {
      return {
        kind: aborted ? 'aborted' : 'error',
        error:
          observerErrors.length === 0
            ? error
            : new Error(
                error instanceof Error ? error.message : 'Push failed',
                {
                  cause: new AggregateError([error, ...observerErrors]),
                }
              ),
      }
    }
    if (aborted) {
      return {
        kind: 'aborted',
        error: new Error('The pre-push hook was declined', {
          cause:
            observerErrors.length === 0
              ? undefined
              : new AggregateError(observerErrors),
        }),
      }
    }
    observe(() => assistedObserver?.onPushed())
    let refreshError: unknown
    try {
      const refresh = async () => {
        if (options?.assistedCommit === undefined) {
          gitStore.clearTagsToPush()
        }
        await assistedObserver?.completePublication?.(options?.scope)
        await gitStore.fetchRemotes(
          [remote],
          false,
          progress => {
            observe(() =>
              this.updatePushPullFetchProgress(repository, {
                ...progress,
                value: pushWeight + progress.value * fetchWeight,
              })
            )
          },
          options?.assistedCommit === undefined,
          options?.scope
        )
        const title = __DARWIN__
          ? 'Refreshing Repository'
          : 'Refreshing repository'
        observe(() =>
          this.updatePushPullFetchProgress(repository, {
            kind: 'generic',
            title,
            description: 'Fast-forwarding branches',
            value: pushWeight + fetchWeight,
          })
        )
        await this.fastForwardBranches(
          repository,
          options?.assistedCommit !== undefined,
          options?.scope
        )
        observe(() =>
          this.updatePushPullFetchProgress(repository, {
            kind: 'generic',
            title,
            value: 0.95,
          })
        )
        await this.refreshBranchProtectionState(repository)
        await this._refreshRepository(repository)
      }
      if (assistedObserver?.verifyFollowUpOwner === undefined) {
        await refresh()
      } else {
        await withRepositoryGitSpawnFence(
          assistedObserver.verifyFollowUpOwner,
          refresh,
          options?.scope
        )
      }
    } catch (error) {
      refreshError = error
    }
    if (observerErrors.length > 0) {
      refreshError = new AggregateError(
        refreshError === undefined
          ? observerErrors
          : [refreshError, ...observerErrors],
        'Commits were pushed, but Desktop presentation failed'
      )
    }
    return { kind: 'pushed', refreshError }
  }

  public async _pull(
    repository: Repository,
    options?: { readonly moveSubmodulesAside?: boolean }
  ): Promise<void> {
    return this.withRefreshedGitHubRepository(repository, repository => {
      return this.performPull(repository, options)
    })
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async performPull(
    repository: Repository,
    options?: { readonly moveSubmodulesAside?: boolean }
  ): Promise<void> {
    return this.withPushPullFetch(repository, async () => {
      const gitStore = this.gitStoreCache.get(repository)
      const remote = gitStore.currentRemote

      if (!remote) {
        throw new Error('The repository has no remotes.')
      }

      const state = this.repositoryStateCache.get(repository)
      const tip = state.branchesState.tip

      if (tip.kind === TipState.Unborn) {
        throw new Error('The current branch is unborn.')
      }

      if (tip.kind === TipState.Detached) {
        throw new Error('The current repository is in a detached HEAD state.')
      }

      if (tip.kind === TipState.Valid) {
        let mergeBase: string | null = null
        let gitContext: GitErrorContext | undefined = undefined

        if (tip.branch.upstream !== null) {
          mergeBase = await getMergeBase(
            repository,
            tip.branch.name,
            tip.branch.upstream
          )

          gitContext = {
            kind: 'pull',
            theirBranch: tip.branch.upstream,
            currentBranch: tip.branch.name,
          }
        }

        const title = `Pulling ${remote.name}`
        const kind = 'pull'
        this.updatePushPullFetchProgress(repository, {
          kind,
          title,
          value: 0,
          remote: remote.name,
        })

        try {
          // Let's say that a pull takes twice as long as a fetch,
          // this is of course highly inaccurate.
          let pullWeight = 2
          let fetchWeight = 1

          // Let's leave 10% at the end for refreshing
          const refreshWeight = 0.1

          // Scale pull and fetch weights to be between 0 and 0.9.
          const scale = (1 / (pullWeight + fetchWeight)) * (1 - refreshWeight)

          pullWeight *= scale
          fetchWeight *= scale

          const retryAction: RetryAction = {
            type: RetryActionType.Pull,
            repository,
          }

          if (gitStore.pullWithRebase) {
            this.statsStore.increment('pullWithRebaseCount')
          } else {
            this.statsStore.increment('pullWithDefaultSettingCount')
          }

          let aborted = false
          const pullSucceeded = await gitStore
            .performFailableOperation(
              async () => {
                await pullRepo(repository, remote, {
                  progressCallback: progress => {
                    this.updatePushPullFetchProgress(repository, {
                      ...progress,
                      value: progress.value * pullWeight,
                    })
                  },
                  onHookFailure: this.onHookFailure(() => (aborted = true)),
                  moveSubmodulesAside: options?.moveSubmodulesAside === true,
                })
                return true
              },
              { gitContext, retryAction }
            )
            .catch(err => (aborted ? false : Promise.reject(err)))

          // If the pull failed we shouldn't try to update the remote HEAD
          // because there's a decent chance that it failed either because we
          // didn't have the correct credentials (which we won't this time
          // either) or because there's a network error which likely will
          // persist for the next operation as well.
          if (pullSucceeded) {
            // Updating the local HEAD symref isn't critical so we don't want
            // to show an error message to the user and have them retry the
            // entire pull operation if it fails.
            await updateRemoteHEAD(repository, remote, false).catch(e =>
              log.error('Failed updating remote HEAD', e)
            )
          }

          const refreshStartProgress = pullWeight + fetchWeight
          const refreshTitle = __DARWIN__
            ? 'Refreshing Repository'
            : 'Refreshing repository'

          this.updatePushPullFetchProgress(repository, {
            kind: 'generic',
            title: refreshTitle,
            description: 'Fast-forwarding branches',
            value: refreshStartProgress,
          })

          await this.fastForwardBranches(repository)

          this.updatePushPullFetchProgress(repository, {
            kind: 'generic',
            title: refreshTitle,
            value: refreshStartProgress + refreshWeight * 0.5,
          })

          if (mergeBase) {
            await gitStore.reconcileHistory(mergeBase)
          }

          // manually refresh branch protections after the push, to ensure
          // any new branch will immediately report as protected
          await this.refreshBranchProtectionState(repository)

          await this._refreshRepository(repository)
        } finally {
          this.updatePushPullFetchProgress(repository, null)
        }
      }
    })
  }

  public async _publishRepository(
    repository: Repository,
    name: string,
    description: string,
    private_: boolean,
    account: Account,
    org: IAPIOrganization | null
  ): Promise<Repository> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.publishRepositoryCore(
          repository,
          name,
          description,
          private_,
          account,
          org
        )
      )
    })
  }

  protected async publishRepositoryCore(
    repository: Repository,
    name: string,
    description: string,
    private_: boolean,
    account: Account,
    org: IAPIOrganization | null
  ): Promise<Repository> {
    const api = API.fromAccount(account)
    const apiRepository = await api.createRepository(
      org,
      name,
      description,
      private_
    )

    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.performFailableOperation(() =>
      addRemote(repository, 'origin', apiRepository.clone_url)
    )
    await gitStore.loadRemotes()

    const gitHubRepository =
      await this.repositoriesStore.upsertGitHubRepository(
        account.endpoint,
        apiRepository,
        account.login
      )
    // Adding the remote may have associated the repository anonymously in
    // the meantime, and setGitHubRepository won't replace an association
    // newer than the one it's given.
    const current = await this._getCurrentRepository(repository)
    repository = await this.repositoriesStore.setGitHubRepository(
      current,
      gitHubRepository,
      account.login
    )

    // The account is assigned before pushing so Git uses its credentials.
    this.adoptRepository(repository)

    // skip pushing if the current branch is a detached HEAD or the repository
    // is unborn
    if (gitStore.tip.kind === TipState.Valid) {
      if (
        gitStore.defaultBranch !== null &&
        gitStore.tip.branch.name !== gitStore.defaultBranch.name
      ) {
        await this.performPush(repository, {
          branch: gitStore.defaultBranch,
          forceWithLease: false,
        })
      }
      await this.performPush(repository)
    }

    await gitStore.refreshDefaultBranch()

    return this.repositoryWithRefreshedGitHubRepository(repository)
  }

  public async _discardChanges(
    repository: Repository,
    files: ReadonlyArray<WorkingDirectoryFileChange>,
    reviewBasis?: string
  ) {
    this.assistedCommits.state.assertAvailable(repository)
    const paths = [
      ...new Set(
        files.flatMap(file => [
          joinRepositoryFilePath(repository.path, file.path),
          ...(file.status.kind === AppFileStatusKind.Renamed
            ? [joinRepositoryFilePath(repository.path, file.status.oldPath)]
            : []),
        ])
      ),
    ]
    const guard = (index: number): Promise<void> =>
      index === paths.length
        ? withRepositoryGitOperation(repository.path, 'mutation', () =>
            this.discardChangesCore(repository, files, reviewBasis)
          )
        : this.assistedCommits.state.withDestruction(paths[index], () =>
            guard(index + 1)
          )
    return guard(0)
  }

  protected async discardChangesCore(
    repository: Repository,
    files: ReadonlyArray<WorkingDirectoryFileChange>,
    reviewBasis?: string
  ) {
    try {
      const paths = files.map(file => file.path)
      const undoId =
        reviewBasis === undefined
          ? await discardBatchWithoutDialog(repository, paths)
          : await backend().repositoryDiscardBatch(
              repository.path,
              paths,
              reviewBasis
            )
      this.showDiscardUndoBanner(repository, undoId)
      await this._refreshRepository(repository)
    } catch (error) {
      this.emitError(error)
    }
  }

  public async _discardChangesFromSelection(
    repository: Repository,
    filePath: string,
    diff: ITextDiff,
    selection: DiffSelection
  ) {
    this.assistedCommits.state.assertAvailable(repository)
    return this.assistedCommits.state.withDestruction(
      joinRepositoryFilePath(repository.path, filePath),
      () =>
        withRepositoryGitOperation(repository.path, 'mutation', () =>
          this.discardChangesFromSelectionCore(
            repository,
            filePath,
            diff,
            selection
          )
        )
    )
  }

  protected async discardChangesFromSelectionCore(
    repository: Repository,
    filePath: string,
    diff: ITextDiff,
    selection: DiffSelection
  ) {
    try {
      const undoId = await discardReviewedSelection(
        repository,
        filePath,
        diff,
        selection
      )
      if (undoId !== null) {
        this.showDiscardUndoBanner(repository, undoId)
      }
      await this._refreshRepository(repository)
    } catch (error) {
      this.emitError(error)
    }
  }

  protected showDiscardUndoBanner(
    repository: Repository,
    undoId: string
  ): void {
    const onUndo = () => {
      void this._undoRepositoryDiscard(repository, undoId).catch(error => {
        this.emitError(error)
        this._setBanner({ type: BannerType.DiscardedSelection, undoId, onUndo })
      })
    }
    this._setBanner({ type: BannerType.DiscardedSelection, undoId, onUndo })
  }

  public async _undoRepositoryDiscard(
    repository: Repository,
    undoId: string
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    await this.assistedCommits.state.withDestruction(repository.path, () =>
      withRepositoryGitOperation(repository.path, 'mutation', async () => {
        this.assistedCommits.state.assertAvailable(repository)
        await backend().undoRepositoryDiscard(repository.path, undoId)
      })
    )
    try {
      await this._refreshRepository(repository)
    } catch (error) {
      this.emitError(error)
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _recoverPublishedCommitCheckpoint(
    repository: Repository,
    id: string
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    await this.assistedCommits.state.withDestruction(repository.path, () =>
      withRepositoryGitOperation(repository.path, 'mutation', async () => {
        this.assistedCommits.state.assertAvailable(repository)
        await backend().recoverPublishedCommitCheckpoint(repository.path, id)
      })
    )
    try {
      await this._refreshRepository(repository)
    } catch (error) {
      this.emitError(error)
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */
}
