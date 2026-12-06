import type {
  CopilotFeature,
  CopilotModelSelectionsByAccount,
} from './copilot-store'
import {
  CommitMessageGenerationCancelledError,
  getCopilotGHHost,
  getCleanedEnforcedRuleDescriptions,
} from './copilot-store'
import { backend } from '../../backend/client'
import {
  getReviewedCopilotLines,
  getWholeFileCopilotSelection,
} from '../copilot/commit-selection'
import { getBYOKSecret, parseModelKey } from '../copilot/byok'
import type {
  CopilotModelRequest,
  CopilotProviderConfig,
} from './copilot-store'
import { Account } from '../../models/account'
import { DiffSelectionType } from '../../models/diff'
import { Repository } from '../../models/repository'
import {
  WorkingDirectoryFileChange,
  AppFileStatusKind,
} from '../../models/status'
import { PopupType } from '../../models/popup'
import { API } from '../api'
import {
  getAccountForCommitMessageGeneration,
  getAccountForCopilotConflictResolution,
} from '../get-account-for-repository'
import { getFilesDiffText } from '../git'
import { setBoolean } from '../local-storage'
import {
  enableCopilotConflictResolution,
  enableCopilotSdkCommitMessageGeneration,
} from '../feature-flag'
import { getConflictedFiles } from '../status'
import {
  CopilotConflictResolutionError,
  CopilotConflictResolutionFailureStage,
} from '../copilot-conflict-resolution-error'
import { ErrorWithMetadata } from '../error-with-metadata'
import { offsetFromNow } from '../offset-from'
import { startTimer } from '../../ui/lib/timing'
import {
  selectReferencedContext,
  fallbackReferencedContext,
  IConflictResolutionProgress,
  ICopilotResolutionSummary,
  IFileResolution,
  ICopilotSkippedFile,
} from '../copilot-conflict-resolution'
import {
  underlineLinksKey,
  showDiffCheckMarksKey,
  alwaysShowWorktreeListKey,
} from './app-store-constants'
import { AppStoreOperations10 } from './app-store-operations-10'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations11 extends AppStoreOperations10 {
  public async _promptOverrideWithGeneratedCommitMessage(
    repository: Repository,
    filesSelected: ReadonlyArray<WorkingDirectoryFileChange>
  ): Promise<void> {
    if (!this.confirmCommitMessageOverride) {
      // If user has disabled the confirmation, directly generate commit message
      await this._generateCommitMessage(repository, filesSelected)
      return
    }

    return this._showPopup({
      type: PopupType.GenerateCommitMessageOverrideWarning,
      repository,
      filesSelected,
    })
  }

  public async _generateCommitMessage(
    repository: Repository,
    filesSelected: ReadonlyArray<WorkingDirectoryFileChange>
  ): Promise<boolean> {
    const account = getAccountForCommitMessageGeneration(
      this.accounts,
      repository
    )

    if (!account) {
      return false
    }

    this._setCommitMessageGenerationButtonClicked()

    if (
      !this.commitMessageGenerationDisclaimerLastSeen ||
      offsetFromNow(-30, 'days') >
        this.commitMessageGenerationDisclaimerLastSeen
    ) {
      await this._showPopup({
        type: PopupType.GenerateCommitMessageDisclaimer,
        repository,
        filesSelected,
      })
      return false
    }

    return this.withIsGeneratingCommitMessage(repository, async signal => {
      try {
        // If user is amending a commit, we want to use the commit
        // to amend as the base for the commit message generation.
        const commitToAmend =
          this.repositoryStateCache.get(repository)?.commitToAmend?.sha ??
          undefined
        const sdkEnabled = enableCopilotSdkCommitMessageGeneration(account)
        const partialFiles = filesSelected.filter(
          file =>
            file.selection.getSelectionType() === DiffSelectionType.Partial
        )
        const partialBases = partialFiles.map(
          file =>
            this.assistedCommits.selections.getBasis(file.selection)
              ?.displayedDiff ??
            this.assistedCommits.selections.getRestored(file.selection)
              ?.displayedDiff
        )
        const selection = getWholeFileCopilotSelection(
          filesSelected.filter(
            file =>
              file.selection.getSelectionType() !== DiffSelectionType.Partial
          )
        )
        const useNative =
          sdkEnabled &&
          selection !== null &&
          partialFiles.every(
            (file, index) =>
              file.status.kind !== AppFileStatusKind.Conflicted &&
              file.status.submoduleStatus === undefined &&
              partialBases[index] !== undefined
          )
        const request = sdkEnabled
          ? await this.resolveCopilotModelRequest(
              this.copilotSelections.getSelected(account)[
                'commit-message-generation'
              ] ?? null
            )
          : null
        const rules =
          this.repositoryStateCache
            .get(repository)
            ?.changesState.currentRepoRulesInfo?.commitMessagePatterns.getRules() ??
          []

        let response: { readonly title: string; readonly description: string }
        if (useNative && selection !== null) {
          if (
            selection.paths.length === 0 &&
            selection.removePaths.length === 0 &&
            partialFiles.length === 0 &&
            !commitToAmend
          ) {
            return false
          }
          const restored = filesSelected
            .filter(
              file =>
                file.selection.getSelectionType() !== DiffSelectionType.None
            )
            .map(file =>
              this.assistedCommits.selections.getRestored(file.selection)
            )
            .filter(value => value !== undefined)
          const expectedHead = restored[0]?.head
          if (expectedHead !== undefined) {
            if (
              restored.some(
                value =>
                  value.head.ref !== expectedHead.ref ||
                  value.head.sha !== expectedHead.sha
              )
            ) {
              throw new Error(
                'Restored selections belong to different repository states. Review and reselect the changes.'
              )
            }
          }
          const model =
            request?.kind === 'byok'
              ? {
                  modelId: request.modelId,
                  reasoningEffort: request.reasoningEffort,
                }
              : await this.copilotStore.resolveCommitMessageModel(
                  account,
                  request,
                  signal
                )
          const partialSelections = []
          for (const [index, file] of partialFiles.entries()) {
            const displayed = partialBases[index]
            if (displayed === undefined) {
              throw new Error(
                'The selected diff is no longer available. Review and reselect its lines.'
              )
            }
            const preview = await backend().copilotCommitDiffForRepository(
              repository.path,
              file.path,
              { signal },
              file.status.kind === AppFileStatusKind.Renamed
                ? file.status.oldPath
                : undefined
            )
            partialSelections.push({
              path: file.path,
              ...(file.status.kind === AppFileStatusKind.Renamed
                ? { original_path: file.status.oldPath }
                : {}),
              basis: preview.basis,
              lines: getReviewedCopilotLines(file, displayed, preview),
            })
          }
          if (expectedHead !== undefined) {
            await this.assistedCommits.selections.verifyRestored(
              repository,
              filesSelected
            )
          }
          const result = await backend().copilotGenerateForRepository(
            repository.path,
            {
              source: 'working_tree',
              paths: selection.paths,
              remove_paths: selection.removePaths,
              partial_selections: partialSelections,
              amend_head: commitToAmend,
              ...(expectedHead === undefined
                ? {}
                : { expected_head: expectedHead }),
              rule_descriptions: getCleanedEnforcedRuleDescriptions(rules),
              account: {
                host: getCopilotGHHost(account) ?? 'github.com',
                login: account.login,
                id: account.id,
              },
              model: model.modelId,
              reasoning_effort: model.reasoningEffort,
              ...(request?.kind === 'byok'
                ? {
                    timeout_ms:
                      request.timeoutMs === undefined
                        ? undefined
                        : Math.ceil(request.timeoutMs),
                    provider: {
                      type: request.provider.type ?? 'openai',
                      baseUrl: request.provider.baseUrl,
                      wireApi: request.provider.wireApi,
                      apiKey: request.provider.apiKey,
                      bearerToken: request.provider.bearerToken,
                      ...(request.provider.azure?.apiVersion === undefined
                        ? {}
                        : {
                            azure: {
                              apiVersion: request.provider.azure.apiVersion,
                            },
                          }),
                    },
                  }
                : {}),
            },
            { signal }
          )
          response = { title: result.summary, description: result.description }
        } else {
          const diff = await getFilesDiffText(
            repository,
            filesSelected,
            commitToAmend ? `${commitToAmend}^` : undefined
          )
          if (!diff) {
            return false
          }
          response = sdkEnabled
            ? await this.copilotStore.generateCommitMessage(
                account,
                diff,
                repository.path,
                request,
                rules,
                signal
              )
            : await API.fromAccount(account).getDiffChangesCommitMessage(diff)
        }

        if (signal.aborted) {
          return false
        }

        this._setCommitMessage(repository, {
          summary: response.title,
          description: response.description,
          timestamp: Date.now(),
          generatedByCopilot: true,
        })

        this.statsStore.increment('generateCommitMessageCount')
      } catch (e) {
        if (
          signal.aborted ||
          e instanceof CommitMessageGenerationCancelledError
        ) {
          return false
        }

        this.emitError(
          new ErrorWithMetadata(e, {
            repository,
          })
        )
        return false
      }

      return true
    })
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _resolveConflictsWithCopilot(
    repository: Repository,
    onProgress?: (progress: IConflictResolutionProgress) => void,
    signal?: AbortSignal
  ): Promise<{
    readonly resolutions: ReadonlyArray<IFileResolution>
    readonly summary: ICopilotResolutionSummary
    readonly skippedFiles: ReadonlyArray<ICopilotSkippedFile>
  } | null> {
    if (!enableCopilotConflictResolution()) {
      return null
    }

    const account = getAccountForCopilotConflictResolution(
      this.accounts,
      repository
    )
    if (!account) {
      return null
    }

    const totalTimer = startTimer('resolve conflicts with Copilot', repository)
    let failureStage: CopilotConflictResolutionFailureStage = 'gather-context'

    try {
      const state = this.repositoryStateCache.get(repository)
      const { conflictState } = state.changesState

      if (conflictState === null) {
        log.warn(
          'AppStore: resolveConflictsWithCopilot called with no active conflict state'
        )
        this.statsStore.increment(
          'copilotConflictResolutionNoConflictStateCount'
        )
        return null
      }

      const labelsTimer = startTimer('gather conflict labels', repository)
      const labels = await this.getConflictLabelsAndRefs(
        repository,
        conflictState,
        state.multiCommitOperationState
      )
      labelsTimer.done()

      const conflictedFiles = getConflictedFiles(
        state.changesState.workingDirectory,
        conflictState.manualResolutions
      )

      if (conflictedFiles.length === 0) {
        log.warn(
          'AppStore: resolveConflictsWithCopilot called with no conflicted files'
        )
        this.statsStore.increment(
          'copilotConflictResolutionNoConflictedFilesCount'
        )
        return null
      }

      log.info(
        `[Timing] resolving ${conflictedFiles.length} conflicted file(s)`
      )

      const context = await this.gatherConflictResolutionContext(
        repository,
        labels,
        conflictedFiles,
        state
      )

      const resolveTimer = startTimer(
        'copilotStore.resolveConflicts',
        repository
      )
      failureStage = 'resolve-model'
      const modelRequest = await this.resolveCopilotModelRequest(
        this.copilotSelections.getSelected(account)['conflict-resolution'] ??
          null
      )
      try {
        const result = await this.copilotStore.resolveConflicts(
          account,
          context,
          repository.path,
          modelRequest,
          onProgress,
          signal
        )
        failureStage = 'process-result'

        // The model can only cite data we placed in the prompt, so resolving
        // its references is a simple lookup against the gathered context —
        // no re-fetching or re-hydration required. When the model cites
        // nothing, fall back to the most informative item we gathered so the
        // "Context" list always traces the conflict to at least one source.
        const cited = selectReferencedContext(result.references, context)
        const references =
          cited.length > 0 ? cited : fallbackReferencedContext(context)

        // Files Copilot declined to resolve (too large, unreadable, no
        // parseable markers, etc.) so the result dialog can surface them for
        // manual resolution.
        const skippedFiles = context.files.flatMap(f =>
          f.skippedReason !== undefined
            ? [{ path: f.path, reason: f.skippedReason }]
            : []
        )

        if (
          result.resolutions.length === 0 &&
          skippedFiles.length === context.files.length
        ) {
          this.statsStore.increment(
            'copilotConflictResolutionAllFilesSkippedCount'
          )
        }

        return {
          resolutions: result.resolutions,
          summary: {
            markdown: result.summary,
            ourLabel: labels.ourLabel,
            theirLabel: labels.theirLabel,
            references,
          },
          skippedFiles,
        }
      } finally {
        resolveTimer.done()
      }
    } catch (e) {
      // A user-initiated cancellation isn't a failure — don't log it as one.
      if (signal?.aborted) {
        log.info('AppStore: Copilot conflict resolution aborted by user')
        return null
      }
      // Propagate real failures so the caller can surface the underlying error
      // instead of a generic "no results" message.
      log.warn('AppStore: Copilot conflict resolution failed', e)
      throw e instanceof CopilotConflictResolutionError
        ? e
        : new CopilotConflictResolutionError(e, failureStage)
    } finally {
      totalTimer.done()
    }
  }

  public _appFocusedElementChanged() {
    this.uiChrome.appFocusedElementChanged()
  }

  public _updateUnderlineLinks(underlineLinks: boolean) {
    if (underlineLinks !== this.underlineLinks) {
      this.underlineLinks = underlineLinks
      setBoolean(underlineLinksKey, underlineLinks)
      this.emitUpdate()
    }
  }

  public _updateShowDiffCheckMarks(showDiffCheckMarks: boolean) {
    if (showDiffCheckMarks !== this.showDiffCheckMarks) {
      this.showDiffCheckMarks = showDiffCheckMarks
      setBoolean(showDiffCheckMarksKey, showDiffCheckMarks)
      this.emitUpdate()
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _setAlwaysShowWorktreeList(alwaysShowWorktreeList: boolean) {
    if (alwaysShowWorktreeList !== this.alwaysShowWorktreeList) {
      this.alwaysShowWorktreeList = alwaysShowWorktreeList
      setBoolean(alwaysShowWorktreeListKey, alwaysShowWorktreeList)
      this.updateResizableConstraints()
      this.emitUpdate()
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _setSelectedCopilotModel(
    account: Account,
    feature: CopilotFeature,
    model: string | null
  ) {
    this.copilotSelections.setSelectedModel(account, feature, model)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _setSelectedCopilotModelsByAccount(
    modelsByAccount: CopilotModelSelectionsByAccount
  ) {
    this.copilotSelections.setAll(modelsByAccount)
  }

  protected async resolveCopilotModelRequest(
    selection: string | null
  ): Promise<CopilotModelRequest> {
    if (selection === null) {
      return { kind: 'copilot', modelId: null }
    }

    const key = parseModelKey(selection)
    if (key.kind === 'copilot') {
      return {
        kind: 'copilot',
        modelId: key.modelId === '' ? null : key.modelId,
      }
    }

    const provider = this.copilotByok.all.find(p => p.id === key.providerId)
    const model = provider?.models.find(m => m.id === key.modelId)
    if (provider === undefined || model === undefined) {
      // Selection points at a deleted provider/model; fall back to default.
      return { kind: 'copilot', modelId: null }
    }

    let secret: string | null = null
    if (provider.authKind !== 'none') {
      try {
        secret = await getBYOKSecret(provider.id)
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        throw new Error(
          `Could not read the credential for the custom Copilot provider ` +
            `'${provider.name}' from the OS keychain: ${message}`
        )
      }
    }

    if (provider.authKind !== 'none' && (secret === null || secret === '')) {
      throw new Error(
        `No ${
          provider.authKind === 'bearer' ? 'bearer token' : 'API key'
        } is stored for the custom Copilot provider '${provider.name}'. ` +
          `Open Settings → Copilot → Providers and re-enter the credential.`
      )
    }

    const providerConfig: CopilotProviderConfig = {
      type: provider.type,
      baseUrl: provider.baseUrl,
      ...(provider.wireApi ? { wireApi: provider.wireApi } : {}),
      ...(provider.type === 'azure' && provider.azureApiVersion
        ? { azure: { apiVersion: provider.azureApiVersion } }
        : {}),
      ...(secret !== null && provider.authKind === 'apiKey'
        ? { apiKey: secret }
        : {}),
      ...(secret !== null && provider.authKind === 'bearer'
        ? { bearerToken: secret }
        : {}),
    }

    return {
      kind: 'byok',
      modelId: model.id,
      provider: providerConfig,
      ...(model.reasoningEffort !== undefined
        ? { reasoningEffort: model.reasoningEffort }
        : {}),
      ...(provider.requestTimeoutSeconds !== undefined &&
      provider.requestTimeoutSeconds > 0
        ? { timeoutMs: provider.requestTimeoutSeconds * 1000 }
        : {}),
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */
}
