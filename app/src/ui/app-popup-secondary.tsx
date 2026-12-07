import * as React from 'react'
import { SelectionType } from '../lib/app-state'
import { assertNever } from '../lib/fatal-error'
import { TipState } from '../models/tip'
import { getConflictResolutionModelDisplay } from '../lib/copilot/conflict-resolution-model'
import { AppError } from './app-error'
import { PopupType, Popup } from '../models/popup'
import { hasWritePermission } from '../models/github-repository'
import {
  getAccountForCommitMessageGeneration,
  getAccountForCopilotConflictResolution,
  getAccountForRepository,
} from '../lib/get-account-for-repository'
import { CommitMessageDialog } from './commit-message/commit-message-dialog'
import { buildAutocompletionProviders } from './autocompletion'
import { MultiCommitOperation } from './multi-commit-operation/multi-commit-operation'
import { WarnLocalChangesBeforeUndo } from './undo/warn-local-changes-before-undo'
import { WarningBeforeReset } from './reset/warning-before-reset'
import { InvalidatedToken } from './invalidated-token/invalidated-token'
import { AddSSHHost } from './ssh/add-ssh-host'
import { SSHKeyPassphrase } from './ssh/ssh-key-passphrase'
import { PullRequestChecksFailed } from './notifications/pull-request-checks-failed'
import { CICheckRunRerunDialog } from './check-runs/ci-check-run-rerun-dialog'
import { WarnForcePushDialog } from './multi-commit-operation/dialog/warn-force-push-dialog'
import { DiscardChangesRetryDialog } from './discard-changes/discard-changes-retry-dialog'
import { PullRequestReview } from './notifications/pull-request-review'
import { SSHUserPassword } from './ssh/ssh-user-password'
import { UnreachableCommitsDialog } from './history/unreachable-commits-dialog'
import { OpenPullRequestDialog } from './open-pull-request/open-pull-request-dialog'
import { sendNonFatalException } from '../lib/helpers/non-fatal-exception'
import { InstallingUpdate } from './installing-update/installing-update'
import { TestNotifications } from './test-notifications/test-notifications'
import { PullRequestComment } from './notifications/pull-request-comment'
import { UnknownAuthors } from './unknown-authors/unknown-authors-dialog'
import { IconPreviewDialog } from './octicons/icon-preview-dialog'
import { ConfirmCommitFilteredChanges } from './changes/confirm-commit-filtered-changes-dialog'
import { AboutTestDialog } from './about/about-test-dialog'
import { TestCLIActionDialog } from './cli-action/test-cli-action-dialog'
import { TestCopilotSnapshotCardDialog } from './preferences/test-copilot-snapshot-card-dialog'
import { TestTokenExpirationDialog } from './preferences/test-token-expiration-dialog'
import { enableCopilotSdkCommitMessageGeneration } from '../lib/feature-flag'
import { PushProtectionErrorDialog } from './secret-scanning/push-protection-error-dialog'
import { GenerateCommitMessageOverrideWarning } from './generate-commit-message/generate-commit-message-override-warning'
import { CopilotDisclaimer } from './copilot/copilot-disclaimer'
import { CopilotConflictResolutionAlwaysNudge } from './multi-commit-operation/dialog/copilot-conflict-resolution-always-nudge'
import { BypassPushProtectionDialog } from './secret-scanning/bypass-push-protection-dialog'
import { HookFailed } from './hook-failed/hook-failed'
import { CommitProgress } from './commit-progress/commit-progress'
import { AddWorktreeDialog } from './worktrees/add-worktree-dialog'
import { RenameWorktreeDialog } from './worktrees/rename-worktree-dialog'
import { DeleteWorktreeDialog } from './worktrees/delete-worktree-dialog'
import { DeleteWorktreeFailedDialog } from './worktrees/delete-worktree-failed-dialog'
import type { AppPopupHost } from './app-popup-host'

export type SecondaryPopup = Extract<
  Popup,
  {
    type:
      | PopupType.CommitMessage
      | PopupType.MultiCommitOperation
      | PopupType.WarnLocalChangesBeforeUndo
      | PopupType.WarningBeforeReset
      | PopupType.InvalidatedToken
      | PopupType.AddSSHHost
      | PopupType.SSHKeyPassphrase
      | PopupType.SSHUserPassword
      | PopupType.PullRequestChecksFailed
      | PopupType.CICheckRunRerun
      | PopupType.WarnForcePush
      | PopupType.DiscardChangesRetry
      | PopupType.PullRequestReview
      | PopupType.UnreachableCommits
      | PopupType.StartPullRequest
      | PopupType.Error
      | PopupType.InstallingUpdate
      | PopupType.TestNotifications
      | PopupType.PullRequestComment
      | PopupType.UnknownAuthors
      | PopupType.TestIcons
      | PopupType.ConfirmCommitFilteredChanges
      | PopupType.TestAbout
      | PopupType.TestCLIAction
      | PopupType.TestCopilotSnapshotCard
      | PopupType.TestTokenExpiration
      | PopupType.PushProtectionError
      | PopupType.BypassPushProtection
      | PopupType.GenerateCommitMessageOverrideWarning
      | PopupType.GenerateCommitMessageDisclaimer
      | PopupType.AssistedCommitDisclaimer
      | PopupType.CopilotConflictResolutionDisclaimer
      | PopupType.CopilotConflictResolutionAlwaysNudge
      | PopupType.HookFailed
      | PopupType.CommitProgress
      | PopupType.AddWorktree
      | PopupType.RenameWorktree
      | PopupType.DeleteWorktree
      | PopupType.DeleteWorktreeFailed
  }
>

type PopupDismissed = ReturnType<AppPopupHost['getOnPopupDismissedFn']>

export function renderSecondaryPopup(
  host: AppPopupHost,
  popup: SecondaryPopup,
  popupId: number,
  onPopupDismissedFn: PopupDismissed,
  isTopMost: boolean
): React.JSX.Element | null {
  switch (popup.type) {
    case PopupType.CommitMessage:
      const repositoryState = host.props.repositoryStateManager.get(
        popup.repository
      )

      const { tip } = repositoryState.branchesState
      const currentBranchName: string | null =
        tip.kind === TipState.Valid ? tip.branch.name : null

      const hasWritePermissionForRepository =
        popup.repository.gitHubRepository === null ||
        hasWritePermission(popup.repository.gitHubRepository)

      const autocompletionProviders = buildAutocompletionProviders(
        popup.repository,
        host.props.dispatcher,
        host.state.emoji,
        host.props.issuesStore,
        host.props.gitHubUserStore,
        host.state.accounts
      )

      const repositoryAccount = getAccountForRepository(
        host.state.accounts,
        popup.repository
      )

      return (
        <CommitMessageDialog
          key="commit-message"
          autocompletionProviders={autocompletionProviders}
          branch={currentBranchName}
          coAuthors={popup.coAuthors}
          commitAuthor={repositoryState.commitAuthor}
          commitMessage={popup.commitMessage}
          commitSpellcheckEnabled={host.state.commitSpellcheckEnabled}
          showCommitLengthWarning={host.state.showCommitLengthWarning}
          dialogButtonText={popup.dialogButtonText}
          dialogTitle={popup.dialogTitle}
          dispatcher={host.props.dispatcher}
          prepopulateCommitSummary={popup.prepopulateCommitSummary}
          repository={popup.repository}
          showBranchProtected={
            repositoryState.changesState.currentBranchProtected
          }
          repoRulesInfo={repositoryState.changesState.currentRepoRulesInfo}
          aheadBehind={repositoryState.aheadBehind}
          showCoAuthoredBy={popup.showCoAuthoredBy}
          showNoWriteAccess={!hasWritePermissionForRepository}
          onDismissed={onPopupDismissedFn}
          onSubmitCommitMessage={popup.onSubmitCommitMessage}
          repositoryAccount={repositoryAccount}
          accounts={host.state.accounts}
          skipCommitHooks={repositoryState.skipCommitHooks}
          signOffCommits={repositoryState.signOffCommits}
          allowEmptyCommit={repositoryState.allowEmptyCommit}
          onUpdateCommitOptions={host.onUpdateCommitOptions}
        />
      )
    case PopupType.MultiCommitOperation: {
      const { selectedState, emoji } = host.state

      if (
        selectedState === null ||
        selectedState.type !== SelectionType.Repository
      ) {
        return null
      }

      const { changesState, multiCommitOperationState } = selectedState.state
      const { workingDirectory, conflictState } = changesState
      if (multiCommitOperationState === null) {
        log.warn(
          '[App] invalid state encountered - multi commit flow should not be active when step is null'
        )
        return null
      }

      const account = getAccountForCopilotConflictResolution(
        host.state.accounts,
        popup.repository
      )
      const selectedCopilotModels =
        account === undefined
          ? {}
          : host.getSelectedCopilotModelsForAccount(account)
      const copilotModels =
        account === undefined ? null : host.getCopilotModelsForAccount(account)

      return (
        <MultiCommitOperation
          key="multi-commit-operation"
          repository={popup.repository}
          dispatcher={host.props.dispatcher}
          state={multiCommitOperationState}
          conflictState={conflictState}
          emoji={emoji}
          workingDirectory={workingDirectory}
          askForConfirmationOnForcePush={
            host.state.askForConfirmationOnForcePush
          }
          accounts={host.state.accounts}
          cachedRepoRulesets={host.state.cachedRepoRulesets}
          shouldShowCopilotConflictResolutionCallOut={
            host.state.copilotConflictResolutionClickCount === 0
          }
          copilotConflictResolutionModel={getConflictResolutionModelDisplay(
            selectedCopilotModels['conflict-resolution'] ?? null,
            copilotModels,
            host.state.byokProviders
          )}
          openFileInExternalEditor={host.openFileInExternalEditor}
          resolvedExternalEditor={host.state.resolvedExternalEditor}
          openRepositoryInShell={host.openCurrentRepositoryInShell}
        />
      )
    }
    case PopupType.WarnLocalChangesBeforeUndo: {
      const { repository, commit, isWorkingDirectoryClean } = popup
      return (
        <WarnLocalChangesBeforeUndo
          key="warn-local-changes-before-undo"
          dispatcher={host.props.dispatcher}
          repository={repository}
          commit={commit}
          isWorkingDirectoryClean={isWorkingDirectoryClean}
          confirmUndoCommit={host.state.askForConfirmationOnUndoCommit}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.WarningBeforeReset: {
      const { repository, commit } = popup
      return (
        <WarningBeforeReset
          key="warning-before-reset"
          dispatcher={host.props.dispatcher}
          repository={repository}
          commit={commit}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.InvalidatedToken: {
      return (
        <InvalidatedToken
          key="invalidated-token"
          dispatcher={host.props.dispatcher}
          account={popup.account}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.AddSSHHost: {
      return (
        <AddSSHHost
          key="add-ssh-host"
          host={popup.host}
          ip={popup.ip}
          keyType={popup.keyType}
          fingerprint={popup.fingerprint}
          onSubmit={popup.onSubmit}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.SSHKeyPassphrase: {
      return (
        <SSHKeyPassphrase
          key="ssh-key-passphrase"
          keyPath={popup.keyPath}
          onSubmit={popup.onSubmit}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.SSHUserPassword: {
      return (
        <SSHUserPassword
          key="ssh-user-password"
          username={popup.username}
          onSubmit={popup.onSubmit}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.PullRequestChecksFailed: {
      return (
        <PullRequestChecksFailed
          key="pull-request-checks-failed"
          dispatcher={host.props.dispatcher}
          shouldChangeRepository={popup.shouldChangeRepository}
          repository={popup.repository}
          pullRequest={popup.pullRequest}
          checks={popup.checks}
          accounts={host.state.accounts}
          onSubmit={onPopupDismissedFn}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.CICheckRunRerun: {
      return (
        <CICheckRunRerunDialog
          key="rerun-check-runs"
          localRepository={popup.localRepository}
          checkRuns={popup.checkRuns}
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          prRef={popup.prRef}
          onDismissed={onPopupDismissedFn}
          failedOnly={popup.failedOnly}
        />
      )
    }
    case PopupType.WarnForcePush: {
      const { askForConfirmationOnForcePush } = host.state
      return (
        <WarnForcePushDialog
          key="warn-force-push"
          dispatcher={host.props.dispatcher}
          operation={popup.operation}
          askForConfirmationOnForcePush={askForConfirmationOnForcePush}
          onBegin={host.getWarnForcePushDialogOnBegin(
            popup.onBegin,
            onPopupDismissedFn
          )}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.DiscardChangesRetry: {
      return (
        <DiscardChangesRetryDialog
          key="discard-changes-retry"
          dispatcher={host.props.dispatcher}
          retryAction={popup.retryAction}
          onDismissed={onPopupDismissedFn}
          onConfirmDiscardChangesChanged={
            host.onConfirmDiscardChangesPermanentlyChanged
          }
        />
      )
    }
    case PopupType.PullRequestReview: {
      return (
        <PullRequestReview
          key="pull-request-review"
          dispatcher={host.props.dispatcher}
          shouldCheckoutBranch={popup.shouldCheckoutBranch}
          shouldChangeRepository={popup.shouldChangeRepository}
          repository={popup.repository}
          pullRequest={popup.pullRequest}
          review={popup.review}
          emoji={host.state.emoji}
          onSubmit={onPopupDismissedFn}
          onDismissed={onPopupDismissedFn}
          underlineLinks={host.state.underlineLinks}
          accounts={host.state.accounts}
        />
      )
    }
    case PopupType.UnreachableCommits: {
      const { selectedState, emoji } = host.state
      if (
        selectedState == null ||
        selectedState.type !== SelectionType.Repository
      ) {
        return null
      }

      const {
        commitLookup,
        commitSelection: { shas, shasInDiff },
      } = selectedState.state

      return (
        <UnreachableCommitsDialog
          selectedShas={shas}
          shasInDiff={shasInDiff}
          commitLookup={commitLookup}
          selectedTab={popup.selectedTab}
          emoji={emoji}
          onDismissed={onPopupDismissedFn}
          accounts={host.state.accounts}
          preferAbsoluteDates={host.state.preferAbsoluteDates}
        />
      )
    }
    case PopupType.StartPullRequest: {
      // Intentionally chose to get the current pull request state  on
      // rerender because state variables such as file selection change
      // via the dispatcher.
      const pullRequestState = host.getPullRequestState()
      if (pullRequestState === null) {
        // This shouldn't happen..
        sendNonFatalException(
          'FailedToStartPullRequest',
          new Error(
            'Failed to start pull request because pull request state was null'
          )
        )
        return null
      }

      const { pullRequestFilesListWidth, hideWhitespaceInPullRequestDiff } =
        host.state

      const {
        prBaseBranches,
        currentBranch,
        defaultBranch,
        imageDiffType,
        externalEditorLabel,
        nonLocalCommitSHA,
        prRecentBaseBranches,
        repository,
        showSideBySideDiff,
        currentBranchHasPullRequest,
      } = popup

      return (
        <OpenPullRequestDialog
          key="open-pull-request"
          prBaseBranches={prBaseBranches}
          currentBranch={currentBranch}
          defaultBranch={defaultBranch}
          dispatcher={host.props.dispatcher}
          fileListWidth={pullRequestFilesListWidth}
          hideWhitespaceInDiff={hideWhitespaceInPullRequestDiff}
          imageDiffType={imageDiffType}
          nonLocalCommitSHA={nonLocalCommitSHA}
          pullRequestState={pullRequestState}
          prRecentBaseBranches={prRecentBaseBranches}
          repository={repository}
          externalEditorLabel={externalEditorLabel}
          showSideBySideDiff={showSideBySideDiff}
          currentBranchHasPullRequest={currentBranchHasPullRequest}
          onDismissed={onPopupDismissedFn}
          onOpenInExternalEditor={host.onOpenInExternalEditor}
        />
      )
    }
    case PopupType.Error: {
      return (
        <AppError
          error={popup.error}
          showCauses={popup.showCauses}
          onDismissed={onPopupDismissedFn}
          onShowPopup={host.showPopup}
          onRetryAction={host.onRetryAction}
        />
      )
    }
    case PopupType.InstallingUpdate: {
      return (
        <InstallingUpdate
          key="installing-update"
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.TestNotifications: {
      return (
        <TestNotifications
          key="test-notifications"
          dispatcher={host.props.dispatcher}
          notificationsDebugStore={host.props.notificationsDebugStore}
          repository={popup.repository}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.PullRequestComment: {
      return (
        <PullRequestComment
          key="pull-request-comment"
          dispatcher={host.props.dispatcher}
          shouldCheckoutBranch={popup.shouldCheckoutBranch}
          shouldChangeRepository={popup.shouldChangeRepository}
          repository={popup.repository}
          pullRequest={popup.pullRequest}
          comment={popup.comment}
          emoji={host.state.emoji}
          onSubmit={onPopupDismissedFn}
          onDismissed={onPopupDismissedFn}
          underlineLinks={host.state.underlineLinks}
          accounts={host.state.accounts}
        />
      )
    }
    case PopupType.UnknownAuthors: {
      return (
        <UnknownAuthors
          key="unknown-authors"
          authors={popup.authors}
          onCommit={popup.onCommit}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.TestIcons: {
      return (
        <IconPreviewDialog
          key="octicons-preview"
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.ConfirmCommitFilteredChanges: {
      return (
        <ConfirmCommitFilteredChanges
          onCommitAnyway={popup.onCommitAnyway}
          onDismissed={onPopupDismissedFn}
          showFilesToBeCommitted={popup.showFilesToBeCommitted}
          setConfirmCommitFilteredChanges={host.setConfirmCommitFilteredChanges}
        />
      )
    }
    case PopupType.TestAbout:
      return (
        <AboutTestDialog
          key="about"
          onDismissed={onPopupDismissedFn}
          onShowAcknowledgements={host.showAcknowledgements}
          onShowTermsAndConditions={host.showTermsAndConditions}
        />
      )
    case PopupType.TestCLIAction:
      return (
        <TestCLIActionDialog
          key="test-cli-action"
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.TestCopilotSnapshotCard:
      return (
        <TestCopilotSnapshotCardDialog
          key="test-copilot-snapshot-card"
          accounts={host.state.accounts}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.TestTokenExpiration:
      return (
        <TestTokenExpirationDialog
          key="test-token-expiration"
          accounts={host.state.accounts}
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.PushProtectionError:
      return (
        <PushProtectionErrorDialog
          key="push-protection-error"
          secrets={popup.secrets}
          onDelegatedBypassLinkClick={host.onSecretDelegatedBypassLinkClick}
          onRemediationInstructionsLinkClick={
            host.onSecretRemediationInstructionsLinkClick
          }
          bypassPushProtection={host.openBypassPushProtection}
          onDismissed={onPopupDismissedFn}
        />
      )
    case PopupType.BypassPushProtection:
      return (
        <BypassPushProtectionDialog
          key="bypass-push-protection"
          secret={popup.secret}
          bypassPushProtection={popup.bypassPushProtection}
          onDismissed={host.onDismissBypassPushProtection(
            popupId,
            popup.onDismissed
          )}
        />
      )
    case PopupType.GenerateCommitMessageOverrideWarning: {
      const account = getAccountForCommitMessageGeneration(
        host.state.accounts,
        popup.repository
      )

      return (
        <GenerateCommitMessageOverrideWarning
          key="generate-commit-message-override-warning"
          dispatcher={host.props.dispatcher}
          repository={popup.repository}
          filesSelected={popup.filesSelected}
          showCopilotInstructionsTip={
            account !== undefined &&
            enableCopilotSdkCommitMessageGeneration(account)
          }
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.GenerateCommitMessageDisclaimer: {
      const { repository, filesSelected } = popup
      const onAccepted = () => {
        host.props.dispatcher.updateCommitMessageGenerationDisclaimerLastSeen()
        host.props.dispatcher.generateCommitMessage(repository, filesSelected)
      }
      return (
        <CopilotDisclaimer
          key="generate-commit-message-disclaimer"
          // eslint-disable-next-line react/jsx-no-bind
          onAccepted={onAccepted}
          onDismissed={onPopupDismissedFn}
        >
          Review and edit the generated message carefully before use.
        </CopilotDisclaimer>
      )
    }
    case PopupType.AssistedCommitDisclaimer: {
      return (
        <CopilotDisclaimer
          key="assisted-commit-disclaimer"
          onAccepted={popup.onAccepted}
          onDismissed={onPopupDismissedFn}
        >
          Copilot will plan your selected changes, and GitHub Desktop will
          create one or more local commits with their generated messages.
          Copilot will not edit your files. You can cancel before local
          acceptance to undo commits created by this run. If Push after
          committing is enabled, all local commits are kept once pushing starts,
          even if the push fails.
        </CopilotDisclaimer>
      )
    }
    case PopupType.CopilotConflictResolutionDisclaimer: {
      const { repository } = popup
      const onAccepted = () => {
        host.props.dispatcher.updateCopilotConflictResolutionDisclaimerLastSeen()
        host.props.dispatcher.attemptCopilotConflictResolution(repository)
      }
      return (
        <CopilotDisclaimer
          key="copilot-conflict-resolution-disclaimer"
          // eslint-disable-next-line react/jsx-no-bind
          onAccepted={onAccepted}
          onDismissed={onPopupDismissedFn}
        >
          Review the suggested resolutions carefully before applying them to
          your files.
        </CopilotDisclaimer>
      )
    }
    case PopupType.CopilotConflictResolutionAlwaysNudge: {
      const { repository } = popup
      const onAlwaysUseCopilot = () => {
        host.props.dispatcher.setAlwaysUseCopilotForConflictResolution(true)
        host.props.dispatcher.closePopup(
          PopupType.CopilotConflictResolutionAlwaysNudge
        )
        host.props.dispatcher.attemptCopilotConflictResolution(repository)
      }
      const onDecline = () => {
        host.props.dispatcher.closePopup(
          PopupType.CopilotConflictResolutionAlwaysNudge
        )
        host.props.dispatcher.attemptCopilotConflictResolution(repository)
      }
      return (
        <CopilotConflictResolutionAlwaysNudge
          key="copilot-conflict-resolution-always-nudge"
          // eslint-disable-next-line react/jsx-no-bind
          onAlwaysUseCopilot={onAlwaysUseCopilot}
          // eslint-disable-next-line react/jsx-no-bind
          onDecline={onDecline}
          // eslint-disable-next-line react/jsx-no-bind
          onDismissed={onDecline}
        />
      )
    }
    case PopupType.HookFailed: {
      return (
        <HookFailed
          key="hook-failure-dialog"
          hookName={popup.hookName}
          terminalOutput={popup.terminalOutput}
          resolve={popup.resolve}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.CommitProgress: {
      return (
        <CommitProgress
          key="commit-progress-dialog"
          subscribeToCommitOutput={popup.subscribeToCommitOutput}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.AddWorktree: {
      const allBranches =
        host.state.selectedState?.type === SelectionType.Repository
          ? host.state.selectedState.state.branchesState.allBranches
          : []
      return (
        <AddWorktreeDialog
          key="add-worktree"
          repository={popup.repository}
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
          initialBranchName={popup.initialBranchName}
          initialWorktreeName={popup.initialWorktreeName}
          allBranches={allBranches}
        />
      )
    }
    case PopupType.RenameWorktree: {
      return (
        <RenameWorktreeDialog
          key="rename-worktree"
          repository={popup.repository}
          worktreePath={popup.worktreePath}
          dispatcher={host.props.dispatcher}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.DeleteWorktree: {
      return (
        <DeleteWorktreeDialog
          key="delete-worktree"
          repository={popup.repository}
          worktreePath={popup.worktreePath}
          options={popup.options}
          askForConfirmationOnWorktreeRemoval={
            host.state.askForConfirmationOnWorktreeRemoval
          }
          onDeleteWorktree={host.onDeleteWorkTree}
          onConfirmWorktreeRemovalChanged={host.onConfirmWorktreeRemovalChanged}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    case PopupType.DeleteWorktreeFailed: {
      return (
        <DeleteWorktreeFailedDialog
          key="delete-worktree-failed"
          repository={popup.repository}
          worktreePath={popup.worktreePath}
          error={popup.error}
          originalWorktree={popup.originalWorktree}
          options={popup.options}
          onDeleteWorktree={host.onDeleteWorkTree}
          onSwitchToWorktree={host.onSwitchToWorktree}
          onDismissed={onPopupDismissedFn}
        />
      )
    }
    default:
      return assertNever(popup, `Unknown popup type: ${popup}`)
  }
}
