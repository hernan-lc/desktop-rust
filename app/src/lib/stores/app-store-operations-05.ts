import { isHostPathAbsolute, resolveHostPath } from '../path-basename'
import { SignInResult } from '.'
import { userIsStartingMultiCommitOperation } from './app-store-utils'
import { backend, type ICustomEditorCommand } from '../../backend/client'
import { Account } from '../../models/account'
import { ImageDiffType } from '../../models/diff'
import { Repository } from '../../models/repository'
import { WorkingDirectoryStatus, AppFileStatusKind } from '../../models/status'
import { TipState } from '../../models/tip'
import { withRepositoryGitOperation } from '../git/repository-operation'
import { PopupType } from '../../models/popup'
import { deleteToken } from '../api'
import { shell } from '../app-shell'
import { IRepositoryState, isRebaseConflictState } from '../app-state'
import { findEditorOrDefault } from '../editors'
import { createMergeCommit } from '../git'
import { findShellOrDefault, launchCustomShell, Shell } from '../shells'
import { ILaunchStats } from '../stats'
import { ExternalEditorError, suggestedExternalEditor } from '../editors/shared'
import {
  CopilotAppError,
  findCopilotApp,
  openInCopilotApp,
} from '../copilot-app'
import { ManualConflictResolution } from '../../models/manual-conflict-resolution'
import { enableCopilotAppHandoff } from '../feature-flag'
import { Banner, BannerType } from '../../models/banner'
import { UncommittedChangesStrategy } from '../../models/uncommitted-changes-strategy'
import { setShowSideBySideDiff } from '../../ui/lib/diff-mode'
import { MultiCommitOperationStepKind } from '../../models/multi-commit-operation'
import { setUseExternalCredentialHelper } from '../use-external-credential-helper'
import { IOAuthAction } from '../parse-app-url'
import {
  ICustomIntegration,
  parseCustomIntegrationArgumentsForRuntime,
} from '../custom-integration'
import {
  askToMoveToApplicationsFolderKey,
  confirmRepoRemovalKey,
  confirmDiscardChangesKey,
  confirmDiscardStashKey,
  confirmCheckoutCommitKey,
  confirmDiscardChangesPermanentlyKey,
  confirmForcePushKey,
  confirmUndoCommitKey,
  confirmCommitFilteredChangesKey,
  confirmCommitMessageOverrideKey,
  confirmWorktreeRemovalKey,
  uncommittedChangesStrategyKey,
  imageDiffTypeKey,
  shellKey,
  copilotAppPathKey,
} from './app-store-constants'
import { AppStoreOperations04 } from './app-store-operations-04'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations05 extends AppStoreOperations04 {
  /**
   * Push changes from latest conflicts into current multi step operation step, if needed
   *  - i.e. - multiple instance of running in to conflicts
   */
  protected updateMultiCommitOperationConflictsIfFound(repository: Repository) {
    const state = this.repositoryStateCache.get(repository)
    const { changesState, multiCommitOperationState } =
      this.repositoryStateCache.get(repository)
    const { conflictState } = changesState

    if (conflictState === null || multiCommitOperationState === null) {
      this.clearConflictsFlowVisuals(state)
      return
    }

    const { step, operationDetail } = multiCommitOperationState
    if (
      step.kind !== MultiCommitOperationStepKind.ShowConflicts &&
      step.kind !== MultiCommitOperationStepKind.ShowCopilotConflicts
    ) {
      return
    }

    const { manualResolutions } = conflictState

    this.repositoryStateCache.updateMultiCommitOperationState(
      repository,
      () => ({
        step: {
          ...step,
          conflictState: { ...step.conflictState, manualResolutions },
        },
      })
    )

    if (isRebaseConflictState(conflictState)) {
      const { currentTip } = conflictState
      this.repositoryStateCache.updateMultiCommitOperationState(
        repository,
        () => ({ operationDetail: { ...operationDetail, currentTip } })
      )
    }
  }

  /**
   * Cleanup any related UI related to conflicts if still in use.
   */
  protected clearConflictsFlowVisuals(state: IRepositoryState) {
    const { multiCommitOperationState } = state
    if (
      userIsStartingMultiCommitOperation(
        this.popupManager.currentPopup,
        multiCommitOperationState
      )
    ) {
      return
    }

    this._closePopup(PopupType.MultiCommitOperation)
    this._clearBanner(BannerType.ConflictsFound)
    this._clearBanner(BannerType.MergeConflictsFound)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _closePopup(popupType?: PopupType) {
    const currentPopup = this.popupManager.currentPopup
    if (currentPopup === null) {
      return
    }
    if (popupType === undefined || currentPopup.type === popupType) {
      this.assistedCommits.dialogs.settleDismissed(currentPopup.id)
    }

    if (popupType === undefined) {
      this.popupManager.removePopup(currentPopup)
    } else {
      if (currentPopup.type !== popupType) {
        return
      }

      if (currentPopup.type === PopupType.CloneRepository) {
        this._completeOpenInDesktop(() => Promise.resolve(null))
      }

      if (
        popupType === PopupType.HookFailed ||
        popupType === PopupType.AssistedCommitDisclaimer
      ) {
        this.popupManager.removePopup(currentPopup)
      } else {
        this.popupManager.removePopupByType(popupType)
      }
    }

    this.notifyRemovedPopups()
    this.emitUpdate()
    this.assistedCommits.dialogs.presentNextFailure()
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _forgetRepositoryDiscard(
    repository: Repository,
    undoId: string
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    await this.assistedCommits.state.withDestruction(repository.path, () =>
      withRepositoryGitOperation(repository.path, 'mutation', async () => {
        this.assistedCommits.state.assertAvailable(repository)
        await backend().forgetRepositoryDiscard(repository.path, undoId)
      })
    )
    if (
      this.uiChrome.currentBanner?.type === BannerType.DiscardedSelection &&
      this.uiChrome.currentBanner.undoId === undoId
    ) {
      this._clearBanner(BannerType.DiscardedSelection)
    }
  }

  protected async abortSquashMergeCore(repository: Repository): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    const {
      branchesState: { tip },
    } = this.repositoryStateCache.get(repository)

    if (tip.kind !== TipState.Valid) {
      log.error(
        'Could not abort squash merge: the current branch is unavailable'
      )
      return
    }
    await gitStore.performFailableOperation(() =>
      backend().abortRepositorySquashMerge(
        repository.path,
        tip.branch.tip.sha,
        tip.branch.ref
      )
    )
  }

  protected async finishConflictedMergeCore(
    repository: Repository,
    workingDirectory: WorkingDirectoryStatus,
    manualResolutions: Map<string, ManualConflictResolution>
  ): Promise<string | undefined> {
    /**
     *  The assumption made here is that all other files that were part of this merge
     *  have already been staged by git automatically (or manually by the user via CLI).
     *  When the user executes a merge and there are conflicts,
     *  git stages all files that are part of the merge that _don't_ have conflicts
     *  This means that we only need to stage the conflicted files
     *  (whether they are manual or markered) to get all changes related to
     *  this merge staged. This also means that any uncommitted changes in the index
     *  that were in place before the merge was started will _not_ be included, unless
     *  the user stages them manually via CLI.
     *
     *  Its also worth noting this method only used in the Merge Conflicts dialog flow, not committing a conflicted merge via the "Changes" pane.
     *
     *  *TLDR we only stage conflicts here because git will have already staged the rest of the changes related to this merge.*
     */
    const conflictedFiles = workingDirectory.files.filter(f => {
      return f.status.kind === AppFileStatusKind.Conflicted
    })
    const gitStore = this.gitStoreCache.get(repository)
    return await gitStore.performFailableOperation(() =>
      createMergeCommit(repository, conflictedFiles, manualResolutions)
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  protected async setRemoteURLCore(
    repository: Repository,
    name: string,
    url: string
  ): Promise<void> {
    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.setRemoteURL(name, url)
    if (gitStore.defaultRemote?.name === name) {
      await this.repositoryWithRefreshedGitHubRepository(repository)
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _openShell(path: string, requestedRepository?: Repository) {
    this.statsStore.increment('openShellCount')
    const { useCustomShell, customShell } = this.getState()
    const repository = requestedRepository ?? this.selectedRepository

    try {
      if (useCustomShell && customShell) {
        if (__LINUX__) {
          throw new Error(
            'Custom terminals are not supported by the native backend. Select an available terminal in Options.'
          )
        }
        if (
          !(repository instanceof Repository) ||
          !isHostPathAbsolute(path) ||
          !isHostPathAbsolute(repository.path)
        ) {
          throw new Error('Select a repository before opening a terminal.')
        }
        await launchCustomShell(customShell, repository.path, path)
      } else {
        const match = await findShellOrDefault(this.selectedShell)
        if (__LINUX__ || __DARWIN__ || __WIN32__) {
          if (
            !(repository instanceof Repository) ||
            !isHostPathAbsolute(path) ||
            !isHostPathAbsolute(repository.path)
          ) {
            throw new Error('Select a repository before opening a terminal.')
          }
          await backend().openRepositoryTerminal(
            repository.path,
            match.shell,
            path
          )
        } else {
          throw new Error(
            `Platform not currently supported for launching shells: ${process.platform}`
          )
        }
      }
    } catch (error) {
      this.emitError(error)
    }
  }

  /** Takes a URL and opens it using the system default application */

  public _openInBrowser(url: string): Promise<boolean> {
    return shell.openExternal(url)
  }

  public async _editGlobalGitConfig() {
    try {
      const { selectedExternalEditor, useCustomEditor, customEditor } =
        this.getState()
      if (useCustomEditor && customEditor) {
        await backend().openCustomGlobalGitConfigEditor(
          await this.nativeCustomEditorCommand(customEditor)
        )
        return
      }
      const match = await findEditorOrDefault(selectedExternalEditor)
      if (match === null) {
        throw new ExternalEditorError(
          'No suitable editors are installed for GitHub Desktop to launch.',
          { suggestDefaultEditor: true }
        )
      }
      await backend().openGlobalGitConfigEditor(match.editor)
    } catch (error) {
      this.emitError(error)
    }
  }

  /** Open a path to a repository or file using the user's configured editor */

  public async _openInExternalEditor(fullPath: string): Promise<void> {
    try {
      await this.openEditorTargetInExternalEditor(
        this.nativeEditorTarget(fullPath)
      )
    } catch (error) {
      this.emitError(error)
    }
  }

  /**
   * Open a repository-relative file using the user's configured editor.
   *
   * The Rust host resolves and confines the target. Unlike the legacy
   * full-path entry point, this never composes host filesystem paths in the
   * renderer.
   */
  public async _openRepositoryFileInExternalEditor(
    repository: Repository,
    path: string
  ): Promise<void> {
    try {
      await this.openEditorTargetInExternalEditor({
        repositoryPath: repository.path,
        path,
      })
    } catch (error) {
      this.emitError(error)
    }
  }

  protected async openEditorTargetInExternalEditor(target: {
    readonly repositoryPath: string
    readonly path: string | null
  }): Promise<void> {
    const { selectedExternalEditor, useCustomEditor, customEditor } =
      this.getState()

    if (useCustomEditor && customEditor) {
      await this.openInNativeCustomEditorTarget(
        target.repositoryPath,
        target.path,
        customEditor
      )
      return
    }

    const match = await findEditorOrDefault(selectedExternalEditor)
    if (match === null) {
      this.emitError(
        new ExternalEditorError(
          `No suitable editors installed for GitHub Desktop to launch. Install ${suggestedExternalEditor.name} for your platform and restart GitHub Desktop to try again.`,
          { suggestDefaultEditor: true }
        )
      )
      return
    }

    await this.openInNativeEditorTarget(
      target.repositoryPath,
      target.path,
      match.editor
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _openInCopilotApp(repositoryPath: string): Promise<void> {
    if (!enableCopilotAppHandoff()) {
      log.debug('Ignoring unavailable Copilot app handoff')
      return
    }

    try {
      const appPath =
        this.copilotAppPath !== null
          ? this.copilotAppPath
          : ((await findCopilotApp()) ?? undefined)
      if (appPath === undefined) {
        throw new CopilotAppError(
          'not-found',
          'GitHub Copilot could not be found.'
        )
      }

      await openInCopilotApp(appPath, repositoryPath)
    } catch (error) {
      log.error('Could not hand off to GitHub Copilot', error)
      if (error instanceof CopilotAppError && error.kind === 'not-found') {
        this._showPopup({
          type: PopupType.CopilotAppNotFound,
        })
      } else {
        throw error
      }
    }
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _setCopilotAppPath(path: string | null): Promise<void> {
    if (path === null) {
      localStorage.removeItem(copilotAppPathKey)
    } else {
      localStorage.setItem(copilotAppPathKey, path)
    }
    this.copilotAppPath = path
    this.emitUpdate()
  }

  /** Open a path using a selected editor without changing preferences. */

  public async _openInSelectedExternalEditor(
    fullPath: string,
    selectedEditor: string | null,
    customEditor: ICustomIntegration | null
  ): Promise<void> {
    try {
      if (customEditor && customEditor.path) {
        await this.openInNativeCustomEditor(fullPath, customEditor)
        return
      }

      if (!selectedEditor) {
        return
      }

      const match = await findEditorOrDefault(selectedEditor)
      if (match === null) {
        this.emitError(
          new ExternalEditorError(
            `No suitable editors installed for GitHub Desktop to launch. Install ${suggestedExternalEditor.name} for your platform and restart GitHub Desktop to try again.`,
            { suggestDefaultEditor: true }
          )
        )
        return
      }

      await this.openInNativeEditor(fullPath, match.editor)
    } catch (error) {
      this.emitError(error)
    }
  }

  protected async openInNativeEditor(
    fullPath: string,
    name: string
  ): Promise<void> {
    const { repositoryPath, path } = this.nativeEditorTarget(fullPath)
    await this.openInNativeEditorTarget(repositoryPath, path, name)
  }

  protected async openInNativeEditorTarget(
    repositoryPath: string,
    path: string | null,
    name: string
  ): Promise<void> {
    await backend().openNamedRepositoryEditor(repositoryPath, path, name)
  }

  protected nativeEditorTarget(fullPath: string): {
    repositoryPath: string
    path: string | null
  } {
    const repository = this.selectedRepository
    if (
      !(repository instanceof Repository) ||
      !isHostPathAbsolute(fullPath) ||
      !isHostPathAbsolute(repository.path)
    ) {
      throw new Error('Select a repository before opening a file in an editor.')
    }
    const separator = __WIN32__ ? String.fromCharCode(92) : '/'
    const resolvedRepositoryRoot = resolveHostPath(
      process.cwd(),
      repository.path
    )
    const resolvedTarget = resolveHostPath(process.cwd(), fullPath)
    const normalizeForComparison = (value: string) =>
      __WIN32__ ? value.toLowerCase() : value
    const repositoryRoot = normalizeForComparison(resolvedRepositoryRoot)
    const target = normalizeForComparison(resolvedTarget)
    const rootPrefix = repositoryRoot.endsWith(separator)
      ? repositoryRoot
      : `${repositoryRoot}${separator}`
    if (target !== repositoryRoot && !target.startsWith(rootPrefix)) {
      throw new Error(
        'The native editor can only open files within the selected repository.'
      )
    }
    const relative =
      target === repositoryRoot ? null : resolvedTarget.slice(rootPrefix.length)
    return { repositoryPath: repository.path, path: relative }
  }

  protected async nativeCustomEditorCommand(
    editor: ICustomIntegration
  ): Promise<ICustomEditorCommand> {
    return {
      program: editor.path,
      args: await parseCustomIntegrationArgumentsForRuntime(editor.arguments),
      macosApp: __DARWIN__ && editor.bundleID !== undefined,
    }
  }

  protected async openInNativeCustomEditor(
    fullPath: string,
    editor: ICustomIntegration
  ): Promise<void> {
    const { repositoryPath, path } = this.nativeEditorTarget(fullPath)
    await this.openInNativeCustomEditorTarget(repositoryPath, path, editor)
  }

  protected async openInNativeCustomEditorTarget(
    repositoryPath: string,
    path: string | null,
    editor: ICustomIntegration
  ): Promise<void> {
    await backend().openCustomRepositoryEditor(
      repositoryPath,
      path,
      await this.nativeCustomEditorCommand(editor)
    )
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async setStatsOptOut(
    optOut: boolean,
    userViewedPrompt: boolean
  ): Promise<void> {
    await this.statsStore.setOptOut(optOut, userViewedPrompt)

    this.emitUpdate()
  }

  public _setUseExternalCredentialHelper(value: boolean) {
    setUseExternalCredentialHelper(value)
    this.useExternalCredentialHelper = value
    this.emitUpdate()
  }

  public _setAskToMoveToApplicationsFolderSetting(
    value: boolean
  ): Promise<void> {
    return this.persistBooleanSetting(
      askToMoveToApplicationsFolderKey,
      value,
      next => (this.askToMoveToApplicationsFolderSetting = next)
    )
  }

  public _setConfirmRepositoryRemovalSetting(
    confirmRepoRemoval: boolean
  ): Promise<void> {
    return this.persistBooleanSetting(
      confirmRepoRemovalKey,
      confirmRepoRemoval,
      next => (this.askForConfirmationOnRepositoryRemoval = next),
      () => this.updateMenuLabelsForSelectedRepository()
    )
  }

  public _setConfirmDiscardChangesSetting(value: boolean): Promise<void> {
    return this.persistBooleanSetting(
      confirmDiscardChangesKey,
      value,
      next => (this.confirmDiscardChanges = next)
    )
  }

  public _setConfirmDiscardChangesPermanentlySetting(
    value: boolean
  ): Promise<void> {
    return this.persistBooleanSetting(
      confirmDiscardChangesPermanentlyKey,
      value,
      next => (this.confirmDiscardChangesPermanently = next)
    )
  }

  public _setConfirmDiscardStashSetting(value: boolean): Promise<void> {
    return this.persistBooleanSetting(
      confirmDiscardStashKey,
      value,
      next => (this.confirmDiscardStash = next)
    )
  }

  public _setConfirmCheckoutCommitSetting(value: boolean): Promise<void> {
    return this.persistBooleanSetting(
      confirmCheckoutCommitKey,
      value,
      next => (this.confirmCheckoutCommit = next)
    )
  }

  public _setConfirmForcePushSetting(value: boolean): Promise<void> {
    return this.persistBooleanSetting(
      confirmForcePushKey,
      value,
      next => (this.askForConfirmationOnForcePush = next),
      () => this.updateMenuLabelsForSelectedRepository()
    )
  }

  public _setConfirmUndoCommitSetting(value: boolean): Promise<void> {
    return this.persistBooleanSetting(
      confirmUndoCommitKey,
      value,
      next => (this.confirmUndoCommit = next)
    )
  }

  public _setConfirmCommitFilteredChanges(value: boolean): Promise<void> {
    return this.persistBooleanSetting(
      confirmCommitFilteredChangesKey,
      value,
      next => (this.confirmCommitFilteredChanges = next)
    )
  }

  public _setConfirmCommitMessageOverrideSetting(
    value: boolean
  ): Promise<void> {
    return this.persistBooleanSetting(
      confirmCommitMessageOverrideKey,
      value,
      next => (this.confirmCommitMessageOverride = next)
    )
  }

  public _setConfirmWorktreeRemovalSetting(value: boolean): Promise<void> {
    return this.persistBooleanSetting(
      confirmWorktreeRemovalKey,
      value,
      next => (this.confirmWorktreeRemoval = next)
    )
  }

  public _setUncommittedChangesStrategySetting(
    value: UncommittedChangesStrategy
  ): Promise<void> {
    this.uncommittedChangesStrategy = value

    localStorage.setItem(uncommittedChangesStrategyKey, value)

    this.emitUpdate()
    return Promise.resolve()
  }

  public _setShell(shell: Shell): Promise<void> {
    this.selectedShell = shell
    localStorage.setItem(shellKey, shell)
    this.emitUpdate()

    this.updateMenuLabelsForSelectedRepository()

    return Promise.resolve()
  }

  public _changeImageDiffType(type: ImageDiffType): Promise<void> {
    this.imageDiffType = type
    localStorage.setItem(imageDiffTypeKey, JSON.stringify(this.imageDiffType))
    this.emitUpdate()

    return Promise.resolve()
  }

  public _setShowSideBySideDiff(showSideBySideDiff: boolean) {
    if (showSideBySideDiff !== this.showSideBySideDiff) {
      setShowSideBySideDiff(showSideBySideDiff)
      this.showSideBySideDiff = showSideBySideDiff
      this.statsStore.increment('diffModeChangeCount')
      this.emitUpdate()
    }
  }

  public _setUpdateBannerVisibility(visibility: boolean) {
    this.uiChrome.setUpdateBannerVisibility(visibility)
  }

  public _setUpdateShowCaseVisibility(visibility: boolean) {
    this.uiChrome.setUpdateShowCaseVisibility(visibility)
  }

  public _setBanner(state: Banner) {
    this.uiChrome.setBanner(state)
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public _clearBanner(bannerType?: BannerType) {
    this.uiChrome.clearBanner(bannerType)
  }

  public _reportStats() {
    return this.statsStore.reportStats(this.accounts, this.repositories)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _sendStats() {
    return this.statsStore.sendStats(this.accounts, this.repositories)
  }

  public _recordLaunchStats(stats: ILaunchStats): Promise<void> {
    return this.statsStore.recordLaunchStats(stats)
  }

  public _resolveOAuthRequest(action: IOAuthAction) {
    return this.signInStore.resolveOAuthRequest(action)
  }

  public _resetSignInState(): Promise<void> {
    this.signInStore.reset()
    return Promise.resolve()
  }

  public _beginDotComSignIn(resultCallback?: (result: SignInResult) => void) {
    return this.signInStore.beginDotComSignIn(resultCallback)
  }

  public _beginEnterpriseSignIn(
    resultCallback?: (result: SignInResult) => void
  ) {
    return this.signInStore.beginEnterpriseSignIn(resultCallback)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _setSignInEndpoint(
    url: string,
    isEndpointFromGit = false
  ): Promise<void> {
    return this.signInStore.setEndpoint(url, isEndpointFromGit)
  }

  public _requestBrowserAuthentication() {
    this.signInStore.authenticateWithBrowser()
  }

  /**
   * Start an Open in Desktop flow. This will return a new promise which will
   * resolve when `_completeOpenInDesktop` is called.
   */
  public _startOpenInDesktop(fn: () => void): Promise<Repository | null> {
    const p = new Promise<Repository | null>(
      resolve => (this.resolveOpenInDesktop = resolve)
    )
    fn()
    return p
  }

  /**
   * Complete any active Open in Desktop flow with the repository returned by
   * the given function.
   */
  public async _completeOpenInDesktop(
    fn: () => Promise<Repository | null>
  ): Promise<Repository | null> {
    const resolve = this.resolveOpenInDesktop
    this.resolveOpenInDesktop = null

    const result = await fn()
    if (resolve) {
      resolve(result)
    }

    return result
  }

  public async _removeAccount(account: Account) {
    log.info(
      `[AppStore] removing account ${account.login} (${account.name}) from store`
    )
    const current = await this.accountsStore.removeAccount(account)
    if (current?.token) {
      await deleteToken(current)
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */
}
