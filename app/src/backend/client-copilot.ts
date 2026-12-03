/**
 * Copilot domain endpoints for the backend client: runtime probe, model
 * catalog, quota snapshots, session lifecycle and commit-message
 * generation — including all response validation. Extracted from
 * client.ts per docs/refactor-plan-large-files.md; behavior unchanged.
 * Transport access is constructor-injected as narrow primitives so the
 * domain never re-couples to the full client.
 */

import {
  backendFailure,
  copilotDeadline,
  invalidResponse,
  isCopilotCommitDiff,
} from './client-support'
import type {
  BackendGitPath,
  BackendRequestOptions,
  ICopilotAccount,
  ICopilotCommitDiff,
  ICopilotCommitOptions,
} from './client-support'
import { isRecord } from '../lib/is-record'

export type CopilotTransportKind = () => 'wry' | 'ws' | 'none'
export type CopilotRequestFn = <T = unknown>(
  method: string,
  params: unknown,
  opts?: BackendRequestOptions
) => Promise<T>
export type RepositoryCopilotFn = (
  repositoryPath: string,
  method: 'copilot_commit_diff_detail' | 'copilot_generate_commit_message',
  params: Record<string, unknown>,
  options: BackendRequestOptions
) => Promise<unknown>

export class CopilotBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryCopilotFn: RepositoryCopilotFn
  ) {}

  async copilotProbe(runtimeRoot?: string): Promise<{
    available: boolean
    reason: string
    runtime_path: string | null
    sdk_version: string
    min_protocol_version: number
  }> {
    const params = runtimeRoot ? { runtime_root: runtimeRoot } : {}
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'copilot_probe', ...params },
          })
        : await this.requestFn('copilot_probe', params)
    if (
      !isRecord(value) ||
      typeof value.available !== 'boolean' ||
      typeof value.reason !== 'string' ||
      typeof value.sdk_version !== 'string' ||
      typeof value.min_protocol_version !== 'number' ||
      (value.runtime_path !== null && typeof value.runtime_path !== 'string')
    ) {
      throw invalidResponse('Invalid Copilot runtime probe response')
    }
    return value as {
      available: boolean
      reason: string
      runtime_path: string | null
      sdk_version: string
      min_protocol_version: number
    }
  }

  private validateCopilotAccount(account: ICopilotAccount): void {
    if (
      account.host.length === 0 ||
      account.host.length > 253 ||
      account.login.length === 0 ||
      account.login.length > 256 ||
      !Number.isSafeInteger(account.id) ||
      account.id < 1
    ) {
      throw backendFailure('invalid_input', 'Invalid Copilot account')
    }
  }

  async copilotListModels(
    account: ICopilotAccount
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    this.validateCopilotAccount(account)
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'copilot_list_models', account },
          })
        : await this.requestFn('copilot_list_models', { account })
    if (
      !isRecord(value) ||
      !Array.isArray(value.models) ||
      value.models.length > 256
    ) {
      throw invalidResponse('Invalid Copilot model catalog response')
    }
    for (const model of value.models) {
      if (
        !isRecord(model) ||
        typeof model.id !== 'string' ||
        model.id.length === 0 ||
        model.id.length > 256
      ) {
        throw invalidResponse('Invalid Copilot model catalog entry')
      }
    }
    return value.models as ReadonlyArray<Record<string, unknown>>
  }

  async copilotQuotaSnapshots(
    account: ICopilotAccount
  ): Promise<Record<string, Record<string, unknown>>> {
    this.validateCopilotAccount(account)
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'copilot_quota_snapshots', account },
          })
        : await this.requestFn('copilot_quota_snapshots', { account })
    if (
      !isRecord(value) ||
      !isRecord(value.quotaSnapshots) ||
      Object.keys(value.quotaSnapshots).length > 64 ||
      !Object.values(value.quotaSnapshots).every(isRecord)
    ) {
      throw invalidResponse('Invalid Copilot quota response')
    }
    return value.quotaSnapshots as Record<string, Record<string, unknown>>
  }

  copilotCreateSession(
    opts: {
      model?: string
      reasoning_effort?: string
      system_message?: string
      account?: ICopilotAccount
      provider?: ICopilotCommitOptions['provider']
    } = {},
    requestOptions: BackendRequestOptions = {}
  ): Promise<{ id: string; connection_id: string; model: string }> {
    return this.requestFn(
      'copilot_create_session',
      {
        model: opts.model,
        reasoning_effort: opts.reasoning_effort,
        system_message: opts.system_message,
        account: opts.account,
        provider: opts.provider,
      },
      requestOptions
    )
  }

  copilotSendMessage(
    sessionId: string,
    message: string,
    opts: BackendRequestOptions & { readonly timeout_ms?: number } = {}
  ): Promise<{ content: string; session_id: string }> {
    const { timeout_ms, ...requestOptions } = opts
    return this.requestFn(
      'copilot_send_message',
      { session_id: sessionId, message, timeout_ms },
      requestOptions
    )
  }

  copilotCloseSession(
    sessionId: string,
    opts: BackendRequestOptions = {}
  ): Promise<{ closed: boolean }> {
    return this.requestFn(
      'copilot_close_session',
      { session_id: sessionId },
      opts
    )
  }

  copilotCommitDiffDetail(
    path: BackendGitPath,
    opts: BackendRequestOptions = {}
  ): Promise<ICopilotCommitDiff> {
    return this.requestFn('copilot_commit_diff_detail', { path }, opts)
  }

  async copilotCommitDiffForRepository(
    repositoryPath: string,
    path: BackendGitPath,
    options: BackendRequestOptions = {},
    originalPath?: BackendGitPath
  ): Promise<ICopilotCommitDiff> {
    const result = await this.repositoryCopilotFn(
      repositoryPath,
      'copilot_commit_diff_detail',
      {
        path,
        ...(originalPath === undefined ? {} : { original_path: originalPath }),
      },
      options
    )
    if (!isCopilotCommitDiff(result)) {
      throw invalidResponse('Invalid Copilot diff response')
    }
    return result
  }

  async copilotGenerateForRepository(
    repositoryPath: string,
    opts: ICopilotCommitOptions & { readonly account: ICopilotAccount },
    options: BackendRequestOptions = {}
  ): Promise<{ summary: string; description: string; basis: string }> {
    const result = await this.repositoryCopilotFn(
      repositoryPath,
      'copilot_generate_commit_message',
      { ...opts, paths: opts.paths ?? [] },
      copilotDeadline(opts.timeout_ms, options)
    )
    if (
      !isRecord(result) ||
      typeof result.summary !== 'string' ||
      result.summary.trim().length === 0 ||
      typeof result.description !== 'string' ||
      (result.basis !== 'staged_diff' && result.basis !== 'working_tree_diff')
    ) {
      throw invalidResponse('Invalid Copilot commit message response')
    }
    return {
      summary: result.summary,
      description: result.description,
      basis: result.basis,
    }
  }

  copilotGenerateCommitMessage(
    opts: ICopilotCommitOptions = {},
    backendOpts: BackendRequestOptions = {}
  ): Promise<{ summary: string; description: string; basis: string }> {
    const requestOptions = copilotDeadline(opts.timeout_ms, backendOpts)
    return this.requestFn(
      'copilot_generate_commit_message',
      {
        paths: opts.paths ?? [],
        remove_paths: opts.remove_paths,
        system_prompt: opts.system_prompt,
        source: opts.source,
        partial_selections: opts.partial_selections,
        amend_head: opts.amend_head,
        expected_head: opts.expected_head,
        rule_descriptions: opts.rule_descriptions,
        account: opts.account,
        model: opts.model,
        reasoning_effort: opts.reasoning_effort,
        timeout_ms: opts.timeout_ms,
        provider: opts.provider,
      },
      requestOptions
    )
  }
}
