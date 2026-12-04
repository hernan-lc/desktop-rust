/** Index/working-tree staging operations extracted from BackendClient. */

import {
  BackendError,
  backendFailure,
  invalidResponse,
  isBackendGitPath,
  toBackendError,
} from './client-support'
import type { IDiscardRecoveryRecord } from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export type RepositoryMutateIndexFn = (
  repositoryPath: string,
  paths: ReadonlyArray<string>,
  action: 'checkout' | 'reset' | 'head'
) => Promise<void>

export class IndexBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn,
    private readonly rendererRequestFn: (
      repositoryPath: string,
      method: string,
      params: Record<string, unknown>
    ) => Promise<unknown>,
    private readonly repositoryMutateIndexFn: (
      repositoryPath: string,
      paths: ReadonlyArray<string>,
      action: 'checkout' | 'reset' | 'head'
    ) => Promise<void>
  ) {}

  async repositoryResetIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    return this.repositoryMutateIndexFn(repositoryPath, paths, 'reset')
  }

  async repositoryUpdateIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    forceRemove: boolean
  ): Promise<void> {
    if (paths.length === 0 || paths.length > 4096)
      throw backendFailure('invalid_request', 'Invalid index selection')
    const operation = {
      method: 'renderer_update_index',
      paths,
      force_remove: forceRemove,
    }
    const size = new TextEncoder().encode(
      JSON.stringify({
        ...operation,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transportKind() === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure(
        'invalid_request',
        'Index selection exceeds the request limit'
      )
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'update_index',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryReadFn(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw invalidResponse(
        'Index update outcome is uncertain; inspect the index'
      )
    if (value.code !== 0)
      throw backendFailure(
        'git_error',
        `${value.stderr || 'Unable to update the index'}; inspect the index`
      )
  }

  async repositoryUnstageAll(repositoryPath: string): Promise<void> {
    return this.repositoryClearIndex(repositoryPath, false)
  }

  async repositoryClearIndex(
    repositoryPath: string,
    remove: boolean
  ): Promise<void> {
    const operation = {
      method: remove ? 'renderer_remove_index_all' : 'renderer_unstage_all',
    }
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'reset_index',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryReadFn(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw invalidResponse('Unstage outcome is uncertain; inspect the index')
    if (value.code !== 0)
      throw backendFailure(
        'git_error',
        `${value.stderr || 'Unable to unstage files'}; inspect the index`
      )
  }

  async repositoryResetSubmodules(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    if (
      paths.length === 0 ||
      paths.length > 4096 ||
      new Set(paths).size !== paths.length
    )
      throw backendFailure('invalid_request', 'Select distinct submodule paths')
    const operation = { method: 'renderer_reset_submodules', paths }
    const size = new TextEncoder().encode(
      JSON.stringify({
        ...operation,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transportKind() === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure(
        'invalid_request',
        'Submodule selection exceeds the request limit'
      )
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'reset_submodules',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryReadFn(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the selected submodules before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Submodule reset outcome is uncertain; inspect the selected submodules',
        retryable: false,
      })
    if (value.code !== 0)
      throw backendFailure(
        'git_error',
        `${value.stderr || 'Submodule reset failed'}; inspect the selected submodules`
      )
  }

  async repositoryDiscardBatchPreview(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<{
    readonly basis: string
    readonly files: ReadonlyArray<string>
  }> {
    if (
      paths.length === 0 ||
      paths.length > 4096 ||
      new Set(paths).size !== paths.length
    )
      throw backendFailure(
        'invalid_request',
        'Select distinct files to discard'
      )
    if (
      this.transportKind() === 'ws' &&
      new TextEncoder().encode(
        JSON.stringify({
          method: 'discard_batch',
          paths,
          basis: 'f'.repeat(64),
          id: Number.MAX_SAFE_INTEGER,
          repository_id: 'f'.repeat(64),
        })
      ).length > 65536
    )
      throw backendFailure(
        'invalid_request',
        'The selected files exceed the bridge request limit'
      )
    const value = await this.rendererRequestFn(
      repositoryPath,
      'discard_batch_preview',
      { paths }
    )
    if (
      !isRecord(value) ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      !Array.isArray(value.files) ||
      value.files.length === 0 ||
      value.files.length > 8192
    )
      throw invalidResponse('Invalid discard review')
    const seen = new Set<string>()
    const files = value.files.map(entry => {
      if (!isRecord(entry) || !isBackendGitPath(entry.path))
        throw invalidResponse('Invalid discard review path')
      let path: string
      try {
        path =
          typeof entry.path === 'string'
            ? entry.path
            : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
                new Uint8Array(entry.path.bytes)
              )
      } catch {
        throw new BackendError({
          code: 'unsupported_path',
          message:
            'An affected filename cannot be represented safely; review it using the command line',
          retryable: false,
        })
      }
      if (!path || path.includes('\0') || seen.has(path))
        throw invalidResponse('Invalid discard review path')
      seen.add(path)
      return path
    })
    if (paths.some(path => !seen.has(path)))
      throw invalidResponse('Discard review omitted a selected path')
    return { basis: value.basis, files }
  }

  async repositoryDiscardBatch(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    basis: string
  ): Promise<string> {
    let result: unknown
    try {
      result = await this.rendererRequestFn(repositoryPath, 'discard_batch', {
        paths,
        basis,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the files and recovery history before retrying`,
        retryable: false,
        recoveryId: cause.recoveryId,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.undo_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(result.undo_id)
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Discard outcome is uncertain; inspect the files and recovery history',
        retryable: false,
      })
    return result.undo_id
  }

  async repositoryDiscardHistory(
    repositoryPath: string
  ): Promise<ReadonlyArray<IDiscardRecoveryRecord>> {
    const value = await this.rendererRequestFn(
      repositoryPath,
      'list_discards',
      {}
    )
    const invalid = () => invalidResponse('Invalid discard recovery history')
    if (!Array.isArray(value) || value.length > 1000) throw invalid()
    const ids = new Set<string>()
    return value.map(entry => {
      if (
        !isRecord(entry) ||
        typeof entry.id !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
          entry.id
        ) ||
        ids.has(entry.id) ||
        typeof entry.state !== 'string' ||
        !['applied', 'prepared', 'undone', 'invalid'].includes(entry.state) ||
        typeof entry.created_ns !== 'number' ||
        !Number.isFinite(entry.created_ns) ||
        entry.created_ns < 0 ||
        entry.created_ns / 1_000_000 > 8_640_000_000_000_000
      )
        throw invalid()
      ids.add(entry.id)
      if (entry.state === 'invalid')
        return {
          id: entry.id,
          state: 'invalid',
          createdMs: 0,
          purpose: 'unknown',
          files: [],
          unavailableLfs: 0,
        }
      if (
        !Array.isArray(entry.files) ||
        !entry.files.every(
          file => isRecord(file) && typeof file.display_path === 'string'
        ) ||
        typeof entry.purpose !== 'string' ||
        !['discard', 'conflict_choice', 'conflict_stage'].includes(
          entry.purpose
        ) ||
        typeof entry.lfs_payloads_unavailable !== 'number' ||
        !Number.isSafeInteger(entry.lfs_payloads_unavailable) ||
        entry.lfs_payloads_unavailable < 0
      )
        throw invalid()
      return {
        id: entry.id,
        state: entry.state as IDiscardRecoveryRecord['state'],
        createdMs: Math.floor(entry.created_ns / 1_000_000),
        purpose: entry.purpose as IDiscardRecoveryRecord['purpose'],
        files: entry.files.map(file => file.display_path as string),
        unavailableLfs: entry.lfs_payloads_unavailable,
      }
    })
  }

  async repositoryStageSelectedLines(
    repositoryPath: string,
    path: string,
    basis: string,
    lines: ReadonlyArray<number>
  ): Promise<void> {
    return this.repositoryStageLines(
      repositoryPath,
      path,
      undefined,
      basis,
      lines
    )
  }

  async repositoryStageRenamedLines(
    repositoryPath: string,
    path: string,
    originalPath: string,
    basis: string,
    lines: ReadonlyArray<number>,
    preserveSource = false
  ): Promise<void> {
    return this.repositoryStageLines(
      repositoryPath,
      path,
      originalPath,
      basis,
      lines,
      preserveSource
    )
  }

  private async repositoryStageLines(
    repositoryPath: string,
    path: string,
    originalPath: string | undefined,
    basis: string,
    lines: ReadonlyArray<number>,
    preserveSource = false
  ): Promise<void> {
    if (
      !/^[a-f0-9]{64}$/.test(basis) ||
      lines.length === 0 ||
      lines.some(line => !Number.isSafeInteger(line) || line < 0) ||
      new Set(lines).size !== lines.length
    )
      throw backendFailure('invalid_request', 'Invalid line selection')
    const method =
      originalPath === undefined ? 'select_diff' : 'select_renamed_diff'
    const params =
      originalPath === undefined
        ? { path, staged: false, basis, lines }
        : {
            path,
            original_path: originalPath,
            basis,
            lines,
            preserve_source: preserveSource,
          }
    const size = new TextEncoder().encode(
      JSON.stringify({
        method,
        ...params,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transportKind() === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure(
        'invalid_request',
        'Line selection exceeds the request limit'
      )
    let result: unknown
    try {
      result = await this.rendererRequestFn(repositoryPath, method, params)
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse(
        'Line staging outcome is uncertain; inspect the index'
      )
  }

  async repositoryDiscardSelection(
    repositoryPath: string,
    path: string,
    selection: { readonly basis: string; readonly lines: ReadonlyArray<number> }
  ): Promise<string> {
    const params = { path, scope: 'working_tree', selection }
    if (
      this.transportKind() === 'ws' &&
      new TextEncoder().encode(
        JSON.stringify({
          ...params,
          method: 'discard',
          basis: 'f'.repeat(64),
          id: Number.MAX_SAFE_INTEGER,
          repository_id: 'f'.repeat(64),
        })
      ).length > 65536
    ) {
      throw backendFailure(
        'invalid_request',
        'The selected lines exceed the bridge request limit'
      )
    }
    const preview = await this.rendererRequestFn(
      repositoryPath,
      'discard_preview',
      params
    )
    if (
      !isRecord(preview) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    ) {
      throw invalidResponse('Invalid discard preview')
    }
    let result: unknown
    try {
      result = await this.rendererRequestFn(repositoryPath, 'discard', {
        ...params,
        basis: preview.basis,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the file and recovery history before retrying`,
        retryable: false,
        recoveryId: cause.recoveryId,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.undo_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(result.undo_id)
    ) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Discard outcome is uncertain; inspect the file and recovery history',
        retryable: false,
      })
    }
    return result.undo_id
  }
}
