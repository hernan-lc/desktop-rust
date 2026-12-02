import { backend, BackendError } from '../../backend/client'
import { isErrnoException } from '../errno-exception'

/** A certified identity/version changed, distinct from an unexpected I/O failure. */
export class AssistedCommitFileVersionMismatchError extends Error {
  /** Identify the backing path whose certification expired. */
  public constructor(path: string, options?: ErrorOptions) {
    super(`Repository metadata changed before push entry: ${path}`, options)
    this.name = 'AssistedCommitFileVersionMismatchError'
  }
}

/** Proven invalid path topology is distinct from unexpected or transient I/O. */
export function isAssistedCommitPathLayoutError(error: unknown): boolean {
  return (
    isErrnoException(error) &&
    (error.code === 'ENOTDIR' || error.code === 'ELOOP')
  )
}

/** A captured host fence: `verify` re-checks it, `fenceId` admits it to spawn. */
export interface IVerifyFence {
  (): Promise<void>
  readonly fenceId: string
}

function fenceMismatch(
  error: unknown
): AssistedCommitFileVersionMismatchError | null {
  if (
    error instanceof BackendError &&
    error.code === 'assisted_commit_file_version_mismatch'
  ) {
    const path = (error.details as { path?: unknown } | undefined)?.path
    return new AssistedCommitFileVersionMismatchError(
      typeof path === 'string' ? path : ''
    )
  }
  return null
}

async function captureHostFence(
  repositoryPath: string,
  paths: ReadonlyArray<string>,
  mode: 'versions' | 'mutable_file' | 'mutable_tree' | 'object_tree',
  budget: number
): Promise<IVerifyFence> {
  let fenceId: string
  try {
    fenceId = await backend().repositoryAssistedCommitFenceCapture(
      repositoryPath,
      [...new Set(paths)],
      mode,
      budget
    )
  } catch (error) {
    throw fenceMismatch(error) ?? error
  }
  const verify = async () => {
    const mismatched = await backend().repositoryAssistedCommitFenceVerify(
      repositoryPath,
      fenceId
    )
    if (mismatched !== null) {
      throw new AssistedCommitFileVersionMismatchError(mismatched)
    }
  }
  return Object.assign(verify, { fenceId })
}

/** Best-effort release of entry-scoped host fences after their window closes. */
export async function releaseAssistedCommitEntryFences(
  repositoryPath: string,
  fenceIds: ReadonlyArray<string> | undefined
): Promise<void> {
  if (fenceIds === undefined) {
    return
  }
  await Promise.all(
    fenceIds.map(fenceId =>
      backend()
        .repositoryAssistedCommitFenceRelease(repositoryPath, fenceId)
        .catch(() => {})
    )
  )
}

/**
 * Certify backing metadata across awaited verification and push entry.
 *
 * Directory contents may change independently; only their identity is fenced.
 * This does not replace content/ref verification or grant Git ownership.
 */
export function captureFileVersionFence(
  repositoryPath: string,
  paths: ReadonlyArray<string>
): Promise<IVerifyFence> {
  return captureHostFence(repositoryPath, paths, 'versions', 4096)
}

/**
 * Certify mutable native metadata without freezing its contents or owned replacements.
 *
 * Symlinks and shared hard links are unsupported; parent routing stays fixed.
 */
export function captureMutableFileRoutingFence(
  repositoryPath: string,
  paths: ReadonlyArray<string>
): Promise<IVerifyFence> {
  return captureHostFence(repositoryPath, paths, 'mutable_file', 4096)
}

/** Certify ref/reflog tree routing without freezing legitimate files or directory creation. */
export function captureMutableTreeRoutingFence(
  repositoryPath: string,
  paths: ReadonlyArray<string>
): Promise<IVerifyFence> {
  return captureHostFence(repositoryPath, paths, 'mutable_tree', 1_000_000)
}

/** Certify object-store routes while allowing native immutable object hard links. */
export function captureObjectDirectoryRoutingFence(
  repositoryPath: string,
  paths: ReadonlyArray<string>
): Promise<IVerifyFence> {
  return captureHostFence(repositoryPath, paths, 'object_tree', 4096)
}
