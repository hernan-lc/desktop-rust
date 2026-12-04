/**
 * Rebase domain endpoints for the backend client: interactive,
 * start/continue and state inspection — including validation.
 * Extracted from client.ts; behavior unchanged.
 */

import {
  BackendError,
  backendFailure,
  invalidResponse,
  toBackendError,
  FetchProgressChunk,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class RebaseBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  async repositoryRebaseInteractive(
    repositoryPath: string,
    request: {
      readonly todo: string
      readonly retained_commit: string | null
      readonly expected_head: string
      readonly no_verify: boolean
      readonly commit_message: string | null
    },
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<{
    readonly outcome: 'complete' | 'conflict' | 'up_to_date' | 'failed'
    readonly code: number
    readonly stdout: string
    readonly stderr: string
  }> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      request.todo.length === 0 ||
      request.todo.length > 1024 * 1024 ||
      !request.todo.endsWith('\n') ||
      !oid.test(request.expected_head) ||
      (request.retained_commit !== null &&
        (!oid.test(request.retained_commit) ||
          request.retained_commit.length !== request.expected_head.length)) ||
      (request.commit_message !== null &&
        (request.commit_message.length > 1024 * 1024 ||
          request.commit_message.includes('\0')))
    )
      throw backendFailure(
        'invalid_request',
        'Invalid interactive rebase request'
      )
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn(
            'git_info',
            {
              operation: {
                type: 'start_rebase',
                repository_path: repositoryPath,
                operation: {
                  method: 'renderer_rebase_interactive',
                  request,
                },
              },
            },
            { onProgress }
          )
        : await this.repositoryReadFn(
            repositoryPath,
            'renderer_rebase_interactive',
            {
              request,
            },
            { onProgress }
          )
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string' ||
      !['complete', 'conflict', 'up_to_date', 'failed'].includes(
        String(value.outcome)
      )
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Interactive rebase outcome is uncertain; inspect the repository',
        retryable: false,
      })
    return {
      outcome: value.outcome as
        | 'complete'
        | 'conflict'
        | 'up_to_date'
        | 'failed',
      code: value.code as number,
      stdout: value.stdout,
      stderr: value.stderr,
    }
  }

  async startRepositoryRebase(
    repositoryPath: string,
    request: {
      readonly base_ref: string
      readonly base_head: string
      readonly target_ref: string
      readonly target_head: string
      readonly current_head: string
      readonly current_branch: string | null
    },
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict' | 'up_to_date'> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !oid.test(request.current_head) ||
      !oid.test(request.base_head) ||
      !oid.test(request.target_head) ||
      request.base_head.length !== request.current_head.length ||
      request.target_head.length !== request.current_head.length ||
      !(
        request.base_ref.startsWith('refs/heads/') ||
        request.base_ref.startsWith('refs/remotes/')
      ) ||
      !request.target_ref.startsWith('refs/heads/') ||
      (request.current_branch !== null &&
        !request.current_branch.startsWith('refs/heads/'))
    )
      throw backendFailure(
        'invalid_request',
        'Reviewed branches and current HEAD are required'
      )
    const call = (
      method: 'renderer_rebase_start_preview' | 'renderer_rebase_start',
      extra: Record<string, unknown> = {}
    ) => {
      const options = method === 'renderer_rebase_start' ? { onProgress } : {}
      return this.transportKind() === 'wry'
        ? this.requestFn(
            'git_info',
            {
              operation: {
                type: 'start_rebase',
                repository_path: repositoryPath,
                operation: { method, request, ...extra },
              },
            },
            options
          )
        : this.repositoryReadFn(
            repositoryPath,
            method,
            { request, ...extra },
            options
          )
    }
    const preview = await call('renderer_rebase_start_preview')
    if (
      !isRecord(preview) ||
      !isRecord(preview.request) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid rebase review')
    const reviewed = preview.request
    if (Object.entries(request).some(([key, value]) => reviewed[key] !== value))
      throw invalidResponse('Invalid rebase review')
    let result: unknown
    try {
      result = await call('renderer_rebase_start', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect rebase state, branch and history before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse(
        'Rebase outcome is uncertain; inspect the repository'
      )
    if (result.code === 0 && result.outcome === 'complete') return 'complete'
    if (result.code === 0 && result.outcome === 'up_to_date')
      return 'up_to_date'
    if (result.code !== 0 && result.outcome === 'conflict') return 'conflict'
    throw backendFailure(
      'git_error',
      `${result.stderr || 'Unable to start rebase'}; inspect the repository`
    )
  }

  async continueRepositoryRebase(
    repositoryPath: string,
    expected: string,
    empty: boolean,
    noVerify: boolean,
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict'> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected))
      throw backendFailure('invalid_request', 'A reviewed rebase is required')
    const call = (
      method: 'renderer_rebase_continue_preview' | 'renderer_rebase_continue',
      extra: Record<string, unknown> = {}
    ) => {
      const options =
        method === 'renderer_rebase_continue' ? { onProgress } : {}
      return this.transportKind() === 'wry'
        ? this.requestFn(
            'git_info',
            {
              operation: {
                type: 'continue_rebase',
                repository_path: repositoryPath,
                operation: { method, expected, ...extra },
              },
            },
            options
          )
        : this.repositoryReadFn(
            repositoryPath,
            method,
            { expected, ...extra },
            options
          )
    }
    const preview = await call('renderer_rebase_continue_preview')
    if (
      !isRecord(preview) ||
      preview.head !== expected ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid rebase review')
    let result: unknown
    try {
      result = await call('renderer_rebase_continue', {
        basis: preview.basis,
        empty,
        no_verify: noVerify,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect rebase state and history before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse(
        'Rebase outcome is uncertain; inspect the repository'
      )
    if (result.code === 0 && result.outcome === 'complete') return 'complete'
    if (result.code !== 0 && result.outcome === 'conflict') return 'conflict'
    throw backendFailure(
      'git_error',
      `${result.stderr || 'Unable to continue rebase'}; inspect the repository`
    )
  }

  async repositoryRebaseState(repositoryPath: string): Promise<{
    readonly head: string
    readonly backend: 'merge' | 'apply'
    readonly progress: {
      readonly original: string | null
      readonly branch: string | null
      readonly onto: string | null
      readonly current: string | null
      readonly total: string | null
    } | null
  } | null> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_rebase_state',
      {}
    )
    if (value === null) return null
    if (
      !isRecord(value) ||
      typeof value.head !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value.head) ||
      (value.backend !== 'merge' && value.backend !== 'apply')
    )
      throw invalidResponse('Invalid rebase state')
    if (value.progress === null)
      return { head: value.head, backend: value.backend, progress: null }
    if (!isRecord(value.progress))
      throw invalidResponse('Invalid rebase progress')
    const progress = value.progress
    const read = (key: string): string | null => {
      const field = progress[key]
      if (field === null || (typeof field === 'string' && field.length <= 8192))
        return field
      throw invalidResponse('Invalid rebase progress field')
    }
    return {
      head: value.head,
      backend: value.backend,
      progress: {
        original: read('original'),
        branch: read('branch'),
        onto: read('onto'),
        current: read('current'),
        total: read('total'),
      },
    }
  }
}
