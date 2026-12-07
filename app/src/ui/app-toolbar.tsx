import * as React from 'react'
import { FoldoutType, SelectionType } from '../lib/app-state'
import { Repository } from '../models/repository'
import { TipState } from '../models/tip'
import {
  Toolbar,
  ToolbarDropdown,
  DropdownState,
  PushPullButton,
  BranchDropdown,
  WorktreeDropdown,
  RevertProgress,
} from './toolbar'
import { iconForRepository, OcticonSymbol } from './octicons'
import * as octicons from './octicons/octicons.generated'
import { PopupType } from '../models/popup'
import { getCurrentBranchForcePushState } from '../lib/rebase'
import { TutorialStep } from '../models/tutorial-step'
import { clamp } from '../lib/clamp'
import { generateRepositoryListContextMenu } from './repositories-list/repository-list-item-context-menu'
import { showContextualMenu } from '../lib/menu-item'
import { enableWorktreeSupport } from '../lib/feature-flag'
import { shouldShowWorktreeDropdown } from '../lib/worktree-dropdown'
import { isAssistedCommitRepositoryLocked } from '../models/assisted-commit-run'
import { isRepositoryAffectedByAssistedCommit } from '../lib/git/repository-operation'
import type { AppRenderHost } from './app-render-host'

export function renderRepositoryToolbarButton(app: AppRenderHost) {
  const selection = app.state.selectedState

  const repository = selection ? selection.repository : null

  let icon: OcticonSymbol
  let title: string
  if (repository) {
    const alias = repository instanceof Repository ? repository.alias : null
    icon = iconForRepository(repository)
    title = alias ?? repository.name
  } else if (app.state.repositories.length > 0) {
    icon = octicons.repo
    title = __DARWIN__ ? 'Select a Repository' : 'Select a repository'
  } else {
    icon = octicons.repo
    title = __DARWIN__ ? 'No Repositories' : 'No repositories'
  }

  const isOpen =
    app.state.currentFoldout &&
    app.state.currentFoldout.type === FoldoutType.Repository

  const currentState: DropdownState = isOpen ? 'open' : 'closed'

  const tooltip = repository && !isOpen ? repository.path : undefined

  const foldoutWidth = clamp(app.state.sidebarWidth)

  const foldoutStyle: React.CSSProperties = {
    position: 'absolute',
    marginLeft: 0,
    width: foldoutWidth,
    minWidth: foldoutWidth,
    height: '100%',
    top: 0,
  }

  /** The dropdown focus trap will stop focus event propagation we made need
   * in some of our dialogs (noticed with Lists). Disabled this when dialogs
   * are open */
  const enableFocusTrap = app.state.currentPopup === null

  return (
    <ToolbarDropdown
      icon={icon}
      title={title}
      description={__DARWIN__ ? 'Current Repository' : 'Current repository'}
      tooltip={tooltip}
      foldoutStyle={foldoutStyle}
      onContextMenu={app.onRepositoryToolbarButtonContextMenu}
      onDropdownStateChanged={app.onRepositoryDropdownStateChanged}
      dropdownContentRenderer={app.renderRepositoryList}
      dropdownState={currentState}
      enableFocusTrap={enableFocusTrap}
    />
  )
}

export function showRepositoryToolbarContextMenu(app: AppRenderHost) {
  const repository = app.state.selectedState?.repository
  if (repository === undefined) {
    return
  }

  const onChangeRepositoryAlias = (repository: Repository) => {
    app.props.dispatcher.showPopup({
      type: PopupType.ChangeRepositoryAlias,
      repository,
    })
  }

  const onRemoveRepositoryAlias = (repository: Repository) => {
    app.props.dispatcher.changeRepositoryAlias(repository, null)
  }

  const onCreateWorktree = (repository: Repository) => {
    app.props.dispatcher.showPopup({
      type: PopupType.AddWorktree,
      repository,
    })
  }

  const onShowWorktrees = () => {
    app.showWorktrees()
  }

  const items = generateRepositoryListContextMenu({
    onRemoveRepository: app.removeRepository,
    onShowRepository: app.showRepository,
    onOpenInShell: app.openInShell,
    onOpenInExternalEditor: app.openInExternalEditor,
    askForConfirmationOnRemoveRepository:
      app.state.askForConfirmationOnRepositoryRemoval,
    accounts: app.state.accounts,
    onChangeRepositoryAccount: app.changeRepositoryAccount,
    onShowRepositorySettings: app.showRepositorySettingsFor,
    externalEditorLabel: app.externalEditorLabel,
    onChangeRepositoryAlias: onChangeRepositoryAlias,
    onRemoveRepositoryAlias: onRemoveRepositoryAlias,
    onViewOnGitHub: app.viewOnGitHub,
    onCreateWorktree: enableWorktreeSupport() ? onCreateWorktree : undefined,
    onShowWorktrees: enableWorktreeSupport() ? onShowWorktrees : undefined,
    repository: repository,
    shellLabel: app.state.useCustomShell ? undefined : app.state.selectedShell,
  })

  showContextualMenu(items)
}

export function renderPushPullToolbarButton(app: AppRenderHost) {
  const selection = app.state.selectedState
  if (!selection || selection.type !== SelectionType.Repository) {
    return null
  }

  const state = selection.state
  const revertProgress = state.revertProgress
  if (revertProgress) {
    return (
      <RevertProgress
        progress={revertProgress}
        width={app.state.pushPullButtonWidth}
        dispatcher={app.props.dispatcher}
      />
    )
  }

  let remoteName = state.remote ? state.remote.name : null
  const progress = state.pushPullFetchProgress

  const { conflictState } = state.changesState

  const rebaseInProgress =
    conflictState !== null && conflictState.kind === 'rebase'

  const { aheadBehind, branchesState } = state
  const { pullWithRebase, tip } = branchesState

  if (tip.kind === TipState.Valid && tip.branch.upstreamRemoteName !== null) {
    remoteName = tip.branch.upstreamRemoteName

    if (tip.branch.upstreamWithoutRemote !== tip.branch.name) {
      remoteName = tip.branch.upstream
    }
  }

  const currentFoldout = app.state.currentFoldout

  const isDropdownOpen =
    currentFoldout !== null && currentFoldout.type === FoldoutType.PushPull

  const forcePushBranchState = getCurrentBranchForcePushState(
    branchesState,
    aheadBehind
  )

  /** The dropdown focus trap will stop focus event propagation we made need
   * in some of our dialogs (noticed with Lists). Disabled this when dialogs
   * are open */
  const enableFocusTrap = app.state.currentPopup === null

  return (
    <PushPullButton
      dispatcher={app.props.dispatcher}
      repository={selection.repository}
      aheadBehind={state.aheadBehind}
      numTagsToPush={state.tagsToPush !== null ? state.tagsToPush.length : 0}
      remoteName={remoteName}
      lastFetched={state.lastFetched}
      networkActionInProgress={state.isPushPullFetchInProgress}
      disabled={
        isAssistedCommitRepositoryLocked(state.changesState.assistedCommit) ||
        isRepositoryAffectedByAssistedCommit(selection.repository.path)
      }
      progress={progress}
      tipState={tip.kind}
      pullWithRebase={pullWithRebase}
      rebaseInProgress={rebaseInProgress}
      forcePushBranchState={forcePushBranchState}
      shouldNudge={
        app.state.currentOnboardingTutorialStep === TutorialStep.PushBranch
      }
      isDropdownOpen={isDropdownOpen}
      askForConfirmationOnForcePush={app.state.askForConfirmationOnForcePush}
      onDropdownStateChanged={app.onPushPullDropdownStateChanged}
      enableFocusTrap={enableFocusTrap}
      pushPullButtonWidth={app.state.pushPullButtonWidth}
    />
  )
}

export function renderBranchToolbarButton(
  app: AppRenderHost
): React.JSX.Element | null {
  const selection = app.state.selectedState

  if (selection == null || selection.type !== SelectionType.Repository) {
    return null
  }

  const currentFoldout = app.state.currentFoldout

  const isOpen =
    currentFoldout !== null && currentFoldout.type === FoldoutType.Branch

  const repository = selection.repository
  const { branchesState } = selection.state

  /** The dropdown focus trap will stop focus event propagation we made need
   * in some of our dialogs (noticed with Lists). Disabled this when dialogs
   * are open */
  const enableFocusTrap = app.state.currentPopup === null

  return (
    <BranchDropdown
      dispatcher={app.props.dispatcher}
      isOpen={isOpen}
      branchDropdownWidth={app.state.branchDropdownWidth}
      onDropDownStateChanged={app.onBranchDropdownStateChanged}
      repository={repository}
      repositoryState={selection.state}
      selectedTab={app.state.selectedBranchesTab}
      pullRequests={branchesState.openPullRequests}
      currentPullRequest={branchesState.currentPullRequest}
      isLoadingPullRequests={branchesState.isLoadingPullRequests}
      shouldNudge={
        app.state.currentOnboardingTutorialStep === TutorialStep.CreateBranch
      }
      showCIStatusPopover={app.state.showCIStatusPopover}
      emoji={app.state.emoji}
      enableFocusTrap={enableFocusTrap}
      underlineLinks={app.state.underlineLinks}
    />
  )
}

export function renderWorktreeToolbarButton(
  app: AppRenderHost
): React.JSX.Element | null {
  if (!enableWorktreeSupport()) {
    return null
  }

  const selection = app.state.selectedState

  if (selection == null || selection.type !== SelectionType.Repository) {
    return null
  }

  const { worktrees } = selection.state

  const currentFoldout = app.state.currentFoldout

  const isOpen =
    currentFoldout !== null && currentFoldout.type === FoldoutType.Worktree

  if (
    !shouldShowWorktreeDropdown(
      worktrees.length,
      isOpen,
      app.state.alwaysShowWorktreeList
    )
  ) {
    return null
  }

  const repository = selection.repository

  const enableFocusTrap = app.state.currentPopup === null

  return (
    <WorktreeDropdown
      dispatcher={app.props.dispatcher}
      repository={repository}
      worktrees={worktrees}
      isOpen={isOpen}
      onDropDownStateChanged={app.onWorktreeDropdownStateChanged}
      enableFocusTrap={enableFocusTrap}
      worktreeDropdownWidth={app.state.worktreeDropdownWidth}
      disabled={
        isAssistedCommitRepositoryLocked(
          selection.state.changesState.assistedCommit
        ) || isRepositoryAffectedByAssistedCommit(repository.path)
      }
    />
  )
}

export function renderToolbar(app: AppRenderHost) {
  /**
   * No toolbar if we're in the blank slate view.
   */
  if (app.inNoRepositoriesViewState()) {
    return null
  }

  const width = clamp(app.state.sidebarWidth)

  return (
    <Toolbar id="desktop-app-toolbar">
      <div className="sidebar-section" style={{ width }}>
        {renderRepositoryToolbarButton(app)}
      </div>
      {renderWorktreeToolbarButton(app)}
      {renderBranchToolbarButton(app)}
      {renderPushPullToolbarButton(app)}
    </Toolbar>
  )
}
