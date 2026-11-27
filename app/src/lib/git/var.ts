import { Repository } from '../../models/repository'
import { CommitIdentity } from '../../models/commit-identity'
import { IGitExecutionOptions } from './core'
import { backend } from '../../backend/client'

const gitIdentityEnvironmentNames = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  'EMAIL',
] as const

/** Capture the renderer-visible identity environment for typed host execution. */
function currentGitIdentityEnvironment(): Record<string, string | undefined> {
  return Object.fromEntries(
    gitIdentityEnvironmentNames.map(name => [name, process.env[name]])
  )
}

/**
 * Gets the author identity, ie the name and email which would
 * have been used should a commit have been performed in this
 * instance. This differs from what's stored in the user.name
 * and user.email config variables in that it will match what
 * Git itself will use in a commit even if there's no name or
 * email configured. If no email or name is configured Git will
 * attempt to come up with a suitable replacement using the
 * signed-in system user and hostname.
 *
 * A null return value means that no name/and or email was set
 * and the user.useconfigonly setting prevented Git from making
 * up a user ident string. If this returns null any subsequent
 * commits can be expected to fail as well.
 */
export async function getAuthorIdentity(
  repository: Repository,
  options?: Pick<IGitExecutionOptions, 'env'>
): Promise<CommitIdentity | null> {
  return getIdentity(repository, 'GIT_AUTHOR_IDENT', options)
}

/** Get the identity Git uses for Signed-off-by trailers and the committer. */
export async function getCommitterIdentity(
  repository: Repository,
  options?: Pick<IGitExecutionOptions, 'env'>
): Promise<CommitIdentity | null> {
  return getIdentity(repository, 'GIT_COMMITTER_IDENT', options)
}

async function getIdentity(
  repository: Repository,
  variable: 'GIT_AUTHOR_IDENT' | 'GIT_COMMITTER_IDENT',
  options?: Pick<IGitExecutionOptions, 'env'>
): Promise<CommitIdentity | null> {
  const role = variable === 'GIT_AUTHOR_IDENT' ? 'author' : 'committer'
  const value = await backend().repositoryEffectiveGitIdentity(
    repository.path,
    role,
    { ...currentGitIdentityEnvironment(), ...options?.env }
  )
  if (value === null) return null
  try {
    return CommitIdentity.parseIdentity(value)
  } catch {
    return null
  }
}
