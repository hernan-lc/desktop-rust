import { type IRepositoryGitScope } from '../git/repository-operation'
import { CopilotQuotaProjection } from './copilot-quota-projection'
import { CopilotModelsProjection } from './copilot-models-projection'
import { CopilotSelectionsState } from './copilot-selections-state'
import { CopilotByokState } from './copilot-byok-state'
import { CloningRepository } from '../../models/cloning-repository'
import { FetchType } from '../../models/fetch'
import { IRemote } from '../../models/remote'
import {
  Repository,
  getRepositoryStateKey,
  isRepositoryWithGitHubRepository,
} from '../../models/repository'
import { IFetchProgress } from '../../models/progress'
import { PopupType } from '../../models/popup'
import { updateAccounts } from '../../ui/main-process-proxy'
import { RepositorySectionTab } from '../app-state'
import { assertNever, fatalError } from '../fatal-error'
import { getRepositoryType } from '../git'
import { BackgroundFetcher } from './helpers/background-fetcher'
import { setNumber, getNumber } from '../local-storage'
import { BranchPruner } from './helpers/branch-pruner'
import { EndpointToken } from '../endpoint-token'
import { pathExists } from '../path-exists'
import { updateStore } from '../../ui/lib/update-store'
import { LastSelectedRepositoryIDKey } from './app-store-constants'
import { AppStoreOperations12 } from './app-store-operations-12'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations13 extends AppStoreOperations12 {
  protected wireupStoreEventHandlers() {
    this.gitHubUserStore.onDidUpdate(() => {
      this.emitUpdate()
    })

    this.cloningRepositoriesStore.onDidUpdate(() => {
      this.emitUpdate()
    })

    this.cloningRepositoriesStore.onDidError(e => this.emitError(e))

    this.signInStore.onDidAuthenticate(account =>
      this.onDidAuthenticate(account)
    )
    this.signInStore.onDidUpdate(() => this.emitUpdate())
    this.signInStore.onDidError(error => this.emitError(error))

    this.accountsStore.onDidUpdate(accounts => {
      this.accounts = accounts
      this.cachedRepoRulesets = new Map()
      this.statsStore.setUsesShortLivedToken(
        accounts.some(account => this.accountsStore.isRefreshable(account))
      )
      this.assistedCommits.context.abortUnauthorized()
      this.copilotModelsProjection.syncFromCache()
      this.copilotQuotaProjection.syncFromCache()
      this.copilotModelsProjection.updateForCurrentAccount()
      this.copilotQuotaProjection.updateForCurrentAccount()
      const endpointTokens = accounts.map<EndpointToken>(
        ({ endpoint, token }) => ({ endpoint, token })
      )

      updateAccounts(endpointTokens)

      this.refreshSelectedRepositoryAfterAccountChange()

      this.emitUpdate()
    })
    this.accountsStore.onDidError(error => this.emitError(error))
    this.accountsStore.onTokenRefreshEvent(event => {
      void this.statsStore.recordTokenRefreshEvent(event).catch(error => {
        log.error('Failed recording token refresh stats', error)
      })
    })
    this.accountsStore.onTokenInvalidated(account => {
      this._showPopup({ type: PopupType.InvalidatedToken, account })
    })

    this.repositoriesStore.onDidUpdate(updateRepositories => {
      this.setRepositories(updateRepositories)
      this.updateRepositorySelectionAfterRepositoriesChanged()
      this.emitUpdate()
    })

    this.pullRequestCoordinator.onPullRequestsChanged((repo, pullRequests) =>
      this.onPullRequestChanged(repo, pullRequests)
    )
    this.pullRequestCoordinator.onIsLoadingPullRequests(
      (repository, isLoadingPullRequests) => {
        if (!this.isCurrentAssociation(repository)) {
          return
        }
        this.repositoryStateCache.updateBranchesState(repository, () => {
          return { isLoadingPullRequests }
        })
        this.emitUpdate()
      }
    )

    this.apiRepositoriesStore.onDidUpdate(() => this.emitUpdate())
    this.apiRepositoriesStore.onDidError(error => this.emitError(error))

    // updateStore is a global, App.tsx handles most of it but we carry the
    // UpdateState in the AppState so we need to emit whenever it updates.
    updateStore.onDidChange(() => this.emitUpdate())

    this.copilotQuotaProjection = new CopilotQuotaProjection(
      this.copilotStore,
      () => this.getCopilotSettingsAccounts(),
      () => this.emitUpdate()
    )
    this.copilotModelsProjection = new CopilotModelsProjection(
      this.copilotStore,
      () => this.getCopilotSettingsAccounts(),
      () => this.emitUpdate(),
      () => this.copilotSelections.scrubMissing()
    )
    this.copilotByok = new CopilotByokState(
      id => this.assistedCommits.context.invalidateProvider(id),
      () => this.copilotSelections.scrubMissing(),
      () => this.emitUpdate()
    )
    this.copilotSelections = new CopilotSelectionsState(
      () => this.accounts,
      () => this.copilotModelsProjection.byAccount,
      () => this.copilotByok.all,
      () => this.emitUpdate()
    )

    this.copilotStore.onDidUpdate(() => {
      this.copilotModelsProjection.syncFromCache()
      this.copilotQuotaProjection.syncFromCache()
      this.emitUpdate()
    })
  }

  public async _selectRepository(
    repository: Repository | CloningRepository | null
  ): Promise<Repository | null> {
    const selectionRevision = ++this.repositorySelectionRevision
    this.requestedRepositorySelection = repository
    if (typeof window !== 'undefined') {
      try {
        const current = await this.browserRepositorySelection.select(
          repository instanceof Repository ? repository.path : null
        )
        if (!current) return null
      } catch (error) {
        if (selectionRevision === this.repositorySelectionRevision)
          this.requestedRepositorySelection = this.selectedRepository
        this.emitError(error)
        return null
      }
    }
    const previouslySelectedRepository = this.selectedRepository
    if (
      !(previouslySelectedRepository instanceof Repository) ||
      !(repository instanceof Repository) ||
      previouslySelectedRepository.id !== repository.id ||
      previouslySelectedRepository.login !== repository.login ||
      previouslySelectedRepository.gitHubRepository?.endpoint !==
        repository.gitHubRepository?.endpoint
    ) {
      this.cachedRepoRulesets = new Map()
    }

    // do this quick check to see if we have a tutorial repository
    // cause if its not we can quickly hide the tutorial pane
    // in the first `emitUpdate` below
    this.tutorialState.exitIfNotTutorialRepository(repository)

    this.selectedRepository = repository

    this.emitUpdate()
    this.stopBackgroundFetching()
    this.stopPullRequestUpdater()
    this._clearBanner()
    this.stopBackgroundPruner()

    if (repository == null) {
      return Promise.resolve(null)
    }

    if (!(repository instanceof Repository)) {
      return Promise.resolve(null)
    }

    setNumber(LastSelectedRepositoryIDKey, repository.id)

    const previousRepositoryId = previouslySelectedRepository
      ? previouslySelectedRepository.id
      : null

    this.updateRecentRepositories(previousRepositoryId, repository.id)

    // if repository might be marked missing, try checking if it has been restored
    const refreshedRepository = await this.recoverMissingRepository(repository)
    if (refreshedRepository.missing) {
      // as the repository is no longer found on disk, cleaning this up
      // ensures we don't accidentally run any Git operations against the
      // wrong location if the user then relocates the `.git` folder elsewhere
      this.gitStoreCache.remove(repository)
      return Promise.resolve(null)
    }

    // This is now purely for metrics collection for `commitsToRepositoryWithBranchProtections`
    // Understanding how many users actually contribute to repos with branch protections gives us
    // insight into who our users are and what kinds of work they do
    this.updateBranchProtectionsFromAPI(repository).catch(error =>
      log.warn('Could not update branch protections', error)
    )

    this.notificationsStore.selectRepository(repository)

    return this._selectRepositoryRefreshTasks(
      refreshedRepository,
      previouslySelectedRepository
    )
  }

  // finish `_selectRepository`s refresh tasks
  protected async _selectRepositoryRefreshTasks(
    repository: Repository,
    previouslySelectedRepository: Repository | CloningRepository | null
  ): Promise<Repository | null> {
    // Background refresh: a failure (for example, the repository was removed)
    // is reported here instead of becoming an unhandled rejection.
    this._refreshRepository(repository).catch(error =>
      log.warn('Background refresh after selection failed', error)
    )

    if (isRepositoryWithGitHubRepository(repository)) {
      // Load issues from the upstream or fork depending
      // on workflow preferences.
      this._refreshIssues(repository)
      this.refreshMentionables(repository)

      this.pullRequestCoordinator.getAllPullRequests(repository).then(prs => {
        this.onPullRequestChanged(repository, prs)
      })
    }

    // The selected repository could have changed while we were refreshing.
    if (this.selectedRepository !== repository) {
      return null
    }

    // "Clone in Desktop" from a cold start can trigger this twice, and
    // for edge cases where _selectRepository is re-entract, calling this here
    // ensures we clean up the existing background fetcher correctly (if set)
    this.stopBackgroundFetching()
    this.stopPullRequestUpdater()
    this.stopBackgroundPruner()

    this.startBackgroundFetching(repository, !previouslySelectedRepository)
    this.startPullRequestUpdater(repository)

    this.startBackgroundPruner(repository)

    this.addUpstreamRemoteIfNeeded(repository)

    return this.repositoryWithRefreshedGitHubRepository(repository)
  }

  protected startBackgroundPruner(repository: Repository) {
    if (this.currentBranchPruner !== null) {
      fatalError(
        `A branch pruner is already active and cannot start updating on ${repository.name}`
      )
    }

    const pruner = new BranchPruner(
      repository,
      this.gitStoreCache,
      this.repositoriesStore,
      this.repositoryStateCache,
      repository => this._refreshRepository(repository)
    )
    this.currentBranchPruner = pruner
    this.currentBranchPruner.start()
  }

  protected startBackgroundFetching(
    repository: Repository,
    withInitialSkew: boolean
  ) {
    if (this.currentBackgroundFetcher) {
      fatalError(
        `We should only have on background fetcher active at once, but we're trying to start background fetching on ${repository.name} while another background fetcher is still active!`
      )
    }

    if (!repository.gitHubRepository) {
      return
    }

    // Todo: add logic to background checker to check the API before fetching
    // similar to what's being done in `refreshAllIndicators`
    const fetcher = new BackgroundFetcher(
      repository,
      this.accountsStore,
      r => this._fetch(r, FetchType.BackgroundTask),
      r => this.shouldBackgroundFetch(r, null)
    )
    fetcher.start(withInitialSkew)
    this.currentBackgroundFetcher = fetcher
  }

  /** Load the initial state for the app. */

  protected updateRepositorySelectionAfterRepositoriesChanged() {
    const selectedRepository = this.selectedRepository
    const requested = this.requestedRepositorySelection
    if (
      requested !== undefined &&
      (requested?.constructor !== selectedRepository?.constructor ||
        requested?.id !== selectedRepository?.id ||
        (requested instanceof Repository &&
          selectedRepository instanceof Repository &&
          requested.path !== selectedRepository.path))
    )
      return
    // A move updates the saved path before it is safe to follow that path.
    // Let moveCurrentWorktree reconcile it after checking newer user choices.
    if (
      selectedRepository instanceof Repository &&
      this.movingWorktrees.has(getRepositoryStateKey(selectedRepository))
    )
      return
    let newSelectedRepository: Repository | CloningRepository | null =
      this.selectedRepository
    if (selectedRepository) {
      const r =
        this.repositories.find(
          r =>
            r.constructor === selectedRepository.constructor &&
            r.id === selectedRepository.id
        ) || null

      newSelectedRepository = r
    }

    if (newSelectedRepository === null && this.repositories.length > 0) {
      const lastSelectedID = getNumber(LastSelectedRepositoryIDKey, 0)
      if (lastSelectedID > 0) {
        newSelectedRepository =
          this.repositories.find(r => r.id === lastSelectedID) || null
      }

      if (!newSelectedRepository) {
        newSelectedRepository = this.repositories[0]
      }
    }

    const repositoryChanged =
      (selectedRepository &&
        newSelectedRepository &&
        selectedRepository.hash !== newSelectedRepository.hash) ||
      (selectedRepository && !newSelectedRepository) ||
      (!selectedRepository && newSelectedRepository)
    if (repositoryChanged) {
      // Not awaited here, so a failed re-selection must be handled locally.
      this._selectRepository(newSelectedRepository).catch(error =>
        log.warn('Could not reselect the repository', error)
      )
      this.emitUpdate()
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _refreshRepository(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    return this.assistedCommits.readers.refresh(
      repository,
      () => this.refreshRepositoryCore(repository, scope),
      scope
    )
  }

  protected async refreshRepositoryCore(
    repository: Repository,
    scope?: IRepositoryGitScope
  ): Promise<void> {
    if (repository.missing) {
      return
    }

    // if the repository path doesn't exist on disk,
    // set the flag and don't try anything Git-related
    const exists = await pathExists(repository.path)
    if (!exists) {
      const recoveredWorktree = await this.recoverMissingWorktree(repository)

      if (recoveredWorktree !== null) {
        if (
          this.selectedRepository instanceof Repository &&
          this.selectedRepository.id === repository.id
        ) {
          await this._selectRepository(recoveredWorktree)
        } else {
          await this._refreshRepository(recoveredWorktree, scope)
        }

        return
      }

      this._updateRepositoryMissing(repository, true)
      return
    }

    // Populate gitDir for repositories that don't have it yet
    if (repository.gitDir === undefined) {
      const type = await getRepositoryType(repository.path)
      if (type.kind === 'regular') {
        repository = await this.repositoriesStore.updateRepositoryGitDir(
          repository,
          type.gitDir
        )
        this.adoptRepository(repository)
      }
    }

    const state = this.repositoryStateCache.get(repository)
    const gitStore = this.gitStoreCache.get(repository)

    // if we cannot get a valid status it's a good indicator that the repository
    // is in a bad state - let's mark it as missing here and give up on the
    // further work
    const status = await this._loadStatus(repository, false, false, scope)

    if (status === null) {
      await this._updateRepositoryMissing(repository, true)
      return
    }

    // loadBranches needs the default remote to determine the default branch
    await gitStore.loadRemotes(scope)
    await gitStore.loadBranches(scope)

    const section = state.selectedSection
    let refreshSectionPromise: Promise<void>

    if (section === RepositorySectionTab.History) {
      refreshSectionPromise = this.refreshHistorySection(repository, scope)
    } else if (section === RepositorySectionTab.Changes) {
      refreshSectionPromise = this.refreshChangesSection(repository, {
        includingStatus: false,
        clearPartialState: false,
        scope,
      })
    } else {
      return assertNever(section, `Unknown section: ${section}`)
    }

    await Promise.all([
      gitStore.updateLastFetched(scope),
      gitStore.loadStashEntries(scope),
      this._refreshAuthor(repository, scope),
      this._refreshWorktrees(repository, scope),
      refreshSectionPromise,
    ])

    await gitStore.refreshTags(scope)

    // this promise is fire-and-forget, so no need to await it
    this.updateStashEntryCountMetric(
      repository,
      gitStore.desktopStashEntryCount,
      gitStore.stashEntryCount
    )
    this.updateCurrentPullRequest(repository)

    const latestState = this.repositoryStateCache.get(repository)
    if (this.selectedRepository?.id === repository.id) {
      this.updateMenuItemLabels(latestState)
    }

    await this._initializeCompare(repository, undefined, scope)

    await this.tutorialState.updateCurrentStep(repository)
  }

  /**
   * Fetch all relevant remotes in the the repository.
   *
   * See gitStore.fetch for more details.
   *
   * Note that this method will not perform the fetch of the specified remote
   * if _any_ fetches or pulls are currently in-progress.
   */
  public _fetch(repository: Repository, fetchType: FetchType): Promise<void> {
    return this.withRefreshedGitHubRepository(repository, repository => {
      return this.performFetch(repository, fetchType)
    })
  }

  /**
   * Fetch all relevant remotes or one or more given remotes in the repository.
   *
   * @param remotes Optional, one or more remotes to fetch if undefined all
   *                relevant remotes will be fetched. See gitStore.fetch for
   *                more detail on what constitutes a relevant remote.
   */
  protected async performFetch(
    repository: Repository,
    fetchType: FetchType,
    remotes?: IRemote[]
  ): Promise<void> {
    await this.withPushPullFetch(repository, async () => {
      const gitStore = this.gitStoreCache.get(repository)

      try {
        const fetchWeight = 0.9
        const refreshWeight = 0.1
        const isBackgroundTask = fetchType === FetchType.BackgroundTask

        const progressCallback = (progress: IFetchProgress) => {
          this.updatePushPullFetchProgress(repository, {
            ...progress,
            value: progress.value * fetchWeight,
          })
        }

        if (remotes === undefined) {
          await gitStore.fetch(isBackgroundTask, progressCallback)
        } else {
          await gitStore.fetchRemotes(
            remotes,
            isBackgroundTask,
            progressCallback
          )
        }

        const refreshTitle = __DARWIN__
          ? 'Refreshing Repository'
          : 'Refreshing repository'

        this.updatePushPullFetchProgress(repository, {
          kind: 'generic',
          title: refreshTitle,
          description: 'Fast-forwarding branches',
          value: fetchWeight,
        })

        await this.fastForwardBranches(repository)

        this.updatePushPullFetchProgress(repository, {
          kind: 'generic',
          title: refreshTitle,
          value: fetchWeight + refreshWeight * 0.5,
        })

        // manually refresh branch protections after the push, to ensure
        // any new branch will immediately report as protected
        await this.refreshBranchProtectionState(repository)

        await this._refreshRepository(repository)
      } finally {
        this.updatePushPullFetchProgress(repository, null)

        if (fetchType === FetchType.UserInitiatedTask) {
          if (repository.gitHubRepository != null) {
            this._refreshIssues(repository)
          }
        }
      }
    })
  }
}
