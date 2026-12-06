/**
 * Working-diff detail and discard undo/forget endpoints for the backend
 * client. Extracted from client.ts; behavior unchanged.
 */

import {
  BackendError,
  invalidResponse,
  toBackendError,
  isCopilotCommitDiff,
} from './client-support'
import type { ICopilotCommitDiff } from './client-support'
import { isRecord } from '../lib/is-record'

type DiscardRendererRequestFn = (
  repositoryPath: string,
  method: 'diff_detail' | 'undo_discard' | 'forget_discard',
  params: Record<string, unknown>
) => Promise<unknown>

export class DiscardRecoveryBackend {
  public constructor(
    private readonly rendererRequestFn: DiscardRendererRequestFn
  ) {}

  async repositoryWorkingDiff(
    repositoryPath: string,
    path: string
  ): Promise<ICopilotCommitDiff> {
    const result = await this.rendererRequestFn(repositoryPath, 'diff_detail', {
      path,
      staged: false,
    })
    if (!isCopilotCommitDiff(result))
      throw invalidResponse('Invalid working diff response')
    return result
  }

  async undoRepositoryDiscard(
    repositoryPath: string,
    undoId: string
  ): Promise<void> {
    let result: unknown
    try {
      result = await this.rendererRequestFn(repositoryPath, 'undo_discard', {
        undo_id: undoId,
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
    if (!isRecord(result) || result.code !== 0) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Undo outcome is uncertain; inspect the file and recovery history',
        retryable: false,
      })
    }
  }

  async forgetRepositoryDiscard(
    repositoryPath: string,
    undoId: string
  ): Promise<void> {
    let result: unknown
    try {
      result = await this.rendererRequestFn(repositoryPath, 'forget_discard', {
        undo_id: undoId,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect recovery history before retrying`,
        retryable: false,
      })
    }
    if (!isRecord(result) || result.code !== 0) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Backup deletion outcome is uncertain; inspect recovery history',
        retryable: false,
      })
    }
  }
}
