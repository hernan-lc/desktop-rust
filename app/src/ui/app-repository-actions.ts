import { SelectionType } from '../lib/app-state'
import { showRepositoryInFileManager } from '../lib/app-shell'
import { matchExistingRepository } from '../lib/repository-matching'
import { Repository, getGitHubHtmlUrl } from '../models/repository'
import { Branch } from '../models/branch'
import { isDotComAccount } from '../models/account'
import { TipState } from '../models/tip'
import { CloneRepositoryTab } from '../models/clone-repository-tab'
import { CloningRepository } from '../models/cloning-repository'
import { PopupType, Popup } from '../models/popup'
import { CommitOneLine } from '../models/commit'
import { MultiCommitOperationKind } from '../models/multi-commit-operation'
import { getMultiCommitOperationChooseBranchStep } from '../lib/multi-commit-operation'
import { getRepositoryType } from '../lib/git'
import { createCommitURL } from '../lib/commit-url'
import type { IAppActionHost } from './app-types'

export function getRepository(
  app: IAppActionHost
): Repository | CloningRepository | null {
  const state = app.state.selectedState
  if (state == null) {
    return null
  }

  return state.repository
}

export function getSelectedTutorialRepository(app: IAppActionHost) {
  const { selectedState } = app.state
  const selectedRepository =
    selectedState && selectedState.type === SelectionType.Repository
      ? selectedState.repository
      : null

  const isTutorialRepository =
    selectedRepository && selectedRepository.isTutorialRepository

  return isTutorialRepository ? selectedRepository : null
}

export function showAddLocalRepo(app: IAppActionHost) {
  return app.props.dispatcher.showPopup({ type: PopupType.AddRepository })
}

export function showCreateRepository(app: IAppActionHost) {
  app.props.dispatcher.showPopup({
    type: PopupType.CreateRepository,
  })
}

export function showCloneRepo(app: IAppActionHost, cloneUrl?: string) {
  let initialURL: string | null = null

  if (cloneUrl !== undefined) {
    app.props.dispatcher.changeCloneRepositoriesTab(CloneRepositoryTab.Generic)
    initialURL = cloneUrl
  }

  return app.props.dispatcher.showPopup({
    type: PopupType.CloneRepository,
    initialURL,
  })
}

export function showCreateTutorialRepositoryPopup(app: IAppActionHost) {
  const account =
    app.state.accounts.find(isDotComAccount) ?? app.state.accounts.at(0)

  if (!account) {
    return
  }

  app.props.dispatcher.showPopup({
    type: PopupType.CreateTutorialRepository,
    account,
  })
}

export function onResumeTutorialRepository(app: IAppActionHost) {
  const tutorialRepository = getSelectedTutorialRepository(app)
  if (!tutorialRepository) {
    return
  }

  app.props.dispatcher.resumeTutorial(tutorialRepository)
}

export function removeRepository(
  app: IAppActionHost,
  repository: Repository | CloningRepository | null
) {
  if (!repository) {
    return
  }

  if (repository instanceof CloningRepository || repository.missing) {
    app.props.dispatcher.removeRepository(repository, false)
    return
  }

  if (app.state.askForConfirmationOnRepositoryRemoval) {
    app.props.dispatcher.showPopup({
      type: PopupType.RemoveRepository,
      repository,
    })
  } else {
    app.props.dispatcher.removeRepository(repository, false)
  }
}

export function showRebaseDialog(app: IAppActionHost) {
  const repository = getRepository(app)

  if (!repository || repository instanceof CloningRepository) {
    return
  }

  app.props.dispatcher.showRebaseDialog(repository)
}

export function showRepositorySettings(app: IAppActionHost) {
  const repository = getRepository(app)

  if (!repository || repository instanceof CloningRepository) {
    return
  }
  app.props.dispatcher.showPopup({
    type: PopupType.RepositorySettings,
    repository,
  })
}

/**
 * Opens a browser to the issue creation page
 * of the current GitHub repository.
 */
export function openIssueCreationOnGitHub(app: IAppActionHost) {
  const repository = getRepository(app)
  // this will likely never be null since we disable the
  // issue creation menu item for non-GitHub repositories
  if (repository instanceof Repository) {
    app.props.dispatcher.openIssueCreationPage(repository)
  }
}

export function viewRepositoryOnGitHub(app: IAppActionHost) {
  const repository = getRepository(app)

  viewOnGitHub(app, repository)
}

/** Returns the URL to the current repository if hosted on GitHub */
export function getCurrentRepositoryGitHubURL(app: IAppActionHost) {
  const repository = getRepository(app)

  if (
    !repository ||
    repository instanceof CloningRepository ||
    !repository.gitHubRepository
  ) {
    return null
  }

  return repository.gitHubRepository.htmlURL
}

export function openCurrentRepositoryInShell(app: IAppActionHost) {
  const repository = getRepository(app)
  if (!repository) {
    return
  }

  openInShell(app, repository)
}

/**
 * Gets a label string for the currently selected external editor, or
 * `undefined` if the user has selected a custom editor.
 */
export function getExternalEditorLabel(app: IAppActionHost) {
  return app.state.useCustomEditor
    ? undefined
    : (app.state.selectedExternalEditor ?? undefined)
}

export function openCurrentRepositoryInExternalEditor(app: IAppActionHost) {
  const repository = getRepository(app)
  if (!repository) {
    return
  }

  openInExternalEditor(app, repository)
}

export function openCurrentRepositoryWorkingDirectory(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  showRepository(app, state.repository)
}

export function stashAllChanges(app: IAppActionHost) {
  const repository = getRepository(app)

  if (repository !== null && repository instanceof Repository) {
    app.props.dispatcher.createStashForCurrentBranch(repository)
  }
}

export async function changeRepositoryAccount(
  app: IAppActionHost,
  repository: Repository,
  login: string
) {
  try {
    await app.props.dispatcher.updateRepositoryAccount(repository, login)
  } catch (e) {
    app.props.dispatcher.postError(e)
  }
}

/**
 * Show the settings for a repository that may not be selected, without
 * changing the selection.
 */
export async function showRepositorySettingsFor(
  app: IAppActionHost,
  repository: Repository
) {
  const selected = app.state.selectedState?.repository
  // The dialog reads the remote from the repository's state, which is only
  // loaded once the repository has been refreshed.
  if (!(selected instanceof Repository) || selected.id !== repository.id) {
    await app.props.dispatcher.refreshRepository(repository)
  }

  app.props.dispatcher.showPopup({
    type: PopupType.RepositorySettings,
    repository,
  })
}

export function viewOnGitHub(
  app: IAppActionHost,
  repository: Repository | CloningRepository | null
) {
  if (!(repository instanceof Repository)) {
    return
  }

  const url = getGitHubHtmlUrl(repository)

  if (url) {
    app.props.dispatcher.openInBrowser(url)
  }
}

export function openInShell(
  app: IAppActionHost,
  repository: Repository | CloningRepository
) {
  if (!(repository instanceof Repository)) {
    return
  }

  app.props.dispatcher.openShell(repository.path, false, repository)
}

export function openInExternalEditor(
  app: IAppActionHost,
  repository: Repository | CloningRepository
) {
  if (!(repository instanceof Repository)) {
    return
  }

  app.props.dispatcher.openInExternalEditor(repository.path)
}

export function showRepository(
  app: IAppActionHost,
  repository: Repository | CloningRepository
) {
  if (!(repository instanceof Repository)) {
    return
  }

  void showRepositoryInFileManager(repository.path, error =>
    app.props.dispatcher.postError(error)
  )
}

export async function handleDroppedPaths(
  app: IAppActionHost,
  paths: ReadonlyArray<string>
) {
  const { dispatcher } = app.props

  // If they're bulk adding repositories then just blindly try to add them.
  // But if they just dragged one, use the dialog so that they can initialize
  // it if needed.
  if (paths.length > 1) {
    const addedRepositories = await dispatcher.addRepositories(paths)

    if (addedRepositories.length > 0) {
      dispatcher.recordAddExistingRepository()
      await dispatcher.selectRepository(addedRepositories[0])
    }
  } else if (paths.length === 1) {
    // user may accidentally provide a folder within the repository
    // this ensures we use the repository root, if it is actually a repository
    // otherwise we consider it an untracked repository
    const path = await getRepositoryType(paths[0])
      .then(t => (t.kind === 'regular' ? t.topLevelWorkingDirectory : paths[0]))
      .catch(e => {
        log.error('Could not determine repository type', e)
        return paths[0]
      })

    const { repositories } = app.state
    const existingRepository = matchExistingRepository(repositories, path)

    if (existingRepository) {
      await dispatcher.selectRepository(existingRepository)
    } else {
      await showPopup(app, { type: PopupType.AddRepository, path })
    }
  }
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
export function startCherryPickWithoutBranch(
  app: IAppActionHost,
  repository: Repository,
  commits: ReadonlyArray<CommitOneLine>
) {
  const repositoryState = app.props.repositoryStateManager.get(repository)

  const { tip } = repositoryState.branchesState
  let currentBranch: Branch | null = null

  if (tip.kind === TipState.Valid) {
    currentBranch = tip.branch
  } else {
    throw new Error(
      'Tip is not in a valid state, which is required to start the cherry-pick flow'
    )
  }

  app.props.dispatcher.initializeMultiCommitOperation(
    repository,
    {
      kind: MultiCommitOperationKind.CherryPick,
      sourceBranch: currentBranch,
      branchCreated: false,
      commits,
    },
    null,
    commits,
    tip.branch.tip.sha
  )

  const initialStep = getMultiCommitOperationChooseBranchStep(repositoryState)

  app.props.dispatcher.setMultiCommitOperationStep(repository, initialStep)
  app.props.dispatcher.incrementMetric('cherryPickViaContextMenuCount')

  showPopup(app, {
    type: PopupType.MultiCommitOperation,
    repository,
  })
}

export async function onViewCommitOnGitHub(
  app: IAppActionHost,
  SHA: string,
  filePath?: string
) {
  const repository = getRepository(app)

  if (
    !repository ||
    repository instanceof CloningRepository ||
    !repository.gitHubRepository
  ) {
    return
  }

  const commitURL = createCommitURL(repository.gitHubRepository, SHA, filePath)

  if (commitURL === null) {
    return
  }

  app.props.dispatcher.openInBrowser(commitURL)
}

export function showOpenWithExternalEditor(app: IAppActionHost) {
  app.props.dispatcher.showPopup({
    type: PopupType.OpenWithExternalEditor,
  })
}

function showPopup(app: IAppActionHost, popup: Popup) {
  app.props.dispatcher.showPopup(popup)
}
