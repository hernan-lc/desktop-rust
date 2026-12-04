/**
 * Checkout domain endpoints for the backend client: reviewed branch
 * checkout flows, detached commits and index/head-path checkouts —
 * including validation. Extracted from client.ts; behavior unchanged.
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

export type RepositoryMutateIndexFn = (
  repositoryPath: string,
  paths: ReadonlyArray<string>,
  action: 'checkout' | 'reset' | 'head'
) => Promise<void>

export class CheckoutBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn,
    private readonly repositoryMutateIndexFn: RepositoryMutateIndexFn
  ) {}

  async repositoryBranchCheckouts(
    repositoryPath: string,
    afterDate: Date
  ): Promise<string | null> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_branch_checkouts',
      { after_date: afterDate.toISOString() }
    )
    if (
      value !== null &&
      (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
    )
      throw invalidResponse('Invalid checkout history response')
    return value as string | null
  }

  async repositoryCheckoutIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    return this.repositoryMutateIndexFn(repositoryPath, paths, 'checkout')
  }

  async repositoryCheckoutHeadPaths(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    return this.repositoryMutateIndexFn(repositoryPath, paths, 'head')
  }

  async reviewBranchCheckout(
    repositoryPath: string,
    reference: string,
    expectedTip: string
  ): Promise<{
    basis: string
    dirty: boolean
    sourceBranch: string | null
    sourceHead: string | null
    sourceStash: string | null
  }> {
    if (
      !/^(?:refs\/heads\/|refs\/remotes\/)/.test(reference) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedTip)
    )
      throw backendFailure('invalid_request', 'Invalid branch checkout target')
    const params = { branch: reference }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'branch_checkout',
              repository_path: repositoryPath,
              operation: { method: 'checkout_preview', ...params },
            },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            'checkout_preview',
            params
          )
    if (
      !isRecord(value) ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      typeof value.dirty !== 'boolean' ||
      !isRecord(value.target) ||
      value.target.reference !== reference ||
      value.target.oid !== expectedTip ||
      !(
        value.source_branch === null || typeof value.source_branch === 'string'
      ) ||
      !(
        value.source_head === null ||
        (typeof value.source_head === 'string' &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.source_head))
      ) ||
      !(
        value.source_stash === null ||
        (isRecord(value.source_stash) &&
          typeof value.source_stash.oid === 'string' &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.source_stash.oid))
      )
    )
      throw backendFailure(
        'branch_changed',
        'Branch checkout state changed; refresh and review it again'
      )
    if (value.occupied_worktree !== null)
      throw new BackendError({
        code: 'branch_in_use',
        message:
          'The branch is checked out in another worktree; refresh worktrees',
        retryable: false,
      })
    const sourceStash =
      isRecord(value.source_stash) && typeof value.source_stash.oid === 'string'
        ? value.source_stash.oid
        : null
    return {
      basis: value.basis,
      dirty: value.dirty,
      sourceBranch: value.source_branch,
      sourceHead: value.source_head,
      sourceStash,
    }
  }

  async checkoutReviewedBranch(
    repositoryPath: string,
    reference: string,
    basis: string,
    strategy: 'AskForConfirmation' | 'StashOnCurrentBranch' | 'MoveToNewBranch',
    replaceStash: boolean
  ): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(basis))
      throw backendFailure('invalid_request', 'Invalid checkout review')
    const operation = {
      method: 'checkout',
      branch: reference,
      strategy,
      basis,
      replace_stash: replaceStash,
      restore_index: false,
    }
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'branch_checkout',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryReadFn(repositoryPath, 'checkout', operation)
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the branch, working tree and checkout history before retrying`,
        retryable: false,
      })
    }
    if (isRecord(value) && value.code === 0 && value.unchanged === true) return
    if (
      !isRecord(value) ||
      value.code !== 0 ||
      value.checked_out !== true ||
      typeof value.receipt_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(value.receipt_id)
    )
      throw new BackendError({
        code: 'checkout_unconfirmed',
        message:
          'Checkout did not complete; inspect the branch and checkout history before retrying',
        retryable: false,
      })
  }

  async checkoutDirectBranch(
    repositoryPath: string,
    reference: string,
    expectedTip: string,
    allowFileProtocol: boolean
  ): Promise<void> {
    const review = await this.reviewBranchCheckout(
      repositoryPath,
      reference,
      expectedTip
    )
    const operation = {
      method: 'renderer_checkout_direct',
      branch: reference,
      basis: review.basis,
      allow_file_protocol: allowFileProtocol,
    }
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'branch_checkout',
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
        message: `${cause.message}; inspect the branch, working tree and checkout history before retrying`,
        retryable: false,
      })
    }
    if (isRecord(value) && value.code === 0 && value.unchanged === true) return
    if (
      !isRecord(value) ||
      value.code !== 0 ||
      value.checked_out !== true ||
      typeof value.receipt_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(value.receipt_id)
    )
      throw new BackendError({
        code: 'checkout_unconfirmed',
        message:
          'Checkout did not complete; inspect the branch and checkout history before retrying',
        retryable: false,
      })
  }

  async checkoutDetachedCommit(
    repositoryPath: string,
    commit: string,
    allowFileProtocol: boolean
  ): Promise<void> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
      throw backendFailure(
        'invalid_request',
        'A complete commit object ID is required'
      )
    const call = (
      method: 'renderer_detach_preview' | 'renderer_detach',
      extra: Record<string, unknown> = {}
    ) =>
      this.transportKind() === 'wry'
        ? this.requestFn('git_info', {
            operation: {
              type: 'branch_checkout',
              repository_path: repositoryPath,
              operation: { method, commit, ...extra },
            },
          })
        : this.repositoryReadFn(repositoryPath, method, { commit, ...extra })
    const preview = await call('renderer_detach_preview')
    if (
      !isRecord(preview) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis) ||
      !isRecord(preview.target) ||
      preview.target.detached !== true ||
      preview.target.oid !== commit
    )
      throw invalidResponse('Invalid commit checkout review')
    let value: unknown
    try {
      value = await call('renderer_detach', {
        basis: preview.basis,
        allow_file_protocol: allowFileProtocol,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD, the working tree and checkout history before retrying`,
        retryable: false,
      })
    }
    if (isRecord(value) && value.code === 0 && value.unchanged === true) return
    if (
      !isRecord(value) ||
      value.code !== 0 ||
      value.checked_out !== true ||
      typeof value.receipt_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(value.receipt_id)
    )
      throw new BackendError({
        code: 'checkout_unconfirmed',
        message:
          'Commit checkout outcome is uncertain; inspect HEAD and checkout history',
        retryable: false,
      })
  }
}
