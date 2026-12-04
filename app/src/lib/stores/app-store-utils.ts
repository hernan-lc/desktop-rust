import {
  CompareAction,
  HistoryTabMode,
  ICompareBranch,
  IDisplayHistory,
  IMultiCommitOperationState,
} from '../app-state'
import { Popup, PopupType } from '../../models/popup'
import { MultiCommitOperationStepKind } from '../../models/multi-commit-operation'
import { ErrorWithMetadata } from '../error-with-metadata'
import { GitError } from '../git'
import { GitErrorKind } from '../git/error-kind'
import {
  GitStatusEntry,
  isConflictedFileStatus,
  WorkingDirectoryFileChange,
} from '../../models/status'
import { Repository } from '../../models/repository'

/**
 * Map the cached state of the compare view to an action
 * to perform which is then used to compute the compare
 * view contents.
 */
export function getInitialAction(
  cachedState: IDisplayHistory | ICompareBranch
): CompareAction {
  if (cachedState.kind === HistoryTabMode.History) {
    return {
      kind: HistoryTabMode.History,
    }
  }

  const { comparisonMode, comparisonBranch } = cachedState

  return {
    kind: HistoryTabMode.Compare,
    comparisonMode,
    branch: comparisonBranch,
  }
}

export function userIsStartingMultiCommitOperation(
  currentPopup: Popup | null,
  state: IMultiCommitOperationState | null
) {
  if (currentPopup === null || state === null) {
    return false
  }

  if (currentPopup.type !== PopupType.MultiCommitOperation) {
    return false
  }

  if (
    state.step.kind === MultiCommitOperationStepKind.ChooseBranch ||
    state.step.kind === MultiCommitOperationStepKind.WarnForcePush ||
    state.step.kind === MultiCommitOperationStepKind.ShowProgress
  ) {
    return true
  }

  return false
}

export function isLocalChangesOverwrittenError(error: Error): boolean {
  if (error instanceof ErrorWithMetadata) {
    return isLocalChangesOverwrittenError(error.underlyingError)
  }

  return (
    error instanceof GitError &&
    error.result.gitError === GitErrorKind.LocalChangesOverwritten
  )
}

/**
 * For a conflicted file, determine which side deleted the file (if any).
 * Returns `'ours'` or `'theirs'` for delete-vs-modify conflicts, or
 * `undefined` for other conflict types.
 */
export function getDeletedSideFromStatus(
  file: WorkingDirectoryFileChange
): 'ours' | 'theirs' | undefined {
  if (!isConflictedFileStatus(file.status)) {
    return undefined
  }
  const { entry } = file.status
  if (
    entry.us === GitStatusEntry.Deleted &&
    entry.them !== GitStatusEntry.Deleted
  ) {
    return 'ours'
  }
  if (
    entry.them === GitStatusEntry.Deleted &&
    entry.us !== GitStatusEntry.Deleted
  ) {
    return 'theirs'
  }
  return undefined
}

/**
 * Identifies the account and GitHub repository whose data the repository's
 * network operations load.
 */
export function getRepositoryAssociation(repository: Repository) {
  return JSON.stringify([
    repository.login?.toLowerCase() ?? null,
    repository.gitHubRepository?.dbID ?? null,
  ])
}
