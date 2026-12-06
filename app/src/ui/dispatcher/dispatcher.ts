import { Disposable } from 'event-kit'
import type {
  IRemoteBranchDeletionReview,
  IRemoteBranchDeletionResult,
} from '../../backend/client'
import { backend } from '../../backend/client'
import { IAPIOrganization, IAPIFullRepository } from '../../lib/api'
import { Foldout, FoldoutType, RepositorySectionTab } from '../../lib/app-state'
import { assertNever, fatalError } from '../../lib/fatal-error'
import { IAddWorktreeOptions } from '../../lib/git'
import { URLActionType } from '../../lib/parse-app-url'
import { StatsStore } from '../../lib/stats'
import { AppStore } from '../../lib/stores/app-store'
import { RepositoryStateCache } from '../../lib/stores/repository-state-cache'
import { Account } from '../../models/account'
import { AppMenu, ExecutableMenuItem } from '../../models/app-menu'
import { UnknownAuthor } from '../../models/author'
import { Branch, IAheadBehind } from '../../models/branch'
import { BranchesTab } from '../../models/branches-tab'
import { CloneRepositoryTab } from '../../models/clone-repository-tab'
import { CloningRepository } from '../../models/cloning-repository'
import { CommitOneLine } from '../../models/commit'
import { FetchType } from '../../models/fetch'
import { PopupType } from '../../models/popup'
import {
  Repository,
  isRepositoryWithForkedGitHubRepository,
} from '../../models/repository'
import { RetryAction, RetryActionType } from '../../models/retry-actions'
import { CloneRepositoryOptions } from '../../models/clone-options'
import { BannerType } from '../../models/banner'
import {
  executeMenuItem,
  moveToApplicationsFolder,
  isWindowFocused,
} from '../main-process-proxy'
import { CommitStatusStore } from '../../lib/stores/commit-status-store'
import { UncommittedChangesStrategy } from '../../models/uncommitted-changes-strategy'
import { WorkflowPreferences } from '../../models/workflow-preferences'
import { DragElement } from '../../models/drag-drop'
import { UnreachableCommitsTab } from '../history/unreachable-commits-dialog'
import { ICustomIntegration } from '../../lib/custom-integration'
import { CLIAction } from '../../lib/cli-action'
import {
  IDeferredCheckout,
  IDeleteWorktreeOptions,
  WorktreeEntry,
} from '../../models/worktree'
import { RepositoryNavigation } from './repository-navigation'
import { DispatcherHistoryOperations } from './dispatcher-history-operations'

/**
 * An error handler function.
 *
 * If the returned {Promise} returns an error, it will be passed to the next
 * error handler. If it returns null, error propagation is halted.
 */
export type ErrorHandler = (
  error: Error,
  dispatcher: Dispatcher
) => Promise<Error | null>

/**
 * The Dispatcher acts as the hub for state. The StateHub if you will. It
 * decouples the consumer of state from where/how it is stored.
 */
export class Dispatcher extends DispatcherHistoryOperations {
  private readonly errorHandlers = new Array<ErrorHandler>()

  public incrementMetric: StatsStore['increment']

  private readonly repositoryNavigation: RepositoryNavigation

  public constructor(
    appStore: AppStore,
    repositoryStateManager: RepositoryStateCache,
    statsStore: StatsStore,
    commitStatusStore: CommitStatusStore
  ) {
    super(appStore, repositoryStateManager, statsStore, commitStatusStore)
    this.incrementMetric = statsStore.increment.bind(statsStore)
    this.repositoryNavigation = new RepositoryNavigation(
      appStore,
      repositoryStateManager,
      repository => this.selectRepository(repository),
      popup => this.showPopup(popup),
      (repository, branch) => this.checkoutBranch(repository, branch),
      (repository, worktree) => this.switchWorktree(repository, worktree),
      tab => this.changeCloneRepositoriesTab(tab)
    )
  }

  /** Load the initial state for the app. */
  public loadInitialState(): Promise<void> {
    return this.appStore.loadInitialState()
  }

  /**
   * Add the repositories at the given paths. If a path isn't a repository, then
   * this will post an error to that affect.
   */
  public addRepositories(
    paths: ReadonlyArray<string>
  ): Promise<ReadonlyArray<Repository>> {
    return this.appStore._addRepositories(paths)
  }

  /** Protect complete repository creation, including templates and initial commit. */
  public createRepository<T>(
    path: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return this.appStore._createRepository(path, operation)
  }

  /**
   * Add a tutorial repository.
   *
   * This method differs from the `addRepositories` method in that it
   * requires that the repository has been created on the remote and
   * set up to track it. Given that tutorial repositories are created
   * from the no-repositories blank slate it shouldn't be possible for
   * another repository with the same path to exist but in case that
   * changes in the future this method will set the tutorial flag on
   * the existing repository at the given path.
   */
  public addTutorialRepository(
    path: string,
    endpoint: string,
    apiRepository: IAPIFullRepository
  ) {
    return this.appStore._addTutorialRepository(path, endpoint, apiRepository)
  }

  /** Resume an already started onboarding tutorial */
  public resumeTutorial(repository: Repository) {
    return this.appStore._resumeTutorial(repository)
  }

  /** Suspend the onboarding tutorial and go to the no repositories blank slate view */
  public pauseTutorial(repository: Repository) {
    return this.appStore._pauseTutorial(repository)
  }

  /**
   * Remove the repositories represented by the given IDs from local storage.
   *
   * When `moveToTrash` is enabled, only the repositories that were successfully
   * deleted on disk are removed from the app. If some failed due to files being
   * open elsewhere, an error is thrown.
   */
  public async removeRepository(
    repository: Repository | CloningRepository,
    moveToTrash: boolean
  ): Promise<void> {
    return this.appStore._removeRepository(repository, moveToTrash)
  }

  /** Update the repository's `missing` flag. */
  public async updateRepositoryMissing(
    repository: Repository,
    missing: boolean
  ): Promise<Repository> {
    return this.appStore._updateRepositoryMissing(repository, missing)
  }

  /** Set the repository filter text. */
  public setRepositoryFilterText(text: string): Promise<void> {
    return this.appStore._setRepositoryFilterText(text)
  }

  /** Select the repository. */
  public selectRepository(
    repository: Repository | CloningRepository
  ): Promise<Repository | null> {
    return this.appStore._selectRepository(repository)
  }

  /** Change the selected section in the repository. */
  public changeRepositorySection(
    repository: Repository,
    section: RepositorySectionTab
  ): Promise<void> {
    return this.appStore._changeRepositorySection(repository, section)
  }

  /**
   * Refresh the commit author of a repository. Required after changing git's
   * user name or email address.
   */
  public async refreshAuthor(repository: Repository): Promise<void> {
    return this.appStore._refreshAuthor(repository)
  }

  /**
   * Close the popup with given id.
   */
  public closePopupById(popupId: number) {
    return this.appStore._closePopupById(popupId)
  }

  /** Show the foldout. This will close any current popup. */
  public showFoldout(foldout: Foldout): Promise<void> {
    return this.appStore._showFoldout(foldout)
  }

  /** Close the current foldout. If opening a new foldout use closeFoldout instead. */
  public closeCurrentFoldout(): Promise<void> {
    return this.appStore._closeCurrentFoldout()
  }

  /** Close the specified foldout */
  public closeFoldout(foldout: FoldoutType): Promise<void> {
    return this.appStore._closeFoldout(foldout)
  }

  /** Show the worktrees foldout */
  public showWorktreesFoldout(): Promise<void> {
    return this.showFoldout({ type: FoldoutType.Worktree })
  }

  /** Close the worktrees foldout */
  public closeWorktreesFoldout(): Promise<void> {
    return this.closeFoldout(FoldoutType.Worktree)
  }

  /**
   * Create a new branch from the given starting point and check it out.
   *
   * If the startPoint argument is omitted the new branch will be created based
   * off of the current state of HEAD.
   */
  public createBranch(
    repository: Repository,
    name: string,
    startPoint: string | null,
    noTrackOption: boolean = false
  ): Promise<Branch | undefined> {
    return this.appStore._createBranch(
      repository,
      name,
      startPoint,
      noTrackOption
    )
  }

  /**
   * Create a new tag on the given target commit.
   */
  public createTag(
    repository: Repository,
    name: string,
    targetCommitSha: string
  ): Promise<void> {
    return this.appStore._createTag(repository, name, targetCommitSha)
  }

  /**
   * Deletes the passed tag.
   */
  public deleteTag(repository: Repository, name: string): Promise<void> {
    return this.appStore._deleteTag(repository, name)
  }

  /**
   * Show the tag creation dialog.
   */
  public showCreateTagDialog(
    repository: Repository,
    targetCommitSha: string,
    localTags: Map<string, string> | null,
    initialName?: string
  ): Promise<void> {
    return this.showPopup({
      type: PopupType.CreateTag,
      repository,
      targetCommitSha,
      initialName,
      localTags,
    })
  }

  /**
   * Show the confirmation dialog to delete a tag.
   */
  public showDeleteTagDialog(
    repository: Repository,
    tagName: string
  ): Promise<void> {
    return this.showPopup({
      type: PopupType.DeleteTag,
      repository,
      tagName,
    })
  }

  /** Check out the given branch. */
  public checkoutBranch(
    repository: Repository,
    branch: Branch,
    strategy?: UncommittedChangesStrategy
  ): Promise<Repository> {
    return this.appStore._checkoutBranch(repository, branch, strategy)
  }

  /** Check out the given commit. */
  public checkoutCommit(
    repository: Repository,
    commit: CommitOneLine
  ): Promise<Repository> {
    return this.appStore._checkoutCommit(repository, commit)
  }

  /** Push the current branch. */
  public push(repository: Repository): Promise<void> {
    return this.appStore._push(repository)
  }

  /** Pull the current branch. */
  public pull(repository: Repository): Promise<void> {
    return this.appStore._pull(repository)
  }

  /** Fetch a specific refspec for the repository. */
  public fetchRefspec(
    repository: Repository,
    fetchspec: string
  ): Promise<void> {
    return this.appStore._fetchRefspec(repository, fetchspec)
  }

  /** Fetch all refs for the repository */
  public fetch(repository: Repository, fetchType: FetchType): Promise<void> {
    return this.appStore._fetch(repository, fetchType)
  }

  /** Publish the repository to GitHub with the given properties. */
  public publishRepository(
    repository: Repository,
    name: string,
    description: string,
    private_: boolean,
    account: Account,
    org: IAPIOrganization | null
  ): Promise<Repository> {
    return this.appStore._publishRepository(
      repository,
      name,
      description,
      private_,
      account,
      org
    )
  }

  /**
   * Post the given error. This will send the error through the standard error
   * handler machinery.
   */
  public async postError(error: Error): Promise<void> {
    let currentError: Error | null = error
    for (let i = this.errorHandlers.length - 1; i >= 0; i--) {
      const handler = this.errorHandlers[i]
      currentError = await handler(currentError, this)

      if (!currentError) {
        break
      }
    }

    if (currentError) {
      fatalError(
        `Unhandled error ${currentError}. This shouldn't happen! All errors should be handled, even if it's just by the default handler.`
      )
    }
  }

  /**
   * Post the given error. Note that this bypasses the standard error handler
   * machinery. You probably don't want that. See `Dispatcher.postError`
   * instead.
   */
  public presentError(error: Error): Promise<void> {
    return this.appStore._pushError(error)
  }

  /**
   * Clone a missing repository to the previous path, and update it's
   * state in the repository list if the clone completes without error.
   */
  public cloneAgain(url: string, path: string): Promise<void> {
    return this.appStore._cloneAgain(url, path)
  }

  /** Clone the repository to the path. */
  public async clone(
    url: string,
    path: string,
    options?: CloneRepositoryOptions
  ): Promise<Repository | null> {
    return this.appStore._completeOpenInDesktop(async () => {
      const { promise, repository } = this.appStore._clone(url, path, options)
      await this.selectRepository(repository)
      const success = await promise
      // TODO: this exit condition is not great, bob
      if (!success) {
        return null
      }

      const addedRepositories = await this.addRepositories([path])

      if (addedRepositories.length < 1) {
        return null
      }

      const addedRepository = addedRepositories[0]
      await this.selectRepository(addedRepository)

      if (isRepositoryWithForkedGitHubRepository(addedRepository)) {
        this.showPopup({
          type: PopupType.ChooseForkSettings,
          repository: addedRepository,
        })
      }

      return addedRepository
    })
  }

  /** Changes the repository alias to a new name. */
  public changeRepositoryAlias(
    repository: Repository,
    newAlias: string | null
  ): Promise<void> {
    return this.appStore._changeRepositoryAlias(repository, newAlias)
  }

  /** Rename the branch to a new name. */
  public renameBranch(
    repository: Repository,
    branch: Branch,
    newName: string
  ): Promise<void> {
    return this.appStore._renameBranch(repository, branch, newName)
  }

  /**
   * Delete the branch. This will delete both the local branch and the remote
   * branch if includeUpstream is true, and then check out the default branch.
   */
  public deleteLocalBranch(
    repository: Repository,
    branch: Branch,
    includeUpstream?: boolean
  ): Promise<void> {
    return this.appStore._deleteBranch(repository, branch, includeUpstream)
  }

  /** Review every push destination before deleting an upstream branch. */
  public previewRemoteBranchDeletion(
    repository: Repository,
    branch: Branch
  ): Promise<IRemoteBranchDeletionReview> {
    return this.appStore._previewRemoteBranchDeletion(repository, branch)
  }

  /** Apply the exact branch and destination review confirmed by the user. */
  public deleteReviewedRemoteBranch(
    repository: Repository,
    review: IRemoteBranchDeletionReview
  ): Promise<IRemoteBranchDeletionResult> {
    return this.appStore._deleteReviewedRemoteBranch(repository, review)
  }

  /**
   * Switch the repository to a different worktree path.
   *
   * If the target path is already registered as a separate repository, that
   * repository is selected instead.
   */
  public async switchWorktree(
    repository: Repository,
    worktree: WorktreeEntry
  ): Promise<void> {
    await this.appStore
      ._switchWorktree(repository, worktree)
      .catch(e => this.postError(e))
  }

  /** Create, read back and switch to a worktree as one tracked user operation. */
  public async addWorktreeAndSwitch(
    repository: Repository,
    path: string,
    options: IAddWorktreeOptions
  ): Promise<boolean> {
    return this.appStore
      ._addWorktreeAndSwitch(repository, path, options)
      .then(() => true)
      .catch(error => {
        this.postError(error)
        return false
      })
  }

  /** Update the local name/email pair without admitting an assisted run between writes. */
  public updateRepositoryCommitter(
    repository: Repository,
    name: string | null | undefined,
    email: string | null | undefined
  ): Promise<void> {
    return this.appStore._updateRepositoryCommitter(repository, name, email)
  }

  /**
   * Rename (move) a worktree to a new path and keep the worktree list in sync.
   * If the worktree being renamed is the currently selected one, the repository
   * is switched to its new path.
   *
   * Returns a value indicating whether the rename succeeded. On failure the
   * error is surfaced to the user via `postError`.
   */
  public async moveWorktree(
    repository: Repository,
    worktreePath: string,
    newPath: string
  ): Promise<boolean> {
    return this.appStore
      ._moveWorktree(repository, worktreePath, newPath)
      .then(() => true)
      .catch(e => {
        this.postError(e)
        return false
      })
  }

  /**
   * Delete a worktree. If the worktree being deleted is the currently selected
   * one, the repository is switched to the main worktree first.
   */
  public async deleteWorktree(
    repository: Repository,
    worktreePath: string,
    options?: IDeleteWorktreeOptions
  ): Promise<void> {
    await this.appStore
      ._deleteWorktree(repository, worktreePath, options)
      .catch(e => this.postError(e))
  }

  /**
   * Request deletion of a worktree, showing a confirmation dialog if the
   * user's preferences require it.
   */
  public requestDeleteWorktree(
    repository: Repository,
    worktreePath: string,
    checkout?: IDeferredCheckout
  ): void {
    this.appStore._requestDeleteWorktree(repository, worktreePath, checkout)
  }

  /**
   * Close the current banner, if found.
   *
   * @param bannerType only close the banner if it matches this `BannerType`
   */
  public clearBanner(bannerType?: BannerType) {
    return this.appStore._clearBanner(bannerType)
  }

  /** Update the repository's issues from GitHub. */
  public refreshIssues(repository: Repository): Promise<void> {
    return this.appStore._refreshIssues(repository)
  }

  /** End the Welcome flow. */
  public endWelcomeFlow(): Promise<void> {
    return this.appStore._endWelcomeFlow()
  }

  /**
   * Ask the dispatcher to apply a transformation function to the current
   * state of the application menu.
   *
   * Since the dispatcher is asynchronous it's possible for components
   * utilizing the menu state to have an out-of-date view of the state
   * of the app menu which is why they're not allowed to transform it
   * directly.
   *
   * To work around potential race conditions consumers instead pass a
   * delegate which receives the updated application menu and allows
   * them to perform the necessary state transitions. The AppMenu instance
   * is itself immutable but does offer transformation methods and in
   * order for the state to be properly updated the delegate _must_ return
   * the latest transformed instance of the AppMenu.
   */
  public setAppMenuState(update: (appMenu: AppMenu) => AppMenu): Promise<void> {
    return this.appStore._setAppMenuState(update)
  }

  /**
   * Tell the main process to execute (i.e. simulate a click of) the given menu item.
   */
  public executeMenuItem(item: ExecutableMenuItem): Promise<void> {
    executeMenuItem(item)
    return Promise.resolve()
  }

  /**
   * Set whether or not to to add a highlight class to the app menu toolbar icon.
   * Used to highlight the button when the Alt key is pressed.
   *
   * Only applicable on non-macOS platforms.
   */
  public setAccessKeyHighlightState(highlight: boolean): Promise<void> {
    return this.appStore._setAccessKeyHighlightState(highlight)
  }

  /** Changes the URL for the remote that matches the given name  */
  public setRemoteURL(
    repository: Repository,
    name: string,
    url: string
  ): Promise<void> {
    return this.appStore._setRemoteURL(repository, name, url)
  }

  /** Open the URL in a browser */
  public openInBrowser(url: string): Promise<boolean> {
    return this.appStore._openInBrowser(url)
  }

  /** Opens a Git-enabled terminal setting the working directory to the repository path */
  public async openShell(
    path: string,
    ignoreWarning: boolean = false,
    repository?: Repository
  ): Promise<void> {
    let gitFound = ignoreWarning
    if (!gitFound) {
      try {
        await backend().gitVersion()
        gitFound = true
      } catch {
        gitFound = false
      }
    }
    if (gitFound || ignoreWarning) {
      await this.appStore._openShell(path, repository)
    } else {
      this.appStore._showPopup({
        type: PopupType.InstallGit,
        path,
        repository,
      })
    }
  }

  /**
   * Opens a path in the external editor selected by the user.
   */
  public async openInExternalEditor(fullPath: string): Promise<void> {
    return this.appStore._openInExternalEditor(fullPath)
  }

  /** Open a repository-relative file in the configured external editor. */
  public async openRepositoryFileInExternalEditor(
    repository: Repository,
    path: string
  ): Promise<void> {
    return this.appStore._openRepositoryFileInExternalEditor(repository, path)
  }

  /**
   * Opens a path in a selected external editor without changing preferences.
   */
  public async openInSelectedExternalEditor(
    fullPath: string,
    selectedEditor: string | null,
    customEditor: ICustomIntegration | null
  ): Promise<void> {
    return this.appStore._openInSelectedExternalEditor(
      fullPath,
      selectedEditor,
      customEditor
    )
  }

  /** Moves the app to the /Applications folder on macOS. */
  public moveToApplicationsFolder() {
    return moveToApplicationsFolder()
  }

  public async showUnknownAuthorsCommitWarning(
    authors: ReadonlyArray<UnknownAuthor>,
    onCommitAnyway: () => void
  ) {
    return this.appStore._showPopup({
      type: PopupType.UnknownAuthors,
      authors,
      onCommit: onCommitAnyway,
    })
  }

  /**
   * Register a new error handler.
   *
   * Error handlers are called in order starting with the most recently
   * registered handler. The error which the returned {Promise} resolves to is
   * passed to the next handler, etc. If the handler's {Promise} resolves to
   * null, error propagation is halted.
   */
  public registerErrorHandler(handler: ErrorHandler): Disposable {
    this.errorHandlers.push(handler)

    return new Disposable(() => {
      const i = this.errorHandlers.indexOf(handler)
      if (i >= 0) {
        this.errorHandlers.splice(i, 1)
      }
    })
  }

  /**
   * Update the location of an existing repository and clear the missing flag.
   */
  public relocateRepository(repository: Repository): Promise<void> {
    return this.appStore._relocateRepository(repository)
  }

  /**
   * Change the workflow preferences for the specified repository.
   *
   * @param repository            The repository to update.
   * @param workflowPreferences   The object with the workflow settings to use.
   */
  public async updateRepositoryWorkflowPreferences(
    repository: Repository,
    workflowPreferences: WorkflowPreferences
  ) {
    await this.appStore._updateRepositoryWorkflowPreferences(
      repository,
      workflowPreferences
    )
  }

  public async setAppFocusState(isFocused: boolean): Promise<void> {
    await this.appStore._setAppFocusState(isFocused)

    if (isFocused) {
      this.commitStatusStore.startBackgroundRefresh()
    } else {
      this.commitStatusStore.stopBackgroundRefresh()
    }
  }

  public async initializeAppFocusState(): Promise<void> {
    const isFocused = await isWindowFocused()
    this.setAppFocusState(isFocused)
  }

  public async dispatchCLIAction(action: CLIAction) {
    return this.repositoryNavigation.dispatchCLIAction(action)
  }

  public async dispatchURLAction(action: URLActionType): Promise<void> {
    return this.repositoryNavigation.dispatchURLAction(action)
  }

  public async openOrAddRepository(path: string): Promise<Repository | null> {
    return this.repositoryNavigation.openOrAddRepository(path)
  }

  /** Perform the given retry action. */
  public async performRetry(retryAction: RetryAction): Promise<void> {
    switch (retryAction.type) {
      case RetryActionType.Push:
        return this.push(retryAction.repository)

      case RetryActionType.Pull:
        return this.appStore._pull(retryAction.repository, {
          moveSubmodulesAside: retryAction.moveSubmodulesAside === true,
        })

      case RetryActionType.Fetch:
        return this.fetch(retryAction.repository, FetchType.UserInitiatedTask)

      case RetryActionType.Clone:
        await this.clone(retryAction.url, retryAction.path, retryAction.options)
        break

      case RetryActionType.Checkout:
        await this.checkoutBranch(retryAction.repository, retryAction.branch)
        break

      case RetryActionType.Merge:
        return this.mergeBranch(
          retryAction.repository,
          retryAction.theirBranch,
          null
        )

      case RetryActionType.Rebase:
        return this.rebase(
          retryAction.repository,
          retryAction.baseBranch,
          retryAction.targetBranch
        )
      case RetryActionType.CherryPick:
        return this.cherryPick(
          retryAction.repository,
          retryAction.targetBranch,
          retryAction.commits,
          retryAction.sourceBranch
        )
      case RetryActionType.CreateBranchForCherryPick:
        return this.startCherryPickWithBranchName(
          retryAction.repository,
          retryAction.targetBranchName,
          retryAction.startPoint,
          retryAction.noTrackOption,
          retryAction.commits,
          retryAction.sourceBranch
        )
      case RetryActionType.Squash:
        return this.squash(
          retryAction.repository,
          retryAction.toSquash,
          retryAction.squashOnto,
          retryAction.lastRetainedCommitRef,
          retryAction.commitContext
        )
      case RetryActionType.Reorder:
        return this.reorderCommits(
          retryAction.repository,
          retryAction.commitsToReorder,
          retryAction.beforeCommit,
          retryAction.lastRetainedCommitRef
        )
      case RetryActionType.DiscardChanges:
        return this.discardChanges(retryAction.repository, retryAction.files)
      case RetryActionType.PopStash:
        return this.popStash(retryAction.repository, retryAction.stashEntry)
      default:
        return assertNever(retryAction, `Unknown retry action: ${retryAction}`)
    }
  }

  /** Install the global Git LFS filters. */
  public installGlobalLFSFilters(force: boolean): Promise<void> {
    return this.appStore._installGlobalLFSFilters(force)
  }

  /** Install the LFS filters */
  public installLFSHooks(
    repositories: ReadonlyArray<Repository>
  ): Promise<void> {
    return this.appStore._installLFSHooks(repositories)
  }

  /** Change the selected Clone Repository tab. */
  public changeCloneRepositoriesTab(tab: CloneRepositoryTab): Promise<void> {
    return this.appStore._changeCloneRepositoriesTab(tab)
  }

  /** Change the selected Branches foldout tab. */
  public changeBranchesTab(tab: BranchesTab): Promise<void> {
    return this.appStore._changeBranchesTab(tab)
  }

  /** Call when the user opts to skip the pick editor step of the onboarding tutorial */
  public skipPickEditorTutorialStep(repository: Repository) {
    return this.appStore._skipPickEditorTutorialStep(repository)
  }

  /**
   * Call when the user has either created a pull request or opts to
   * skip the create pull request step of the onboarding tutorial
   */
  public markPullRequestTutorialStepAsComplete(repository: Repository) {
    return this.appStore._markPullRequestTutorialStepAsComplete(repository)
  }

  public markTutorialCompletionAsAnnounced(repository: Repository) {
    return this.appStore._markTutorialCompletionAsAnnounced(repository)
  }

  /**
   * Create a tutorial repository using the given account. The account
   * determines which host (i.e. GitHub.com or a GHES instance) that
   * the tutorial repository should be created on.
   *
   * @param account The account (and thereby the GitHub host) under
   *                which the repository is to be created created
   */
  public createTutorialRepository(account: Account) {
    return this.appStore._createTutorialRepository(account)
  }

  /** Method to set the drag element */
  public setDragElement(dragElement: DragElement): void {
    this.appStore._setDragElement(dragElement)
  }

  /** Method to clear the drag element */
  public clearDragElement(): void {
    this.appStore._setDragElement(null)
  }

  /** Gets a branches ahead behind remote or null if doesn't exist on remote */
  public async getBranchAheadBehind(
    repository: Repository,
    branch: Branch
  ): Promise<IAheadBehind | null> {
    return this.appStore._getBranchAheadBehind(repository, branch)
  }

  public showUnreachableCommits(selectedTab: UnreachableCommitsTab) {
    this.statsStore.increment(
      'multiCommitDiffUnreachableCommitsDialogOpenedCount'
    )

    this.showPopup({
      type: PopupType.UnreachableCommits,
      selectedTab,
    })
  }

  /**
   * Attempts to quit the app if it's not updating, unless requested to quit
   * even if it is updating.
   *
   * @param evenIfUpdating Whether to quit even if the app is updating.
   */
  public quitApp(evenIfUpdating: boolean) {
    this.appStore._quitApp(evenIfUpdating)
  }

  /**
   * Cancels quitting the app. This could be needed if, on macOS, the user tries
   * to quit the app while an update is in progress, but then after being
   * informed about the issues that could cause they decided to not close the
   * app yet.
   */
  public cancelQuittingApp() {
    this.appStore._cancelQuittingApp()
  }

  public appFocusedElementChanged() {
    this.appStore._appFocusedElementChanged()
  }

  public testPruneBranches() {
    return this.appStore._testPruneBranches()
  }

  public editGlobalGitConfig() {
    return this.appStore._editGlobalGitConfig()
  }
}
