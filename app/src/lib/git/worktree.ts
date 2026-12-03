import type { Repository } from '../../models/repository'
import type { WorktreeEntry } from '../../models/worktree'
import { pathExists } from '../path-exists'
import { backend } from '../../backend/client'
import {
  withRepositoryGitOperation,
  type IRepositoryGitScope,
} from './repository-operation'
import { normalizeGitReportedHostPath } from '../path-basename'

export async function listWorktrees(
  repositoryOrPath: Repository | string,
  scope?: IRepositoryGitScope
): Promise<ReadonlyArray<WorktreeEntry>> {
  const repositoryPath =
    typeof repositoryOrPath === 'string'
      ? repositoryOrPath
      : repositoryOrPath.path
  const read = () => backend().repositoryWorktrees(repositoryPath)
  const entries = await withRepositoryGitOperation(
    repositoryPath,
    'read',
    read,
    true,
    undefined,
    scope
  )
  return entries.map(entry => ({
    ...entry,
    path: normalizeGitReportedHostPath(entry.path),
  }))
}

export async function listWorktreesFromGitDir(
  gitDir: string
): Promise<ReadonlyArray<WorktreeEntry>> {
  const read = () => backend().repositoryWorktrees(gitDir, true)
  const entries = await withRepositoryGitOperation(gitDir, 'read', read, true)
  return entries.map(entry => ({
    ...entry,
    path: normalizeGitReportedHostPath(entry.path),
  }))
}

/**
 * Resolve the path to the main worktree of the repository the given repository
 * belongs to, or null if it is already the main worktree or cannot be resolved.
 *
 * Prefers the path recorded when Desktop switched onto the worktree, falling
 * back to the worktree's administrative git dir for repositories recorded
 * before that path was persisted. The fallback only works while that metadata
 * exists — `git worktree remove` and `git worktree prune` both delete it.
 */
export async function resolveMainWorktreePath(
  repository: Repository
): Promise<string | null> {
  const { mainWorktreePath, gitDir, path } = repository

  if (mainWorktreePath === path) {
    return null
  }

  // A recorded path can outlive the location it names, so treat it as a hint
  // rather than the answer — otherwise a stale one would suppress the lookup
  // below, which may well still work.
  if (mainWorktreePath !== undefined && (await pathExists(mainWorktreePath))) {
    return mainWorktreePath
  }

  if (gitDir === undefined) {
    return null
  }

  const mainWorktree = (await listWorktreesFromGitDir(gitDir)).find(
    wt => wt.type === 'main'
  )

  return mainWorktree === undefined || mainWorktree.path === path
    ? null
    : mainWorktree.path
}

/** Options for creating and checking out a worktree. */
export interface IAddWorktreeOptions {
  /** Branch name used with -b (create new branch). */
  readonly createBranch?: string
  /** Commit-ish to check out (branch name, ref, or SHA). */
  readonly commitish?: string
}

export async function addWorktree(
  repository: Repository,
  path: string,
  options: IAddWorktreeOptions = {}
): Promise<void> {
  return withRepositoryGitOperation(
    repository.path,
    'mutation',
    () =>
      backend().mutateRepositoryWorktree(repository.path, {
        kind: 'add',
        path,
        create_branch: options.createBranch || null,
        commitish: options.commitish || null,
      }),
    true
  )
}

export async function removeWorktree(
  repositoryPath: string,
  worktreePath: string,
  force: boolean = false
): Promise<void> {
  return withRepositoryGitOperation(
    repositoryPath,
    'mutation',
    () =>
      backend().mutateRepositoryWorktree(repositoryPath, {
        kind: 'remove',
        path: worktreePath,
        force,
      }),
    true
  )
}

/**
 * Move (rename) a linked worktree from `oldPath` to `newPath`.
 *
 * Git is run from the main worktree rather than from `repository.path` since
 * the repository is frequently the very worktree being moved, and Windows
 * refuses to rename a directory that is the working directory of a process.
 */
export async function moveWorktree(
  repository: Repository,
  oldPath: string,
  newPath: string
): Promise<void> {
  return withRepositoryGitOperation(
    repository.path,
    'mutation',
    () =>
      backend().mutateRepositoryWorktree(repository.path, {
        kind: 'move',
        from: oldPath,
        to: newPath,
      }),
    true
  )
}
