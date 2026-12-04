/**
 * Cherry-pick operation state and repository status endpoints extracted from
 * BackendClient. Behavior unchanged.
 */

import { DetailedStatusRecord } from './contracts'
import {
  BackendError,
  BackendRequestOptions,
  FetchProgressChunk,
  backendFailure,
  invalidResponse,
  toBackendError,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class OperationStateBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  /** Start a reviewed cherry-pick without replaying an uncertain result. */
  async startRepositoryCherryPick(
    repositoryPath: string,
    commits: readonly string[],
    expected: { readonly head: string; readonly branch: string | null },
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict'> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !oid.test(expected.head) ||
      commits.length === 0 ||
      commits.length > 4096 ||
      commits.some(id => !oid.test(id) || id.length !== expected.head.length) ||
      (expected.branch !== null && !expected.branch.startsWith('refs/heads/'))
    )
      throw backendFailure(
        'invalid_request',
        'Reviewed commit IDs and current branch are required'
      )
    const call = (
      method:
        | 'renderer_cherry_pick_start_preview'
        | 'renderer_cherry_pick_start',
      extra: Record<string, unknown> = {}
    ) => {
      const options =
        method === 'renderer_cherry_pick_start' ? { onProgress } : {}
      return this.transportKind() === 'wry'
        ? this.requestFn(
            'git_info',
            {
              operation: {
                type: 'start_cherry_pick',
                repository_path: repositoryPath,
                operation: {
                  method,
                  commits,
                  expected_head: expected.head,
                  expected_branch: expected.branch,
                  ...extra,
                },
              },
            },
            options
          )
        : this.repositoryReadFn(
            repositoryPath,
            method,
            {
              commits,
              expected_head: expected.head,
              expected_branch: expected.branch,
              ...extra,
            },
            options
          )
    }
    const preview = await call('renderer_cherry_pick_start_preview')
    if (
      !isRecord(preview) ||
      preview.head !== expected.head ||
      preview.branch !== expected.branch ||
      !Array.isArray(preview.commits) ||
      preview.commits.length !== commits.length ||
      preview.commits.some((id, i) => id !== commits[i]) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid cherry-pick review')
    let result: unknown
    try {
      result = await call('renderer_cherry_pick_start', {
        basis: preview.basis,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect cherry-pick state and history before retrying`,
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
        'Cherry-pick outcome is uncertain; inspect the repository'
      )
    if (result.code === 0 && result.outcome === 'complete') return 'complete'
    if (result.code !== 0 && result.outcome === 'conflict') return 'conflict'
    throw backendFailure(
      'git_error',
      `${result.stderr || 'Unable to start cherry-pick'}; inspect the repository`
    )
  }

  /** Continue a reviewed cherry-pick without replaying an uncertain result. */
  async continueRepositoryCherryPick(
    repositoryPath: string,
    expected: string,
    empty: boolean,
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict'> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected))
      throw backendFailure(
        'invalid_request',
        'A reviewed cherry-pick is required'
      )
    const call = (
      method:
        | 'renderer_cherry_pick_continue_preview'
        | 'renderer_cherry_pick_continue',
      extra: Record<string, unknown> = {}
    ) => {
      const options =
        method === 'renderer_cherry_pick_continue' ? { onProgress } : {}
      return this.transportKind() === 'wry'
        ? this.requestFn(
            'git_info',
            {
              operation: {
                type: 'continue_cherry_pick',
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
    const preview = await call('renderer_cherry_pick_continue_preview')
    if (
      !isRecord(preview) ||
      preview.head !== expected ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid cherry-pick review')
    let result: unknown
    try {
      result = await call('renderer_cherry_pick_continue', {
        basis: preview.basis,
        empty,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect cherry-pick state and history before retrying`,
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
        'Cherry-pick outcome is uncertain; inspect the repository'
      )
    if (result.code === 0 && result.outcome === 'complete') return 'complete'
    if (result.code !== 0 && result.outcome === 'conflict') return 'conflict'
    throw backendFailure(
      'git_error',
      `${result.stderr || 'Unable to continue cherry-pick'}; inspect the repository`
    )
  }

  /** Abort only the named in-progress Git operation; never replay an uncertain result. */
  async abortRepositoryGitOperation(
    repositoryPath: string,
    kind: 'merge' | 'rebase' | 'cherry_pick'
  ): Promise<void> {
    const operation = { method: 'recover', kind, action: 'abort' }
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
        message: `${cause.message}; inspect the repository before retrying`,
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
        'Abort outcome is uncertain; inspect the repository'
      )
    if (result.code !== 0)
      throw backendFailure(
        'git_error',
        `${result.stderr || 'Unable to abort the Git operation'}; inspect the repository`
      )
  }

  /** Read the active rebase and its fixed progress files from the Rust host. */
  /** Read the active cherry-pick sequencer from its repository-owned Git directory. */
  async repositoryCherryPickState(repositoryPath: string): Promise<{
    readonly head: string
    readonly sequence: {
      readonly head: string
      readonly abortSafety: string
      readonly todo: string
    } | null
  } | null> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_cherry_pick_state',
      {}
    )
    if (value === null) return null
    if (
      !isRecord(value) ||
      typeof value.head !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value.head)
    )
      throw invalidResponse('Invalid cherry-pick state')
    if (value.sequence === null) return { head: value.head, sequence: null }
    if (
      !isRecord(value.sequence) ||
      typeof value.sequence.head !== 'string' ||
      value.sequence.head.length > 128 ||
      typeof value.sequence.abort_safety !== 'string' ||
      value.sequence.abort_safety.length > 128 ||
      typeof value.sequence.todo !== 'string' ||
      value.sequence.todo.length > 1_048_576
    )
      throw invalidResponse('Invalid cherry-pick sequence')
    return {
      head: value.head,
      sequence: {
        head: value.sequence.head,
        abortSafety: value.sequence.abort_safety,
        todo: value.sequence.todo,
      },
    }
  }

  async repositoryLastFetch(
    repositoryPath: string
  ): Promise<
    | { readonly kind: 'empty' | 'unavailable' }
    | { readonly kind: 'fetched'; readonly time: number }
  > {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_last_fetch',
      {}
    )
    if (
      isRecord(value) &&
      (value.kind === 'empty' || value.kind === 'unavailable')
    )
      return { kind: value.kind }
    if (
      isRecord(value) &&
      value.kind === 'fetched' &&
      Number.isSafeInteger(value.time) &&
      Math.abs(value.time as number) <= 8_640_000_000_000_000
    )
      return { kind: 'fetched', time: value.time as number }
    throw invalidResponse('Invalid last fetch time')
  }

  async repositoryStatusContext(
    repositoryPath: string,
    creation = false
  ): Promise<{
    readonly mergeHeadFound: boolean
    readonly squashMsgFound: boolean
    readonly isCherryPickingHeadFound: boolean
    readonly rebaseInternalState: {
      readonly originalBranchTip: string
      readonly targetBranch: string
      readonly baseBranchTip: string
    } | null
  }> {
    const value =
      creation && this.transportKind() === 'ws'
        ? await this.requestFn('read_repository_creation_status', {
            path: repositoryPath,
            action: { type: 'context' },
          })
        : await this.repositoryReadFn(repositoryPath, 'status_context', {})
    if (
      !isRecord(value) ||
      typeof value.mergeHeadFound !== 'boolean' ||
      typeof value.squashMsgFound !== 'boolean' ||
      typeof value.isCherryPickingHeadFound !== 'boolean'
    ) {
      throw invalidResponse('Invalid repository status context response')
    }
    const rebase = value.rebaseInternalState
    let rebaseInternalState = null
    if (rebase !== null) {
      if (
        !isRecord(rebase) ||
        typeof rebase.originalBranchTip !== 'string' ||
        typeof rebase.targetBranch !== 'string' ||
        typeof rebase.baseBranchTip !== 'string'
      ) {
        throw invalidResponse('Invalid repository rebase context response')
      }
      rebaseInternalState = {
        originalBranchTip: rebase.originalBranchTip,
        targetBranch: rebase.targetBranch,
        baseBranchTip: rebase.baseBranchTip,
      }
    }
    return {
      mergeHeadFound: value.mergeHeadFound,
      squashMsgFound: value.squashMsgFound,
      isCherryPickingHeadFound: value.isCherryPickingHeadFound,
      rebaseInternalState,
    }
  }

  async repositoryConflictDetails(
    repositoryPath: string,
    kind: 'merge' | 'rebase' | 'working',
    creation = false
  ): Promise<{
    readonly check: string
    readonly numstat: string
    readonly attributes: string
  }> {
    const value =
      creation && this.transportKind() === 'ws'
        ? await this.requestFn('read_repository_creation_status', {
            path: repositoryPath,
            action: { type: 'conflict_details', kind },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            'status_conflict_details',
            {
              kind,
            }
          )
    if (
      !isRecord(value) ||
      typeof value.check !== 'string' ||
      typeof value.numstat !== 'string' ||
      typeof value.attributes !== 'string'
    ) {
      throw invalidResponse('Invalid conflict details response')
    }
    return {
      check: value.check,
      numstat: value.numstat,
      attributes: value.attributes,
    }
  }

  /** Fetch byte-preserving status records for one explicit repository. */
  async detailedRepositoryStatus(
    repositoryPath: string,
    includeUntracked = true,
    options: BackendRequestOptions = {},
    creation = false
  ): Promise<ReadonlyArray<DetailedStatusRecord>> {
    if (creation && this.transportKind() === 'ws') {
      return this.requestFn(
        'read_repository_creation_status',
        {
          path: repositoryPath,
          action: { type: 'detailed', include_untracked: includeUntracked },
        },
        options
      ) as Promise<ReadonlyArray<DetailedStatusRecord>>
    }
    return this.repositoryReadFn(
      repositoryPath,
      'status_detailed',
      {
        include_untracked: includeUntracked,
      },
      options
    ) as Promise<ReadonlyArray<DetailedStatusRecord>>
  }
}
