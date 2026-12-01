import { backend } from '../../backend/client'
import { isErrnoException } from '../errno-exception'

/** Non-bigint identity/mode metadata for an owned lock. */
export interface IOwnedFileStat {
  readonly dev: number
  readonly ino: number
  readonly mode: number
}

/**
 * The pinned descriptor of a host-owned lock. Each method forwards to a typed
 * `assisted_commit_lock_*` operation on the host, which holds the real file
 * descriptor and its (dev, ino) identity in a registry keyed by `lockId`.
 */
export interface IOwnedLockHandle {
  /** Host registry id of the pinned lock descriptor. */
  readonly lockId: number
  /** The identity pinned at acquire time. */
  stat(): Promise<IOwnedFileStat>
  /** Write staged bytes at the descriptor's current position. */
  writeFile(data: Uint8Array): Promise<void>
  /** Set permission bits on the pinned descriptor (unix only). */
  chmod(mode: number): Promise<void>
  /** Set access/modification times, in seconds like `fs.FileHandle.utimes`. */
  utimes(atime: number, mtime: number): Promise<void>
  /** Flush the pinned descriptor. */
  sync(): Promise<void>
  /**
   * Apply the staged write, chmod, utimes and sync steps in one host
   * operation, in that order.
   */
  writeStaged(
    data: Uint8Array,
    mode?: number,
    timestamps?: { readonly atimeMs: number; readonly mtimeMs: number }
  ): Promise<void>
  /** Close the pinned descriptor without unlinking the lock path. */
  close(): Promise<void>
  /**
   * Verify the lock still owns its pinned inode, check the target pre-state,
   * close the descriptor and install the staged file with a rename.
   */
  install(
    targetPath: string,
    expectedPreState: 'unchanged' | 'may_exist' | 'missing'
  ): Promise<void>
}

class OwnedLockHandle implements IOwnedLockHandle {
  public constructor(
    private readonly repositoryPath: string,
    public readonly lockId: number,
    private readonly identity: IOwnedFileStat
  ) {}

  public stat(): Promise<IOwnedFileStat> {
    return Promise.resolve(this.identity)
  }

  public writeFile(data: Uint8Array): Promise<void> {
    return backend().repositoryAssistedCommitLockWrite(
      this.repositoryPath,
      this.lockId,
      { data }
    )
  }

  public chmod(mode: number): Promise<void> {
    return backend().repositoryAssistedCommitLockWrite(
      this.repositoryPath,
      this.lockId,
      { chmod: mode }
    )
  }

  public utimes(atime: number, mtime: number): Promise<void> {
    return backend().repositoryAssistedCommitLockWrite(
      this.repositoryPath,
      this.lockId,
      { atimeMs: atime * 1000, mtimeMs: mtime * 1000 }
    )
  }

  public sync(): Promise<void> {
    return backend().repositoryAssistedCommitLockWrite(
      this.repositoryPath,
      this.lockId,
      { sync: true }
    )
  }

  public writeStaged(
    data: Uint8Array,
    mode?: number,
    timestamps?: { readonly atimeMs: number; readonly mtimeMs: number }
  ): Promise<void> {
    return backend().repositoryAssistedCommitLockWrite(
      this.repositoryPath,
      this.lockId,
      {
        data,
        chmod: mode,
        atimeMs: timestamps?.atimeMs,
        mtimeMs: timestamps?.mtimeMs,
        sync: true,
      }
    )
  }

  public close(): Promise<void> {
    return backend().repositoryAssistedCommitLockRelease(
      this.repositoryPath,
      this.lockId,
      true
    )
  }

  public install(
    targetPath: string,
    expectedPreState: 'unchanged' | 'may_exist' | 'missing'
  ): Promise<void> {
    return backend().repositoryAssistedCommitInstallFile(
      this.repositoryPath,
      this.lockId,
      targetPath,
      expectedPreState
    )
  }
}

/** Ownership registered immediately after exclusive creation, before stat. */
export interface IOwnedFileLease {
  /** Absolute filesystem lock path. */
  readonly path: string
  /** Repository path used to route host lock operations. */
  readonly repositoryPath: string
  /** Exclusively created host lock, owned until cleanup finishes. */
  readonly handle: IOwnedLockHandle
  /** Device/inode identity used to avoid removing a replacement lock. */
  stat: IOwnedFileStat | undefined
  /** Whether the owned handle was successfully closed. */
  closed: boolean
  /** Whether this process removed/installed the path or lost ownership of it. */
  consumed: boolean
}

/** An initialized exclusive lock with a known owned inode. */
export interface IOwnedFileLock extends IOwnedFileLease {
  /** Device/inode identity established during initialization. */
  stat: IOwnedFileStat
}

/** Close and remove only an owned lock, retaining failed steps for retry. */
export async function releaseOwnedFileLock(
  lock: IOwnedFileLease
): Promise<void> {
  const errors: unknown[] = []
  if (!lock.closed || !lock.consumed) {
    try {
      // The host closes the descriptor and, unless the lock is already
      // consumed, re-verifies the pinned (dev, ino) before unlinking so a
      // replacement lock is never removed.
      await backend().repositoryAssistedCommitLockRelease(
        lock.repositoryPath,
        lock.handle.lockId,
        lock.closed || lock.consumed
      )
      lock.closed = true
      lock.consumed = true
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        lock.consumed = true
      }
      errors.push(error)
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `Could not release owned file lock completely: ${lock.path}`
    )
  }
}

/** Acquire an exclusive lock, safely unwinding failures during initialization. */
export async function acquireOwnedFileLock(
  path: string,
  repositoryPath: string,
  mode: number = 0o666,
  onOwnershipAcquired?: (lease: IOwnedFileLease) => void,
  createParentDirectory = false
): Promise<IOwnedFileLock> {
  const acquired = await backend().repositoryAssistedCommitLockAcquire(
    repositoryPath,
    path,
    mode,
    createParentDirectory
  )
  const stat: IOwnedFileStat = {
    dev: acquired.dev,
    ino: acquired.ino,
    mode: acquired.mode,
  }
  const lease: IOwnedFileLease = {
    path,
    repositoryPath,
    handle: new OwnedLockHandle(repositoryPath, acquired.lockId, stat),
    stat: undefined,
    closed: false,
    consumed: false,
  }
  try {
    onOwnershipAcquired?.(lease)
    return Object.assign(lease, { stat })
  } catch (error) {
    try {
      await releaseOwnedFileLock(lease)
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        `Could not unwind lock initialization: ${path}`
      )
    }
    throw error
  }
}
