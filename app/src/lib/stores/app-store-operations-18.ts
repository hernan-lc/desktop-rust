import { IBYOKProvider } from '../copilot/byok'
import { Branch } from '../../models/branch'
import { CloningRepository } from '../../models/cloning-repository'
import { setPreferAbsoluteDates } from '../../models/formatting-preferences'
import { CommitOneLine } from '../../models/commit'
import { PullRequest } from '../../models/pull-request'
import {
  Repository,
  isRepositoryWithGitHubRepository,
  RepositoryWithGitHubRepository,
} from '../../models/repository'
import { TipState } from '../../models/tip'
import { withRepositoryGitOperation } from '../git/repository-operation'
import { Popup, PopupType } from '../../models/popup'
import {
  API,
  IAPIComment,
  IAPICreatePushProtectionBypassResponse,
} from '../api'
import { IFileListFilterState, IMultiCommitOperationState } from '../app-state'
import { assertNever } from '../fatal-error'
import { checkoutBranch, GitResetMode, reset } from '../git'
import { setBoolean } from '../local-storage'
import { Banner, BannerType } from '../../models/banner'
import {
  abortCherryPick,
  cherryPick,
  CherryPickResult,
  isCherryPickHeadFound,
} from '../git/cherry-pick'
import { MultiCommitOperationKind } from '../../models/multi-commit-operation'
import { IRefCheck } from '../ci-checks/ci-checks'
import { ValidNotificationPullRequestReview } from '../valid-notification-pull-request-review'
import { BypassReasonType } from '../../ui/secret-scanning/bypass-push-protection-dialog'
import { showChangesFilterKey } from './app-store-constants'
import { AppStoreOperations17 } from './app-store-operations-17'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations18 extends AppStoreOperations17 {
  public async _showCreateForkDialog(
    repository: RepositoryWithGitHubRepository
  ) {
    const account = await this._ensureRepositoryAccount(repository)
    if (account === undefined) {
      return
    }
    const current = await this._getCurrentRepository(repository)
    if (!isRepositoryWithGitHubRepository(current)) {
      return
    }
    await this._showPopup({
      type: PopupType.CreateFork,
      repository: current,
      account,
    })
  }

  public async _cherryPick(
    repository: Repository,
    commits: ReadonlyArray<CommitOneLine>
  ): Promise<CherryPickResult> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.cherryPickCore(repository, commits)
      )
    })
  }

  protected async cherryPickCore(
    repository: Repository,
    commits: ReadonlyArray<CommitOneLine>
  ): Promise<CherryPickResult> {
    if (commits.length === 0) {
      log.error('[_cherryPick] - Unable to cherry-pick. No commits provided.')
      return CherryPickResult.UnableToStart
    }

    const orderedCommits = this.orderCommitsByHistory(repository, commits)

    await this._refreshRepository(repository)

    const progressCallback =
      this.getMultiCommitOperationProgressCallBack(repository)
    const gitStore = this.gitStoreCache.get(repository)
    const tip = gitStore.tip
    const expected =
      tip.kind === TipState.Valid
        ? { head: tip.branch.tip.sha, branch: tip.branch.ref }
        : tip.kind === TipState.Detached
          ? { head: tip.currentSha, branch: null }
          : undefined
    const result = await gitStore.performFailableOperation(() =>
      cherryPick(repository, orderedCommits, progressCallback, expected)
    )

    return result || CherryPickResult.Error
  }

  public async _clearCherryPickingHead(
    repository: Repository,
    sourceBranch: Branch | null
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.clearCherryPickingHeadCore(repository, sourceBranch)
      )
    })
  }

  protected async clearCherryPickingHeadCore(
    repository: Repository,
    sourceBranch: Branch | null
  ): Promise<void> {
    if (!isCherryPickHeadFound(repository)) {
      return
    }

    const gitStore = this.gitStoreCache.get(repository)
    await gitStore.performFailableOperation(() => abortCherryPick(repository))

    await this.checkoutBranchIfNotNull(repository, sourceBranch)

    return this._refreshRepository(repository)
  }

  public async _undoMultiCommitOperation(
    mcos: IMultiCommitOperationState,
    repository: Repository,
    commitsCount: number
  ): Promise<boolean> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.undoMultiCommitOperationCore(mcos, repository, commitsCount)
      )
    })
  }

  protected async undoMultiCommitOperationCore(
    mcos: IMultiCommitOperationState,
    repository: Repository,
    commitsCount: number
  ): Promise<boolean> {
    const {
      branchesState,
      multiCommitOperationUndoState,
      changesState: { workingDirectory },
    } = this.repositoryStateCache.get(repository)
    const { operationDetail } = mcos
    const { kind } = operationDetail

    if (multiCommitOperationUndoState === null) {
      log.error(
        `[_undoMultiCommitOperation] - Could not undo ${kind}. There is no undo info available.`
      )
      return false
    }

    const { undoSha, branchName } = multiCommitOperationUndoState

    if (workingDirectory.files.length > 0) {
      log.error(
        `[_undoMultiCommitOperation] - Could not undo ${kind}. This would delete the local changes that exist on the branch.`
      )
      return false
    }

    const { tip } = branchesState
    if (tip.kind !== TipState.Valid || tip.branch.name !== branchName) {
      log.error(
        `[_undoMultiCommitOperation] - Could not undo ${kind}.  User no longer on branch the ${kind} occurred on.`
      )
      return false
    }

    if (undoSha === null) {
      log.error('[_undoMultiCommitOperation] - Could not determine undo sha')
      return false
    }

    // If a new branch is created as part of the cherry-pick,
    // We just want to delete it, no need to reset it.
    if (
      operationDetail.kind === MultiCommitOperationKind.CherryPick &&
      operationDetail.branchCreated
    ) {
      const gitStore = this.gitStoreCache.get(repository)
      const result = await gitStore.performFailableOperation(async () => {
        const target =
          operationDetail.sourceBranch ??
          this.getBranchToCheckoutAfterDelete(tip.branch, repository)
        if (target === null)
          throw new Error('No branch is available to check out before undo')
        await checkoutBranch(repository, target, gitStore.currentRemote)
        await this.deleteLocalBranchAndUpstreamBranch(
          repository,
          tip.branch,
          false
        )
        return true
      })
      await this._refreshRepository(repository).catch(error =>
        log.warn('Could not refresh after undoing branch creation', error)
      )
      return result === true
    }

    const gitStore = this.gitStoreCache.get(repository)
    const result = await gitStore.performFailableOperation(() =>
      reset(repository, GitResetMode.Hard, undoSha)
    )

    if (result !== true) {
      return false
    }

    let banner: Banner

    switch (kind) {
      case MultiCommitOperationKind.Squash:
        banner = {
          type: BannerType.SquashUndone,
          commitsCount,
        }
        break
      case MultiCommitOperationKind.Reorder:
        banner = {
          type: BannerType.ReorderUndone,
          commitsCount,
        }
        break
      case MultiCommitOperationKind.CherryPick:
        const sourceBranch =
          operationDetail.kind === MultiCommitOperationKind.CherryPick
            ? operationDetail.sourceBranch
            : null
        await this.checkoutBranchIfNotNull(repository, sourceBranch)
        banner = {
          type: BannerType.CherryPickUndone,
          targetBranchName: branchName,
          countCherryPicked: commitsCount,
        }
        break
      case MultiCommitOperationKind.Rebase:
      case MultiCommitOperationKind.Merge:
        throw new Error(
          `Unexpected multi commit operation kind to undo ${kind}`
        )
      default:
        assertNever(kind, `Unsupported multi operation kind to undo ${kind}`)
    }

    this._setBanner(banner)

    await this._loadStatus(repository)

    const stateAfter = this.repositoryStateCache.get(repository)
    // Cherry-pick doesn't require a force push but squash and reorder may. (rebase, merge not supported)
    if (
      stateAfter.branchesState.tip.kind === TipState.Valid &&
      kind !== MultiCommitOperationKind.CherryPick
    ) {
      this._addBranchToForcePushList(
        repository,
        stateAfter.branchesState.tip,
        tip.branch.tip.sha
      )
    }

    await this._refreshRepository(repository)

    return true
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public onChecksFailedNotification = async (
    repository: RepositoryWithGitHubRepository,
    pullRequest: PullRequest,
    checks: ReadonlyArray<IRefCheck>
  ) => {
    const selectedRepository =
      this.selectedRepository ?? (await this._selectRepository(repository))

    const popup: Popup = {
      type: PopupType.PullRequestChecksFailed,
      pullRequest,
      repository,
      shouldChangeRepository: true,
      checks,
    }

    // If the repository doesn't match the one from the notification, just show
    // the popup which will suggest to switch to that repo.
    if (
      selectedRepository === null ||
      selectedRepository.hash !== repository.hash
    ) {
      this.statsStore.increment('checksFailedDialogOpenCount')
      return this._showPopup(popup)
    }

    const state = this.repositoryStateCache.get(repository)

    const { branchesState } = state
    const { tip } = branchesState
    const currentBranch = tip.kind === TipState.Valid ? tip.branch : null

    if (currentBranch !== null && currentBranch.name === pullRequest.head.ref) {
      // If it's the same branch, just show the existing CI check run popover
      this._setShowCIStatusPopover(true)
    } else {
      this.statsStore.increment('checksFailedDialogOpenCount')

      // If there is no current branch or it's different than the PR branch,
      // show the checks failed dialog, but it won't offer to switch to the
      // repository.
      return this._showPopup({
        ...popup,
        shouldChangeRepository: false,
      })
    }
  }

  protected onPullRequestReviewSubmitNotification = async (
    repository: RepositoryWithGitHubRepository,
    pullRequest: PullRequest,
    review: ValidNotificationPullRequestReview
  ) => {
    const selectedRepository =
      this.selectedRepository ?? (await this._selectRepository(repository))

    const state = this.repositoryStateCache.get(repository)

    const { branchesState } = state
    const { tip } = branchesState
    const currentBranch = tip.kind === TipState.Valid ? tip.branch : null

    return this._showPopup({
      type: PopupType.PullRequestReview,
      shouldCheckoutBranch:
        currentBranch !== null && currentBranch.name !== pullRequest.head.ref,
      shouldChangeRepository:
        selectedRepository === null ||
        selectedRepository.hash !== repository.hash,
      review,
      pullRequest,
      repository,
    })
  }

  protected onPullRequestCommentNotification = async (
    repository: RepositoryWithGitHubRepository,
    pullRequest: PullRequest,
    comment: IAPIComment
  ) => {
    const selectedRepository =
      this.selectedRepository ?? (await this._selectRepository(repository))

    const state = this.repositoryStateCache.get(repository)

    const { branchesState } = state
    const { tip } = branchesState
    const currentBranch = tip.kind === TipState.Valid ? tip.branch : null

    return this._showPopup({
      type: PopupType.PullRequestComment,
      shouldCheckoutBranch:
        currentBranch !== null && currentBranch.name !== pullRequest.head.ref,
      shouldChangeRepository:
        selectedRepository === null ||
        selectedRepository.hash !== repository.hash,
      comment,
      pullRequest,
      repository,
    })
  }

  public async _addCopilotBYOKProvider(
    provider: IBYOKProvider,
    secret: string | null
  ): Promise<void> {
    return this.copilotByok.addProvider(provider, secret)
  }

  /**
   * Updates a BYOK provider in place. Pass `secret = undefined` to leave the
   * stored secret untouched, `null` to clear it, or a string to overwrite it.
   *
   * This shouldn't be called directly. See 'Dispatcher'.
   */
  public async _updateCopilotBYOKProvider(
    provider: IBYOKProvider,
    secret: string | null | undefined
  ): Promise<void> {
    return this.copilotByok.updateProvider(provider, secret)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _deleteCopilotBYOKProvider(id: string): Promise<void> {
    return this.copilotByok.deleteProvider(id)
  }

  /**
   * Drops any per-feature model selection that points at a BYOK
   * provider/model that no longer exists, or at a Copilot model that is
   * no longer offered by the loaded model list. Copilot selections are
   * only scrubbed once we have a definitive model list (i.e. the list has
   * been fetched at least once); while still loading we leave them alone
   * so a transient empty list doesn't downgrade valid selections.
   */

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _fetchCopilotModels(): Promise<void> {
    return this.copilotModelsProjection.fetchForCurrentAccounts()
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _fetchCopilotQuotaSnapshots(): Promise<void> {
    return this.copilotQuotaProjection.fetchForCurrentAccounts()
  }

  public _setPreferAbsoluteDates(value: boolean) {
    if (value !== this.preferAbsoluteDates) {
      this.preferAbsoluteDates = value
      setPreferAbsoluteDates(value)
      this.emitUpdate()
    }
  }

  public _updateFileListFilter(
    repository: Repository,
    filterUpdate: Partial<IFileListFilterState>
  ) {
    this.repositoryStateCache.updateChangesState(repository, state => ({
      fileListFilter: {
        ...state.fileListFilter,
        ...filterUpdate,
      },
    }))
    this.emitUpdate()
  }

  public _setChangesListFilterText(repository: Repository, filterText: string) {
    this._updateFileListFilter(repository, { filterText })
  }

  public _setIncludedChangesInCommitFilter(
    repository: Repository,
    isIncludedInCommit: boolean
  ) {
    this._updateFileListFilter(repository, { isIncludedInCommit })
  }

  public _setFilterNewFiles(repository: Repository, isNewFile: boolean) {
    this._updateFileListFilter(repository, { isNewFile })
  }

  public _setFilterModifiedFiles(
    repository: Repository,
    isModifiedFile: boolean
  ) {
    this._updateFileListFilter(repository, { isModifiedFile })
  }

  public _setFilterDeletedFiles(
    repository: Repository,
    isDeletedFile: boolean
  ) {
    this._updateFileListFilter(repository, { isDeletedFile })
  }

  public _setFilterExcludedFiles(
    repository: Repository,
    isExcludedFromCommit: boolean
  ) {
    this._updateFileListFilter(repository, { isExcludedFromCommit })
  }

  public async _createPushProtectionBypass(
    reason: BypassReasonType,
    placeholderId: string,
    bypassURL: string
  ): Promise<IAPICreatePushProtectionBypassResponse | null> {
    const repository = this.selectedRepository
    if (
      repository === null ||
      repository instanceof CloningRepository ||
      isRepositoryWithGitHubRepository(repository) === false
    ) {
      log.error('[_createPushProtectionBypass] - No GitHub repository selected')
      return null
    }

    const { endpoint, name, owner } = repository.gitHubRepository

    const account = await this._ensureRepositoryAccount(repository)

    if (account === undefined) {
      log.error(
        `[_createPushProtectionBypass] - No account found for endpoint - ${endpoint}`
      )
      return null
    }

    const api = API.fromAccount(account)

    return api.createPushProtectionBypass(
      owner.login,
      name,
      reason,
      placeholderId,
      bypassURL
    )
  }

  public _toggleChangesFilterVisibility() {
    this.showChangesFilter = !this.showChangesFilter
    setBoolean(showChangesFilterKey, this.showChangesFilter)
    this.updateMenuLabelsForSelectedRepository()
    this.emitUpdate()
  }
}
