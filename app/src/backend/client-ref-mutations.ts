/**
 * Reviewed worktree, tag and reset mutations for the backend client.
 * Extracted from client.ts; behavior unchanged.
 */

import {
  BackendError,
  backendFailure,
  invalidResponse,
  toBackendError,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class RefMutationBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  async mutateRepositoryWorktree(
    repositoryPath: string,
    action:
      | {
          kind: 'add'
          path: string
          create_branch: string | null
          commitish: string | null
        }
      | { kind: 'remove'; path: string; force: boolean }
      | { kind: 'move'; from: string; to: string }
  ): Promise<void> {
    const call = (
      method: 'renderer_worktree_preview' | 'renderer_worktree_apply',
      extra: Record<string, unknown> = {}
    ) =>
      this.transportKind() === 'wry'
        ? this.requestFn('git_info', {
            operation: {
              type: 'worktree_mutation',
              repository_path: repositoryPath,
              operation: { method, action, ...extra },
            },
          })
        : this.repositoryReadFn(repositoryPath, method, { action, ...extra })
    let preview: unknown
    try {
      preview = await call('renderer_worktree_preview')
    } catch (error) {
      throw backendFailure(
        'worktree_review_failed',
        `Unable to review worktree; refresh before retrying: ${toBackendError(error).message}`
      )
    }
    if (
      !isRecord(preview) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw backendFailure(
        'worktree_review_failed',
        'Invalid worktree review; refresh before retrying'
      )
    let result: unknown
    try {
      result = await call('renderer_worktree_apply', { basis: preview.basis })
    } catch (error) {
      throw backendFailure(
        'worktree_outcome_uncertain',
        `Worktree outcome is uncertain; inspect its location before retrying: ${toBackendError(error).message}`
      )
    }
    if (
      isRecord(result) &&
      result.kind === 'refused' &&
      typeof result.message === 'string'
    )
      throw backendFailure('git_error', result.message)
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stderr !== 'string'
    )
      throw new BackendError({
        code: 'worktree_outcome_uncertain',
        message:
          'Worktree outcome is uncertain; inspect its location before retrying',
        retryable: false,
      })
    if (result.code !== 0)
      throw backendFailure(
        'worktree_outcome_uncertain',
        `Worktree operation failed; inspect its location before retrying: ${result.stderr || 'Git reported an error'}`
      )
  }

  async mutateRepositoryTag(
    repositoryPath: string,
    operation:
      | {
          readonly method: 'tag_create_annotated'
          readonly name: string
          readonly target: string
        }
      | { readonly method: 'tag_delete'; readonly name: string }
  ): Promise<void> {
    if (
      operation.name.length === 0 ||
      operation.name.length > 4096 ||
      operation.name.includes('\0') ||
      (operation.method === 'tag_create_annotated' &&
        (operation.target.length === 0 ||
          operation.target.length > 4096 ||
          operation.target.includes('\0')))
    )
      throw backendFailure('invalid_request', 'Invalid tag request')
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'tag_mutation',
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
        message: `${cause.message}; inspect tags before retrying`,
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
          'Tag operation outcome is uncertain; inspect tags before retrying',
        retryable: false,
      })
    if (value.code !== 0)
      throw backendFailure(
        'git_error',
        value.stderr || 'Git tag operation failed'
      )
  }

  /** Reset HEAD to a reviewed commit using a destructive mode owned by Rust. */
  async resetRepository(
    repositoryPath: string,
    target: string,
    mode: 'hard' | 'soft'
  ): Promise<void> {
    if (
      target.length === 0 ||
      target.length > 1024 ||
      target.includes('\0') ||
      (mode !== 'hard' && mode !== 'soft')
    )
      throw backendFailure(
        'invalid_request',
        'A valid reset target and mode are required'
      )
    const call = (
      method: 'renderer_reset_preview' | 'renderer_reset',
      extra: Record<string, unknown> = {}
    ) =>
      this.transportKind() === 'wry'
        ? this.requestFn('git_info', {
            operation: {
              type: 'reset',
              repository_path: repositoryPath,
              operation: { method, target, mode, ...extra },
            },
          })
        : this.repositoryReadFn(repositoryPath, method, {
            target,
            mode,
            ...extra,
          })
    const preview = await call('renderer_reset_preview')
    if (
      !isRecord(preview) ||
      preview.target !== target ||
      preview.mode !== mode ||
      typeof preview.resolved !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(preview.resolved) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid reset review')
    let result: unknown
    try {
      result = await call('renderer_reset', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD, index and working files before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      result.target !== target ||
      result.mode !== mode ||
      result.resolved !== preview.resolved ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse(
        'Reset outcome is uncertain; inspect the repository'
      )
    if (result.code !== 0)
      throw backendFailure(
        'git_error',
        `${result.stderr || 'Unable to reset'}; inspect HEAD and index before retrying`
      )
  }

  /** Reset HEAD and the index after reviewing the exact current repository state. */
  async mixedResetRepository(
    repositoryPath: string,
    request: {
      readonly target: string
      readonly head: string
      readonly branch: string | null
      readonly undo: boolean
    }
  ): Promise<void> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !oid.test(request.target) ||
      !oid.test(request.head) ||
      request.target.length !== request.head.length ||
      (request.branch !== null && !request.branch.startsWith('refs/heads/'))
    )
      throw backendFailure(
        'invalid_request',
        'Reviewed current and target commits are required'
      )
    const call = (
      method: 'renderer_mixed_reset_preview' | 'renderer_mixed_reset',
      extra: Record<string, unknown> = {}
    ) =>
      this.transportKind() === 'wry'
        ? this.requestFn('git_info', {
            operation: {
              type: 'mixed_reset',
              repository_path: repositoryPath,
              operation: { method, request, ...extra },
            },
          })
        : this.repositoryReadFn(repositoryPath, method, { request, ...extra })
    const preview = await call('renderer_mixed_reset_preview')
    if (
      !isRecord(preview) ||
      !isRecord(preview.request) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid reset review')
    const reviewed = preview.request
    if (Object.entries(request).some(([key, value]) => reviewed[key] !== value))
      throw invalidResponse('Invalid reset review')
    let result: unknown
    try {
      result = await call('renderer_mixed_reset', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD, index and working files before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      result.target !== request.target ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse(
        'Reset outcome is uncertain; inspect the repository'
      )
    if (result.code !== 0)
      throw backendFailure(
        'git_error',
        `${result.stderr || 'Unable to reset'}; inspect HEAD and index before retrying`
      )
  }
}
