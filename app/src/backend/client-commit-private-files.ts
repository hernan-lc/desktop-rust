/**
 * Assisted-commit endpoint implementations extracted from client-commit.ts;
 * behavior unchanged.
 */

import {
  serializeGitEnvironment,
  BackendError,
  invalidResponse,
  toBackendError,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class CommitPrivateFileBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  private async assistedCommitFile(
    repositoryPath: string,
    operation: Record<string, unknown>
  ): Promise<unknown> {
    try {
      return this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'assisted_commit_file',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            operation.method as string,
            operation
          )
    } catch (error) {
      const result = toBackendError(error)
      const fencePrefix = 'ASSISTED_COMMIT_FENCE_MISMATCH: '
      if (result.message.startsWith(fencePrefix)) {
        let path: unknown
        try {
          path = JSON.parse(result.message.slice(fencePrefix.length))
        } catch {
          // An invalid host payload remains an ordinary backend error.
        }
        if (typeof path === 'string') {
          throw new BackendError({
            code: 'assisted_commit_file_version_mismatch',
            message: `Repository metadata changed before push entry: ${path}`,
            retryable: false,
            details: { path },
          })
        }
      }
      // The host prefixes lock failures with the Node-style errno the lock
      // callers branch on (`EEXIST`, `ENOENT`, `EBADF`); surface it as `code`.
      const errno = /^([A-Z][A-Z0-9]{1,15}): /.exec(result.message)?.[1]
      throw new BackendError({
        code: errno ?? result.code,
        message: result.message,
        retryable: result.retryable,
        details: result.details,
      })
    }
  }
  async repositoryAssistedCommitFenceCapture(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    mode: 'versions' | 'mutable_file' | 'mutable_tree' | 'object_tree',
    budget = 4096
  ): Promise<string> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_capture',
      paths,
      mode,
      budget,
    })
    if (
      !isRecord(value) ||
      typeof value.fence_id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(value.fence_id)
    ) {
      throw invalidResponse('Invalid assisted-commit fence capture response')
    }
    return value.fence_id
  }
  async repositoryAssistedCommitFenceVerify(
    repositoryPath: string,
    fenceId: string
  ): Promise<string | null> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_verify',
      fence_id: fenceId,
    })
    if (
      !isRecord(value) ||
      (value.mismatched_path !== null &&
        typeof value.mismatched_path !== 'string')
    ) {
      throw invalidResponse('Invalid assisted-commit fence verify response')
    }
    return value.mismatched_path
  }
  async repositoryAssistedCommitFenceVerifyMany(
    repositoryPath: string,
    fenceIds: ReadonlyArray<string>
  ): Promise<string | null> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_verify_many',
      fence_ids: fenceIds,
    })
    if (
      !isRecord(value) ||
      (value.mismatched_path !== null &&
        typeof value.mismatched_path !== 'string')
    ) {
      throw invalidResponse(
        'Invalid assisted-commit fence verify-many response'
      )
    }
    return value.mismatched_path
  }
  async repositoryAssistedCommitFenceRelease(
    repositoryPath: string,
    fenceId: string
  ): Promise<void> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_release',
      fence_id: fenceId,
    })
    if (!isRecord(value) || Object.keys(value).length !== 0) {
      throw invalidResponse('Invalid assisted-commit fence release response')
    }
  }
  async repositoryAssistedCommitLockAcquire(
    repositoryPath: string,
    path: string,
    mode?: number,
    createParent = false
  ): Promise<{
    readonly lockId: number
    readonly dev: number
    readonly ino: number
    readonly mode: number
  }> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_acquire',
      path,
      mode,
      create_parent: createParent,
    })
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.lock_id) ||
      (value.lock_id as number) < 1 ||
      !Number.isSafeInteger(value.dev) ||
      !Number.isSafeInteger(Number(value.ino)) ||
      !Number.isSafeInteger(value.mode)
    ) {
      throw invalidResponse('Invalid assisted-commit lock acquire response')
    }
    return {
      lockId: value.lock_id as number,
      dev: value.dev as number,
      ino: Number(value.ino),
      mode: value.mode as number,
    }
  }
  async repositoryAssistedCommitLockRelease(
    repositoryPath: string,
    lockId: number,
    closeOnly = false
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_release',
      lock_id: lockId,
      close_only: closeOnly,
    })
  }
  async repositoryAssistedCommitLockConsume(
    repositoryPath: string,
    lockId: number
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_consume',
      lock_id: lockId,
    })
  }
  async repositoryAssistedCommitLockWrite(
    repositoryPath: string,
    lockId: number,
    write: {
      readonly data?: Uint8Array
      readonly chmod?: number
      readonly atimeMs?: number
      readonly mtimeMs?: number
      readonly sync?: boolean
    }
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_write',
      lock_id: lockId,
      data_base64:
        write.data === undefined
          ? undefined
          : Buffer.from(
              write.data.buffer,
              write.data.byteOffset,
              write.data.byteLength
            ).toString('base64'),
      chmod: write.chmod,
      atime_ms: write.atimeMs,
      mtime_ms: write.mtimeMs,
      sync: write.sync === true,
    })
  }
  async repositoryAssistedCommitInstallFile(
    repositoryPath: string,
    lockId: number,
    targetPath: string,
    expectedPreState: 'unchanged' | 'may_exist' | 'missing'
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_install_file',
      lock_id: lockId,
      target_path: targetPath,
      expected_pre_state: expectedPreState,
    })
  }
  async repositoryAssistedCommitInitializePrivate(
    repositoryPath: string,
    input: {
      readonly directory: string
      readonly workTree: string
      readonly headBase64: string
      readonly indexPath: string
      readonly passthrough?: Record<string, string | undefined>
      readonly externalAttributesBase64?: string
    }
  ): Promise<
    | {
        readonly kind: 'ok'
        readonly environment: Record<string, string | undefined>
      }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_initialize_private',
      directory: input.directory,
      work_tree: input.workTree,
      head_base64: input.headBase64,
      index_path: input.indexPath,
      passthrough: serializeGitEnvironment(input.passthrough),
      ...(input.externalAttributesBase64 === undefined
        ? {}
        : {
            external_attributes_base64: input.externalAttributesBase64,
          }),
    })
    if (!isRecord(value) || typeof value.kind !== 'string') {
      throw invalidResponse(
        'Invalid assisted-commit private directory response'
      )
    }
    if (
      value.kind === 'invalid' &&
      typeof value.message === 'string' &&
      value.message.length <= 4096
    ) {
      return { kind: 'invalid', message: value.message }
    }
    if (value.kind !== 'ok' || !isRecord(value.environment)) {
      throw invalidResponse(
        'Invalid assisted-commit private directory response'
      )
    }
    const entries = Object.entries(value.environment)
    if (entries.length > 64) {
      throw invalidResponse(
        'Invalid assisted-commit private directory response'
      )
    }
    const environment: Record<string, string | undefined> = {}
    for (const [key, entry] of entries) {
      if (
        key.length === 0 ||
        key.length > 256 ||
        (entry !== null && (typeof entry !== 'string' || entry.length > 65536))
      ) {
        throw invalidResponse(
          'Invalid assisted-commit private directory response'
        )
      }
      environment[key] = entry === null ? undefined : entry
    }
    return { kind: 'ok', environment }
  }
}
