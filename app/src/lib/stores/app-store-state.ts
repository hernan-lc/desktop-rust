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
import { CopilotQuotaProjection } from './copilot-quota-projection'
import { CopilotModelsProjection } from './copilot-models-projection'
import { CopilotSelectionsState } from './copilot-selections-state'
import { CopilotByokState } from './copilot-byok-state'
import { ResizableWidthsState } from './resizable-widths-state'
import { UiChromeState } from './ui-chrome-state'
import { TutorialState } from './tutorial-state'
import { createPersistedBooleanSetting } from './persisted-boolean-setting'
import { backend } from '../../backend/client'
import { RepositorySelectionQueue } from '../../backend/repository-selection'
import { Account, IAccountIdentity } from '../../models/account'
import { BranchesTab } from '../../models/branches-tab'
import { CloneRepositoryTab } from '../../models/clone-repository-tab'
import { CloningRepository } from '../../models/cloning-repository'
import { ImageDiffType } from '../../models/diff'
import { PullRequestSuggestedNextAction } from '../../models/pull-request'
import { ILocalRepositoryState, Repository } from '../../models/repository'
import {
  ApplicableTheme,
  ApplicationTheme,
} from '../../ui/lib/application-theme'
import { IAPIRepoRuleset } from '../api'
import { IAppState } from '../app-state'
import { Default as DefaultShell, Shell } from '../shells'
import { StatsStore } from '../stats'
import { WindowState } from '../window-state'
import { TypedBaseStore } from './base-store'
import { BackgroundFetcher } from './helpers/background-fetcher'
import { RepositoryStateCache } from './repository-state-cache'
import { Emoji } from '../emoji'
import { GitStoreCache } from './git-store-cache'
import { ApiRepositoriesStore } from './api-repositories-store'
import { BranchPruner } from './helpers/branch-pruner'
import { defaultUncommittedChangesStrategy } from '../../models/uncommitted-changes-strategy'
import { RepositoryIndicatorUpdater } from './helpers/repository-indicator-updater'
import { ShowSideBySideDiffDefault } from '../../ui/lib/diff-mode'
import { NotificationsStore } from './notifications-store'
import { PopupManager } from '../popup-manager'
import { useExternalCredentialHelperDefault } from '../use-external-credential-helper'
import { ICustomIntegration } from '../custom-integration'
import {
  askToMoveToApplicationsFolderDefault,
  confirmRepoRemovalDefault,
  showCommitLengthWarningDefault,
  confirmDiscardChangesDefault,
  confirmDiscardChangesPermanentlyDefault,
  confirmDiscardStashDefault,
  confirmCheckoutCommitDefault,
  askForConfirmationOnForcePushDefault,
  confirmUndoCommitDefault,
  confirmCommitFilteredChangesDefault,
  confirmCommitMessageOverrideDefault,
  confirmWorktreeRemovalDefault,
  imageDiffTypeDefault,
  hideWhitespaceInChangesDiffDefault,
  hideWhitespaceInHistoryDiffDefault,
  hideWhitespaceInPullRequestDiffDefault,
  commitSpellcheckEnabledDefault,
  tabSizeDefault,
  underlineLinksDefault,
  showDiffCheckMarksDefault,
} from './app-store-constants'

/** Shared state and constructor dependencies inherited by all AppStore layers. */
export class AppStoreState extends TypedBaseStore<IAppState> {
  protected repositorySelectionRevision = 0

  protected requestedRepositorySelection:
    | Repository
    | CloningRepository
    | null
    | undefined

  protected readonly browserRepositorySelection = new RepositorySelectionQueue(
    path => backend().selectBrowserRepositoryAtPath(path)
  )

  protected gitStoreCache!: GitStoreCache

  protected assistedCommits!: AssistedCommitCoordinator
  protected copilotQuotaProjection!: CopilotQuotaProjection
  protected copilotModelsProjection!: CopilotModelsProjection
  protected copilotSelections!: CopilotSelectionsState
  protected copilotByok!: CopilotByokState

  protected accounts: ReadonlyArray<Account> = new Array<Account>()

  protected repositories: ReadonlyArray<Repository> = new Array<Repository>()

  protected recentRepositories: ReadonlyArray<number> = new Array<number>()

  protected selectedRepository: Repository | CloningRepository | null = null

  /** The background fetcher for the currently selected repository. */

  protected currentBackgroundFetcher: BackgroundFetcher | null = null

  protected currentBranchPruner: BranchPruner | null = null

  protected repositoryIndicatorUpdater!: RepositoryIndicatorUpdater

  protected emitQueued = false

  protected readonly localRepositoryStateLookup = new Map<
    number,
    ILocalRepositoryState
  >()

  /** Map from shortcut (e.g., :+1:) to on disk URL. */

  protected emoji = new Map<string, Emoji>()

  /**
   * Used to highlight access keys throughout the app when the
   * Alt key is pressed. Only applicable on non-macOS platforms.
   */

  /**
   * A value indicating whether or not the current application
   * window has focus.
   */
  protected appIsFocused: boolean = false

  protected resizableWidths!: ResizableWidthsState

  protected readonly persistBooleanSetting = createPersistedBooleanSetting(() =>
    (this as unknown as { emitUpdate(): void }).emitUpdate()
  )

  protected windowState: WindowState | null = null

  protected windowZoomFactor: number = 1

  protected askToMoveToApplicationsFolderSetting: boolean =
    askToMoveToApplicationsFolderDefault

  protected useExternalCredentialHelper: boolean =
    useExternalCredentialHelperDefault

  protected askForConfirmationOnRepositoryRemoval: boolean =
    confirmRepoRemovalDefault

  protected confirmDiscardChanges: boolean = confirmDiscardChangesDefault

  protected confirmDiscardChangesPermanently: boolean =
    confirmDiscardChangesPermanentlyDefault

  protected confirmDiscardStash: boolean = confirmDiscardStashDefault

  protected confirmCheckoutCommit: boolean = confirmCheckoutCommitDefault

  protected askForConfirmationOnForcePush = askForConfirmationOnForcePushDefault

  protected confirmUndoCommit: boolean = confirmUndoCommitDefault

  protected confirmCommitFilteredChanges: boolean =
    confirmCommitFilteredChangesDefault

  protected confirmCommitMessageOverride: boolean =
    confirmCommitMessageOverrideDefault

  protected confirmWorktreeRemoval: boolean = confirmWorktreeRemovalDefault

  protected imageDiffType: ImageDiffType = imageDiffTypeDefault

  protected hideWhitespaceInChangesDiff: boolean =
    hideWhitespaceInChangesDiffDefault

  protected hideWhitespaceInHistoryDiff: boolean =
    hideWhitespaceInHistoryDiffDefault

  protected hideWhitespaceInPullRequestDiff: boolean =
    hideWhitespaceInPullRequestDiffDefault
  /** Whether or not the spellchecker is enabled for commit summary and description */

  protected commitSpellcheckEnabled: boolean = commitSpellcheckEnabledDefault

  protected showSideBySideDiff: boolean = ShowSideBySideDiffDefault

  protected uncommittedChangesStrategy = defaultUncommittedChangesStrategy

  protected selectedExternalEditor: string | null = null

  protected resolvedExternalEditor: string | null = null

  /** The user's preferred shell. */

  protected selectedShell: Shell = DefaultShell

  /** The current repository filter text */

  protected repositoryFilterText: string = ''

  protected currentMergeTreePromise: Promise<void> | null = null

  /** The function to resolve the current Open in Desktop flow. */

  protected resolveOpenInDesktop:
    | ((repository: Repository | null) => void)
    | null = null

  protected selectedCloneRepositoryTab = CloneRepositoryTab.GitHub

  protected selectedCloneAccount: IAccountIdentity | null = null

  protected selectedBranchesTab = BranchesTab.Branches

  protected selectedTheme = ApplicationTheme.System

  protected currentTheme: ApplicableTheme = ApplicationTheme.Light

  protected selectedTabSize = tabSizeDefault

  protected useWindowsOpenSSH: boolean = false

  protected showCommitLengthWarning: boolean = showCommitLengthWarningDefault

  protected hasUserViewedStash = false

  protected repositoryIndicatorsEnabled!: boolean

  protected useCustomEditor: boolean = false

  protected customEditor: ICustomIntegration | null = null

  protected copilotAppPath: string | null = null

  protected useCustomShell: boolean = false

  protected customShell: ICustomIntegration | null = null

  protected showCIStatusPopover: boolean = false

  /** A service for managing the stack of open popups */

  protected popupManager = new PopupManager()

  protected readonly uiChrome = new UiChromeState(
    () => (this as unknown as { emitUpdate(): void }).emitUpdate(),
    () =>
      (
        this as unknown as { updateResizableConstraints(): void }
      ).updateResizableConstraints(),
    () => this.repositoryIndicatorUpdater.start(),
    () => this.repositoryIndicatorsEnabled,
    () => this.statsStore.recordWelcomeWizardTerminated()
  )

  protected tutorialState!: TutorialState

  protected pullRequestSuggestedNextAction:
    | PullRequestSuggestedNextAction
    | undefined = undefined

  protected showDiffCheckMarks: boolean = showDiffCheckMarksDefault

  protected alwaysShowWorktreeList: boolean = false

  protected preferAbsoluteDates: boolean = false

  protected cachedRepoRulesets = new Map<number, IAPIRepoRuleset>()

  /**
   * The current account and GitHub repository of each working directory,
   * keyed by `getRepositoryStateKey`. See `adoptRepository`.
   */
  protected readonly repositoryAssociations = new Map<string, string>()

  /**
   * Working directories being renamed, keyed by `getRepositoryStateKey`.
   * Operations don't start on them, since their state is about to move.
   */
  protected readonly movingWorktrees = new Set<string>()

  protected repositoryAccountPromptQueue: Promise<void> = Promise.resolve()

  /**
   * Callbacks for popups whose result someone is awaiting, keyed by popup id.
   * Each runs once its popup leaves the stack, so a popup closed without
   * completing (or evicted from the stack) doesn't leave its caller waiting.
   */
  protected readonly popupRemovedCallbacks = new Map<number, () => void>()

  protected readonly repositoryAccountPrompts = new Map<
    number,
    Promise<Account | undefined>
  >()

  protected underlineLinks: boolean = underlineLinksDefault

  protected commitMessageGenerationDisclaimerLastSeen: number | null = null

  protected commitMessageGenerationButtonClicked: boolean = false

  protected copilotConflictResolutionDisclaimerLastSeen: number | null = null

  protected copilotConflictResolutionClickCount: number = 0

  protected alwaysUseCopilotForConflictResolution: boolean = false

  protected showChangesFilter: boolean = false

  public constructor(
    protected readonly gitHubUserStore: GitHubUserStore,
    protected readonly cloningRepositoriesStore: CloningRepositoriesStore,
    protected readonly issuesStore: IssuesStore,
    protected readonly statsStore: StatsStore,
    protected readonly signInStore: SignInStore,
    protected readonly accountsStore: AccountsStore,
    protected readonly repositoriesStore: RepositoriesStore,
    protected readonly pullRequestCoordinator: PullRequestCoordinator,
    protected readonly repositoryStateCache: RepositoryStateCache,
    protected readonly apiRepositoriesStore: ApiRepositoriesStore,
    protected readonly notificationsStore: NotificationsStore,
    protected readonly copilotStore: CopilotStore
  ) {
    super()
  }
}
