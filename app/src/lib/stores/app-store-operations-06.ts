import { type IRepositoryGitScope } from '../git/repository-operation'
import { SignInResult } from '.'
import { Account, isSameAccount } from '../../models/account'
import { CloningRepository } from '../../models/cloning-repository'
import {
  Repository,
  isRepositoryWithGitHubRepository,
  RepositoryWithGitHubRepository,
  getRepositoryAccountIdentity,
} from '../../models/repository'
import {
  WorkingDirectoryFileChange,
  WorkingDirectoryStatus,
} from '../../models/status'
import {
  withRepositoryGitOperation,
  getAssistedCommitProtectedPaths,
  withRepositoryGitResourceMutation,
  canonicalMutationPath,
} from '../git/repository-operation'
import { PopupType } from '../../models/popup'
import { showOpenDialog } from '../../ui/main-process-proxy'
import { getDotComAPIEndpoint, getHTMLURL, IAPIFullRepository } from '../api'
import { shell } from '../app-shell'
import { FoldoutType } from '../app-state'
import { getAccountForRepository } from '../get-account-for-repository'
import { getRepositoryType } from '../git'
import { inferLastPushForRepository } from '../infer-last-push-for-repository'
import {
  chooseAccountForRemoteRepository,
  matchGitHubRepository,
} from '../repository-matching'
import { CloneRepositoryOptions } from '../../models/clone-options'
import { ManualConflictResolution } from '../../models/manual-conflict-resolution'
import { WorkflowPreferences } from '../../models/workflow-preferences'
import { TrashNameLabel } from '../../ui/lib/context-menu'
import { pathExists } from '../path-exists'
import { MaxInvalidFoldersToDisplay } from './app-store-constants'
import { AppStoreOperations05 } from './app-store-operations-05'

/**
 * Dependency-ordered implementation slice of `AppStore`. These layers keep
 * the former single-file store modular without changing method behavior.
 */
export class AppStoreOperations06 extends AppStoreOperations05 {
  protected async refreshIndicatorForRepositoryCore(
    repository: Repository
  ): Promise<void> {
    const lookup = this.localRepositoryStateLookup

    if (repository.missing) {
      lookup.delete(repository.id)
      return
    }

    const exists = await pathExists(repository.path)
    if (!exists) {
      lookup.delete(repository.id)
      return
    }

    const gitStore = this.gitStoreCache.get(repository)
    const status = await gitStore.loadStatus()
    if (status === null) {
      lookup.delete(repository.id)
      return
    }

    this.updateSidebarIndicator(repository, status)
    this.emitUpdate()

    if (
      isRepositoryWithGitHubRepository(repository) &&
      getAccountForRepository(this.accounts, repository) === null
    ) {
      return
    }

    const lastPush = await inferLastPushForRepository(
      this.accounts,
      gitStore,
      repository
    )

    if (await this.shouldBackgroundFetch(repository, lastPush)) {
      const aheadBehind = await this.fetchForRepositoryIndicator(repository)

      const existing = lookup.get(repository.id)
      lookup.set(repository.id, {
        aheadBehind: aheadBehind,
        // We don't need to update changedFilesCount here since it was already
        // set when calling `updateSidebarIndicator()` with the status object.
        changedFilesCount: existing?.changedFilesCount ?? 0,
      })
      this.emitUpdate()
    }
  }

  /**
   * A slimmed down version of performFetch which is only used when fetching
   * the repository in order to compute the repository indicator status.
   *
   * As opposed to `performFetch` this method will not perform a full refresh
   * of the repository after fetching, nor will it refresh issues, branch
   * protection information etc. It's intention is to only do the bare minimum
   * amount of work required to calculate an up-to-date ahead/behind status
   * of the current branch to its upstream tracking branch.
   */
  protected fetchForRepositoryIndicator(repo: Repository) {
    return this.withRefreshedGitHubRepository(repo, async repo => {
      const isBackgroundTask = true
      const gitStore = this.gitStoreCache.get(repo)

      await this.withPushPullFetch(repo, () =>
        gitStore.fetch(isBackgroundTask, progress =>
          this.updatePushPullFetchProgress(repo, progress)
        )
      )
      this.updatePushPullFetchProgress(repo, null)

      return gitStore.aheadBehind
    })
  }

  public async _createTag(repository: Repository, name: string, sha: string) {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.createTagCore(repository, name, sha)
      )
    })
  }

  public async _deleteTag(repository: Repository, name: string) {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.deleteTagCore(repository, name)
      )
    })
  }

  protected async withIsCommitting(
    repository: Repository,
    files: ReadonlyArray<WorkingDirectoryFileChange>,
    fn: () => Promise<boolean>
  ): Promise<boolean> {
    if (this.isWorktreeMoving(repository)) {
      return false
    }
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      const state = this.repositoryStateCache.get(repository)
      // ensure the user doesn't try and commit again
      if (state.isCommitting || this.isWorktreeMoving(repository)) {
        return false
      }

      this.assistedCommits.readers.beginManual(repository, files)

      try {
        this.repositoryStateCache.update(repository, () => ({
          isCommitting: true,
          hookProgress: null,
          subscribeToCommitOutput: null,
        }))
        this.emitUpdate()
        return await withRepositoryGitOperation(repository.path, 'mutation', fn)
      } finally {
        this.assistedCommits.readers.finishManual(repository)
        this.repositoryStateCache.update(repository, () => ({
          isCommitting: false,
          hookProgress: null,
          subscribeToCommitOutput: null,
        }))
        this.emitUpdate()
      }
    })
  }

  protected async withIsGeneratingCommitMessage(
    repository: Repository,
    fn: (signal: AbortSignal) => Promise<boolean>
  ): Promise<boolean> {
    if (this.isWorktreeMoving(repository)) {
      return false
    }
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      const state = this.repositoryStateCache.get(repository)
      // ensure the user doesn't try and commit again
      if (
        state.isGeneratingCommitMessage ||
        this.isWorktreeMoving(repository)
      ) {
        return false
      }

      const abortController = new AbortController()

      this.repositoryStateCache.update(repository, () => ({
        isGeneratingCommitMessage: true,
        commitMessageGenerationAbortController: abortController,
      }))
      this.emitUpdate()

      try {
        return await withRepositoryGitOperation(
          repository.path,
          'mutation',
          () => fn(abortController.signal)
        )
      } finally {
        const currentState = this.repositoryStateCache.get(repository)
        if (
          currentState.commitMessageGenerationAbortController ===
          abortController
        ) {
          this.repositoryStateCache.update(repository, () => ({
            isGeneratingCommitMessage: false,
            commitMessageGenerationAbortController: null,
          }))
          this.emitUpdate()
        }
      }
    })
  }

  protected async withPushPullFetch(
    repository: Repository,
    fn: () => Promise<void>
  ): Promise<void> {
    if (this.isWorktreeMoving(repository)) {
      return
    }
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      const state = this.repositoryStateCache.get(repository)
      // Don't allow concurrent network operations.
      if (
        state.isPushPullFetchInProgress ||
        this.isWorktreeMoving(repository)
      ) {
        return
      }

      this.repositoryStateCache.update(repository, () => ({
        isPushPullFetchInProgress: true,
      }))
      this.emitUpdate()

      try {
        await withRepositoryGitOperation(repository.path, 'mutation', fn)
      } finally {
        this.repositoryStateCache.update(repository, () => ({
          isPushPullFetchInProgress: false,
        }))
        this.emitUpdate()
      }
    })
  }

  public _clone(
    url: string,
    path: string,
    options: CloneRepositoryOptions = {}
  ): {
    promise: Promise<boolean>
    repository: CloningRepository
  } {
    const promise = this.cloningRepositoriesStore.clone(
      url,
      path,
      options,
      async () => {
        const accounts = await this.accountsStore.getAll()
        const { account } = options
        if (account !== undefined) {
          // The user picked this repository from the list of repositories
          // visible to this account, so there's no need to probe for access.
          // If access has since been lost the clone fails and nothing is
          // assigned. Never fall back to another account.
          const selected = accounts.filter(a => isSameAccount(a, account))
          return matchGitHubRepository(selected, url)
        }
        return chooseAccountForRemoteRepository(
          accounts,
          url,
          path,
          (repository, accounts) =>
            this._chooseRepositoryAccount(repository, accounts)
        )
      }
    )
    const repository = this.cloningRepositoriesStore.repositories.find(
      r => r.url === url && r.path === path
    )!

    promise.then(success => {
      if (success) {
        this.statsStore.recordCloneRepository()
      }
    })

    return { promise, repository }
  }

  public async _stopAmendingRepository(repository: Repository) {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.stopAmendingRepositoryCore(repository)
      )
    })
  }

  public async _updateRepositoryCommitter(
    repository: Repository,
    name: string | null | undefined,
    email: string | null | undefined
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      for (const [key, value] of [
        ['user.name', name],
        ['user.email', email],
      ] as const) {
        await this.updateRepositoryCommitterValue(repository, key, value)
      }
    })
  }

  public async _abortRebase(repository: Repository) {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.abortRebaseCore(repository)
      )
    })
  }

  public async _abortMerge(repository: Repository): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.abortMergeCore(repository)
      )
    })
  }

  public async _abortSquashMerge(repository: Repository): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.abortSquashMergeCore(repository)
      )
    })
  }

  /** This shouldn't be called directly. See `Dispatcher`.
   *  This method only used in the Merge Conflicts dialog flow,
   *  not committing a conflicted merge via the "Changes" pane.
   */
  public async _finishConflictedMerge(
    repository: Repository,
    workingDirectory: WorkingDirectoryStatus,
    manualResolutions: Map<string, ManualConflictResolution>
  ): Promise<string | undefined> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.finishConflictedMergeCore(
          repository,
          workingDirectory,
          manualResolutions
        )
      )
    })
  }

  public async _setRemoteURL(
    repository: Repository,
    name: string,
    url: string
  ): Promise<void> {
    return this.withAssistedCommitMutationResources(repository, async () => {
      this.assistedCommits.state.assertAvailable(repository)
      return withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.setRemoteURLCore(repository, name, url)
      )
    })
  }

  public async _signOutAccount(account: Account): Promise<void> {
    const repositories = await this.repositoriesStore.getAll()
    const repositoryCount = repositories.filter(r =>
      isSameAccount(account, getRepositoryAccountIdentity(r))
    ).length
    if (repositoryCount > 0) {
      const clearAssignments = await new Promise<boolean | undefined>(
        resolve => {
          this._showPopup({
            type: PopupType.ConfirmAccountSignOut,
            account,
            repositoryCount,
            onComplete: resolve,
          })
        }
      )
      if (clearAssignments === undefined) {
        return
      }
      if (clearAssignments) {
        await this.repositoriesStore.clearAccountAssignments(account)
        for (const repository of await this.repositoriesStore.getAll()) {
          this.adoptRepository(repository)
        }
      }
    }
    await this._removeAccount(account)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public _beginSignInForAccount(
    endpoint: string,
    login: string,
    resultCallback?: (result: SignInResult) => void
  ) {
    this.signInStore.beginSignInForAccount(endpoint, login, resultCallback)
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _chooseRepositoryAccount(
    repository: RepositoryWithGitHubRepository,
    accounts?: ReadonlyArray<Account>
  ): Promise<Account | undefined> {
    return this.enqueueRepositoryAccountPrompt(() =>
      this.showRepositoryAccountDialog(repository, accounts)
    )
  }

  protected async enqueueRepositoryAccountPrompt(
    show: () => Promise<Account | undefined>
  ): Promise<Account | undefined> {
    const prompt = this.repositoryAccountPromptQueue.then(show)
    this.repositoryAccountPromptQueue = prompt.then(
      () => undefined,
      () => undefined
    )
    return prompt
  }

  protected showRepositoryAccountDialog(
    repository: RepositoryWithGitHubRepository,
    accounts?: ReadonlyArray<Account>
  ) {
    return new Promise<Account | undefined>(resolve =>
      this.showPopupUntilRemoved(
        {
          type: PopupType.RepositoryAccount,
          repository,
          accounts,
          onComplete: resolve,
        },
        () => resolve(undefined)
      )
    )
  }

  /**
   * Ask for an account for an unassigned repository. When no account is
   * signed in for its endpoint there's nothing to choose from, so show the
   * regular sign-in prompt for that endpoint instead.
   */
  protected promptForUnassignedRepositoryAccount(
    repository: RepositoryWithGitHubRepository
  ): Promise<Account | undefined> {
    const { endpoint } = repository.gitHubRepository
    return this.enqueueRepositoryAccountPrompt(async () =>
      this.accounts.some(a => a.endpoint === endpoint)
        ? this.showRepositoryAccountDialog(repository)
        : this.showSignInForEndpoint(endpoint)
    )
  }

  protected showSignInForEndpoint(endpoint: string) {
    return new Promise<Account | undefined>((resolve, reject) => {
      const onResult = (result: SignInResult) => {
        if (result.kind === 'success') {
          this._closePopup(PopupType.SignIn)
        }
        resolve(
          result.kind === 'success' && result.account.endpoint === endpoint
            ? result.account
            : undefined
        )
      }
      const begin =
        endpoint === getDotComAPIEndpoint()
          ? Promise.resolve(this._beginDotComSignIn(onResult))
          : Promise.resolve(this._beginEnterpriseSignIn(onResult)).then(() =>
              this._setSignInEndpoint(getHTMLURL(endpoint), true)
            )
      begin
        .then(() => this._showPopup({ type: PopupType.SignIn }))
        .catch(reject)
    })
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _getCurrentRepository(
    repository: Repository
  ): Promise<Repository> {
    const current = (await this.repositoriesStore.getAll()).find(
      r => r.id === repository.id
    )
    if (current === undefined) {
      throw new Error('The repository is no longer available.')
    }
    return current
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  protected onDidAuthenticate(account: Account): void {
    log.info(`[AppStore] signed in as ${account.login} (${account.name})`)
    // If we're in the welcome flow and a user signs in we want to trigger
    // a refresh of the repositories available for cloning straight away
    // in order to have the list of repositories ready for them when they
    // get to the blankslate.
    if (this.uiChrome.showWelcomeFlow) {
      this.apiRepositoriesStore.loadRepositories(account)
    }
  }

  public async _updateRepositoryMissing(
    repository: Repository,
    missing: boolean
  ): Promise<Repository> {
    const updated = await this.repositoriesStore.updateRepositoryMissing(
      repository,
      missing
    )
    this.adoptRepository(updated)
    return updated
  }

  /** This shouldn't be called directly. See `Dispatcher`. */

  public async _updateRepositoryWorkflowPreferences(
    repository: Repository,
    workflowPreferences: WorkflowPreferences
  ): Promise<void> {
    await this.repositoriesStore.updateRepositoryWorkflowPreferences(
      repository,
      workflowPreferences
    )
  }

  /**
   * Add a tutorial repository.
   *
   * This method differs from the `_addRepositories` method in that it
   * requires that the repository has been created on the remote and
   * set up to track it. Given that tutorial repositories are created
   * from the no-repositories blank slate it shouldn't be possible for
   * another repository with the same path to exist in the repositories
   * table but in case that hangs in the future this method will set
   * the tutorial flag on the existing repository at the given path.
   */
  public async _addTutorialRepository(
    path: string,
    endpoint: string,
    apiRepository: IAPIFullRepository,
    account?: Account
  ) {
    const type = await getRepositoryType(path)
    if (type.kind === 'regular') {
      const validatedPath = type.topLevelWorkingDirectory
      log.info(
        `[AppStore] adding tutorial repository at ${validatedPath} to store`
      )

      await this.repositoriesStore.addTutorialRepository(
        validatedPath,
        endpoint,
        apiRepository,
        type.gitDir,
        account?.login
      )
      this.tutorialState.onNewTutorialRepository()
    } else {
      const error = new Error(`${path} isn't a git repository.`)
      this.emitError(error)
    }
  }

  /** This shouldn't be called directly. See 'Dispatcher'. */

  public async _createRepository<T>(
    path: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return withRepositoryGitResourceMutation([path], () =>
      this.assistedCommits.state.withDestruction(path, () =>
        withRepositoryGitOperation(path, 'mutation', operation)
      )
    )
  }

  public async _relocateRepository(repository: Repository): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    return this.assistedCommits.state.withDestruction(repository.path, () =>
      withRepositoryGitOperation(repository.path, 'mutation', () =>
        this.relocateRepositoryCore(repository)
      )
    )
  }

  protected async relocateRepositoryCore(
    repository: Repository
  ): Promise<void> {
    const path = await showOpenDialog({ properties: ['openDirectory'] })

    if (path === null) {
      return
    }

    return this.assistedCommits.state.withDestruction(path, async () => {
      const rt = await getRepositoryType(path)

      if (rt.kind === 'regular') {
        // The repository has moved, so any main worktree we recorded before now
        // points at where it used to be. Resolve it again from the new location.
        await this.repositoriesStore.updateRepositoryPath(
          repository,
          rt.topLevelWorkingDirectory,
          rt.gitDir,
          await this.findMainWorktreePath(rt.topLevelWorkingDirectory)
        )
      } else if (rt.kind === 'unsafe') {
        // Git refuses to run in a repository it considers unsafe, so there's no
        // resolving the main worktree here. Drop the recorded path rather than
        // keep one we know is stale.
        await this.repositoriesStore.updateRepositoryPath(
          repository,
          path,
          undefined,
          undefined,
          true
        )
      } else {
        this.emitError(new Error(this.getInvalidRepoPathsMessage([path])))
      }
    })
  }

  public async _removeRepository(
    repository: Repository | CloningRepository,
    moveToTrash: boolean
  ): Promise<void> {
    this.assistedCommits.state.assertAvailable(repository)
    if (moveToTrash) {
      return this.assistedCommits.state.withDestruction(repository.path, () =>
        withRepositoryGitOperation(repository.path, 'mutation', () =>
          this.removeRepositoryCore(repository, moveToTrash)
        )
      )
    }
    return withRepositoryGitOperation(repository.path, 'mutation', () =>
      this.removeRepositoryCore(repository, moveToTrash)
    )
  }

  protected async withAssistedCommitMutationResources<T>(
    repository: Repository | CloningRepository,
    operation: () => Promise<T>
  ): Promise<T> {
    this.assistedCommits.state.assertAvailable(repository)
    return withRepositoryGitOperation(repository.path, 'mutation', async () => {
      const resources = await getAssistedCommitProtectedPaths(repository.path)
      const paths = [
        ...new Set(
          await Promise.all(resources.map(path => canonicalMutationPath(path)))
        ),
      ]
      return withRepositoryGitResourceMutation(paths, operation)
    })
  }

  protected async removeRepositoryCore(
    repository: Repository | CloningRepository,
    moveToTrash: boolean
  ): Promise<void> {
    try {
      if (moveToTrash) {
        try {
          await shell.moveItemToTrash(repository.path)
        } catch (error) {
          log.error('Failed moving repository to trash', error)

          this.emitError(
            new Error(
              `Failed to move the repository directory to ${TrashNameLabel}.\n\nA common reason for this is that the directory or one of its files is open in another program.`
            )
          )
          return
        }
      }

      if (repository instanceof CloningRepository) {
        this._removeCloningRepository(repository)
      } else {
        await this.repositoriesStore.removeRepository(repository)
      }
    } catch (err) {
      this.emitError(err)
      return
    }

    const allRepositories = await this.repositoriesStore.getAll()
    if (allRepositories.length === 0) {
      this._closeFoldout(FoldoutType.Repository)
    } else {
      this._showFoldout({ type: FoldoutType.Repository })
    }
  }

  protected getInvalidRepoPathsMessage(
    invalidPaths: ReadonlyArray<string>
  ): string {
    if (invalidPaths.length === 1) {
      return `${invalidPaths} isn't a Git repository.`
    }

    return `The following paths aren't Git repositories:\n\n${invalidPaths
      .slice(0, MaxInvalidFoldersToDisplay)
      .map(path => `- ${path}`)
      .join('\n')}${
      invalidPaths.length > MaxInvalidFoldersToDisplay
        ? `\n\n(and ${invalidPaths.length - MaxInvalidFoldersToDisplay} more)`
        : ''
    }`
  }

  protected async withRefreshedGitHubRepository<T>(
    repository: Repository,
    fn: (repository: Repository) => Promise<T>,
    scope?: IRepositoryGitScope
  ): Promise<T> {
    let updatedRepository = repository
    const account: Account | null = getAccountForRepository(
      this.accounts,
      updatedRepository
    )

    // If we don't have a user association, it might be because we haven't yet
    // tried to associate the repository with a GitHub repository, or that
    // association is out of date. So try again before we bail on providing an
    // authenticating user.
    if (!account) {
      updatedRepository = await this.repositoryWithRefreshedGitHubRepository(
        repository,
        scope
      )
    }

    return fn(updatedRepository)
  }
}
