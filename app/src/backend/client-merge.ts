/**
 * Merge domain endpoints for the backend client: merge start/finish,
 * squash aborts, fast-forwards and merge-base/tree previews — including
 * validation. Extracted from client.ts; behavior unchanged.
 */

import {
  BackendError,
  backendFailure,
  invalidResponse,
  toBackendError,
} from './client-support'
import type {} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class MergeBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  async repositoryMergeBase(
    repositoryPath: string,
    first: string,
    second: string
  ): Promise<string | null> {
    if (
      [first, second].some(
        revision =>
          revision.length === 0 ||
          revision.length > 4096 ||
          revision.includes('\0')
      )
    )
      throw backendFailure('invalid_request', 'Invalid merge-base revision')
    const operation = { method: 'merge_base', first, second }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'merge_base',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            operation.method,
            operation
          )
    if (
      value !== null &&
      (typeof value !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value))
    )
      throw invalidResponse('Invalid merge-base result')
    return value as string | null
  }

  async repositoryMergeTreePreview(
    repositoryPath: string,
    ours: string,
    theirs: string
  ): Promise<
    | { readonly kind: 'clean' | 'invalid' }
    | { readonly kind: 'conflicts'; readonly conflictedFiles: number }
  > {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
    if (!oid.test(ours) || !oid.test(theirs) || ours.length !== theirs.length)
      throw backendFailure('invalid_request', 'Invalid merge commit IDs')
    const operation = { method: 'merge_tree_preview', ours, theirs }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'merge_tree_preview',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            operation.method,
            operation
          )
    if (isRecord(value) && (value.kind === 'clean' || value.kind === 'invalid'))
      return { kind: value.kind }
    if (
      isRecord(value) &&
      value.kind === 'conflicts' &&
      typeof value.conflicted_files === 'number' &&
      Number.isSafeInteger(value.conflicted_files) &&
      value.conflicted_files > 0 &&
      value.conflicted_files <= 1_000_000
    )
      return { kind: 'conflicts', conflictedFiles: value.conflicted_files }
    throw invalidResponse('Invalid merge preview response')
  }

  async finishRepositoryMergeCommit(repositoryPath: string): Promise<string> {
    const operation = { method: 'renderer_finish_merge_commit' }
    let result: unknown
    try {
      result =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'finish_merge_commit',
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
        message: `${cause.message}; inspect HEAD and the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Merge commit outcome is uncertain; inspect HEAD and the index',
        retryable: false,
      })
    if (result.code !== 0)
      throw backendFailure(
        'git_error',
        `${result.stderr || 'Unable to complete the merge'}; inspect HEAD and the index`
      )
    return result.stdout
  }

  async abortRepositorySquashMerge(
    repositoryPath: string,
    expectedHead: string,
    expectedBranch: string
  ): Promise<void> {
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedHead) ||
      !expectedBranch.startsWith('refs/heads/') ||
      /[\0\r\n]/.test(expectedBranch)
    )
      throw backendFailure('invalid_request', 'Invalid squash abort basis')
    const operation = {
      method: 'renderer_abort_squash',
      expected_head: expectedHead,
      expected_branch: expectedBranch,
    }
    let result: unknown
    try {
      result =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'abort_git_operation',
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
        message: `${cause.message}; inspect the branch, index and working files before retrying`,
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
        'Squash abort outcome is uncertain; inspect the repository'
      )
    if (result.code !== 0)
      throw backendFailure(
        'git_error',
        `${result.stderr || 'Unable to abort the squash'}; inspect the repository`
      )
  }

  async fastForwardRepositoryBranches(
    repositoryPath: string,
    branches: ReadonlyArray<{
      readonly ref: string
      readonly sha: string
      readonly upstreamRef: string
      readonly upstreamSha: string
    }>,
    recurseSubmodules: boolean
  ): Promise<void> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      branches.length === 0 ||
      branches.length > 4096 ||
      branches.some(
        branch =>
          !branch.ref.startsWith('refs/heads/') ||
          !branch.upstreamRef.startsWith('refs/remotes/') ||
          !oid.test(branch.sha) ||
          !oid.test(branch.upstreamSha) ||
          branch.sha.length !== branch.upstreamSha.length
      )
    )
      throw backendFailure(
        'invalid_request',
        'Reviewed tracking branches are required'
      )
    const request = {
      branches: branches.map(branch => ({
        ref: branch.ref,
        sha: branch.sha,
        upstream_ref: branch.upstreamRef,
        upstream_sha: branch.upstreamSha,
      })),
      recurse_submodules: recurseSubmodules,
    }
    const call = (
      method: 'renderer_fast_forward_preview' | 'renderer_fast_forward',
      extra: Record<string, unknown> = {}
    ) =>
      this.transportKind() === 'wry'
        ? this.requestFn('git_info', {
            operation: {
              type: 'fast_forward_branches',
              repository_path: repositoryPath,
              operation: { method, request, ...extra },
            },
          })
        : this.repositoryReadFn(repositoryPath, method, { request, ...extra })
    const preview = await call('renderer_fast_forward_preview')
    if (
      !isRecord(preview) ||
      !isRecord(preview.request) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis) ||
      preview.request.recurse_submodules !== recurseSubmodules ||
      !Array.isArray(preview.request.branches) ||
      preview.request.branches.length !== request.branches.length
    )
      throw invalidResponse('Invalid fast-forward review')
    if (
      preview.request.branches.some(
        (branch, index) =>
          !isRecord(branch) ||
          Object.entries(request.branches[index]).some(
            ([key, value]) => branch[key] !== value
          )
      )
    )
      throw invalidResponse('Invalid fast-forward review')
    let result: unknown
    try {
      result = await call('renderer_fast_forward', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect tracking branches before retrying`,
        retryable: false,
      })
    }
    if (!isRecord(result) || (result.code !== 0 && result.code !== 1))
      throw invalidResponse(
        'Fast-forward outcome is uncertain; inspect tracking branches'
      )
  }

  async startRepositoryMerge(
    repositoryPath: string,
    request: {
      readonly source_ref: string
      readonly source_head: string
      readonly current_ref: string
      readonly current_head: string
      readonly squash: boolean
      readonly no_verify: boolean
    }
  ): Promise<'complete' | 'conflict' | 'up_to_date'> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !oid.test(request.current_head) ||
      !oid.test(request.source_head) ||
      request.source_head.length !== request.current_head.length ||
      !(
        request.source_ref.startsWith('refs/heads/') ||
        request.source_ref.startsWith('refs/remotes/')
      ) ||
      !request.current_ref.startsWith('refs/heads/')
    )
      throw backendFailure(
        'invalid_request',
        'Reviewed source and current branches are required'
      )
    const call = (
      method: 'renderer_merge_start_preview' | 'renderer_merge_start',
      extra: Record<string, unknown> = {}
    ) =>
      this.transportKind() === 'wry'
        ? this.requestFn('git_info', {
            operation: {
              type: 'start_merge',
              repository_path: repositoryPath,
              operation: { method, request, ...extra },
            },
          })
        : this.repositoryReadFn(repositoryPath, method, { request, ...extra })
    const preview = await call('renderer_merge_start_preview')
    if (
      !isRecord(preview) ||
      !isRecord(preview.request) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid merge review')
    const reviewed = preview.request
    if (Object.entries(request).some(([key, value]) => reviewed[key] !== value))
      throw invalidResponse('Invalid merge review')
    let result: unknown
    try {
      result = await call('renderer_merge_start', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect merge state, branch and history before retrying`,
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
        'Merge outcome is uncertain; inspect the repository'
      )
    if (result.code === 0 && result.outcome === 'complete') return 'complete'
    if (result.code === 0 && result.outcome === 'up_to_date')
      return 'up_to_date'
    if (result.code !== 0 && result.outcome === 'conflict') return 'conflict'
    throw new BackendError({
      code: 'git_error',
      message: `${result.stderr || 'Unable to complete merge'}; inspect merge state, branch and history before retrying`,
      retryable: false,
    })
  }
}
