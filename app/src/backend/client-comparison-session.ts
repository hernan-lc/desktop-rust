/**
 * Comparison-session machinery: the mutex that serializes concurrent
 * comparison operations against the host, plus the snapshot upload/decode
 * protocol for large binary payloads. Extracted from client.ts as a leaf
 * dependency shared by commit and non-commit comparison methods — it owns
 * synchronization state, not domain validation.
 */
import { isRecord } from '../lib/is-record'
import { backendFailure, invalidResponse } from './client-support'

export type ComparisonTransportKind = () => 'wry' | 'ws' | 'none'
export type ComparisonRequestFn = (
  method: string,
  params: Record<string, unknown>
) => Promise<unknown>
export type RendererRequestFn = (
  repositoryPath: string,
  method: string,
  params: Record<string, unknown>
) => Promise<unknown>

export class ComparisonSession {
  private comparisonTurn: Promise<void> = Promise.resolve()

  public constructor(
    private readonly transportKind: ComparisonTransportKind,
    private readonly requestFn: ComparisonRequestFn,
    private readonly rendererRequestFn: RendererRequestFn
  ) {}

  /** Take the comparison turn directly; the caller must invoke the returned
   * release function exactly once. Prefer serializedComparison where the
   * critical section can be expressed as a closure. */
  public async acquireTurn(): Promise<() => void> {
    const previous = this.comparisonTurn
    let releaseTurn!: () => void
    this.comparisonTurn = new Promise(resolve => {
      releaseTurn = resolve
    })
    await previous
    return releaseTurn
  }

  public async serializedComparison<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = this.comparisonTurn
    let releaseTurn!: () => void
    this.comparisonTurn = new Promise(resolve => {
      releaseTurn = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      releaseTurn()
    }
  }

  public async uploadSessionBytes(
    repositoryPath: string,
    bytes: Uint8Array,
    label: string
  ): Promise<string> {
    const upload = await this.rendererRequestFn(
      repositoryPath,
      'renderer_resolution_begin',
      {}
    )
    if (
      !isRecord(upload) ||
      upload.kind !== 'snapshot' ||
      upload.size !== 0 ||
      typeof upload.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(upload.id)
    ) {
      throw invalidResponse(`Invalid ${label} upload`)
    }
    const uploadId = upload.id
    for (let offset = 0; offset < bytes.length; ) {
      const chunk = bytes.subarray(offset, offset + 24 * 1024)
      const data = btoa(String.fromCharCode(...chunk))
      const result = await this.rendererRequestFn(
        repositoryPath,
        'renderer_resolution_append',
        { snapshot_id: uploadId, offset, data }
      )
      offset += chunk.length
      if (!isRecord(result) || result.size !== offset) {
        throw invalidResponse(`Invalid ${label} upload progress`)
      }
    }
    return uploadId
  }

  public async withUploadedSessionBytes<T>(
    repositoryPath: string,
    bytes: Uint8Array,
    label: string,
    operation: (input: Record<string, unknown>) => Promise<T>
  ): Promise<T> {
    if (bytes.length > 70_000_000) {
      throw backendFailure(
        'invalid_request',
        `${label} input exceeds the supported size`
      )
    }
    if (bytes.length <= 24 * 1024) {
      return operation({ bytes_base64: Buffer.from(bytes).toString('base64') })
    }
    const previous = this.comparisonTurn
    let releaseTurn!: () => void
    this.comparisonTurn = new Promise(resolve => {
      releaseTurn = resolve
    })
    await previous
    let uploadId: string | undefined
    try {
      uploadId = await this.uploadSessionBytes(repositoryPath, bytes, label)
      return await operation({
        bytes_base64: '',
        snapshot_id: uploadId,
        size: bytes.length,
      })
    } catch (error) {
      if (uploadId !== undefined) await this.releaseComparisonSnapshot(uploadId)
      throw error
    } finally {
      releaseTurn()
    }
  }

  public async releaseComparisonSnapshot(id: string): Promise<void> {
    await (this.transportKind() === 'ws'
      ? this.requestFn('release_comparison_snapshot', { snapshot_id: id })
      : this.requestFn('git_info', {
          operation: { type: 'release_comparison_snapshot', snapshot_id: id },
        })
    ).catch(() => {})
  }

  public async decodeComparisonSnapshot(
    repositoryPath: string,
    value: unknown,
    allowBadRevision: boolean,
    maxBytes = 70_000_000
  ): Promise<Uint8Array | { kind: 'unrenderable'; prefix: Uint8Array } | null> {
    if (isRecord(value) && allowBadRevision && value.kind === 'bad_revision')
      return null
    if (
      isRecord(value) &&
      value.kind === 'diff' &&
      typeof value.data === 'string' &&
      value.data.length <= 2_796_204 &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        value.data
      )
    ) {
      const decoded = atob(value.data)
      if (decoded.length > Math.min(2 * 1024 * 1024, maxBytes))
        throw invalidResponse('Invalid legacy comparison size')
      return Uint8Array.from(decoded, character => character.charCodeAt(0))
    }
    if (
      isRecord(value) &&
      value.kind === 'unrenderable' &&
      typeof value.prefix === 'string' &&
      value.prefix.length <= 87384 &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        value.prefix
      )
    ) {
      const decoded = atob(value.prefix)
      return {
        kind: 'unrenderable',
        prefix: Uint8Array.from(decoded, character => character.charCodeAt(0)),
      }
    }
    if (
      !isRecord(value) ||
      value.kind !== 'snapshot' ||
      typeof value.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(value.id)
    )
      throw invalidResponse('Invalid comparison snapshot')
    const id = value.id
    try {
      if (
        !Number.isSafeInteger(value.size) ||
        (value.size as number) < 0 ||
        (value.size as number) > maxBytes
      )
        throw invalidResponse('Invalid comparison size')
      const size = value.size as number
      const bytes = new Uint8Array(size)
      for (let offset = 0; offset < size; ) {
        const length = Math.min(512 * 1024, size - offset)
        const chunk = await this.rendererRequestFn(
          repositoryPath,
          'renderer_compare_diff_chunk',
          { snapshot_id: id, offset, length }
        )
        if (
          !isRecord(chunk) ||
          chunk.offset !== offset ||
          chunk.size !== size ||
          typeof chunk.data !== 'string' ||
          chunk.data.length > Math.ceil(length / 3) * 4 ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            chunk.data
          )
        )
          throw invalidResponse('Invalid comparison chunk')
        const decoded = atob(chunk.data)
        if (decoded.length !== length)
          throw invalidResponse('Incomplete comparison chunk')
        for (let index = 0; index < decoded.length; index++)
          bytes[offset + index] = decoded.charCodeAt(index)
        offset += length
      }
      return bytes
    } finally {
      // A disconnected session or failed release is reclaimed by the host's TTL.
      await this.releaseComparisonSnapshot(id)
    }
  }
}
