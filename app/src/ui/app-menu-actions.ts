import * as React from 'react'
import {
  RepositorySectionTab,
  FoldoutType,
  SelectionType,
  HistoryTabMode,
} from '../lib/app-state'
import { assertNever } from '../lib/fatal-error'
import { FetchType } from '../models/fetch'
import { MenuEvent, isTestMenuEvent } from '../lib/menu-event'
import { TipState } from '../models/tip'
import { RepositoryView } from './repository'
import {
  selectAllWindowContents,
  installWindowsCLI,
  uninstallWindowsCLI,
} from './main-process-proxy'
import { PopupType } from '../models/popup'
import { findContributionTargetDefaultBranch } from '../lib/branch'
import { showTestUI } from './lib/test-ui-components/test-ui-components'
import {
  enableCopilotAppHandoff,
  enableWorktreeSupport,
} from '../lib/feature-flag'
import type { IAppActionHost } from './app-types'
import {
  getRepository,
  showAddLocalRepo,
  showCreateRepository,
  showCloneRepo,
  removeRepository,
  showRebaseDialog,
  showRepositorySettings,
  openIssueCreationOnGitHub,
  viewRepositoryOnGitHub,
  getCurrentRepositoryGitHubURL,
  openCurrentRepositoryInShell,
  openCurrentRepositoryInExternalEditor,
  openCurrentRepositoryWorkingDirectory,
  stashAllChanges,
  showOpenWithExternalEditor,
} from './app-repository-actions'

/**
 * This method dispatches an action to update the changes filter visibility
 */
export function toggleChangesFilterVisibility(app: IAppActionHost) {
  app.props.dispatcher.toggleChangesFilterVisibility()
}

/**
 * Handler for the 'increase-active-resizable-width' and
 * 'decrease-active-resizable-width' menu event, dispatches a custom DOM event
 * originating from the element which currently has keyboard focus. Components
 * have a chance to intercept this event and implement their resize logic.
 */
export function resizeActiveResizable(
  menuId: 'increase-active-resizable-width' | 'decrease-active-resizable-width'
) {
  document.activeElement?.dispatchEvent(
    new CustomEvent(menuId, {
      bubbles: true,
      cancelable: true,
    })
  )
}

/**
 * Handler for the 'select-all' menu event, dispatches
 * a custom DOM event originating from the element which
 * currently has keyboard focus. Components have a chance
 * to intercept this event and implement their own 'select
 * all' logic.
 */
export function selectAll() {
  const event = new CustomEvent('select-all', {
    bubbles: true,
    cancelable: true,
  })

  if (
    document.activeElement != null &&
    document.activeElement.dispatchEvent(event)
  ) {
    selectAllWindowContents()
  }
}

/**
 * Handler for the 'find-text' menu event, dispatches
 * a custom DOM event originating from the element which
 * currently has keyboard focus (or the document if no element
 * has focus). Components have a chance to intercept this
 * event and implement their own 'find-text' logic. One
 * example of this custom event is the text diff which
 * will trigger a search dialog when seeing this event.
 */
export function findText() {
  const event = new CustomEvent('find-text', {
    bubbles: true,
    cancelable: true,
  })

  if (document.activeElement != null) {
    document.activeElement.dispatchEvent(event)
  } else {
    document.dispatchEvent(event)
  }
}

export async function goToCommitMessage(
  app: IAppActionHost,
  repositoryViewRef: React.RefObject<RepositoryView | null>
) {
  await showChanges(app, repositoryViewRef, false)
  app.props.dispatcher.setCommitMessageFocus(true)
}

export function updateBranchWithContributionTargetBranch(app: IAppActionHost) {
  const { selectedState } = app.state
  if (
    selectedState == null ||
    selectedState.type !== SelectionType.Repository
  ) {
    return
  }

  const { state, repository } = selectedState

  const contributionTargetDefaultBranch = findContributionTargetDefaultBranch(
    repository,
    state.branchesState
  )
  if (!contributionTargetDefaultBranch) {
    return
  }

  app.props.dispatcher.initializeMergeOperation(
    repository,
    false,
    contributionTargetDefaultBranch
  )

  const { mergeStatus } = state.compareState
  app.props.dispatcher.mergeBranch(
    repository,
    contributionTargetDefaultBranch,
    mergeStatus
  )
}

export function mergeBranch(app: IAppActionHost, isSquash: boolean = false) {
  const selectedState = app.state.selectedState
  if (
    selectedState == null ||
    selectedState.type !== SelectionType.Repository
  ) {
    return
  }
  const { repository } = selectedState
  app.props.dispatcher.startMergeBranchOperation(repository, isSquash)
}

export function openBranchOnGitHub(
  app: IAppActionHost,
  view: 'tree' | 'compare'
) {
  const htmlURL = getCurrentRepositoryGitHubURL(app)
  if (!htmlURL) {
    return
  }

  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  const branchTip = state.state.branchesState.tip
  if (
    branchTip.kind !== TipState.Valid ||
    !branchTip.branch.upstreamWithoutRemote
  ) {
    return
  }

  const urlEncodedBranchName = encodeURIComponent(
    branchTip.branch.upstreamWithoutRemote
  )

  const url = `${htmlURL}/${view}/${urlEncodedBranchName}`
  app.props.dispatcher.openInBrowser(url)
}

export function renameBranch(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  const tip = state.state.branchesState.tip
  if (tip.kind === TipState.Valid) {
    app.props.dispatcher.showPopup({
      type: PopupType.RenameBranch,
      repository: state.repository,
      branch: tip.branch,
    })
  }
}

export function deleteBranch(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state === null || state.type !== SelectionType.Repository) {
    return
  }

  const tip = state.state.branchesState.tip

  if (tip.kind === TipState.Valid) {
    const currentPullRequest = state.state.branchesState.currentPullRequest
    if (currentPullRequest !== null) {
      app.props.dispatcher.showPopup({
        type: PopupType.DeletePullRequest,
        repository: state.repository,
        branch: tip.branch,
        pullRequest: currentPullRequest,
      })
    } else {
      const existsOnRemote = state.state.aheadBehind !== null

      app.props.dispatcher.showPopup({
        type: PopupType.DeleteBranch,
        repository: state.repository,
        branch: tip.branch,
        existsOnRemote: existsOnRemote,
      })
    }
  }
}

export function discardAllChanges(app: IAppActionHost) {
  const state = app.state.selectedState

  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  const { workingDirectory } = state.state.changesState

  app.props.dispatcher.showPopup({
    type: PopupType.ConfirmDiscardChanges,
    repository: state.repository,
    files: workingDirectory.files,
    showDiscardChangesSetting: false,
    discardingAllChanges: true,
  })
}

export function showAbout(app: IAppActionHost) {
  app.props.dispatcher.showPopup({ type: PopupType.About })
}

export async function showHistory(
  app: IAppActionHost,
  repositoryViewRef: React.RefObject<RepositoryView | null>,
  shouldFocusHistory: boolean,
  showBranchList: boolean = false
) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  await app.props.dispatcher.closeCurrentFoldout()

  await app.props.dispatcher.initializeCompare(state.repository, {
    kind: HistoryTabMode.History,
  })

  await app.props.dispatcher.changeRepositorySection(
    state.repository,
    RepositorySectionTab.History
  )

  await app.props.dispatcher.updateCompareForm(state.repository, {
    filterText: '',
    showBranchList,
  })

  if (shouldFocusHistory) {
    repositoryViewRef.current?.setFocusHistoryNeeded()
  }
}

export async function showChanges(
  app: IAppActionHost,
  repositoryViewRef: React.RefObject<RepositoryView | null>,
  shouldFocusChanges: boolean
) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  app.props.dispatcher.closeCurrentFoldout()

  await app.props.dispatcher.changeRepositorySection(
    state.repository,
    RepositorySectionTab.Changes
  )

  if (shouldFocusChanges) {
    repositoryViewRef.current?.setFocusChangesNeeded()
  }
}

export function chooseRepository(app: IAppActionHost) {
  if (
    app.state.currentFoldout &&
    app.state.currentFoldout.type === FoldoutType.Repository
  ) {
    return app.props.dispatcher.closeFoldout(FoldoutType.Repository)
  }

  return app.props.dispatcher.showFoldout({
    type: FoldoutType.Repository,
  })
}

export function showBranches(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  if (
    app.state.currentFoldout &&
    app.state.currentFoldout.type === FoldoutType.Branch
  ) {
    return app.props.dispatcher.closeFoldout(FoldoutType.Branch)
  }

  return app.props.dispatcher.showFoldout({ type: FoldoutType.Branch })
}

export function showWorktrees(app: IAppActionHost) {
  if (!enableWorktreeSupport()) {
    return
  }

  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  if (
    app.state.currentFoldout &&
    app.state.currentFoldout.type === FoldoutType.Worktree
  ) {
    return app.props.dispatcher.closeFoldout(FoldoutType.Worktree)
  }

  return app.props.dispatcher.showFoldout({ type: FoldoutType.Worktree })
}

export function showCreateWorktree(app: IAppActionHost) {
  if (!enableWorktreeSupport()) {
    return
  }

  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  app.props.dispatcher.showPopup({
    type: PopupType.AddWorktree,
    repository: state.repository,
  })
}

export function push(
  app: IAppActionHost,
  options?: { forceWithLease: boolean }
) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  if (options && options.forceWithLease) {
    app.props.dispatcher.confirmOrForcePush(state.repository)
  } else {
    app.props.dispatcher.push(state.repository)
  }
}

export async function pull(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  app.props.dispatcher.pull(state.repository)
}

export async function fetch(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  app.props.dispatcher.fetch(state.repository, FetchType.UserInitiatedTask)
}

export function showStashedChanges(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  app.props.dispatcher.selectStashedFile(state.repository)
}

export function hideStashedChanges(app: IAppActionHost) {
  const state = app.state.selectedState
  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  app.props.dispatcher.hideStashedChanges(state.repository)
}

export function showCreateBranch(app: IAppActionHost) {
  const selection = app.state.selectedState

  // NB: This should never happen but in the case someone
  // manages to delete the last repository while the drop down is
  // open we'll just bail here.
  if (!selection || selection.type !== SelectionType.Repository) {
    return
  }

  // We explicitly disable the menu item in this scenario so this
  // should never happen.
  if (selection.state.branchesState.tip.kind === TipState.Unknown) {
    return
  }

  const repository = selection.repository

  return app.props.dispatcher.showPopup({
    type: PopupType.CreateBranch,
    repository,
  })
}

export function openPullRequest(app: IAppActionHost) {
  const state = app.state.selectedState

  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  const currentPullRequest = state.state.branchesState.currentPullRequest
  const dispatcher = app.props.dispatcher

  if (currentPullRequest == null) {
    dispatcher.createPullRequest(state.repository)
    dispatcher.incrementMetric('createPullRequestCount')
  } else {
    dispatcher.showPullRequest(state.repository)
  }
}

export function startPullRequest(app: IAppActionHost) {
  const state = app.state.selectedState

  if (state == null || state.type !== SelectionType.Repository) {
    return
  }

  app.props.dispatcher.startPullRequest(state.repository)
}

export function handleMenuEvent(
  app: IAppActionHost,
  repositoryViewRef: React.RefObject<RepositoryView | null>,
  name: MenuEvent
): any {
  // Don't react to menu events when an error dialog is shown.
  if (name !== 'test-app-error' && app.state.errorCount > 1) {
    return
  }

  switch (name) {
    case 'push':
      return push(app)
    case 'force-push':
      return push(app, { forceWithLease: true })
    case 'pull':
      return pull(app)
    case 'fetch':
      return fetch(app)
    case 'show-changes':
      return showChanges(app, repositoryViewRef, true)
    case 'show-history':
      return showHistory(app, repositoryViewRef, true)
    case 'choose-repository':
      return chooseRepository(app)
    case 'add-local-repository':
      return showAddLocalRepo(app)
    case 'create-branch':
      return showCreateBranch(app)
    case 'show-branches':
      return showBranches(app)
    case 'show-worktrees':
      return showWorktrees(app)
    case 'create-worktree':
      return showCreateWorktree(app)
    case 'remove-repository':
      return removeRepository(app, getRepository(app))
    case 'create-repository':
      return showCreateRepository(app)
    case 'rename-branch':
      return renameBranch(app)
    case 'delete-branch':
      return deleteBranch(app)
    case 'discard-all-changes':
      return discardAllChanges(app)
    case 'stash-all-changes':
      return stashAllChanges(app)
    case 'show-preferences':
      return app.props.dispatcher.showPopup({ type: PopupType.Preferences })
    case 'open-working-directory':
      return openCurrentRepositoryWorkingDirectory(app)
    case 'update-branch-with-contribution-target-branch':
      app.props.dispatcher.incrementMetric('updateFromDefaultBranchMenuCount')
      return updateBranchWithContributionTargetBranch(app)
    case 'compare-to-branch':
      return showHistory(app, repositoryViewRef, false, true)
    case 'merge-branch':
      app.props.dispatcher.recordMenuInitiatedMerge()
      return mergeBranch(app)
    case 'squash-and-merge-branch':
      app.props.dispatcher.recordMenuInitiatedMerge(true)
      return mergeBranch(app, true)
    case 'rebase-branch':
      app.props.dispatcher.incrementMetric('rebaseCurrentBranchMenuCount')
      return showRebaseDialog(app)
    case 'show-repository-settings':
      return showRepositorySettings(app)
    case 'view-repository-on-github':
      return viewRepositoryOnGitHub(app)
    case 'compare-on-github':
      return openBranchOnGitHub(app, 'compare')
    case 'branch-on-github':
      return openBranchOnGitHub(app, 'tree')
    case 'create-issue-in-repository-on-github':
      return openIssueCreationOnGitHub(app)
    case 'open-in-shell':
      return openCurrentRepositoryInShell(app)
    case 'clone-repository':
      return showCloneRepo(app)
    case 'show-about':
      return showAbout(app)
    case 'go-to-commit-message':
      return goToCommitMessage(app, repositoryViewRef)
    case 'open-pull-request':
      return openPullRequest(app)
    case 'preview-pull-request':
      return startPullRequest(app)
    case 'install-windows-cli':
      return installWindowsCLI()
    case 'uninstall-windows-cli':
      return uninstallWindowsCLI()
    case 'open-external-editor':
      return openCurrentRepositoryInExternalEditor(app)
    case 'open-in-copilot-app':
      if (
        enableCopilotAppHandoff() &&
        app.state.selectedState?.type === SelectionType.Repository
      ) {
        return app.props.dispatcher.openInCopilotApp(
          app.state.selectedState.repository.path
        )
      }
      return
    case 'open-with-external-editor':
      return showOpenWithExternalEditor(app)
    case 'select-all':
      return selectAll()
    case 'show-stashed-changes':
      return showStashedChanges(app)
    case 'hide-stashed-changes':
      return hideStashedChanges(app)
    case 'find-text':
      return findText()
    case 'increase-active-resizable-width':
      return resizeActiveResizable('increase-active-resizable-width')
    case 'decrease-active-resizable-width':
      return resizeActiveResizable('decrease-active-resizable-width')
    case 'toggle-changes-filter':
      return toggleChangesFilterVisibility(app)
    default:
      if (isTestMenuEvent(name)) {
        return showTestUI(
          name,
          getRepository(app),
          app.props.dispatcher,
          app.state.emoji
        )
      }
      return assertNever(name, `Unknown menu event name: ${name}`)
  }
}
