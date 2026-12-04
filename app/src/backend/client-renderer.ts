/** Renderer-scoped repository operations extracted from BackendClient. */

import {
  serializeGitEnvironment,
  backendFailure,
  invalidResponse,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { ComparisonSession } from './client-comparison-session'
import type { RepositoryReadFn } from './client-branch'

export type RepositoryMutateIndexFn = (
  repositoryPath: string,
  paths: ReadonlyArray<string>,
  action: 'checkout' | 'reset' | 'head'
) => Promise<void>

export class RendererBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn,
    private readonly comparisonSession: ComparisonSession
  ) {}

  async repositoryRendererHooks(
    repositoryPath: string,
    filter: ReadonlyArray<string> | undefined,
    environment?: Record<string, string | undefined>
  ): Promise<{ readonly path: string; readonly hooks: ReadonlyArray<string> }> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_hooks',
      {
        filter: filter ?? null,
        environment: serializeGitEnvironment(environment),
      }
    )
    if (
      isRecord(value) &&
      typeof value.path === 'string' &&
      value.path.length > 0 &&
      value.path.length <= 65536 &&
      Array.isArray(value.hooks) &&
      value.hooks.length <= 64 &&
      value.hooks.every(
        hook =>
          typeof hook === 'string' && hook.length > 0 && hook.length <= 256
      )
    ) {
      return { path: value.path, hooks: value.hooks }
    }
    throw invalidResponse('Invalid renderer hooks response')
  }

  async repositoryRendererCredential(
    repositoryPath: string,
    command: 'fill' | 'approve' | 'reject',
    input: string,
    interactive: boolean,
    softwareRendering: boolean
  ): Promise<Buffer> {
    if (input.length > 256 * 1024) {
      throw backendFailure(
        'invalid_request',
        'Invalid renderer credential request'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_credential',
      {
        command,
        input_base64: Buffer.from(input, 'utf8').toString('base64'),
        interactive,
        software_rendering: softwareRendering,
      }
    )
    if (
      isRecord(value) &&
      typeof value.bytes_base64 === 'string' &&
      value.bytes_base64.length <= 2 * 1024 * 1024
    ) {
      const bytes = Buffer.from(value.bytes_base64, 'base64')
      if (bytes.length <= 1024 * 1024) {
        return bytes
      }
    }
    throw invalidResponse('Invalid renderer credential response')
  }

  async repositoryRendererHistory(
    repositoryPath: string,
    revision: string | undefined,
    limit: number | undefined,
    skip: number | undefined,
    firstParent: boolean,
    excludeRemotes: boolean
  ): Promise<string | null> {
    if (
      [limit, skip].some(
        value =>
          value !== undefined && (!Number.isSafeInteger(value) || value < 0)
      )
    )
      throw backendFailure('invalid_request', 'Invalid history pagination')
    const params = {
      ...(this.transportKind() === 'wry'
        ? { commitish: revision }
        : { revision }),
      limit,
      skip,
      first_parent: firstParent,
      exclude_remotes: excludeRemotes,
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_history',
      params
    )
    if (
      value !== null &&
      (typeof value !== 'string' ||
        value.length > 3_000_000 ||
        value.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    )
      throw invalidResponse('Invalid history response')
    return value as string | null
  }

  async repositoryRendererReflog(
    repositoryPath: string,
    kind: 'branches' | 'stash'
  ): Promise<string | null> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      kind === 'branches' ? 'renderer_recent_branches' : 'renderer_stash_log',
      {}
    )
    if (
      value !== null &&
      (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
    )
      throw invalidResponse('Invalid reflog response')
    return value as string | null
  }

  async repositoryRendererTagRefs(repositoryPath: string): Promise<string> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_tag_refs',
      {}
    )
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
      throw invalidResponse('Invalid tag refs response')
    return value
  }

  async repositoryRendererRequest(
    repositoryPath: string,
    method:
      | 'renderer_commit_diff'
      | 'renderer_compare_diff'
      | 'renderer_compare_changes'
      | 'renderer_staged_diff'
      | 'renderer_resolution_begin'
      | 'renderer_resolution_append'
      | 'renderer_resolution_diff'
      | 'renderer_compare_diff_chunk'
      | 'renderer_compare_diff_release'
      | 'renderer_blob_prefix'
      | 'renderer_blob_snapshot'
      | 'renderer_blob_chunk'
      | 'renderer_working_diff'
      | 'renderer_working_file'
      | 'renderer_working_file_metadata'
      | 'renderer_write_working_file'
      | 'diff_detail'
      | 'select_diff'
      | 'select_renamed_diff'
      | 'discard_preview'
      | 'discard'
      | 'undo_discard'
      | 'list_discards'
      | 'forget_discard'
      | 'discard_batch_preview'
      | 'discard_batch'
      | 'conflict_detail'
      | 'stage_conflict'
      | 'resolve_conflict',
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (this.transportKind() === 'wry') {
      return this.requestFn('git_info', {
        operation: {
          type: 'reviewed_discard',
          repository_path: repositoryPath,
          operation: { method, ...params },
        },
      })
    }
    return this.repositoryReadFn(repositoryPath, method, params)
  }

  async repositoryRendererCompareDiff(
    repositoryPath: string,
    before: string,
    after: string,
    mergeBase: boolean,
    path: string,
    oldPath: string | undefined,
    hideWhitespace: boolean
  ): Promise<Uint8Array | { kind: 'unrenderable'; prefix: Uint8Array } | null> {
    // A transport handles one request at a time. Keep each snapshot and its
    // chunk reads together so another comparison cannot block their release.
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      return await this.readComparisonSnapshot(
        repositoryPath,
        before,
        after,
        mergeBase,
        path,
        oldPath,
        hideWhitespace
      )
    } finally {
      releaseTurn()
    }
  }

  async repositoryRendererCompareChanges(
    repositoryPath: string,
    before: string,
    after: string,
    mergeBase: boolean
  ): Promise<Uint8Array | null> {
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      const result = await this.readComparisonSnapshot(
        repositoryPath,
        before,
        after,
        mergeBase,
        '',
        undefined,
        false,
        true
      )
      if (result !== null && !(result instanceof Uint8Array))
        throw invalidResponse('Changed files output exceeds the supported size')
      return result
    } finally {
      releaseTurn()
    }
  }

  private async readComparisonSnapshot(
    repositoryPath: string,
    before: string,
    after: string,
    mergeBase: boolean,
    path: string,
    oldPath: string | undefined,
    hideWhitespace: boolean,
    changes = false
  ): Promise<Uint8Array | { kind: 'unrenderable'; prefix: Uint8Array } | null> {
    const params = changes
      ? { before, after, merge_base: mergeBase }
      : {
          before,
          after,
          merge_base: mergeBase,
          path,
          old_path: oldPath ?? null,
          hide_whitespace: hideWhitespace,
        }
    let value: unknown
    try {
      value = await this.repositoryRendererRequest(
        repositoryPath,
        changes ? 'renderer_compare_changes' : 'renderer_compare_diff',
        changes ? params : { ...params, snapshot: true }
      )
    } catch (error) {
      // Older hosts reject unknown request fields before executing Git. The
      // read-only legacy request still has its original 2 MiB output bound.
      const message = error instanceof Error ? error.message : ''
      if (
        changes ||
        !/invalid typed repository request|invalid Git identity request|unknown field [`'“]?snapshot/i.test(
          message
        )
      )
        throw error
      value = await this.repositoryRendererRequest(
        repositoryPath,
        'renderer_compare_diff',
        params
      )
    }
    return this.comparisonSession.decodeComparisonSnapshot(
      repositoryPath,
      value,
      !mergeBase
    )
  }

  async repositoryRendererWorkingDiff(
    repositoryPath: string,
    path: string,
    base: 'head' | 'index' | 'empty',
    hideWhitespace: boolean,
    noTextconv: boolean
  ): Promise<{ stdout: string; stderr: string }> {
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_working_diff',
      { path, base, hide_whitespace: hideWhitespace, no_textconv: noTextconv }
    )
    const valid = (v: unknown): v is string =>
      typeof v === 'string' &&
      v.length <= 3_000_000 &&
      v.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(v)
    if (!isRecord(value) || !valid(value.stdout) || !valid(value.stderr))
      throw invalidResponse('Invalid working diff response')
    return { stdout: value.stdout, stderr: value.stderr }
  }
}
