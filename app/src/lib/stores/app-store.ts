import { AssistedCommitCoordinator } from '../assisted-commit/coordinator'
import {
  AccountsStore,
  CloningRepositoriesStore,
  CopilotStore,
  GitHubUserStore,
  IssuesStore,
  PullRequestCoordinator,
  RepositoriesStore,
  SignInStore,
} from '.'
import { ResizableWidthsState } from './resizable-widths-state'
import { TutorialState } from './tutorial-state'
import { getAppMenu, onShowInstallingUpdate } from '../../ui/main-process-proxy'
import { shell } from '../app-shell'
import { getAccountForRepository } from '../get-account-for-repository'
import { StatsStore } from '../stats'
import { RepositoryStateCache } from './repository-state-cache'
import { GitStoreCache } from './git-store-cache'
import { setBoolean, getBoolean } from '../local-storage'
import { ApiRepositoriesStore } from './api-repositories-store'
import { RepositoryIndicatorUpdater } from './helpers/repository-indicator-updater'
import { UseWindowsOpenSSHKey } from '../ssh/ssh'
import { NotificationsStore } from './notifications-store'
import {
  repositoryIndicatorsEnabledKey,
  InitialRepositoryIndicatorTimeout,
} from './app-store-constants'
import { AppStoreOperations18 } from './app-store-operations-18'

export {
  tabSizeDefault,
  useCustomEditorKey,
  useCustomShellKey,
  underlineLinksKey,
  underlineLinksDefault,
  showDiffCheckMarksDefault,
  showDiffCheckMarksKey,
  showChangesFilterKey,
  showChangesFilterDefault,
} from './app-store-constants'
export class AppStore extends AppStoreOperations18 {
  public constructor(
    gitHubUserStore: GitHubUserStore,
    cloningRepositoriesStore: CloningRepositoriesStore,
    issuesStore: IssuesStore,
    statsStore: StatsStore,
    signInStore: SignInStore,
    accountsStore: AccountsStore,
    repositoriesStore: RepositoriesStore,
    pullRequestCoordinator: PullRequestCoordinator,
    repositoryStateCache: RepositoryStateCache,
    apiRepositoriesStore: ApiRepositoriesStore,
    notificationsStore: NotificationsStore,
    copilotStore: CopilotStore
  ) {
    super(
      gitHubUserStore,
      cloningRepositoriesStore,
      issuesStore,
      statsStore,
      signInStore,
      accountsStore,
      repositoriesStore,
      pullRequestCoordinator,
      repositoryStateCache,
      apiRepositoriesStore,
      notificationsStore,
      copilotStore
    )
    this.resizableWidths = new ResizableWidthsState(
      () => window.innerWidth,
      () => this.isWorktreeDropdownVisible(),
      () => this.tutorialState.isInTutorial()
    )
    this.assistedCommits = new AssistedCommitCoordinator(
      this.repositoryStateCache,
      this.accountsStore,
      this.copilotStore,
      this.popupManager,
      {
        getCurrent: repository => this.gitStoreCache.get(repository).repository,
        push: (repository, branch, remote, options, observer) =>
          this.withRefreshedGitHubRepository(
            repository,
            refreshed => {
              if (
                refreshed.id !== repository.id ||
                refreshed.path !== repository.path
              ) {
                throw new Error(
                  'Repository identity changed while preparing push'
                )
              }
              return this.performPushBranch(
                refreshed,
                branch,
                remote,
                options,
                observer
              )
            },
            options.scope
          ),
        recordPush: repository =>
          this.statsStore.recordPush(
            getAccountForRepository(this.accounts, repository)
          ),
        refresh: (repository, clearPartialState, scope) =>
          this.refreshAssistedCommitRepositoryCore(
            repository,
            clearPartialState,
            scope
          ),
        refreshAll: (repository, scope) =>
          this._refreshRepository(repository, scope),
        loadHistory: (repository, scope) =>
          this._loadChangedFilesForCurrentSelection(repository, scope),
        recordCommit: (
          repository,
          initialState,
          context,
          files,
          partialSelection
        ) =>
          this._recordCommitStats(
            this.gitStoreCache.get(repository),
            repository,
            initialState,
            context,
            files,
            false,
            partialSelection
          ),
      },
      () => ({
        accounts: this.accounts,
        providers: this.copilotByok.all,
        models: this.copilotSelections.byAccount,
        selectedRepository: this.selectedRepository,
        hideWhitespace: this.hideWhitespaceInChangesDiff,
      }),
      selection => this.resolveCopilotModelRequest(selection),
      {
        changed: () => this.emitUpdate(),
        error: error => this.emitError(error),
      }
    )

    this.uiChrome.initializeWelcomeFlow()

    if (__WIN32__) {
      const useWindowsOpenSSH = getBoolean(UseWindowsOpenSSHKey)

      // If the user never selected whether to use Windows OpenSSH or not, use it
      // by default if we have to show the welcome flow (i.e. if it's a new install)
      if (useWindowsOpenSSH === undefined) {
        this._setUseWindowsOpenSSH(this.uiChrome.showWelcomeFlow)
      } else {
        this.useWindowsOpenSSH = useWindowsOpenSSH
      }
    }

    this.gitStoreCache = new GitStoreCache(
      shell,
      this.statsStore,
      (repo, store) => this.onGitStoreUpdated(repo, store),
      error => this.emitError(error)
    )

    window.addEventListener('resize', () => {
      this.updateResizableConstraints()
      this.emitUpdate()
    })

    this.initializeWindowState()
    this.initializeZoomFactor()
    this.wireupIpcEventHandlers()
    this.wireupStoreEventHandlers()
    getAppMenu()
    this.tutorialState = new TutorialState(
      repository => this.repositoryStateCache.get(repository),
      () => this.emitUpdate(),
      this.statsStore,
      this.getResolvedExternalEditor
    )

    // We're considering flipping the default value and have new users
    // start off with repository indicators disabled. As such we'll start
    // persisting the current default to localstorage right away so we
    // can change the default in the future without affecting current
    // users.
    if (getBoolean(repositoryIndicatorsEnabledKey) === undefined) {
      setBoolean(repositoryIndicatorsEnabledKey, true)
    }

    this.repositoryIndicatorsEnabled =
      getBoolean(repositoryIndicatorsEnabledKey) ?? true

    this.repositoryIndicatorUpdater = new RepositoryIndicatorUpdater(
      this.getRepositoriesForIndicatorRefresh,
      this.refreshIndicatorForRepository
    )

    window.setTimeout(() => {
      if (this.repositoryIndicatorsEnabled) {
        this.repositoryIndicatorUpdater.start()
      }
    }, InitialRepositoryIndicatorTimeout)

    this.notificationsStore.onChecksFailedNotification(
      this.onChecksFailedNotification
    )

    this.notificationsStore.onPullRequestReviewSubmitNotification(
      this.onPullRequestReviewSubmitNotification
    )

    this.notificationsStore.onPullRequestCommentNotification(
      this.onPullRequestCommentNotification
    )

    onShowInstallingUpdate(this.onShowInstallingUpdate)
  }
}
