import { renderAppPopupContent } from './app-popup-content'
import type { HostCertificate } from '../lib/host-types'
import * as React from 'react'
import {
  TransitionGroup,
  CSSTransition,
} from './lib/react-transition-group-compat'
import {
  IAppState,
  FoldoutType,
  SelectionType,
  HistoryTabMode,
  CommitOptions,
} from '../lib/app-state'
import { updateStore, UpdateStatus } from './lib/update-store'
import { RetryAction } from '../models/retry-actions'
import { shouldRenderApplicationMenu } from './lib/features'
import { Repository } from '../models/repository'
import { Branch } from '../models/branch'
import { PreferencesTab } from '../models/preferences'
import { Account } from '../models/account'
import { CloneRepositoryTab } from '../models/clone-repository-tab'
import { CloningRepository } from '../models/cloning-repository'
import { ZoomInfo, FullScreenInfo } from './window'
import { RepositoryView } from './repository'
import { DropdownState } from './toolbar'
import { showCertificateTrustDialog, sendReady } from './main-process-proxy'
import { Welcome } from './welcome'
import type { IBYOKProvider } from '../lib/copilot/byok'
import { AppTheme } from './app-theme'
import { ApplicationTheme } from './lib/application-theme'
import { PopupType, Popup } from '../models/popup'
import { TutorialStep, isValidTutorialStep } from '../models/tutorial-step'
import { memoizeOne } from '../lib/memoize-one'
import { CommitOneLine } from '../models/commit'
import { classNames } from '../lib/classnames'
import { DragType, DropTargetSelector } from '../models/drag-drop'
import { dragAndDropManager } from '../lib/drag-and-drop-manager'
import * as ipcRenderer from '../lib/ipc-renderer'
import { ICustomIntegration } from '../lib/custom-integration'
import { DialogStackContext } from './dialog'
import { isCertificateErrorSuppressedFor } from '../lib/suppress-certificate-error'
import { pathsForDroppedFiles } from '../lib/dropped-files'
import { nativeFileDropPaths } from '../lib/native-file-drop'
import {
  getCopilotAccountCacheKey,
  type CopilotFeature,
} from '../lib/stores/copilot-store'
import { ISecretScanResult } from './secret-scanning/push-protection-error-dialog'
import { IDeleteWorktreeOptions, WorktreeEntry } from '../models/worktree'
import type { IAppProps } from './app-types'
import {
  dialogTransitionTimeout,
  bannerTransitionTimeout,
  ReadyDelay,
} from './app-constants'
import type { AppRenderHost } from './app-render-host'
import {
  renderTitlebar,
  renderCurrentDragElement,
  renderAppBanner,
} from './app-chrome'
import {
  handleMacOSWindowKeyDown,
  handleWindowKeyDown,
  handleWindowKeyUp,
} from './app-keyboard'
import { performDeferredLaunchActions, checkForUpdates } from './app-launch'
import { handleMenuEvent, showWorktrees } from './app-menu-actions'
import { openBypassPushProtection } from './app-push-protection'
import {
  getRepository,
  getSelectedTutorialRepository,
  showAddLocalRepo,
  showCreateRepository,
  showCloneRepo,
  showCreateTutorialRepositoryPopup,
  onResumeTutorialRepository,
  removeRepository,
  openCurrentRepositoryInShell,
  getExternalEditorLabel,
  changeRepositoryAccount,
  showRepositorySettingsFor,
  viewOnGitHub,
  openInShell,
  openInExternalEditor,
  showRepository,
  handleDroppedPaths,
  startCherryPickWithoutBranch,
  onViewCommitOnGitHub,
} from './app-repository-actions'
import { renderRepository, renderRepositoryList } from './app-repository-view'
import { renderToolbar, showRepositoryToolbarContextMenu } from './app-toolbar'

export { dialogTransitionTimeout, bannerTransitionTimeout }

export class App extends React.Component<IAppProps, IAppState> {
  private loading = true

  /**
   * Used on non-macOS platforms to support the Alt key behavior for
   * the custom application menu. See the event handlers for window
   * keyup and keydown.
   */
  private lastKeyPressed: string | null = null

  private updateIntervalHandle?: number

  private repositoryViewRef = React.createRef<RepositoryView>()
  private readonly popupTransitionNodeRef: React.RefObject<HTMLDialogElement | null> =
    { current: null }

  /**
   * Gets a value indicating whether or not we're currently showing a
   * modal dialog such as the preferences, or an error dialog.
   */
  private get isShowingModal() {
    return this.state.currentPopup !== null
  }

  /**
   * Returns a memoized instance of onPopupDismissed() bound to the
   * passed popupType, so it can be used in render() without creating
   * multiple instances when the component gets re-rendered.
   */
  private getOnPopupDismissedFn = memoizeOne((popupId: number) => {
    return () => this.onPopupDismissed(popupId)
  })

  public constructor(props: IAppProps) {
    super(props)

    this.state = props.appStore.getState()
  }

  public componentWillUnmount() {
    window.clearInterval(this.updateIntervalHandle)
    window.removeEventListener(
      'desktop-native-file-drop',
      this.onNativeFileDrop
    )

    if (__DARWIN__) {
      window.removeEventListener('keydown', this.onMacOSWindowKeyDown)
    }
  }

  private showAddLocalRepo = () => showAddLocalRepo(this)

  private showCreateRepository = () => showCreateRepository(this)

  private showCloneRepo = (cloneUrl?: string) => showCloneRepo(this, cloneUrl)

  private showCreateTutorialRepositoryPopup = () =>
    showCreateTutorialRepositoryPopup(this)

  private onResumeTutorialRepository = () => onResumeTutorialRepository(this)

  public componentDidMount() {
    this.props.dispatcher.loadInitialState().then(() => {
      this.loading = false
      this.forceUpdate()

      requestIdleCallback(
        () => {
          const now = performance.now()
          sendReady(now - this.props.startTime)

          requestIdleCallback(() => {
            performDeferredLaunchActions(this)
          })
        },
        { timeout: ReadyDelay }
      )
    })

    this.props.appStore.onDidUpdate(state => {
      this.setState(state)
    })

    this.props.appStore.onDidError(error => {
      this.props.dispatcher.postError(error)
    })

    ipcRenderer.on('menu-event', (_, name) =>
      handleMenuEvent(this, this.repositoryViewRef, name)
    )

    updateStore.onDidChange(async state => {
      const status = state.status

      if (
        !(__RELEASE_CHANNEL__ === 'development') &&
        status === UpdateStatus.UpdateReady
      ) {
        this.props.dispatcher.setUpdateBannerVisibility(true)
      }

      if (
        status !== UpdateStatus.UpdateReady &&
        (await updateStore.isUpdateShowcase())
      ) {
        this.props.dispatcher.setUpdateShowCaseVisibility(true)
      }
    })

    updateStore.onError(error => {
      log.error(`Error checking for updates`, error)

      this.props.dispatcher.postError(error)
    })

    ipcRenderer.on('launch-timing-stats', (_, stats) => {
      console.info(`App ready time: ${stats.mainReadyTime}ms`)
      console.info(`Load time: ${stats.loadTime}ms`)
      console.info(`Renderer ready time: ${stats.rendererReadyTime}ms`)

      this.props.dispatcher.recordLaunchStats(stats)
    })

    ipcRenderer.on('certificate-error', (_, certificate, error, url) => {
      if (isCertificateErrorSuppressedFor(url)) {
        return
      }

      this.props.dispatcher.showPopup({
        type: PopupType.UntrustedCertificate,
        certificate,
        url,
      })
    })

    dragAndDropManager.onDragEnded(this.onDragEnd)

    window.addEventListener('desktop-native-file-drop', this.onNativeFileDrop)
    document.ondragover = e => {
      if (e.dataTransfer != null) {
        if (this.isShowingModal) {
          e.dataTransfer.dropEffect = 'none'
        } else {
          e.dataTransfer.dropEffect = 'copy'
        }
      }

      e.preventDefault()
    }

    document.ondrop = e => {
      e.preventDefault()
    }

    document.body.ondrop = e => {
      if (this.isShowingModal) {
        return
      }
      if (e.dataTransfer != null) {
        const files = e.dataTransfer.files
        void this.handleDroppedPaths(pathsForDroppedFiles(files))
      }
      e.preventDefault()
    }

    if (shouldRenderApplicationMenu()) {
      window.addEventListener('keydown', this.onWindowKeyDown)
      window.addEventListener('keyup', this.onWindowKeyUp)
    }

    if (__DARWIN__) {
      window.addEventListener('keydown', this.onMacOSWindowKeyDown)
    }

    document.addEventListener('focus', this.onDocumentFocus, {
      capture: true,
    })
  }

  private onDocumentFocus = (event: FocusEvent) => {
    this.props.dispatcher.appFocusedElementChanged()
  }

  private onMacOSWindowKeyDown = handleMacOSWindowKeyDown

  private onWindowKeyDown = (event: KeyboardEvent) => {
    if (handleWindowKeyDown(this, event, this.isShowingModal)) {
      this.lastKeyPressed = event.key
    }
  }

  private onWindowKeyUp = (event: KeyboardEvent) =>
    handleWindowKeyUp(this, event, this.lastKeyPressed)

  private onNativeFileDrop = (event: Event) => {
    if (this.isShowingModal) {
      return
    }
    const paths = nativeFileDropPaths(event)
    if (paths !== null) {
      void this.handleDroppedPaths(paths)
    }
  }

  private handleDroppedPaths(paths: ReadonlyArray<string>) {
    return handleDroppedPaths(this, paths)
  }

  private removeRepository = (
    repository: Repository | CloningRepository | null
  ) => removeRepository(this, repository)

  private onConfirmRepoRemoval = async (
    repository: Repository,
    deleteRepoFromDisk: boolean
  ) => {
    await this.props.dispatcher.removeRepository(repository, deleteRepoFromDisk)
  }

  private getRepository(): Repository | CloningRepository | null {
    return getRepository(this)
  }

  private openCurrentRepositoryInShell = () =>
    openCurrentRepositoryInShell(this)

  /**
   * Gets a label string for the currently selected external editor, or
   * `undefined` if the user has selected a custom editor.
   */
  private get externalEditorLabel() {
    return getExternalEditorLabel(this)
  }

  private onMenuBarLostFocus = () => {
    // Note: This event is emitted in an animation frame separate from
    // that of the AppStore. See onLostFocusWithin inside of the AppMenuBar
    // for more details. This means that it's possible that the current
    // app state in this component's state might be out of date so take
    // caution when considering app state in this method.
    this.props.dispatcher.closeFoldout(FoldoutType.AppMenu)
    this.props.dispatcher.setAppMenuState(menu => menu.withReset())
  }

  private onPopupDismissed = (popupId: number) => {
    // If the commit progress dialog is open and remains open until after the
    // commit is done the button that triggered the dialog will be gone so focus
    // will return to the document. Instead we'll manually move focus to the
    // commit button under those circumstances to ensure that keyboard users
    // are dropped off in a logical place after the dialog is dismissed.
    //
    // https://github.com/github/accessibility-audits/issues/15830
    if (this.state.currentPopup?.id === popupId) {
      if (
        this.state.currentPopup.type === PopupType.CommitProgress &&
        this.state.selectedState?.type === SelectionType.Repository
      ) {
        const repo = this.state.selectedState.repository
        const repoState = this.props.repositoryStateManager.get(repo)

        if (!repoState.isCommitting) {
          const dialog = document.getElementById('commit-progress-dialog')
          if (dialog && dialog instanceof HTMLDialogElement) {
            dialog.addEventListener(
              'close',
              () => {
                const btn = document.querySelector(
                  '#repository-sidebar button.commit-button'
                )

                if (btn && btn instanceof HTMLButtonElement) {
                  btn.focus()
                }
              },
              { once: true }
            )
          }
        }
      }
    }

    return this.props.dispatcher.closePopupById(popupId)
  }

  private onContinueWithUntrustedCertificate = (
    certificate: HostCertificate
  ) => {
    showCertificateTrustDialog(
      certificate,
      'Could not securely connect to the server, because its certificate is not trusted. Attackers might be trying to steal your information.\n\nTo connect unsafely, which may put your data at risk, you can “Always trust” the certificate and try again.'
    )
  }

  private onUpdateAvailableDismissed = () =>
    this.props.dispatcher.setUpdateBannerVisibility(false)

  private allPopupContent(): React.JSX.Element | null {
    const { allPopups } = this.state

    if (allPopups.length === 0) {
      return null
    }

    return (
      <>
        {allPopups.map((popup, index) => {
          const isTopMost = this.state.currentPopup?.id === popup.id
          return (
            <DialogStackContext.Provider
              key={popup.id}
              value={{
                isTopMost,
                registerDialogElement:
                  index === 0 ? this.onPopupTransitionDialogRef : undefined,
              }}
            >
              {this.popupContent(popup, isTopMost)}
            </DialogStackContext.Provider>
          )
        })}
      </>
    )
  }

  private getCopilotModelsForAccount(account: Account) {
    return (
      this.state.copilotModelsByAccount.get(
        getCopilotAccountCacheKey(account)
      ) ?? null
    )
  }

  private getCopilotQuotaSnapshotsForAccount(account: Account) {
    return (
      this.state.copilotQuotaSnapshotsByAccount.get(
        getCopilotAccountCacheKey(account)
      ) ?? null
    )
  }

  private getSelectedCopilotModelsForAccount(account: Account) {
    return (
      this.state.selectedCopilotModelsByAccount.get(
        getCopilotAccountCacheKey(account)
      ) ?? {}
    )
  }

  private onSelectedCopilotModelChanged = (
    account: Account,
    feature: CopilotFeature,
    model: string | null
  ) => {
    this.props.dispatcher.setSelectedCopilotModel(account, feature, model)
  }

  private onAlwaysUseCopilotForConflictResolutionChanged = (
    checked: boolean
  ) => {
    this.props.dispatcher.setAlwaysUseCopilotForConflictResolution(checked)
  }

  private onAddCopilotBYOKProvider = () => {
    this.props.dispatcher.showPopup({
      type: PopupType.EditCopilotBYOKProvider,
      provider: null,
    })
  }

  private onEditCopilotBYOKProvider = (provider: IBYOKProvider) => {
    this.props.dispatcher.showPopup({
      type: PopupType.EditCopilotBYOKProvider,
      provider,
    })
  }

  private onDeleteCopilotBYOKProvider = (provider: IBYOKProvider) => {
    this.props.dispatcher.showPopup({
      type: PopupType.ConfirmDeleteCopilotBYOKProvider,
      provider,
    })
  }

  private onConfigureCopilotCustomProviders = () => {
    this.props.dispatcher.showPopup({
      type: PopupType.CopilotCustomProviders,
    })
  }

  /** Creates the typed dependency surface used by the extracted popup renderer. */
  public createPopupHost() {
    return {
      props: this.props,
      state: this.state,
      editGlobalGitConfig: this.editGlobalGitConfig,
      getOnPopupDismissedFn: this.getOnPopupDismissedFn,
      initializeLFS: this.initializeLFS,
      onAddCopilotBYOKProvider: this.onAddCopilotBYOKProvider,
      onAlwaysUseCopilotForConflictResolutionChanged:
        this.onAlwaysUseCopilotForConflictResolutionChanged,
      onBranchCreatedFromCommit: this.onBranchCreatedFromCommit,
      onBranchDeleted: this.onBranchDeleted,
      onCheckForNonStaggeredUpdates: this.onCheckForNonStaggeredUpdates,
      onCloneRepositoriesTabSelected: this.onCloneRepositoriesTabSelected,
      onConfigureCopilotCustomProviders: this.onConfigureCopilotCustomProviders,
      onConfirmDeleteCopilotBYOKProvider:
        this.onConfirmDeleteCopilotBYOKProvider,
      onConfirmDiscardChangesChanged: this.onConfirmDiscardChangesChanged,
      onConfirmDiscardChangesPermanentlyChanged:
        this.onConfirmDiscardChangesPermanentlyChanged,
      onConfirmRepoRemoval: this.onConfirmRepoRemoval,
      onConfirmWorktreeRemovalChanged: this.onConfirmWorktreeRemovalChanged,
      onContinueWithUntrustedCertificate:
        this.onContinueWithUntrustedCertificate,
      onCreateTutorialRepository: this.onCreateTutorialRepository,
      onDeleteCopilotBYOKProvider: this.onDeleteCopilotBYOKProvider,
      onDeleteWorkTree: this.onDeleteWorkTree,
      onDismissBypassPushProtection: this.onDismissBypassPushProtection,
      onEditCopilotBYOKProvider: this.onEditCopilotBYOKProvider,
      onExitTutorialToHomeScreen: this.onExitTutorialToHomeScreen,
      onIgnoreExistingUpstreamRemote: this.onIgnoreExistingUpstreamRemote,
      onOpenInExternalEditor: this.onOpenInExternalEditor,
      onOpenShellIgnoreWarning: this.onOpenShellIgnoreWarning,
      onQuitAndInstall: this.onQuitAndInstall,
      onRefreshRepositories: this.onRefreshRepositories,
      onRetryAction: this.onRetryAction,
      onSaveCopilotBYOKProvider: this.onSaveCopilotBYOKProvider,
      onSecretDelegatedBypassLinkClick: this.onSecretDelegatedBypassLinkClick,
      onSecretRemediationInstructionsLinkClick:
        this.onSecretRemediationInstructionsLinkClick,
      onSelectedCopilotModelChanged: this.onSelectedCopilotModelChanged,
      onShowIntegrationsPreferences: this.onShowIntegrationsPreferences,
      onSwitchToWorktree: this.onSwitchToWorktree,
      onUpdateCommitOptions: this.onUpdateCommitOptions,
      onUpdateExistingUpstreamRemote: this.onUpdateExistingUpstreamRemote,
      openBypassPushProtection: this.openBypassPushProtection,
      openCreatePullRequestInBrowser: this.openCreatePullRequestInBrowser,
      openCurrentRepositoryInShell: this.openCurrentRepositoryInShell,
      openFileInExternalEditor: this.openFileInExternalEditor,
      openRepositoryInSelectedEditor: this.openRepositoryInSelectedEditor,
      setConfirmCommitFilteredChanges: this.setConfirmCommitFilteredChanges,
      showAcknowledgements: this.showAcknowledgements,
      showPopup: this.showPopup,
      showTermsAndConditions: this.showTermsAndConditions,
      updateExistingLFSFilters: this.updateExistingLFSFilters,
      getCopilotModelsForAccount: this.getCopilotModelsForAccount.bind(this),
      getCopilotQuotaSnapshotsForAccount:
        this.getCopilotQuotaSnapshotsForAccount.bind(this),
      getPullRequestState: this.getPullRequestState.bind(this),
      getRepository: this.getRepository.bind(this),
      getSelectedCopilotModelsForAccount:
        this.getSelectedCopilotModelsForAccount.bind(this),
      getWarnForcePushDialogOnBegin:
        this.getWarnForcePushDialogOnBegin.bind(this),
    }
  }

  /** Creates the typed dependency surface used by the extracted render helpers. */
  public createRenderHost() {
    return {
      props: this.props,
      state: this.state,
      repositoryViewRef: this.repositoryViewRef,
      isShowingModal: this.isShowingModal,
      externalEditorLabel: this.externalEditorLabel,
      changeRepositoryAccount: this.changeRepositoryAccount,
      onBannerDismissed: this.onBannerDismissed,
      onBranchDropdownStateChanged: this.onBranchDropdownStateChanged,
      onExitTutorial: this.onExitTutorial,
      onMenuBarLostFocus: this.onMenuBarLostFocus,
      onOpenInExternalEditor: this.onOpenInExternalEditor,
      onPushPullDropdownStateChanged: this.onPushPullDropdownStateChanged,
      onRefreshRepositories: this.onRefreshRepositories,
      onRepositoryDropdownStateChanged: this.onRepositoryDropdownStateChanged,
      onRepositoryFilterTextChanged: this.onRepositoryFilterTextChanged,
      onRepositoryToolbarButtonContextMenu:
        this.onRepositoryToolbarButtonContextMenu,
      onResumeTutorialRepository: this.onResumeTutorialRepository,
      onSelectionChanged: this.onSelectionChanged,
      onUpdateAvailableDismissed: this.onUpdateAvailableDismissed,
      onUpdateCommitOptions: this.onUpdateCommitOptions,
      onViewCommitOnGitHub: this.onViewCommitOnGitHub,
      onWorktreeDropdownStateChanged: this.onWorktreeDropdownStateChanged,
      openInExternalEditor: this.openInExternalEditor,
      openInShell: this.openInShell,
      removeRepository: this.removeRepository,
      renderRepositoryList: this.renderRepositoryList,
      showAddLocalRepo: this.showAddLocalRepo,
      showCloneRepo: this.showCloneRepo,
      showCreateRepository: this.showCreateRepository,
      showCreateTutorialRepositoryPopup: this.showCreateTutorialRepositoryPopup,
      showRepository: this.showRepository,
      showRepositorySettingsFor: this.showRepositorySettingsFor,
      showWorktrees: () => showWorktrees(this),
      startCherryPickWithoutBranch: this.startCherryPickWithoutBranch,
      viewOnGitHub: this.viewOnGitHub,
      inNoRepositoriesViewState: this.inNoRepositoriesViewState.bind(this),
      isTutorialPaused: this.isTutorialPaused.bind(this),
    }
  }

  private popupContent(
    popup: Popup,
    isTopMost: boolean
  ): React.JSX.Element | null {
    return renderAppPopupContent(this.createPopupHost(), popup, isTopMost)
  }

  private onSwitchToWorktree = (
    repository: Repository,
    worktree: WorktreeEntry
  ) => {
    return this.props.dispatcher.switchWorktree(repository, worktree)
  }

  private onDeleteWorkTree = (
    repository: Repository,
    worktreePath: string,
    options?: IDeleteWorktreeOptions
  ) => {
    return this.props.dispatcher.deleteWorktree(
      repository,
      worktreePath,
      options
    )
  }

  private onConfirmWorktreeRemovalChanged = (value: boolean) => {
    this.props.dispatcher.setConfirmWorktreeRemovalSetting(value)
  }

  private onUpdateCommitOptions = (
    repository: Repository,
    options: Partial<CommitOptions>
  ) => {
    this.props.dispatcher.updateCommitOptions(repository, options)
  }

  private onSecretDelegatedBypassLinkClick = () => {
    this.props.dispatcher.incrementMetric(
      'secretsDetectedOnPushDelegatedBypassLinkClickedCount'
    )
  }

  private onSecretRemediationInstructionsLinkClick = () => {
    this.props.dispatcher.incrementMetric(
      'secretRemediationInstructionsLinkClickedCount'
    )
  }

  private onDismissBypassPushProtection = (
    popupId: number,
    popupDismiss: () => void
  ) => {
    return () => {
      popupDismiss()
      this.onPopupDismissed(popupId)
    }
  }

  private setConfirmCommitFilteredChanges = (value: boolean) => {
    this.props.dispatcher.setConfirmCommitFilteredChanges(value)
  }

  private getPullRequestState() {
    const { selectedState } = this.state
    if (
      selectedState == null ||
      selectedState.type !== SelectionType.Repository
    ) {
      return null
    }

    return selectedState.state.pullRequestState
  }

  private openBypassPushProtection = (secret: ISecretScanResult) =>
    openBypassPushProtection(this, secret)

  private getWarnForcePushDialogOnBegin(
    onBegin: () => void,
    onPopupDismissedFn: () => void
  ) {
    return () => {
      onBegin()
      onPopupDismissedFn()
    }
  }

  private onExitTutorialToHomeScreen = () => {
    const tutorialRepository = getSelectedTutorialRepository(this)
    if (!tutorialRepository) {
      return false
    }

    this.props.dispatcher.pauseTutorial(tutorialRepository)
    return true
  }

  private onCreateTutorialRepository = (account: Account) => {
    this.props.dispatcher.createTutorialRepository(account)
  }

  private onUpdateExistingUpstreamRemote = (repository: Repository) => {
    this.props.dispatcher.updateExistingUpstreamRemote(repository)
  }

  private onIgnoreExistingUpstreamRemote = (repository: Repository) => {
    this.props.dispatcher.ignoreExistingUpstreamRemote(repository)
  }

  private updateExistingLFSFilters = () => {
    this.props.dispatcher.installGlobalLFSFilters(true)
  }

  private editGlobalGitConfig = () =>
    this.props.dispatcher.editGlobalGitConfig()

  private initializeLFS = (repositories: ReadonlyArray<Repository>) => {
    this.props.dispatcher.installLFSHooks(repositories)
  }

  private onCloneRepositoriesTabSelected = (tab: CloneRepositoryTab) => {
    this.props.dispatcher.changeCloneRepositoriesTab(tab)
  }

  private onRefreshRepositories = (account: Account) => {
    this.props.dispatcher.refreshApiRepositories(account)
  }

  private onShowIntegrationsPreferences = () => {
    this.props.dispatcher.showPopup({
      type: PopupType.Preferences,
      initialSelectedTab: PreferencesTab.Integrations,
    })
  }

  private onBranchCreatedFromCommit = () => {
    const repositoryView = this.repositoryViewRef.current
    if (repositoryView !== null) {
      repositoryView.scrollCompareListToTop()
    }
  }

  private onOpenShellIgnoreWarning = (
    path: string,
    repository?: Repository
  ) => {
    this.props.dispatcher.openShell(path, true, repository)
  }

  private onCheckForNonStaggeredUpdates = () => checkForUpdates(false, true)

  private onSaveCopilotBYOKProvider = (
    provider: IBYOKProvider,
    secret: string | null | undefined
  ) => {
    if (this.state.byokProviders.some(p => p.id === provider.id)) {
      this.props.dispatcher.updateCopilotBYOKProvider(provider, secret)
    } else {
      this.props.dispatcher.addCopilotBYOKProvider(provider, secret ?? null)
    }
  }

  private onConfirmDeleteCopilotBYOKProvider = (provider: IBYOKProvider) => {
    this.props.dispatcher.deleteCopilotBYOKProvider(provider.id)
  }

  private showAcknowledgements = () => {
    this.props.dispatcher.showPopup({ type: PopupType.Acknowledgements })
  }

  private showTermsAndConditions = () => {
    this.props.dispatcher.showPopup({ type: PopupType.TermsAndConditions })
  }

  private onQuitAndInstall = () => updateStore.quitAndInstallUpdate()

  private onPopupTransitionDialogRef = (dialog: HTMLDialogElement | null) => {
    this.popupTransitionNodeRef.current = dialog
  }

  private renderPopups() {
    const popupContent = this.allPopupContent()

    return (
      <TransitionGroup>
        {popupContent && (
          <CSSTransition
            classNames="modal"
            timeout={dialogTransitionTimeout}
            nodeRef={this.popupTransitionNodeRef}
          >
            {popupContent}
          </CSSTransition>
        )}
      </TransitionGroup>
    )
  }

  private renderDragElement(host: AppRenderHost) {
    return <div id="dragElement">{renderCurrentDragElement(host)}</div>
  }

  private renderZoomInfo() {
    return <ZoomInfo windowZoomFactor={this.state.windowZoomFactor} />
  }

  private renderFullScreenInfo() {
    return <FullScreenInfo windowState={this.state.windowState} />
  }

  private onConfirmDiscardChangesChanged = (value: boolean) => {
    this.props.dispatcher.setConfirmDiscardChangesSetting(value)
  }

  private onConfirmDiscardChangesPermanentlyChanged = (value: boolean) => {
    this.props.dispatcher.setConfirmDiscardChangesPermanentlySetting(value)
  }

  private onRetryAction = (retryAction: RetryAction) => {
    this.props.dispatcher.performRetry(retryAction)
  }

  private showPopup = (popup: Popup) => {
    this.props.dispatcher.showPopup(popup)
  }

  private getDesktopAppContentsClassNames = (): string => {
    const { currentDragElement } = this.state
    const isCommitBeingDragged =
      currentDragElement !== null && currentDragElement.type === DragType.Commit
    return classNames({
      'commit-being-dragged': isCommitBeingDragged,
    })
  }

  private renderApp(host: AppRenderHost) {
    return (
      <div
        id="desktop-app-contents"
        className={this.getDesktopAppContentsClassNames()}
      >
        {renderToolbar(host)}
        {renderAppBanner(host)}
        {renderRepository(host)}
        {this.renderPopups()}
        {this.renderDragElement(host)}
      </div>
    )
  }

  private renderRepositoryList = (): React.JSX.Element =>
    renderRepositoryList(this.createRenderHost())

  private changeRepositoryAccount = (repository: Repository, login: string) =>
    changeRepositoryAccount(this, repository, login)

  /**
   * Show the settings for a repository that may not be selected, without
   * changing the selection.
   */
  private showRepositorySettingsFor = (repository: Repository) =>
    showRepositorySettingsFor(this, repository)

  private viewOnGitHub = (repository: Repository | CloningRepository | null) =>
    viewOnGitHub(this, repository)

  private openInShell = (repository: Repository | CloningRepository) =>
    openInShell(this, repository)

  private openFileInExternalEditor = (path: string) => {
    const repository = this.state.selectedState?.repository
    if (!(repository instanceof Repository)) {
      return
    }

    this.props.dispatcher.openRepositoryFileInExternalEditor(repository, path)
  }

  private openInExternalEditor = (repository: Repository | CloningRepository) =>
    openInExternalEditor(this, repository)

  private openRepositoryInSelectedEditor = async (
    selectedEditor: string | null,
    customEditor: ICustomIntegration | null
  ) => {
    const repository = this.getRepository()
    if (!(repository instanceof Repository)) {
      return
    }

    await this.props.dispatcher.openInSelectedExternalEditor(
      repository.path,
      selectedEditor,
      customEditor
    )
  }

  private onOpenInExternalEditor = (path: string) => {
    const repository = this.state.selectedState?.repository
    if (!(repository instanceof Repository)) {
      return
    }

    this.props.dispatcher.openRepositoryFileInExternalEditor(repository, path)
  }

  private showRepository = (repository: Repository | CloningRepository) =>
    showRepository(this, repository)

  private onRepositoryDropdownStateChanged = (newState: DropdownState) => {
    if (newState === 'open') {
      this.props.dispatcher.showFoldout({ type: FoldoutType.Repository })
    } else {
      this.props.dispatcher.closeFoldout(FoldoutType.Repository)
    }
  }

  private onExitTutorial = () => {
    if (
      this.state.repositories.length === 1 &&
      isValidTutorialStep(this.state.currentOnboardingTutorialStep)
    ) {
      // If the only repository present is the tutorial repo,
      // prompt for confirmation and exit to the BlankSlateView
      this.props.dispatcher.showPopup({
        type: PopupType.ConfirmExitTutorial,
      })
    } else {
      // Otherwise pop open repositories panel
      this.onRepositoryDropdownStateChanged('open')
    }
  }

  private onRepositoryToolbarButtonContextMenu = () =>
    showRepositoryToolbarContextMenu(this.createRenderHost())

  private openCreatePullRequestInBrowser = (
    repository: Repository,
    branch: Branch
  ) => {
    this.props.dispatcher.openCreatePullRequestInBrowser(repository, branch)
  }

  private onPushPullDropdownStateChanged = (newState: DropdownState) => {
    if (newState === 'open') {
      this.props.dispatcher.showFoldout({ type: FoldoutType.PushPull })
    } else {
      this.props.dispatcher.closeFoldout(FoldoutType.PushPull)
    }
  }

  private onBranchDropdownStateChanged = (newState: DropdownState) => {
    if (newState === 'open') {
      this.props.dispatcher.showFoldout({ type: FoldoutType.Branch })
    } else {
      this.props.dispatcher.closeFoldout(FoldoutType.Branch)
    }
  }

  private onWorktreeDropdownStateChanged = (newState: DropdownState) => {
    if (newState === 'open') {
      this.props.dispatcher.showFoldout({ type: FoldoutType.Worktree })
    } else {
      this.props.dispatcher.closeFoldout(FoldoutType.Worktree)
    }
  }

  private onBannerDismissed = () => {
    this.props.dispatcher.clearBanner()
  }

  private renderWelcomeFlow() {
    return (
      <Welcome
        dispatcher={this.props.dispatcher}
        accounts={this.state.accounts}
        signInState={this.state.signInState}
      />
    )
  }

  public render() {
    if (this.loading) {
      return null
    }

    const host = this.createRenderHost()

    const className = classNames(
      this.state.appIsFocused ? 'focused' : 'blurred',
      {
        'underline-links': this.state.underlineLinks,
      }
    )

    const currentTheme = this.state.showWelcomeFlow
      ? ApplicationTheme.Light
      : this.state.currentTheme

    const currentTabSize = this.state.selectedTabSize

    return (
      <div
        id="desktop-app-chrome"
        className={className}
        style={{ tabSize: currentTabSize }}
      >
        <AppTheme theme={currentTheme} />
        {renderTitlebar(host)}
        {this.state.showWelcomeFlow
          ? this.renderWelcomeFlow()
          : this.renderApp(host)}
        {this.renderZoomInfo()}
        {this.renderFullScreenInfo()}
      </div>
    )
  }

  private onRepositoryFilterTextChanged = (text: string) => {
    this.props.dispatcher.setRepositoryFilterText(text)
  }

  private onSelectionChanged = (repository: Repository | CloningRepository) => {
    this.props.dispatcher.selectRepository(repository)
    this.props.dispatcher.closeFoldout(FoldoutType.Repository)
  }

  private onViewCommitOnGitHub = (SHA: string, filePath?: string) =>
    onViewCommitOnGitHub(this, SHA, filePath)

  private onBranchDeleted = (repository: Repository) => {
    // In the event a user is in the middle of a compare
    // we need to exit out of the compare state after the
    // branch has been deleted. Calling executeCompare allows
    // us to do just that.
    this.props.dispatcher.executeCompare(repository, {
      kind: HistoryTabMode.History,
    })
  }

  private inNoRepositoriesViewState() {
    return this.state.repositories.length === 0 || this.isTutorialPaused()
  }

  private isTutorialPaused() {
    return this.state.currentOnboardingTutorialStep === TutorialStep.Paused
  }

  /**
   * When starting cherry pick from context menu, we need to initialize the
   * cherry pick state flow step with the ChooseTargetBranch as opposed
   * to drag and drop which will start at the ShowProgress step.
   *
   * Step initialization must be done before and outside of the
   * `currentPopupContent` method because it is a rendering method that is
   * re-run on every update. It will just keep showing the step initialized
   * there otherwise - not allowing for other flow steps.
   */
  private startCherryPickWithoutBranch = (
    repository: Repository,
    commits: ReadonlyArray<CommitOneLine>
  ) => startCherryPickWithoutBranch(this, repository, commits)

  private onDragEnd = (dropTargetSelector: DropTargetSelector | undefined) => {
    this.props.dispatcher.closeFoldout(FoldoutType.Branch)
    if (dropTargetSelector === undefined) {
      this.props.dispatcher.incrementMetric('dragStartedAndCanceledCount')
    }
  }
}
