import { ImageDiffType } from '../../models/diff'

export const LastSelectedRepositoryIDKey = 'last-selected-repository-id'

/**
 * Upper bound on how many pull requests we'll resolve (across both sides)
 * when gathering Copilot conflict-resolution context. Caps best-effort API
 * lookups so a noisy set of `#NNNN` references can't stall resolution.
 */
export const MaxPullRequestLookups = 10

export const RecentRepositoriesKey = 'recently-selected-repositories'
/**
 *  maximum number of repositories shown in the "Recent" repositories group
 *  in the repository switcher dropdown
 */
export const RecentRepositoriesLength = 3

export const askToMoveToApplicationsFolderDefault: boolean = true
export const confirmRepoRemovalDefault: boolean = true
export const showCommitLengthWarningDefault: boolean = false
export const confirmDiscardChangesDefault: boolean = true
export const confirmDiscardChangesPermanentlyDefault: boolean = true
export const confirmDiscardStashDefault: boolean = true
export const confirmCheckoutCommitDefault: boolean = true
export const askForConfirmationOnForcePushDefault = true
export const confirmUndoCommitDefault: boolean = true
export const confirmCommitFilteredChangesDefault: boolean = true
export const confirmCommitMessageOverrideDefault: boolean = true
export const confirmWorktreeRemovalDefault: boolean = true
export const askToMoveToApplicationsFolderKey: string =
  'askToMoveToApplicationsFolder'
export const confirmRepoRemovalKey: string = 'confirmRepoRemoval'
export const showCommitLengthWarningKey: string = 'showCommitLengthWarning'
export const confirmDiscardChangesKey: string = 'confirmDiscardChanges'
export const confirmDiscardStashKey: string = 'confirmDiscardStash'
export const confirmCheckoutCommitKey: string = 'confirmCheckoutCommit'
export const confirmDiscardChangesPermanentlyKey: string =
  'confirmDiscardChangesPermanentlyKey'
export const confirmForcePushKey: string = 'confirmForcePush'
export const confirmUndoCommitKey: string = 'confirmUndoCommit'
export const confirmCommitFilteredChangesKey: string =
  'confirmCommitFilteredChangesKey'
export const confirmCommitMessageOverrideKey: string =
  'confirmCommitMessageOverride'
export const confirmWorktreeRemovalKey: string = 'confirmWorktreeRemoval'

export const uncommittedChangesStrategyKey = 'uncommittedChangesStrategyKind'

export const externalEditorKey: string = 'externalEditor'

export const imageDiffTypeDefault = ImageDiffType.TwoUp
export const imageDiffTypeKey = 'image-diff-type'

export const hideWhitespaceInChangesDiffDefault = false
export const hideWhitespaceInChangesDiffKey = 'hide-whitespace-in-changes-diff'
export const hideWhitespaceInHistoryDiffDefault = false
export const hideWhitespaceInHistoryDiffKey = 'hide-whitespace-in-diff'
export const hideWhitespaceInPullRequestDiffDefault = false
export const hideWhitespaceInPullRequestDiffKey =
  'hide-whitespace-in-pull-request-diff'

export const commitSpellcheckEnabledDefault = true
export const commitSpellcheckEnabledKey = 'commit-spellcheck-enabled'

export const tabSizeDefault: number = 4
export const tabSizeKey: string = 'tab-size'

export const shellKey = 'shell'

export const repositoryIndicatorsEnabledKey = 'enable-repository-indicators'

// background fetching should occur hourly when Desktop is active, but this
// lower interval ensures user interactions like switching repositories and
// switching between apps does not result in excessive fetching in the app
export const BackgroundFetchMinimumInterval = 30 * 60 * 1000

/**
 * Wait 2 minutes before refreshing repository indicators
 */
export const InitialRepositoryIndicatorTimeout = 2 * 60 * 1000

export const MaxInvalidFoldersToDisplay = 3

export const pullRequestSuggestedNextActionKey =
  'pull-request-suggested-next-action-key'

export const useCustomEditorKey = 'use-custom-editor'
export const customEditorKey = 'custom-editor'
export const copilotAppPathKey = 'copilot-app-path'

export const useCustomShellKey = 'use-custom-shell'
export const customShellKey = 'custom-shell'

export const underlineLinksKey = 'underline-links'
export const underlineLinksDefault = true

export const showDiffCheckMarksDefault = true
export const showDiffCheckMarksKey = 'diff-check-marks-visible'

export const alwaysShowWorktreeListKey = 'always-show-worktree-list'

export const commitMessageGenerationDisclaimerLastSeenKey =
  'commit-message-generation-disclaimer-last-seen'

export const commitMessageGenerationButtonClickedKey =
  'commit-message-generation-button-clicked'

export const copilotConflictResolutionDisclaimerLastSeenKey =
  'copilot-conflict-resolution-disclaimer-last-seen'

export const copilotConflictResolutionClickCountKey =
  'copilot-conflict-resolution-button-clicked'

export const alwaysUseCopilotForConflictResolutionKey =
  'always-use-copilot-for-conflict-resolution'

export const showChangesFilterKey = 'show-changes-filter'

// TODO: to be removed after the migration period. Now Copilot models are stored
// per account, not globally.
export const showChangesFilterDefault = true
