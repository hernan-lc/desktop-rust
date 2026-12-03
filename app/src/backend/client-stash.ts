/**
 * Stash domain endpoints for the backend client: stash lifecycle
 * operations including validation. Extracted from client.ts per
 * docs/refactor-plan-large-files.md; behavior unchanged.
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

export class StashBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  private async desktopStashRequest(
    repositoryPath: string,
    method:
      | 'stash_list'
      | 'renderer_stash_changes'
      | 'renderer_stash_save'
      | 'renderer_stash_pop'
      | 'renderer_stash_drop',
    params: Record<string, unknown>
  ): Promise<unknown> {
    return this.transportKind() === 'wry'
      ? this.requestFn('git_info', {
          operation: {
            type: 'stash_workflow',
            repository_path: repositoryPath,
            operation: { method, ...params },
          },
        })
      : this.repositoryReadFn(repositoryPath, method, params)
  }

  async repositoryStashChanges(
    repositoryPath: string,
    oid: string
  ): Promise<string> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))
      throw backendFailure('invalid_request', 'Invalid stash object ID')
    const value = await this.desktopStashRequest(
      repositoryPath,
      'renderer_stash_changes',
      { oid }
    )
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
      throw invalidResponse('Invalid stash changes response')
    return value
  }

  async saveDesktopStash(
    repositoryPath: string,
    branch: string
  ): Promise<boolean> {
    let value: unknown
    try {
      value = await this.desktopStashRequest(
        repositoryPath,
        'renderer_stash_save',
        { branch }
      )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect saved changes and the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.created !== 'boolean' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Stash save outcome is uncertain; inspect saved changes and the index',
        retryable: false,
      })
    if (value.code !== 0)
      throw backendFailure('git_error', `${value.stderr || 'Stash save failed'}; inspect saved changes and the index`)
    return value.created
  }

  async mutateDesktopStash(
    repositoryPath: string,
    oid: string,
    action: 'pop' | 'drop'
  ): Promise<void> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))
      throw backendFailure('invalid_request', 'Invalid stash object ID')
    const listing = await this.desktopStashRequest(
      repositoryPath,
      'stash_list',
      {}
    )
    if (
      !isRecord(listing) ||
      typeof listing.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(listing.basis) ||
      typeof listing.has_more !== 'boolean' ||
      !Array.isArray(listing.entries) ||
      listing.entries.length > 1000
    )
      throw invalidResponse('Invalid stash list')
    let selected: number | undefined
    for (const [position, entry] of listing.entries.entries()) {
      if (
        !isRecord(entry) ||
        entry.index !== position ||
        typeof entry.oid !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.oid) ||
        !(entry.branch === null || typeof entry.branch === 'string')
      )
        throw invalidResponse('Invalid stash entry')
      if (
        selected === undefined &&
        entry.oid === oid &&
        typeof entry.branch === 'string' &&
        entry.branch.length > 0
      )
        selected = position
    }
    if (selected === undefined) {
      if (listing.has_more)
        throw new BackendError({
          code: 'unsupported',
          message:
            'The selected stash is outside the supported list; refresh saved changes',
          retryable: false,
        })
      return
    }
    let value: unknown
    try {
      value = await this.desktopStashRequest(
        repositoryPath,
        action === 'pop' ? 'renderer_stash_pop' : 'renderer_stash_drop',
        { oid, index: selected, basis: listing.basis }
      )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the working tree and saved changes before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Stash outcome is uncertain; inspect the working tree and saved changes',
        retryable: false,
      })
    if (action === 'pop') {
      if (
        value.code === 1 &&
        value.conflicted === true &&
        value.retained === true
      )
        return
      if (value.code === 0 && value.retained === false) return
      if (value.code === 0 && value.retained === true)
        throw new BackendError({
          code: 'stash_retained',
          message:
            'Changes were restored, but the saved stash was retained; inspect it before retrying',
          retryable: false,
        })
    } else if (value.code === 0) return
    throw backendFailure('git_error', `${value.stderr || 'Stash operation failed'}; inspect the working tree and saved changes`)
  }
}
