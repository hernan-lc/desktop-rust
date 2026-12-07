import * as React from 'react'
import { lazyComponent } from './lib/lazy-component'
import { SelectionType } from '../lib/app-state'
import { assertNever } from '../lib/fatal-error'
import { getVersion, getName } from './lib/app-proxy'
import {
  getNonForkGitHubRepository,
  isRepositoryWithGitHubRepository,
} from '../models/repository'
import { Branch } from '../models/branch'
import { TipState } from '../models/tip'
import { CloningRepository } from '../models/cloning-repository'
import { RenameBranch } from './rename-branch'
import { DeleteBranch, DeleteRemoteBranch } from './delete-branch'
import { DiscardChanges } from './discard-changes'
import { CopilotSettingsDialog } from './preferences/copilot-settings-dialog'
import { EditCopilotBYOKProviderDialog } from './copilot/edit-byok-provider-dialog'
import { EditCopilotBYOKModelDialog } from './copilot/edit-byok-model-dialog'
import { ConfirmDeleteCopilotBYOKProviderDialog } from './copilot/confirm-delete-byok-provider-dialog'
import { OpenWithExternalEditor } from './open-with-external-editor/open-with-external-editor'
import { RepositorySettings } from './repository-settings'
import { RepositoryAccountDialog } from './repository-account/repository-account-dialog'
import { ConfirmAccountSignOut } from './repository-account/confirm-account-sign-out'
import { AddExistingRepository, CreateRepository } from './add-repository'
import { CloneRepository } from './clone-repository'
import { CreateBranch } from './create-branch'
import { SignIn } from './sign-in'
import { InstallGit } from './install-git'
import { EditorError } from './editor'
import { CopilotAppNotFoundDialog } from './copilot-app/copilot-app-not-found-dialog'
import { Publish } from './publish-repository'
import { UntrustedCertificate } from './untrusted-certificate'
import { ConfirmRemoveRepository } from './remove-repository'
import { TermsAndConditions } from './terms-and-conditions'
import { PushBranchCommits } from './branches'
import { GenericGitAuthentication } from './generic-git-auth'
import { ShellError } from './shell'
import { InitializeLFS, AttributeMismatch } from './lfs'
import { UpstreamAlreadyExists } from './upstream-already-exists'
import { DeletePullRequest } from './delete-branch/delete-pull-request-dialog'
import { CommitConflictsWarning } from './merge-conflicts'
import { PopupType, Popup } from '../models/popup'
import { OversizedFiles } from './changes/oversized-files-warning'
import { DiscardRecoveryDialog } from './changes/discard-recovery'
import { PushNeedsPullWarning } from './push-needs-pull'
import { StashAndSwitchBranch } from './stash-changes/stash-and-switch-branch-dialog'
import { OverwriteStash } from './stash-changes/overwrite-stashed-changes-dialog'
import { ConfirmDiscardStashDialog } from './stashing/confirm-discard-stash'
import { ConfirmCheckoutCommitDialog } from './checkout/confirm-checkout-commit'
import { CreateTutorialRepositoryDialog } from './no-repositories/create-tutorial-repository-dialog'
import { ConfirmExitTutorial } from './tutorial'
import { WorkflowPushRejectedDialog } from './workflow-push-rejected/workflow-push-rejected'
import { SAMLReauthRequiredDialog } from './saml-reauth-required/saml-reauth-required'
import { CreateForkDialog } from './forks/create-fork-dialog'
import { GitHubRepository } from '../models/github-repository'
import { CreateTag } from './create-tag'
import { DeleteTag } from './delete-tag'
import { ChooseForkSettings } from './choose-fork-settings'
import { DiscardSelection } from './discard-changes/discard-selection-dialog'
import { LocalChangesOverwrittenDialog } from './local-changes-overwritten/local-changes-overwritten-dialog'
import { getAccountForRepository } from '../lib/get-account-for-repository'
import { MoveToApplicationsFolder } from './move-to-applications-folder'
import { ChangeRepositoryAlias } from './change-repository-alias/change-repository-alias-dialog'
import { ThankYou } from './thank-you'
import { ConfirmForcePush } from './rebase/confirm-force-push'
import { enableCopilotSdkCommitMessageGeneration } from '../lib/feature-flag'
import { getCopilotAccountCacheKey } from '../lib/stores/copilot-store'
const Preferences = lazyComponent(() =>
  import('./preferences').then(m => ({ default: m.Preferences }))
)
const CopilotCustomProvidersDialog = lazyComponent(() =>
  import('./preferences/copilot-custom-providers-dialog').then(m => ({
    default: m.CopilotCustomProvidersDialog,
  }))
)
const About = lazyComponent(() =>
  import('./about').then(m => ({ default: m.About }))
)
const Acknowledgements = lazyComponent(() =>
  import('./acknowledgements').then(m => ({ default: m.Acknowledgements }))
)
const ReleaseNotes = lazyComponent(() =>
  import('./release-notes').then(m => ({ default: m.ReleaseNotes }))
)

import type { AppPopupHost } from './app-popup-host'

export type PrimaryPopup = Extract<
  Popup,
  {
    type:
      | PopupType.RenameBranch
      | PopupType.DeleteBranch
      | PopupType.DeleteRemoteBranch
      | PopupType.ConfirmDiscardChanges
      | PopupType.ConfirmDiscardSelection
      | PopupType.RecoveryHistory
      | PopupType.Preferences
      | PopupType.CopilotUserSettings
      | PopupType.CopilotCustomProviders
      | PopupType.RepositoryAccount
      | PopupType.ConfirmAccountSignOut
      | PopupType.RepositorySettings
      | PopupType.SignIn
      | PopupType.AddRepository
      | PopupType.CreateRepository
      | PopupType.CloneRepository
      | PopupType.CreateBranch
      | PopupType.InstallGit
      | PopupType.EditCopilotBYOKProvider
      | PopupType.EditCopilotBYOKModel
      | PopupType.ConfirmDeleteCopilotBYOKProvider
      | PopupType.About
      | PopupType.PublishRepository
      | PopupType.UntrustedCertificate
      | PopupType.Acknowledgements
      | PopupType.RemoveRepository
      | PopupType.TermsAndConditions
      | PopupType.PushBranchCommits
      | PopupType.GenericGitAuthentication
      | PopupType.ExternalEditorFailed
      | PopupType.OpenWithExternalEditor
      | PopupType.CopilotAppNotFound
      | PopupType.OpenShellFailed
      | PopupType.InitializeLFS
      | PopupType.LFSAttributeMismatch
      | PopupType.UpstreamAlreadyExists
      | PopupType.ReleaseNotes
      | PopupType.DeletePullRequest
      | PopupType.OversizedFiles
      | PopupType.CommitConflictsWarning
      | PopupType.PushNeedsPull
      | PopupType.ConfirmForcePush
      | PopupType.StashAndSwitchBranch
      | PopupType.ConfirmOverwriteStash
      | PopupType.ConfirmDiscardStash
      | PopupType.ConfirmCheckoutCommit
      | PopupType.CreateTutorialRepository
      | PopupType.ConfirmExitTutorial
      | PopupType.PushRejectedDueToMissingWorkflowScope
      | PopupType.SAMLReauthRequired
      | PopupType.CreateFork
      | PopupType.CreateTag
      | PopupType.DeleteTag
      | PopupType.ChooseForkSettings
      | PopupType.LocalChangesOverwritten
      | PopupType.MoveToApplicationsFolder
      | PopupType.ChangeRepositoryAlias
      | PopupType.ThankYou
  }
>

type PopupDismissed = ReturnType<AppPopupHost['getOnPopupDismissedFn']>

export function renderPrimaryPopup(
  host: AppPopupHost,
  popup: PrimaryPopup,
  popupId: number,
  onPopupDismissedFn: PopupDismissed,
  isTopMost: boolean
): React.JSX.Element | null {
  switch (popup.type) {
    case PopupType.RenameBranch:
      return (
        <RenameBranch
          key="rename-branch"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          branch={popup.branch}
          accounts={host.state.accounts}
          cachedRepoRulesets={host.state.cachedRepoRulesets}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.DeleteBranch:
      return (
        <DeleteBranch
          key="delete-branch"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          branch={popup.branch}
          existsOnRemote={popup.existsOnRemote}
          onDismissed={onPopupDismissedFn}
          onDeleted={host.onBranchDeleted}
        />
      )
    case PopupType.DeleteRemoteBranch:
      return (
        <DeleteRemoteBranch
          key="delete-remote-branch"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          branch={popup.branch}
          onDismissed={onPopupDismissedFn}
          onDeleted={host.onBranchDeleted}
        />
      )
    case PopupType.ConfirmDiscardChanges:
      const showSetting =
        popup.showDiscardChangesSetting === undefined
          ? true
          : popup.showDiscardChangesSetting
      const discardingAllChanges =
        popup.discardingAllChanges === undefined
          ? false
          : popup.discardingAllChanges

      return (
        <DiscardChanges
          key="discard-changes"
          repository={popup.repository}
          dispatcher={host.props.dispatcher}
          files={popup.files}
          confirmDiscardChanges={host.state.askForConfirmationOnDiscardChanges}
          showDiscardChangesSetting={showSetting}
          discardingAllChanges={discardingAllChanges}
          onDismissed={onPopupDismissedFn}
          onConfirmDiscardChangesChanged={host.onConfirmDiscardChangesChanged}
        />
      )
    case PopupType.ConfirmDiscardSelection:
      return (
        <DiscardSelection
          key="discard-selection"
          repository={popup.repository}
          dispatcher={host.props.dispatcher}
          file={popup.file}
          diff={popup.diff}
          selection={popup.selection}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.RecoveryHistory:
      return (
        <DiscardRecoveryDialog
          repository={popup.repository}
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.Preferences:
      let repository = host.getRepository()

      if (repository instanceof CloningRepository) {
        repository = null
      }

      return (
        <Preferences
          key="preferences"
          initialSelectedTab={popup.initialSelectedTab}
          dispatcher={host.props.dispatcher}
          accounts={host.state.accounts}
          confirmRepositoryRemoval={
            host.state.askForConfirmationOnRepositoryRemoval
          }
          confirmDiscardChanges={host.state.askForConfirmationOnDiscardChanges}
          confirmDiscardChangesPermanently={
            host.state.askForConfirmationOnDiscardChangesPermanently
          }
          confirmDiscardStash={host.state.askForConfirmationOnDiscardStash}
          confirmCheckoutCommit={host.state.askForConfirmationOnCheckoutCommit}
          confirmForcePush={host.state.askForConfirmationOnForcePush}
          confirmUndoCommit={host.state.askForConfirmationOnUndoCommit}
          askForConfirmationOnCommitFilteredChanges={
            host.state.askForConfirmationOnCommitFilteredChanges
          }
          confirmCommitMessageOverride={
            host.state.askForConfirmationOnCommitMessageOverride
          }
          confirmWorktreeRemoval={
            host.state.askForConfirmationOnWorktreeRemoval
          }
          uncommittedChangesStrategy={host.state.uncommittedChangesStrategy}
          selectedExternalEditor={host.state.selectedExternalEditor}
          useWindowsOpenSSH={host.state.useWindowsOpenSSH}
          showCommitLengthWarning={host.state.showCommitLengthWarning}
          notificationsEnabled={host.state.notificationsEnabled}
          optOutOfUsageTracking={host.state.optOutOfUsageTracking}
          useExternalCredentialHelper={host.state.useExternalCredentialHelper}
          repository={repository}
          onDismissed={onPopupDismissedFn}
          selectedShell={host.state.selectedShell}
          selectedTheme={host.state.selectedTheme}
          selectedTabSize={host.state.selectedTabSize}
          useCustomEditor={host.state.useCustomEditor}
          customEditor={host.state.customEditor}
          useCustomShell={host.state.useCustomShell}
          customShell={host.state.customShell}
          copilotAppPath={host.state.copilotAppPath}
          repositoryIndicatorsEnabled={host.state.repositoryIndicatorsEnabled}
          onEditGlobalGitConfig={host.editGlobalGitConfig}
          underlineLinks={host.state.underlineLinks}
          showDiffCheckMarks={host.state.showDiffCheckMarks}
          alwaysShowWorktreeList={host.state.alwaysShowWorktreeList}
          selectedCopilotModelsByAccount={
            host.state.selectedCopilotModelsByAccount
          }
          copilotModelsByAccount={host.state.copilotModelsByAccount}
          copilotQuotaSnapshotsByAccount={
            host.state.copilotQuotaSnapshotsByAccount
          }
          byokProviders={host.state.byokProviders}
          alwaysUseCopilotForConflictResolution={
            host.state.alwaysUseCopilotForConflictResolution
          }
        />
      )
    case PopupType.CopilotUserSettings:
      return (
        <CopilotSettingsDialog
          key={`copilot-settings-${getCopilotAccountCacheKey(popup.account)}`}
          account={popup.account}
          selectedCopilotModels={host.getSelectedCopilotModelsForAccount(
            popup.account
          )}
          copilotModels={host.getCopilotModelsForAccount(popup.account)}
          copilotQuotaSnapshots={host.getCopilotQuotaSnapshotsForAccount(
            popup.account
          )}
          byokProviders={host.state.byokProviders}
          showBYOKSettings={enableCopilotSdkCommitMessageGeneration(
            popup.account
          )}
          alwaysUseCopilotForConflictResolution={
            host.state.alwaysUseCopilotForConflictResolution
          }
          onSelectedCopilotModelChanged={host.onSelectedCopilotModelChanged}
          onAlwaysUseCopilotForConflictResolutionChanged={
            host.onAlwaysUseCopilotForConflictResolutionChanged
          }
          onConfigureCustomProviders={host.onConfigureCopilotCustomProviders}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.CopilotCustomProviders:
      return (
        <CopilotCustomProvidersDialog
          key="copilot-custom-providers"
          providers={host.state.byokProviders}
          onAddProvider={host.onAddCopilotBYOKProvider}
          onEditProvider={host.onEditCopilotBYOKProvider}
          onDeleteProvider={host.onDeleteCopilotBYOKProvider}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.RepositoryAccount:
      return (
        <RepositoryAccountDialog
          key={`repository-account-${popup.repository.id}`}
          repository={popup.repository}
          accounts={popup.accounts ?? host.state.accounts}
          dispatcher={host.props.dispatcher}
          onComplete={popup.onComplete}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.ConfirmAccountSignOut:
      return (
        <ConfirmAccountSignOut
          key="confirm-account-sign-out"
          account={popup.account}
          repositoryCount={popup.repositoryCount}
          onComplete={popup.onComplete}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.RepositorySettings: {
      const repository = popup.repository
      const state = host.props.repositoryStateManager.get(repository)
      const repositoryAccount = getAccountForRepository(
        host.state.accounts,
        repository
      )

      return (
        <RepositorySettings
          key={`repository-settings-${repository.hash}`}
          initialSelectedTab={popup.initialSelectedTab}
          remote={state.remote}
          dispatcher={host.props.dispatcher}
          repository={repository}
          repositoryAccount={repositoryAccount}
          accounts={host.state.accounts}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.SignIn:
      return (
        <SignIn
          key="sign-in"
          signInState={host.state.signInState}
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.AddRepository:
      return (
        <AddExistingRepository
          key="add-existing-repository"
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          path={popup.path}
        />
      )
    case PopupType.CreateRepository:
      return (
        <CreateRepository
          key="create-repository"
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          initialPath={popup.path}
          isTopMost={isTopMost}
        />
      )
    case PopupType.CloneRepository:
      return (
        <CloneRepository
          key="clone-repository"
          accounts={host.state.accounts}
          initialURL={popup.initialURL}
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          selectedTab={host.state.selectedCloneRepositoryTab}
          onTabSelected={host.onCloneRepositoriesTabSelected}
          selectedAccount={host.state.selectedCloneAccount}
          apiRepositories={host.state.apiRepositories}
          onRefreshRepositories={host.onRefreshRepositories}
          isTopMost={isTopMost}
        />
      )
    case PopupType.CreateBranch: {
      const state = host.props.repositoryStateManager.get(popup.repository)
      const branchesState = state.branchesState
      const repository = popup.repository

      if (branchesState.tip.kind === TipState.Unknown) {
        onPopupDismissedFn()
        return null
      }

      let upstreamGhRepo: GitHubRepository | null = null
      let upstreamDefaultBranch: Branch | null = null

      if (isRepositoryWithGitHubRepository(repository)) {
        upstreamGhRepo = getNonForkGitHubRepository(repository)
        upstreamDefaultBranch = branchesState.upstreamDefaultBranch
      }

      return (
        <CreateBranch
          key="create-branch"
          tip={branchesState.tip}
          defaultBranch={branchesState.defaultBranch}
          upstreamDefaultBranch={upstreamDefaultBranch}
          allBranches={branchesState.allBranches}
          repository={repository}
          targetCommit={popup.targetCommit}
          upstreamGitHubRepository={upstreamGhRepo}
          accounts={host.state.accounts}
          cachedRepoRulesets={host.state.cachedRepoRulesets}
          onBranchCreatedFromCommit={host.onBranchCreatedFromCommit}
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          initialName={popup.initialName || ''}
        />
      )
    }
    case PopupType.InstallGit:
      return (
        <InstallGit
          key="install-git"
          onDismissed={onPopupDismissedFn}
          onOpenShell={path =>
            host.onOpenShellIgnoreWarning(path, popup.repository)
          }
          path={popup.path}
        />
      )
    case PopupType.EditCopilotBYOKProvider:
      return (
        <EditCopilotBYOKProviderDialog
          key="edit-copilot-byok-provider"
          dispatcher={host.props.dispatcher}
          provider={popup.provider}
          onSave={host.onSaveCopilotBYOKProvider}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.EditCopilotBYOKModel:
      return (
        <EditCopilotBYOKModelDialog
          key="edit-copilot-byok-model"
          model={popup.model}
          otherModelIds={popup.otherModelIds}
          onSave={popup.onSave}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.ConfirmDeleteCopilotBYOKProvider:
      return (
        <ConfirmDeleteCopilotBYOKProviderDialog
          key="confirm-delete-copilot-byok-provider"
          provider={popup.provider}
          onConfirm={host.onConfirmDeleteCopilotBYOKProvider}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.About:
      const version = __DEV__ ? __SHA__.substring(0, 10) : getVersion()

      return (
        <About
          key="about"
          onDismissed={onPopupDismissedFn}
          applicationName={getName()}
          applicationVersion={version}
          applicationArchitecture={process.arch}
          onCheckForNonStaggeredUpdates={host.onCheckForNonStaggeredUpdates}
          onShowAcknowledgements={host.showAcknowledgements}
          onShowTermsAndConditions={host.showTermsAndConditions}
          updateState={host.state.updateState}
          onQuitAndInstall={host.onQuitAndInstall}
        />
      )
    case PopupType.PublishRepository:
      return (
        <Publish
          key="publish"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          accounts={host.state.accounts}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.UntrustedCertificate:
      return (
        <UntrustedCertificate
          key="untrusted-certificate"
          certificate={popup.certificate}
          url={popup.url}
          onDismissed={onPopupDismissedFn}
          onContinue={host.onContinueWithUntrustedCertificate}
        />
      )
    case PopupType.Acknowledgements:
      return (
        <Acknowledgements
          key="acknowledgements"
          onDismissed={onPopupDismissedFn}
          applicationVersion={getVersion()}
        />
      )
    case PopupType.RemoveRepository:
      return (
        <ConfirmRemoveRepository
          key="confirm-remove-repository"
          repository={popup.repository}
          onConfirmation={host.onConfirmRepoRemoval}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.TermsAndConditions:
      return (
        <TermsAndConditions
          key="terms-and-conditions"
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.PushBranchCommits:
      return (
        <PushBranchCommits
          key="push-branch-commits"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          branch={popup.branch}
          unPushedCommits={popup.unPushedCommits}
          onConfirm={host.openCreatePullRequestInBrowser}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.GenericGitAuthentication:
      const onDismiss = () => {
        popup.onDismiss?.()
        onPopupDismissedFn()
      }

      return (
        <GenericGitAuthentication
          key="generic-git-authentication"
          remoteUrl={popup.remoteUrl}
          username={popup.username}
          // eslint-disable-next-line react/jsx-no-bind
          onDismiss={onDismiss}
          onSave={popup.onSubmit}
        />
      )
    case PopupType.ExternalEditorFailed:
      const openPreferences = popup.openPreferences
      const suggestDefaultEditor = popup.suggestDefaultEditor

      return (
        <EditorError
          key="editor-error"
          message={popup.message}
          onDismissed={onPopupDismissedFn}
          showPreferencesDialog={host.onShowIntegrationsPreferences}
          viewPreferences={openPreferences}
          suggestDefaultEditor={suggestDefaultEditor}
        />
      )
    case PopupType.OpenWithExternalEditor:
      return (
        <OpenWithExternalEditor
          onDismissed={onPopupDismissedFn}
          onOpenWithEditor={host.openRepositoryInSelectedEditor}
        />
      )
    case PopupType.CopilotAppNotFound:
      return (
        <CopilotAppNotFoundDialog
          key="copilot-app"
          onDismissed={onPopupDismissedFn}
          showPreferencesDialog={host.onShowIntegrationsPreferences}
        />
      )
    case PopupType.OpenShellFailed:
      return (
        <ShellError
          key="shell-error"
          message={popup.message}
          onDismissed={onPopupDismissedFn}
          showPreferencesDialog={host.onShowIntegrationsPreferences}
        />
      )
    case PopupType.InitializeLFS:
      return (
        <InitializeLFS
          key="initialize-lfs"
          repositories={popup.repositories}
          onDismissed={onPopupDismissedFn}
          onInitialize={host.initializeLFS}
        />
      )
    case PopupType.LFSAttributeMismatch:
      return (
        <AttributeMismatch
          key="lsf-attribute-mismatch"
          onDismissed={onPopupDismissedFn}
          onUpdateExistingFilters={host.updateExistingLFSFilters}
          onEditGlobalGitConfig={host.editGlobalGitConfig}
        />
      )
    case PopupType.UpstreamAlreadyExists:
      return (
        <UpstreamAlreadyExists
          key="upstream-already-exists"
          repository={popup.repository}
          existingRemote={popup.existingRemote}
          onDismissed={onPopupDismissedFn}
          onUpdate={host.onUpdateExistingUpstreamRemote}
          onIgnore={host.onIgnoreExistingUpstreamRemote}
        />
      )
    case PopupType.ReleaseNotes:
      return (
        <ReleaseNotes
          key="release-notes"
          emoji={host.state.emoji}
          newReleases={popup.newReleases}
          onDismissed={onPopupDismissedFn}
          underlineLinks={host.state.underlineLinks}
        />
      )
    case PopupType.DeletePullRequest:
      return (
        <DeletePullRequest
          key="delete-pull-request"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          branch={popup.branch}
          onDismissed={onPopupDismissedFn}
          pullRequest={popup.pullRequest}
        />
      )
    case PopupType.OversizedFiles:
      return (
        <OversizedFiles
          key="oversized-files"
          oversizedFiles={popup.oversizedFiles}
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          context={popup.context}
          repository={popup.repository}
          reviewBasis={popup.reviewBasis}
        />
      )
    case PopupType.CommitConflictsWarning:
      return (
        <CommitConflictsWarning
          key="commit-conflicts-warning"
          dispatcher={host.props.dispatcher}
          files={popup.files}
          repository={popup.repository}
          context={popup.context}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.PushNeedsPull:
      return (
        <PushNeedsPullWarning
          key="push-needs-pull"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.ConfirmForcePush: {
      const { askForConfirmationOnForcePush } = host.state

      return (
        <ConfirmForcePush
          key="confirm-force-push"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          upstreamBranch={popup.upstreamBranch}
          askForConfirmationOnForcePush={askForConfirmationOnForcePush}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.StashAndSwitchBranch: {
      const { repository, branchToCheckout } = popup
      const { branchesState, changesState } =
        host.props.repositoryStateManager.get(repository)
      const { tip } = branchesState

      if (tip.kind !== TipState.Valid) {
        return null
      }

      const currentBranch = tip.branch
      const hasAssociatedStash = changesState.stashEntry !== null

      return (
        <StashAndSwitchBranch
          key="stash-and-switch-branch"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          currentBranch={currentBranch}
          branchToCheckout={branchToCheckout}
          hasAssociatedStash={hasAssociatedStash}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.ConfirmOverwriteStash: {
      const { repository, branchToCheckout: branchToCheckout } = popup
      return (
        <OverwriteStash
          key="overwrite-stash"
          dispatcher={host.props.dispatcher}
          repository={repository}
          branchToCheckout={branchToCheckout}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.ConfirmDiscardStash: {
      const { repository, stash } = popup

      return (
        <ConfirmDiscardStashDialog
          key="confirm-discard-stash-dialog"
          dispatcher={host.props.dispatcher}
          askForConfirmationOnDiscardStash={
            host.state.askForConfirmationOnDiscardStash
          }
          repository={repository}
          stash={stash}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.ConfirmCheckoutCommit: {
      const { repository, commit } = popup

      return (
        <ConfirmCheckoutCommitDialog
          key="confirm-checkout-commit-dialog"
          dispatcher={host.props.dispatcher}
          askForConfirmationOnCheckoutCommit={
            host.state.askForConfirmationOnDiscardStash
          }
          repository={repository}
          commit={commit}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.CreateTutorialRepository: {
      return (
        <CreateTutorialRepositoryDialog
          key="create-tutorial-repository-dialog"
          account={popup.account}
          progress={popup.progress}
          onDismissed={onPopupDismissedFn}
          onCreateTutorialRepository={host.onCreateTutorialRepository}
        />
      )
    }
    case PopupType.ConfirmExitTutorial: {
      return (
        <ConfirmExitTutorial
          key="confirm-exit-tutorial"
          onDismissed={onPopupDismissedFn}
          onContinue={host.onExitTutorialToHomeScreen}
        />
      )
    }
    case PopupType.PushRejectedDueToMissingWorkflowScope:
      return (
        <WorkflowPushRejectedDialog
          onDismissed={onPopupDismissedFn}
          rejectedPath={popup.rejectedPath}
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
        />
      )
    case PopupType.SAMLReauthRequired:
      return (
        <SAMLReauthRequiredDialog
          onDismissed={onPopupDismissedFn}
          organizationName={popup.organizationName}
          endpoint={popup.endpoint}
          retryAction={popup.retryAction}
          dispatcher={host.props.dispatcher}
        />
      )
    case PopupType.CreateFork:
      return (
        <CreateForkDialog
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          account={popup.account}
        />
      )
    case PopupType.CreateTag: {
      return (
        <CreateTag
          key="create-tag"
          repository={popup.repository}
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          targetCommitSha={popup.targetCommitSha}
          initialName={popup.initialName}
          localTags={popup.localTags}
        />
      )
    }
    case PopupType.DeleteTag: {
      return (
        <DeleteTag
          key="delete-tag"
          repository={popup.repository}
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
          tagName={popup.tagName}
        />
      )
    }
    case PopupType.ChooseForkSettings: {
      return (
        <ChooseForkSettings
          repository={popup.repository}
          onDismissed={onPopupDismissedFn}
          dispatcher={host.props.dispatcher}
        />
      )
    }
    case PopupType.LocalChangesOverwritten:
      const selectedState = host.state.selectedState

      const existingStash =
        selectedState !== null &&
        selectedState.type === SelectionType.Repository
          ? selectedState.state.changesState.stashEntry
          : null

      return (
        <LocalChangesOverwrittenDialog
          repository={popup.repository}
          dispatcher={host.props.dispatcher}
          hasExistingStash={existingStash !== null}
          retryAction={popup.retryAction}
          onDismissed={onPopupDismissedFn}
          files={popup.files}
          submoduleTransitions={popup.submoduleTransitions}
        />
      )
    case PopupType.MoveToApplicationsFolder: {
      return (
        <MoveToApplicationsFolder
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.ChangeRepositoryAlias: {
      return (
        <ChangeRepositoryAlias
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.ThankYou:
      return (
        <ThankYou
          key="thank-you"
          emoji={host.state.emoji}
          userContributions={popup.userContributions}
          friendlyName={popup.friendlyName}
          latestVersion={popup.latestVersion}
          onDismissed={onPopupDismissedFn}
        />
      )
    default:
      return assertNever(popup, `Unknown popup type: ${popup}`)
  }
}
