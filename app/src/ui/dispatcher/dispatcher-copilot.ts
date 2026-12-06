import type {
  CopilotFeature,
  CopilotModelSelectionsByAccount,
} from '../../lib/stores/copilot-store'
import type { IBYOKProvider } from '../../lib/copilot/byok'
import { Account } from '../../models/account'
import { ICommitMessage } from '../../models/commit-message'
import { ICopilotAssistedCommitRequest } from '../../models/copilot-assisted-commit'
import { AssistedCommitRunOutcome } from '../../models/assisted-commit-run'
import { Repository } from '../../models/repository'
import { WorkingDirectoryFileChange } from '../../models/status'
import {
  IConflictResolutionProgress,
  IFileResolution,
  ICopilotResolutionSummary,
} from '../../lib/copilot-conflict-resolution'
import { DispatcherPullRequests } from './dispatcher-pull-requests'

/** Copilot-assisted commit, message, conflict, and model dispatch actions. */
export abstract class DispatcherCopilot extends DispatcherPullRequests {
  /** Persist this repository's assisted-push opt-in, independently of manual options. */
  public setPushAfterAssistedCommit(
    repository: Repository,
    enabled: boolean
  ): void {
    this.appStore._setPushAfterAssistedCommit(repository, enabled)
  }

  /** Freeze first-click intent and certify Desktop selections before warning dialogs. */
  public prepareCopilotAssistedCommitRequest(
    repository: Repository,
    request: ICopilotAssistedCommitRequest
  ): Promise<ICopilotAssistedCommitRequest> {
    return this.appStore._prepareCopilotAssistedCommitRequest(
      repository,
      request
    )
  }

  /** Plan, validate, and await one Desktop-owned local assisted commit transaction. */
  public createCopilotAssistedCommits(
    repository: Repository,
    request: ICopilotAssistedCommitRequest
  ): Promise<AssistedCommitRunOutcome> {
    return this.appStore._createCopilotAssistedCommits(repository, request)
  }

  /** Cancel only the identified run; its owner awaits Git and verified recovery. */
  public cancelCopilotAssistedCommits(
    repository: Repository,
    runId: string
  ): void {
    this.appStore._cancelCopilotAssistedCommits(repository, runId)
  }

  /** Retry retained recovery, never rerun the model or create more commits. */
  public retryCopilotAssistedCommitRecovery(
    repository: Repository,
    runId: string
  ): Promise<void> {
    return this.appStore._retryCopilotAssistedCommitRecovery(repository, runId)
  }

  /** Retry only the frozen push intent. Never plan, commit, or roll history back. */
  public retryCopilotAssistedCommitPush(
    repository: Repository,
    runId: string
  ): Promise<AssistedCommitRunOutcome | undefined> {
    return this.appStore._retryCopilotAssistedCommitPush(repository, runId)
  }

  /** Dismiss a settled error, but never abandon unresolved recovery ownership. */
  public dismissCopilotAssistedCommitError(
    repository: Repository,
    runId: string
  ): void {
    this.appStore._dismissCopilotAssistedCommitError(repository, runId)
  }

  /**
   * Set the commit summary and description for a work-in-progress
   * commit in the changes view for a particular repository.
   */
  public setCommitMessage(
    repository: Repository,
    message: ICommitMessage
  ): Promise<void> {
    return this.appStore._setCommitMessage(repository, message)
  }

  public promptOverrideWithGeneratedCommitMessage(
    repository: Repository,
    filesSelected: ReadonlyArray<WorkingDirectoryFileChange>
  ) {
    return this.appStore._promptOverrideWithGeneratedCommitMessage(
      repository,
      filesSelected
    )
  }

  public updateCommitMessageGenerationDisclaimerLastSeen() {
    return this.appStore._updateCommitMessageGenerationDisclaimerLastSeen()
  }

  public generateCommitMessage(
    repository: Repository,
    filesSelected: ReadonlyArray<WorkingDirectoryFileChange>
  ) {
    return this.appStore._generateCommitMessage(repository, filesSelected)
  }

  public cancelGenerateCommitMessage(repository: Repository) {
    return this.appStore._cancelGenerateCommitMessage(repository)
  }

  /**
   * Use Copilot to analyze and suggest resolutions for conflicts
   * from merge, rebase, or cherry-pick operations.
   */
  public resolveConflictsWithCopilot(
    repository: Repository,
    onProgress?: (progress: IConflictResolutionProgress) => void
  ): Promise<{
    readonly resolutions: ReadonlyArray<IFileResolution>
    readonly summary: ICopilotResolutionSummary
  } | null> {
    return this.appStore._resolveConflictsWithCopilot(repository, onProgress)
  }

  /**
   * Start the full Copilot conflict resolution flow: call the API and
   * transition to the result dialog.
   */
  public startCopilotConflictResolution(repository: Repository): Promise<void> {
    return this.appStore._startCopilotConflictResolution(repository)
  }

  /**
   * Cancel the in-flight Copilot conflict resolution, tearing down the
   * underlying SDK turn immediately rather than letting it run to completion.
   */
  public abortCopilotConflictResolution(repository: Repository): void {
    return this.appStore._abortCopilotConflictResolution(repository)
  }

  /**
   * User-facing entry point invoked from the manual conflicts dialog's
   * "Resolve with Copilot" button. Handles account-availability check,
   * first-click tracking, and the AI-tool disclaimer popup before
   * transitioning to the loading interstitial.
   */
  public attemptCopilotConflictResolution(
    repository: Repository
  ): Promise<void> {
    return this.appStore._attemptCopilotConflictResolution(repository)
  }

  public updateCopilotConflictResolutionDisclaimerLastSeen() {
    return this.appStore._updateCopilotConflictResolutionDisclaimerLastSeen()
  }

  /**
   * Write Copilot-resolved file contents to disk and stage them.
   * Called when the user confirms the resolutions from the result dialog.
   */
  public applyCopilotConflictResolutions(
    repository: Repository
  ): Promise<void> {
    return this.appStore._applyCopilotConflictResolutions(repository)
  }

  /** Open the selected checkout in the GitHub Copilot app. */
  public async openInCopilotApp(repositoryPath: string): Promise<void> {
    this.statsStore.increment('openInCopilotAppCount')

    try {
      await this.appStore._openInCopilotApp(repositoryPath)
    } catch (error) {
      await this.postError(error)
    }
  }

  /** Set the configured GitHub Copilot app path used for repository handoff. */
  public setCopilotAppPath(path: string | null): Promise<void> {
    return this.appStore._setCopilotAppPath(path)
  }

  /** Set the selected Copilot model for a specific feature. */
  public setSelectedCopilotModel(
    account: Account,
    feature: CopilotFeature,
    model: string | null
  ) {
    return this.appStore._setSelectedCopilotModel(account, feature, model)
  }

  /** Replace all account-scoped Copilot model selections at once. */
  public setSelectedCopilotModelsByAccount(
    modelsByAccount: CopilotModelSelectionsByAccount
  ) {
    return this.appStore._setSelectedCopilotModelsByAccount(modelsByAccount)
  }

  public setAlwaysUseCopilotForConflictResolution(value: boolean): void {
    this.appStore._setAlwaysUseCopilotForConflictResolution(value)
  }

  /** Fetch the list of available Copilot models from the SDK. */
  public fetchCopilotModels(): Promise<void> {
    return this.appStore._fetchCopilotModels()
  }

  /** Fetch Copilot quota usage snapshots from the SDK. */
  public fetchCopilotQuotaSnapshots(): Promise<void> {
    return this.appStore._fetchCopilotQuotaSnapshots()
  }

  /**
   * Add a new BYOK Copilot provider. The secret (API key / bearer token)
   * is stored separately in the OS keychain.
   */
  public async addCopilotBYOKProvider(
    provider: IBYOKProvider,
    secret: string | null
  ): Promise<void> {
    try {
      await this.appStore._addCopilotBYOKProvider(provider, secret)
    } catch (e) {
      log.error(`Error adding BYOK Copilot provider '${provider.name}'`, e)
      this.postError(e)
    }
  }

  /**
   * Update a BYOK Copilot provider. Pass `secret = undefined` to leave the
   * stored secret untouched, `null` to clear it, or a string to overwrite it.
   */
  public async updateCopilotBYOKProvider(
    provider: IBYOKProvider,
    secret: string | null | undefined
  ): Promise<void> {
    try {
      await this.appStore._updateCopilotBYOKProvider(provider, secret)
    } catch (e) {
      log.error(`Error updating BYOK Copilot provider '${provider.name}'`, e)
      this.postError(e)
    }
  }

  /** Remove a BYOK Copilot provider and its stored secret. */
  public async deleteCopilotBYOKProvider(id: string): Promise<void> {
    try {
      await this.appStore._deleteCopilotBYOKProvider(id)
    } catch (e) {
      log.error(`Error deleting BYOK Copilot provider '${id}'`, e)
      this.postError(e)
    }
  }
}
