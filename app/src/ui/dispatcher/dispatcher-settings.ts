import { Shell } from '../../lib/shells'
import { ILaunchStats } from '../../lib/stats'
import { ImageDiffType } from '../../models/diff'
import { Repository } from '../../models/repository'
import { CommittedFileChange } from '../../models/status'
import { ApplicationTheme } from '../lib/application-theme'
import { UncommittedChangesStrategy } from '../../models/uncommitted-changes-strategy'
import { ILastThankYou } from '../../models/last-thank-you'
import { ValidNotificationPullRequestReviewState } from '../../lib/valid-notification-pull-request-review'
import { ICustomIntegration } from '../../lib/custom-integration'
import { DispatcherCore } from './dispatcher-core'

/** Preference, layout, and statistics dispatch actions. */
export abstract class DispatcherSettings extends DispatcherCore {
  /**
   * Set the width of the repository sidebar to the given
   * value. This affects the changes and history sidebar
   * as well as the first toolbar section which contains
   * repo selection on all platforms and repo selection and
   * app menu on Windows.
   */
  public setSidebarWidth(width: number): Promise<void> {
    return this.appStore._setSidebarWidth(width)
  }

  /**
   * Set the width of the Branch toolbar button to the given value.
   * This affects the toolbar button and its dropdown element.
   *
   * @param width The value for the width of Branch button
   */
  public setBranchDropdownWidth(width: number): Promise<void> {
    return this.appStore._setBranchDropdownWidth(width)
  }

  /**
   * Reset the width of the Branch toolbar button to its default value.
   */
  public resetBranchDropdownWidth(): Promise<void> {
    return this.appStore._resetBranchDropdownWidth()
  }

  public setWorktreeDropdownWidth(width: number): Promise<void> {
    return this.appStore._setWorktreeDropdownWidth(width)
  }

  public resetWorktreeDropdownWidth(): Promise<void> {
    return this.appStore._resetWorktreeDropdownWidth()
  }

  /**
   * Set the width of the Push/Push toolbar button to the given value.
   * This affects the toolbar button and its dropdown element.
   *
   * @param width The value for the width of Push/Pull button
   */
  public setPushPullButtonWidth(width: number): Promise<void> {
    return this.appStore._setPushPullButtonWidth(width)
  }

  /**
   * Reset the width of the Push/Pull toolbar button to its default
   * value.
   */
  public resetPushPullButtonWidth(): Promise<void> {
    return this.appStore._resetPushPullButtonWidth()
  }

  /**
   * Set the update banner's visibility
   */
  public setUpdateBannerVisibility(isVisible: boolean) {
    return this.appStore._setUpdateBannerVisibility(isVisible)
  }

  /**
   * Set the update show case visibility
   */
  public setUpdateShowCaseVisibility(isVisible: boolean) {
    return this.appStore._setUpdateShowCaseVisibility(isVisible)
  }

  /**
   * Reset the width of the repository sidebar to its default
   * value. This affects the changes and history sidebar
   * as well as the first toolbar section which contains
   * repo selection on all platforms and repo selection and
   * app menu on Windows.
   */
  public resetSidebarWidth(): Promise<void> {
    return this.appStore._resetSidebarWidth()
  }

  /**
   * Set the width of the commit summary column in the
   * history view to the given value.
   */
  public setCommitSummaryWidth(width: number): Promise<void> {
    return this.appStore._setCommitSummaryWidth(width)
  }

  /**
   * Reset the width of the commit summary column in the
   * history view to its default value.
   */
  public resetCommitSummaryWidth(): Promise<void> {
    return this.appStore._resetCommitSummaryWidth()
  }

  /** Record the given launch stats. */
  public recordLaunchStats(stats: ILaunchStats): Promise<void> {
    return this.appStore._recordLaunchStats(stats)
  }

  /** Report any stats if needed. */
  public reportStats(): Promise<void> {
    return this.appStore._reportStats()
  }

  /** Send the current stats without affecting the daily reporting schedule. */
  public sendStats(): Promise<boolean> {
    return this.appStore._sendStats()
  }

  /** Set whether the user has opted out of stats reporting. */
  public setStatsOptOut(
    optOut: boolean,
    userViewedPrompt: boolean
  ): Promise<void> {
    return this.appStore.setStatsOptOut(optOut, userViewedPrompt)
  }

  public setUseExternalCredentialHelper(useExternalCredentialHelper: boolean) {
    return this.appStore._setUseExternalCredentialHelper(
      useExternalCredentialHelper
    )
  }

  /**
   * Sets the user's preference so that moving the app to /Applications is not asked
   */
  public setAskToMoveToApplicationsFolderSetting(
    value: boolean
  ): Promise<void> {
    return this.appStore._setAskToMoveToApplicationsFolderSetting(value)
  }

  /**
   * Sets the user's preference so that confirmation to remove repo is not asked
   */
  public setConfirmRepoRemovalSetting(value: boolean): Promise<void> {
    return this.appStore._setConfirmRepositoryRemovalSetting(value)
  }

  /**
   * Sets the user's preference so that confirmation to discard changes is not asked
   */
  public setConfirmDiscardChangesSetting(value: boolean): Promise<void> {
    return this.appStore._setConfirmDiscardChangesSetting(value)
  }

  /**
   * Sets the user's preference so that confirmation to retry discard changes
   * after failure is not asked
   */
  public setConfirmDiscardChangesPermanentlySetting(
    value: boolean
  ): Promise<void> {
    return this.appStore._setConfirmDiscardChangesPermanentlySetting(value)
  }

  /**
   * Sets the user's preference for handling uncommitted changes when switching branches
   */
  public setUncommittedChangesStrategySetting(
    value: UncommittedChangesStrategy
  ): Promise<void> {
    return this.appStore._setUncommittedChangesStrategySetting(value)
  }

  /**
   * Sets the user's preference for an external program to open repositories in.
   */
  public setExternalEditor(editor: string): Promise<void> {
    return this.appStore._setExternalEditor(editor)
  }

  /**
   * Sets the user's preferred shell.
   */
  public setShell(shell: Shell): Promise<void> {
    return this.appStore._setShell(shell)
  }

  /** Change the selected image diff type. */
  public changeImageDiffType(type: ImageDiffType): Promise<void> {
    return this.appStore._changeImageDiffType(type)
  }

  /** Change the hide whitespace in changes diff setting */
  public onHideWhitespaceInChangesDiffChanged(
    hideWhitespaceInDiff: boolean,
    repository: Repository
  ): Promise<void> {
    return this.appStore._setHideWhitespaceInChangesDiff(
      hideWhitespaceInDiff,
      repository
    )
  }

  /** Change the hide whitespace in history diff setting */
  public onHideWhitespaceInHistoryDiffChanged(
    hideWhitespaceInDiff: boolean,
    repository: Repository,
    file: CommittedFileChange | null = null
  ): Promise<void> {
    return this.appStore._setHideWhitespaceInHistoryDiff(
      hideWhitespaceInDiff,
      repository,
      file
    )
  }

  /** Change the hide whitespace in pull request diff setting */
  public onHideWhitespaceInPullRequestDiffChanged(
    hideWhitespaceInDiff: boolean,
    repository: Repository,
    file: CommittedFileChange | null = null
  ) {
    this.appStore._setHideWhitespaceInPullRequestDiff(
      hideWhitespaceInDiff,
      repository,
      file
    )
  }

  /** Change the side by side diff setting */
  public onShowSideBySideDiffChanged(showSideBySideDiff: boolean) {
    return this.appStore._setShowSideBySideDiff(showSideBySideDiff)
  }

  public setConfirmDiscardStashSetting(value: boolean) {
    return this.appStore._setConfirmDiscardStashSetting(value)
  }

  public setConfirmCheckoutCommitSetting(value: boolean) {
    return this.appStore._setConfirmCheckoutCommitSetting(value)
  }

  public setConfirmForcePushSetting(value: boolean) {
    return this.appStore._setConfirmForcePushSetting(value)
  }

  public setConfirmUndoCommitSetting(value: boolean) {
    return this.appStore._setConfirmUndoCommitSetting(value)
  }

  public setConfirmCommitFilteredChanges(value: boolean) {
    return this.appStore._setConfirmCommitFilteredChanges(value)
  }

  public setConfirmCommitMessageOverrideSetting(value: boolean) {
    return this.appStore._setConfirmCommitMessageOverrideSetting(value)
  }

  public setConfirmWorktreeRemovalSetting(value: boolean) {
    return this.appStore._setConfirmWorktreeRemovalSetting(value)
  }

  /**
   * Increments the `mergeIntoCurrentBranchMenuCount` metric
   */
  public recordMenuInitiatedMerge(isSquash: boolean = true) {
    return this.statsStore.recordMenuInitiatedMerge(isSquash)
  }

  /**
   * Set the application-wide theme
   */
  public setSelectedTheme(theme: ApplicationTheme) {
    return this.appStore._setSelectedTheme(theme)
  }

  /**
   * Set the application-wide tab size
   */
  public setSelectedTabSize(tabSize: number) {
    return this.appStore._setSelectedTabSize(tabSize)
  }

  /**
   * Increments either the `repoWithIndicatorClicked` or
   * the `repoWithoutIndicatorClicked` metric
   */
  public recordRepoClicked(repoHasIndicator: boolean) {
    return this.statsStore.recordRepoClicked(repoHasIndicator)
  }

  public recordWelcomeWizardInitiated() {
    return this.statsStore.recordWelcomeWizardInitiated()
  }

  public recordCreateRepository() {
    this.statsStore.recordCreateRepository()
  }

  public recordAddExistingRepository() {
    this.statsStore.recordAddExistingRepository()
  }

  // TODO: more rebase-related actions

  /**
   * Set the width of the commit summary column in the
   * history view to the given value.
   */
  public setStashedFilesWidth = (width: number): Promise<void> => {
    return this.appStore._setStashedFilesWidth(width)
  }

  /**
   * Reset the width of the commit summary column in the
   * history view to its default value.
   */
  public resetStashedFilesWidth = (): Promise<void> => {
    return this.appStore._resetStashedFilesWidth()
  }

  public setRepositoryIndicatorsEnabled(repositoryIndicatorsEnabled: boolean) {
    this.appStore._setRepositoryIndicatorsEnabled(repositoryIndicatorsEnabled)
  }

  public setCommitSpellcheckEnabled(commitSpellcheckEnabled: boolean) {
    this.appStore._setCommitSpellcheckEnabled(commitSpellcheckEnabled)
  }

  public setUseWindowsOpenSSH(useWindowsOpenSSH: boolean) {
    this.appStore._setUseWindowsOpenSSH(useWindowsOpenSSH)
  }

  public setShowCommitLengthWarning(showCommitLengthWarning: boolean) {
    this.appStore._setShowCommitLengthWarning(showCommitLengthWarning)
  }

  public setNotificationsEnabled(notificationsEnabled: boolean) {
    this.appStore._setNotificationsEnabled(notificationsEnabled)
  }

  /** Set whether thank you is in order for external contributions */
  public setLastThankYou(lastThankYou: ILastThankYou) {
    this.appStore._setLastThankYou(lastThankYou)
  }

  /** Set whether or not the user wants to use a custom external editor */
  public setUseCustomEditor(useCustomEditor: boolean) {
    this.appStore._setUseCustomEditor(useCustomEditor)
  }

  /** Set the custom external editor info */
  public setCustomEditor(customEditor: ICustomIntegration) {
    this.appStore._setCustomEditor(customEditor)
  }

  /** Set whether or not the user wants to use a custom shell */
  public setUseCustomShell(useCustomShell: boolean) {
    this.appStore._setUseCustomShell(useCustomShell)
  }

  /** Set the custom shell info */
  public setCustomShell(customShell: ICustomIntegration) {
    this.appStore._setCustomShell(customShell)
  }

  public setShowCIStatusPopover(showCIStatusPopover: boolean) {
    this.appStore._setShowCIStatusPopover(showCIStatusPopover)
    if (showCIStatusPopover) {
      this.statsStore.increment('opensCheckRunsPopover')
    }
  }

  public _toggleCIStatusPopover() {
    this.appStore._toggleCIStatusPopover()
  }

  public recordPullRequestReviewDialogSwitchToPullRequest(
    reviewType: ValidNotificationPullRequestReviewState
  ) {
    this.statsStore.recordPullRequestReviewDialogSwitchToPullRequest(reviewType)
  }

  /**
   * Set the width of the file list column in the pull request files changed
   */
  public setPullRequestFileListWidth(width: number): Promise<void> {
    return this.appStore._setPullRequestFileListWidth(width)
  }

  /**
   * Reset the width of the file list column in the pull request files changed
   */
  public resetPullRequestFileListWidth(): Promise<void> {
    return this.appStore._resetPullRequestFileListWidth()
  }

  public setUnderlineLinksSetting(underlineLinks: boolean) {
    return this.appStore._updateUnderlineLinks(underlineLinks)
  }

  public setDiffCheckMarksSetting(diffCheckMarks: boolean) {
    return this.appStore._updateShowDiffCheckMarks(diffCheckMarks)
  }

  /** Set whether the worktree list is shown even without linked worktrees. */
  public setAlwaysShowWorktreeList(alwaysShowWorktreeList: boolean) {
    return this.appStore._setAlwaysShowWorktreeList(alwaysShowWorktreeList)
  }

  public setPreferAbsoluteDates(value: boolean) {
    return this.appStore._setPreferAbsoluteDates(value)
  }
}
