import * as React from 'react'
import { SelectionType } from '../lib/app-state'
import { assertNever } from '../lib/fatal-error'
import { RepositoriesList } from './repositories-list'
import { RepositoryView } from './repository'
import { CloningRepositoryView } from './cloning-repository'
import { MissingRepository } from './missing-repository'
import { NoRepositoriesView } from './no-repositories'
import type { AppRenderHost } from './app-render-host'

export function renderRepositoryList(app: AppRenderHost): React.JSX.Element {
  const selectedRepository = app.state.selectedState
    ? app.state.selectedState.repository
    : null

  const { useCustomShell, selectedShell } = app.state
  const filterText = app.state.repositoryFilterText
  const repositories = app.state.repositories
  return (
    <RepositoriesList
      filterText={filterText}
      onFilterTextChanged={app.onRepositoryFilterTextChanged}
      selectedRepository={selectedRepository}
      onSelectionChanged={app.onSelectionChanged}
      repositories={repositories}
      recentRepositories={app.state.recentRepositories}
      localRepositoryStateLookup={app.state.localRepositoryStateLookup}
      askForConfirmationOnRemoveRepository={
        app.state.askForConfirmationOnRepositoryRemoval
      }
      onRemoveRepository={app.removeRepository}
      onViewOnGitHub={app.viewOnGitHub}
      onOpenInShell={app.openInShell}
      onShowRepository={app.showRepository}
      onOpenInExternalEditor={app.openInExternalEditor}
      externalEditorLabel={app.externalEditorLabel}
      shellLabel={useCustomShell ? undefined : selectedShell}
      accounts={app.state.accounts}
      onChangeRepositoryAccount={app.changeRepositoryAccount}
      onShowRepositorySettings={app.showRepositorySettingsFor}
      dispatcher={app.props.dispatcher}
    />
  )
}

export function renderRepository(app: AppRenderHost) {
  const { accounts } = app.state

  if (app.inNoRepositoriesViewState()) {
    return (
      <NoRepositoriesView
        accounts={accounts}
        onCreate={app.showCreateRepository}
        onClone={app.showCloneRepo}
        onAdd={app.showAddLocalRepo}
        onCreateTutorialRepository={app.showCreateTutorialRepositoryPopup}
        onResumeTutorialRepository={app.onResumeTutorialRepository}
        tutorialPaused={app.isTutorialPaused()}
        apiRepositories={app.state.apiRepositories}
        onRefreshRepositories={app.onRefreshRepositories}
      />
    )
  }

  const state = app.state

  const selectedState = state.selectedState
  if (!selectedState) {
    return <NoRepositorySelected />
  }

  if (selectedState.type === SelectionType.Repository) {
    return (
      <RepositoryView
        ref={app.repositoryViewRef}
        // When switching repositories we want to remount the RepositoryView
        // component to reset the scroll positions.
        key={selectedState.repository.hash}
        repository={selectedState.repository}
        state={selectedState.state}
        dispatcher={app.props.dispatcher}
        emoji={state.emoji}
        sidebarWidth={state.sidebarWidth}
        commitSummaryWidth={state.commitSummaryWidth}
        stashedFilesWidth={state.stashedFilesWidth}
        issuesStore={app.props.issuesStore}
        gitHubUserStore={app.props.gitHubUserStore}
        onViewCommitOnGitHub={app.onViewCommitOnGitHub}
        imageDiffType={state.imageDiffType}
        hideWhitespaceInChangesDiff={state.hideWhitespaceInChangesDiff}
        hideWhitespaceInHistoryDiff={state.hideWhitespaceInHistoryDiff}
        showDiffCheckMarks={state.showDiffCheckMarks}
        preferAbsoluteDates={state.preferAbsoluteDates}
        showSideBySideDiff={state.showSideBySideDiff}
        focusCommitMessage={state.focusCommitMessage}
        askForConfirmationOnDiscardChanges={
          state.askForConfirmationOnDiscardChanges
        }
        askForConfirmationOnDiscardStash={
          state.askForConfirmationOnDiscardStash
        }
        askForConfirmationOnCheckoutCommit={
          state.askForConfirmationOnCheckoutCommit
        }
        askForConfirmationOnCommitFilteredChanges={
          state.askForConfirmationOnCommitFilteredChanges
        }
        accounts={state.accounts}
        isExternalEditorAvailable={
          state.useCustomEditor || state.selectedExternalEditor !== null
        }
        externalEditorLabel={app.externalEditorLabel}
        resolvedExternalEditor={state.resolvedExternalEditor}
        onOpenInExternalEditor={app.onOpenInExternalEditor}
        appMenu={state.appMenuState[0]}
        currentTutorialStep={state.currentOnboardingTutorialStep}
        onExitTutorial={app.onExitTutorial}
        isShowingModal={app.isShowingModal}
        isShowingFoldout={app.state.currentFoldout !== null}
        aheadBehindStore={app.props.aheadBehindStore}
        commitSpellcheckEnabled={app.state.commitSpellcheckEnabled}
        showCommitLengthWarning={app.state.showCommitLengthWarning}
        onCherryPick={app.startCherryPickWithoutBranch}
        pullRequestSuggestedNextAction={state.pullRequestSuggestedNextAction}
        showChangesFilter={state.showChangesFilter}
        shouldShowGenerateCommitMessageCallOut={
          !app.state.commitMessageGenerationButtonClicked
        }
        skipCommitHooks={selectedState.state.skipCommitHooks}
        signOffCommits={selectedState.state.signOffCommits}
        allowEmptyCommit={selectedState.state.allowEmptyCommit}
        onUpdateCommitOptions={app.onUpdateCommitOptions}
      />
    )
  } else if (selectedState.type === SelectionType.CloningRepository) {
    return (
      <CloningRepositoryView
        repository={selectedState.repository}
        progress={selectedState.progress}
      />
    )
  } else if (selectedState.type === SelectionType.MissingRepository) {
    return (
      <MissingRepository
        repository={selectedState.repository}
        dispatcher={app.props.dispatcher}
      />
    )
  } else {
    return assertNever(selectedState, `Unknown state: ${selectedState}`)
  }
}

function NoRepositorySelected() {
  return <div className="panel blankslate">No repository selected</div>
}
