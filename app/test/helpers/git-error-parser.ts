/**
 * Port of dugite's stderr-to-error-kind table, test-scope. Production
 * error classification arrives typed from the Rust backend; this table
 * exists so the host bridge test adapter classifies failures the same
 * way the legacy runner did. Regexes are verbatim dugite's.
 */
import { GitErrorKind } from '../../src/lib/git/error-kind'

const regexes: Array<[RegExp, GitErrorKind]> = [
  [
    new RegExp("fatal: bad (?:numeric|boolean) config value '(.+)' for '(.+)'"),
    GitErrorKind.BadConfigValue,
  ],
  [
    new RegExp(
      'ERROR: ([\\s\\S]+?)\\n+\\[EPOLICYKEYAGE\\]\\n+fatal: Could not read from remote repository.'
    ),
    GitErrorKind.SSHKeyAuditUnverified,
  ],
  [
    new RegExp("fatal: Authentication failed for 'https?://"),
    GitErrorKind.HTTPSAuthenticationFailed,
  ],
  [
    new RegExp('fatal: Authentication failed'),
    GitErrorKind.SSHAuthenticationFailed,
  ],
  [
    new RegExp('fatal: Could not read from remote repository.'),
    GitErrorKind.SSHPermissionDenied,
  ],
  [
    new RegExp('The requested URL returned error: 403'),
    GitErrorKind.HTTPSAuthenticationFailed,
  ],
  [
    new RegExp('fatal: [Tt]he remote end hung up unexpectedly'),
    GitErrorKind.RemoteDisconnection,
  ],
  [
    new RegExp(
      "fatal: unable to access '(.+)': Failed to connect to (.+): Host is down"
    ),
    GitErrorKind.HostDown,
  ],
  [
    new RegExp(
      "Cloning into '(.+)'...\nfatal: unable to access '(.+)': Could not resolve host: (.+)"
    ),
    GitErrorKind.HostDown,
  ],
  [
    new RegExp('Resolve all conflicts manually, mark them as resolved with'),
    GitErrorKind.RebaseConflicts,
  ],
  [
    new RegExp(
      '(Merge conflict|Automatic merge failed; fix conflicts and then commit the result)'
    ),
    GitErrorKind.MergeConflicts,
  ],
  [
    new RegExp("fatal: repository '(.+)' not found"),
    GitErrorKind.HTTPSRepositoryNotFound,
  ],
  [
    new RegExp('ERROR: Repository not found'),
    GitErrorKind.SSHRepositoryNotFound,
  ],
  [
    new RegExp(
      "\\((non-fast-forward|fetch first)\\)\nerror: failed to push some refs to '.*'"
    ),
    GitErrorKind.PushNotFastForward,
  ],
  [
    new RegExp("error: unable to delete '(.+)': remote ref does not exist"),
    GitErrorKind.BranchDeletionFailed,
  ],
  [
    new RegExp(
      '\\[remote rejected\\] (.+) \\(deletion of the current branch prohibited\\)'
    ),
    GitErrorKind.DefaultBranchDeletionFailed,
  ],
  [
    new RegExp(
      "error: could not revert .*\nhint: after resolving the conflicts, mark the corrected paths\nhint: with 'git add <paths>' or 'git rm <paths>'\nhint: and commit the result with 'git commit'"
    ),
    GitErrorKind.RevertConflicts,
  ],
  [
    new RegExp(
      "Applying: .*\nNo changes - did you forget to use 'git add'\\?\nIf there is nothing left to stage, chances are that something else\n.*"
    ),
    GitErrorKind.EmptyRebasePatch,
  ],
  [
    new RegExp(
      'There are no candidates for (rebasing|merging) among the refs that you just fetched.\nGenerally this means that you provided a wildcard refspec which had no\nmatches on the remote end.'
    ),
    GitErrorKind.NoMatchingRemoteBranch,
  ],
  [
    new RegExp(
      "Your configuration specifies to merge with the ref '(.+)'\nfrom the remote, but no such ref was fetched."
    ),
    GitErrorKind.NoExistingRemoteBranch,
  ],
  [new RegExp('nothing to commit'), GitErrorKind.NothingToCommit],
  [
    new RegExp("[Nn]o submodule mapping found in .gitmodules for path '(.+)'"),
    GitErrorKind.NoSubmoduleMapping,
  ],
  [
    new RegExp(
      "fatal: repository '(.+)' does not exist\nfatal: clone of '.+' into submodule path '(.+)' failed"
    ),
    GitErrorKind.SubmoduleRepositoryDoesNotExist,
  ],
  [
    new RegExp(
      "Fetched in submodule path '(.+)', but it did not contain (.+). Direct fetching of that commit failed."
    ),
    GitErrorKind.InvalidSubmoduleSHA,
  ],
  [
    new RegExp(
      "fatal: could not create work tree dir '(.+)'.*: Permission denied"
    ),
    GitErrorKind.LocalPermissionDenied,
  ],
  [
    new RegExp('merge: (.+) - not something we can merge'),
    GitErrorKind.InvalidMerge,
  ],
  [new RegExp('invalid upstream (.+)'), GitErrorKind.InvalidRebase],
  [
    new RegExp(
      'fatal: Non-fast-forward commit does not make sense into an empty head'
    ),
    GitErrorKind.NonFastForwardMergeIntoEmptyHead,
  ],
  [
    new RegExp(
      'error: (.+): (patch does not apply|already exists in working directory)'
    ),
    GitErrorKind.PatchDoesNotApply,
  ],
  [
    new RegExp("fatal: [Aa] branch named '(.+)' already exists.?"),
    GitErrorKind.BranchAlreadyExists,
  ],
  [new RegExp("fatal: bad revision '(.*)'"), GitErrorKind.BadRevision],
  [
    new RegExp(
      'fatal: [Nn]ot a git repository \\(or any of the parent directories\\): (.*)'
    ),
    GitErrorKind.NotAGitRepository,
  ],
  [
    new RegExp('fatal: refusing to merge unrelated histories'),
    GitErrorKind.CannotMergeUnrelatedHistories,
  ],
  [
    new RegExp('[Tt]he .+ attribute should be .+ but is .+'),
    GitErrorKind.LFSAttributeDoesNotMatch,
  ],
  [new RegExp('fatal: Branch rename failed'), GitErrorKind.BranchRenameFailed],
  [
    new RegExp("fatal: path '(.+)' does not exist .+"),
    GitErrorKind.PathDoesNotExist,
  ],
  [
    new RegExp("fatal: invalid object name '(.+)'."),
    GitErrorKind.InvalidObjectName,
  ],
  [
    new RegExp("fatal: .+: '(.+)' is outside repository"),
    GitErrorKind.OutsideRepository,
  ],
  [
    new RegExp(
      'Another git process seems to be running in this repository, e.g.'
    ),
    GitErrorKind.LockFileAlreadyExists,
  ],
  [
    new RegExp('fatal: There is no merge to abort'),
    GitErrorKind.NoMergeToAbort,
  ],
  [
    new RegExp(
      'error: (?:Your local changes to the following|The following untracked working tree) files would be overwritten by checkout:'
    ),
    GitErrorKind.LocalChangesOverwritten,
  ],
  [
    new RegExp(
      'You must edit all merge conflicts and then\nmark them as resolved using git add|fatal: Exiting because of an unresolved conflict'
    ),
    GitErrorKind.UnresolvedConflicts,
  ],
  [
    new RegExp('error: gpg failed to sign the data'),
    GitErrorKind.GPGFailedToSignData,
  ],
  [
    new RegExp(
      'CONFLICT \\(modify/delete\\): (.+) deleted in (.+) and modified in (.+)'
    ),
    GitErrorKind.ConflictModifyDeletedInBranch,
  ],
  [new RegExp('error: GH001: '), GitErrorKind.PushWithFileSizeExceedingLimit],
  [new RegExp('error: GH002: '), GitErrorKind.HexBranchNameRejected],
  [
    new RegExp('error: GH003: Sorry, force-pushing to (.+) is not allowed.'),
    GitErrorKind.ForcePushRejected,
  ],
  [
    new RegExp(
      'error: GH005: Sorry, refs longer than (.+) bytes are not allowed'
    ),
    GitErrorKind.InvalidRefLength,
  ],
  [
    new RegExp(
      'error: GH006: Protected branch update failed for (.+)\nremote: error: At least one approved review is required'
    ),
    GitErrorKind.ProtectedBranchRequiresReview,
  ],
  [
    new RegExp(
      'error: GH006: Protected branch update failed for (.+)\nremote: error: Cannot force-push to a protected branch'
    ),
    GitErrorKind.ProtectedBranchForcePush,
  ],
  [
    new RegExp(
      'error: GH006: Protected branch update failed for (.+)\nremote: error: Cannot delete a protected branch'
    ),
    GitErrorKind.ProtectedBranchDeleteRejected,
  ],
  [
    new RegExp(
      'error: GH006: Protected branch update failed for (.+).\nremote: error: Required status check "(.+)" is expected'
    ),
    GitErrorKind.ProtectedBranchRequiredStatus,
  ],
  [
    new RegExp(
      'error: GH007: Your push would publish a private email address.'
    ),
    GitErrorKind.PushWithPrivateEmail,
  ],
  [
    new RegExp('error: could not lock config file (.+): File exists'),
    GitErrorKind.ConfigLockFileAlreadyExists,
  ],
  [
    new RegExp('error: remote (.+) already exists.'),
    GitErrorKind.RemoteAlreadyExists,
  ],
  [
    new RegExp("fatal: tag '(.+)' already exists"),
    GitErrorKind.TagAlreadyExists,
  ],
  [
    new RegExp(
      'error: Your local changes to the following files would be overwritten by merge:\n'
    ),
    GitErrorKind.MergeWithLocalChanges,
  ],
  [
    new RegExp(
      'error: cannot (pull with rebase|rebase): You have unstaged changes\\.\n\\s*error: [Pp]lease commit or stash them\\.'
    ),
    GitErrorKind.RebaseWithLocalChanges,
  ],
  [
    new RegExp('error: commit (.+) is a merge but no -m option was given'),
    GitErrorKind.MergeCommitNoMainlineOption,
  ],
  [
    new RegExp('fatal: detected dubious ownership in repository at (.+)'),
    GitErrorKind.UnsafeDirectory,
  ],
  [
    new RegExp("fatal: path '(.+)' exists on disk, but not in '(.+)'"),
    GitErrorKind.PathExistsButNotInRef,
  ],
  [
    new RegExp('GITHUB PUSH PROTECTION[.\\s\\S]+Push cannot contain secrets'),
    GitErrorKind.PushWithSecretDetected,
  ],
]

/** Try to parse an error kind from stderr, dugite-compatible. */
export const parseError = (stderr: string): GitErrorKind | null =>
  regexes.find(([re]) => re.test(stderr))?.[1] ?? null
