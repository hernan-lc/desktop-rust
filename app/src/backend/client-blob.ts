/**
 * Blob snapshot, preview, and chunked-read endpoints for the backend client.
 * Extracted from client.ts; behavior unchanged.
 */

import { isRecord } from '../lib/is-record'
import { backendFailure, invalidResponse } from './client-support'
import type { ComparisonSession } from './client-comparison-session'

type RepositoryRendererRequestFn = (
  repositoryPath: string,
  method:
    | 'renderer_blob_prefix'
    | 'renderer_blob_snapshot'
    | 'renderer_blob_chunk',
  params: Record<string, unknown>
) => Promise<unknown>

export class BlobBackend {
  public constructor(
    private readonly comparisonSession: ComparisonSession,
    private readonly repositoryRendererRequest: RepositoryRendererRequestFn
  ) {}

  async repositoryBlobSnapshot(
    repositoryPath: string,
    revision: string,
    path: string
  ): Promise<Uint8Array | null | 'unsupported'> {
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      let value: unknown
      try {
        value = await this.repositoryRendererRequest(
          repositoryPath,
          'renderer_blob_snapshot',
          { revision, path }
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (
          /invalid typed repository request|invalid Git identity request|unknown variant [`'“]?renderer_blob_snapshot/i.test(
            message
          )
        )
          return 'unsupported'
        throw error
      }
      if (value === null) return null
      if (isRecord(value) && value.kind === 'too_large') return 'unsupported'
      const result = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false
      )
      if (!(result instanceof Uint8Array))
        throw invalidResponse('Invalid blob snapshot')
      return result
    } finally {
      releaseTurn()
    }
  }

  async repositoryBlobPrefix(
    repositoryPath: string,
    revision: string,
    path: string,
    length: number
  ): Promise<string | null> {
    if (!Number.isSafeInteger(length) || length < 0 || length > 1024 * 1024)
      throw backendFailure('invalid_request', 'Invalid blob preview length')
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_blob_prefix',
      { revision, path, length }
    )
    if (
      value !== null &&
      (typeof value !== 'string' ||
        value.length > Math.ceil(length / 3) * 4 ||
        value.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    )
      throw invalidResponse('Invalid blob preview response')
    if (
      typeof value === 'string' &&
      (value.length / 4) * 3 -
        (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0) >
        length
    )
      throw invalidResponse('Oversized blob preview response')
    return value as string | null
  }

  async repositoryBlobChunk(
    repositoryPath: string,
    revision: string,
    path: string,
    offset: number,
    length: number,
    expectedOid: string | null
  ): Promise<{ oid: string; size: number; data: string } | null> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > 1024 * 1024 ||
      (expectedOid !== null &&
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedOid))
    )
      throw backendFailure('invalid_request', 'Invalid blob chunk request')
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_blob_chunk',
      { revision, path, offset, length, expected_oid: expectedOid }
    )
    if (value === null && expectedOid === null && offset === 0) return null
    if (
      !isRecord(value) ||
      typeof value.oid !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.oid) ||
      (expectedOid !== null && value.oid !== expectedOid) ||
      !Number.isSafeInteger(value.size) ||
      (value.size as number) < offset ||
      typeof value.data !== 'string' ||
      value.data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)
    )
      throw invalidResponse('Invalid blob chunk response')
    const bytes =
      (value.data.length / 4) * 3 -
      (value.data.endsWith('==') ? 2 : value.data.endsWith('=') ? 1 : 0)
    if (bytes !== Math.min(length, (value.size as number) - offset))
      throw invalidResponse('Incomplete blob chunk response')
    return { oid: value.oid, size: value.size as number, data: value.data }
  }
}
