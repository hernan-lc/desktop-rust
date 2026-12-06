/**
 * File-manager reveal and release-changelog validation helpers for the backend
 * client. Extracted from client.ts; behavior unchanged.
 */

import {
  BackendError,
  backendFailure,
  invalidResponse,
  rewriteUncertainSideEffectError,
} from './client-support'
import type { BackendRequestOptions } from './client-support'
import { isRecord } from '../lib/is-record'
import type { ReleaseMetadata } from '../models/release-notes'
import type { CopilotRequestFn } from './client-copilot'

/** Reveal a saved repository with the host's fixed file manager command. */
export async function revealRegisteredRepository(
  transport: 'wry' | 'ws' | 'none',
  requestFn: CopilotRequestFn,
  repositoryPath: string,
  options: BackendRequestOptions
): Promise<void> {
  try {
    const value =
      transport === 'wry'
        ? await requestFn(
            'git_info',
            {
              operation: {
                type: 'reveal_repository',
                repository_path: repositoryPath,
              },
            },
            options
          )
        : await requestFn(
            'reveal_repository',
            { repository_path: repositoryPath },
            options
          )
    if (!isRecord(value) || value.launched !== true) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Invalid file manager response. The file manager may have opened; check before retrying.',
        retryable: false,
      })
    }
  } catch (error) {
    const rewritten = rewriteUncertainSideEffectError(
      error,
      'The file manager may have opened; check before retrying.'
    )
    if (rewritten === undefined) throw error
    throw rewritten
  }
}

/** Reject changelog limits the Rust host does not accept. */
export function assertReleaseChangelogLimit(limit: number | undefined): void {
  if (
    limit !== undefined &&
    (!Number.isInteger(limit) || limit < 0 || limit > 250)
  ) {
    throw backendFailure('invalid_request', 'Invalid changelog limit')
  }
}

/** Validate a host changelog response. */
export function parseReleaseChangelog(
  value: unknown
): ReadonlyArray<ReleaseMetadata> {
  if (
    !Array.isArray(value) ||
    !value.every(
      entry =>
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        typeof entry.pub_date === 'string' &&
        typeof entry.version === 'string' &&
        Array.isArray(entry.notes) &&
        entry.notes.every((note: unknown) => typeof note === 'string')
    )
  ) {
    throw invalidResponse('Invalid changelog response')
  }
  return value
}
