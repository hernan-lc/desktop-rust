import type { Repository } from '../../models/repository'
import { releaseAssistedCommitEntryFences } from '../git/file-version-fence'
import {
  hasAssistedCommitPushOwnerProof,
  prepareAssistedCommitPushOwner,
  verifyAssistedCommitPushOwner,
} from '../git/assisted-commit-push'
import {
  type IRepositoryGitScope,
  withRepositoryGitSpawnFence,
} from '../git/repository-operation'
import type { IAssistedCommitRun } from './types'
/** Fence the original accepted repository before native access and publication. */
export async function verifyAcceptedOwner(
  run: IAssistedCommitRun | undefined
): Promise<void> {
  if (run?.finalized && run.pushDestination?.kind === 'configured') {
    if (
      run.pushSucceeded === true &&
      !hasAssistedCommitPushOwnerProof(run.pushDestination)
    ) {
      return
    }
    await verifyAssistedCommitPushOwner(run.pushDestination)
  }
}
/** Fence the original accepted repository before native access and publication. */
export function withAcceptedSpawnFence<T>(
  run: IAssistedCommitRun | undefined,
  operation: (scope: IRepositoryGitScope | undefined) => T,
  scope?: IRepositoryGitScope
): T {
  return run?.finalized && run.pushDestination?.kind === 'configured'
    ? withRepositoryGitSpawnFence(
        () => verifyAcceptedOwner(run),
        operation,
        scope
      )
    : operation(scope)
}
/** Fence the original accepted repository before native access and publication. */
export async function withAcceptedAliasFence<T>(
  run: IAssistedCommitRun,
  repositories: ReadonlyArray<Repository>,
  operation: (scope: IRepositoryGitScope | undefined) => Promise<T>,
  scope?: IRepositoryGitScope
): Promise<T> {
  if (!run.finalized || run.pushDestination?.kind !== 'configured') {
    return operation(scope)
  }
  const destination = run.pushDestination
  const aliases = await Promise.all(
    repositories.map(repository =>
      prepareAssistedCommitPushOwner(repository, destination)
    )
  )
  const verify = async () => {
    await verifyAcceptedOwner(run)
    for (const alias of aliases) {
      await alias.verify()
    }
  }
  try {
    const result = await withRepositoryGitSpawnFence(verify, operation, scope)
    await verify()
    return result
  } finally {
    await releaseAssistedCommitEntryFences(
      destination.path,
      aliases.flatMap(alias => alias.releaseFenceIds)
    )
  }
}
