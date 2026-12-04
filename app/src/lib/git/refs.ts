import { Repository } from '../../models/repository'
import { backend } from '../../backend/client'
import {
  withRepositoryGitOperation,
  type IRepositoryGitScope,
} from './repository-operation'

/**
 * Format a local branch in the ref syntax, ensuring situations when the branch
 * is ambiguous are handled.
 */
export function formatAsLocalRef(name: string): string {
  if (name.startsWith('heads/')) {
    return `refs/${name}`
  } else if (!name.startsWith('refs/heads/')) {
    return `refs/heads/${name}`
  } else {
    return name
  }
}

/**
 * Read a symbolic ref from the repository.
 *
 * @returns the canonical ref, if found, or `null` if `ref` cannot be found or
 *          is not a symbolic ref
 */
export async function getSymbolicRef(
  repository: Repository,
  ref: string,
  scope?: IRepositoryGitScope
): Promise<string | null> {
  const read = () => backend().repositorySymbolicRef(repository.path, ref)
  return withRepositoryGitOperation(
    repository.path,
    'read',
    read,
    true,
    undefined,
    scope
  )
}
