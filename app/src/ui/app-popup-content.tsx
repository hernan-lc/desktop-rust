import { sendNonFatalException } from '../lib/helpers/non-fatal-exception'
import { assertNever } from '../lib/fatal-error'
import { Popup, PopupType } from '../models/popup'
import type { AppPopupHost } from './app-popup-host'
import { renderPrimaryPopup } from './app-popup-primary'
import { renderSecondaryPopup } from './app-popup-secondary'

export function renderAppPopupContent(
  host: AppPopupHost,
  popup: Popup,
  isTopMost: boolean
): React.JSX.Element | null {
  if (popup.id === undefined) {
    // Should not be possible... but if it does we want to know about it.
    sendNonFatalException(
      'PopupNoId',
      new Error(
        `Attempted to open a popup of type '${popup.type}' without an Id`
      )
    )
    return null
  }

  const onPopupDismissedFn = host.getOnPopupDismissedFn(popup.id)

  switch (popup.type) {
    case PopupType.RenameBranch:
    case PopupType.DeleteBranch:
    case PopupType.DeleteRemoteBranch:
    case PopupType.ConfirmDiscardChanges:
    case PopupType.ConfirmDiscardSelection:
    case PopupType.RecoveryHistory:
    case PopupType.Preferences:
    case PopupType.CopilotUserSettings:
    case PopupType.CopilotCustomProviders:
    case PopupType.RepositoryAccount:
    case PopupType.ConfirmAccountSignOut:
    case PopupType.RepositorySettings:
    case PopupType.SignIn:
    case PopupType.AddRepository:
    case PopupType.CreateRepository:
    case PopupType.CloneRepository:
    case PopupType.CreateBranch:
    case PopupType.InstallGit:
    case PopupType.EditCopilotBYOKProvider:
    case PopupType.EditCopilotBYOKModel:
    case PopupType.ConfirmDeleteCopilotBYOKProvider:
    case PopupType.About:
    case PopupType.PublishRepository:
    case PopupType.UntrustedCertificate:
    case PopupType.Acknowledgements:
    case PopupType.RemoveRepository:
    case PopupType.TermsAndConditions:
    case PopupType.PushBranchCommits:
    case PopupType.GenericGitAuthentication:
    case PopupType.ExternalEditorFailed:
    case PopupType.OpenWithExternalEditor:
    case PopupType.CopilotAppNotFound:
    case PopupType.OpenShellFailed:
    case PopupType.InitializeLFS:
    case PopupType.LFSAttributeMismatch:
    case PopupType.UpstreamAlreadyExists:
    case PopupType.ReleaseNotes:
    case PopupType.DeletePullRequest:
    case PopupType.OversizedFiles:
    case PopupType.CommitConflictsWarning:
    case PopupType.PushNeedsPull:
    case PopupType.ConfirmForcePush:
    case PopupType.StashAndSwitchBranch:
    case PopupType.ConfirmOverwriteStash:
    case PopupType.ConfirmDiscardStash:
    case PopupType.ConfirmCheckoutCommit:
    case PopupType.CreateTutorialRepository:
    case PopupType.ConfirmExitTutorial:
    case PopupType.PushRejectedDueToMissingWorkflowScope:
    case PopupType.SAMLReauthRequired:
    case PopupType.CreateFork:
    case PopupType.CreateTag:
    case PopupType.DeleteTag:
    case PopupType.ChooseForkSettings:
    case PopupType.LocalChangesOverwritten:
    case PopupType.MoveToApplicationsFolder:
    case PopupType.ChangeRepositoryAlias:
    case PopupType.ThankYou:
      return renderPrimaryPopup(
        host,
        popup,
        popup.id,
        onPopupDismissedFn,
        isTopMost
      )
    case PopupType.CommitMessage:
    case PopupType.MultiCommitOperation:
    case PopupType.WarnLocalChangesBeforeUndo:
    case PopupType.WarningBeforeReset:
    case PopupType.InvalidatedToken:
    case PopupType.AddSSHHost:
    case PopupType.SSHKeyPassphrase:
    case PopupType.SSHUserPassword:
    case PopupType.PullRequestChecksFailed:
    case PopupType.CICheckRunRerun:
    case PopupType.WarnForcePush:
    case PopupType.DiscardChangesRetry:
    case PopupType.PullRequestReview:
    case PopupType.UnreachableCommits:
    case PopupType.StartPullRequest:
    case PopupType.Error:
    case PopupType.InstallingUpdate:
    case PopupType.TestNotifications:
    case PopupType.PullRequestComment:
    case PopupType.UnknownAuthors:
    case PopupType.TestIcons:
    case PopupType.ConfirmCommitFilteredChanges:
    case PopupType.TestAbout:
    case PopupType.TestCLIAction:
    case PopupType.TestCopilotSnapshotCard:
    case PopupType.TestTokenExpiration:
    case PopupType.PushProtectionError:
    case PopupType.BypassPushProtection:
    case PopupType.GenerateCommitMessageOverrideWarning:
    case PopupType.GenerateCommitMessageDisclaimer:
    case PopupType.AssistedCommitDisclaimer:
    case PopupType.CopilotConflictResolutionDisclaimer:
    case PopupType.CopilotConflictResolutionAlwaysNudge:
    case PopupType.HookFailed:
    case PopupType.CommitProgress:
    case PopupType.AddWorktree:
    case PopupType.RenameWorktree:
    case PopupType.DeleteWorktree:
    case PopupType.DeleteWorktreeFailed:
      return renderSecondaryPopup(
        host,
        popup,
        popup.id,
        onPopupDismissedFn,
        isTopMost
      )
    default:
      return assertNever(popup, `Unknown popup type: ${popup}`)
  }
}
