/**
 * Working-file, conflict-resolution snapshot and index-verification endpoints
 * extracted from BackendClient. Behavior unchanged.
 */

import {
  BackendError,
  ISelectedCommitReview,
  backendFailure,
  invalidResponse,
  serializeGitEnvironment,
  toBackendError,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'
import type { ComparisonSession } from './client-comparison-session'

type RendererRequestFn = (
  repositoryPath: string,
  method: string,
  params: Record<string, unknown>
) => Promise<unknown>

export class ConflictResolutionBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn,
    private readonly rendererRequestFn: RendererRequestFn,
    private readonly comparisonSession: ComparisonSession
  ) {}

  async repositoryWorkingFileMetadataVersions(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<ReadonlyArray<string | null>> {
    const value = await this.rendererRequestFn(
      repositoryPath,
      'renderer_working_file_metadata',
      { paths }
    )
    if (
      !isRecord(value) ||
      !Array.isArray(value.versions) ||
      value.versions.length !== paths.length ||
      value.versions.some(
        version =>
          version !== null &&
          (typeof version !== 'string' ||
            version.length === 0 ||
            version.length > 512 ||
            [...version].some(character => character.charCodeAt(0) < 0x20))
      )
    ) {
      throw invalidResponse('Invalid working file metadata response')
    }
    return value.versions as ReadonlyArray<string | null>
  }

  async repositoryWriteWorkingFile(
    repositoryPath: string,
    path: string,
    contents: string
  ): Promise<void> {
    const content = new TextEncoder().encode(contents)
    if (content.length > 70_000_000)
      throw backendFailure(
        'invalid_request',
        'Working file contents exceed the supported size'
      )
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
    )
      throw invalidResponse('Invalid working file upload')
    const uploadId = upload.id
    try {
      for (let offset = 0; offset < content.length; ) {
        const chunk = content.subarray(offset, offset + 24 * 1024)
        const data = btoa(String.fromCharCode(...chunk))
        const result = await this.rendererRequestFn(
          repositoryPath,
          'renderer_resolution_append',
          { snapshot_id: uploadId, offset, data }
        )
        offset += chunk.length
        if (!isRecord(result) || result.size !== offset)
          throw invalidResponse('Invalid working file upload progress')
      }
      const value = await this.rendererRequestFn(
        repositoryPath,
        'renderer_write_working_file',
        { path, snapshot_id: uploadId, size: content.length }
      )
      if (!isRecord(value) || value.written !== true)
        throw invalidResponse('Working file write outcome is uncertain')
    } catch (error) {
      try {
        await this.rendererRequestFn(
          repositoryPath,
          'renderer_compare_diff_release',
          { snapshot_id: uploadId }
        )
      } catch {}
      throw error
    }
  }

  /**
   * Capture the conflict certificate used for a suggestion. Delete-vs-modify
   * actions pass `null, true` to include large files, symlinks and gitlinks
   * without loading their contents into the renderer.
   */
  async repositoryCopilotConflictBasis(
    repositoryPath: string,
    path: string,
    maxWorkingBytes: number | null = 10_485_760,
    allowNonRegular = false
  ): Promise<{
    readonly basis: string
    readonly sha256: string | null
    readonly size: number | null
    readonly ours: boolean
    readonly theirs: boolean
  }> {
    if (
      maxWorkingBytes !== null &&
      (!Number.isSafeInteger(maxWorkingBytes) ||
        maxWorkingBytes < 0 ||
        maxWorkingBytes > 70_000_000)
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid conflict file size limit'
      )
    }
    const value = await this.rendererRequestFn(
      repositoryPath,
      'conflict_detail',
      {
        path,
        ...(maxWorkingBytes === null
          ? {}
          : { max_working_bytes: maxWorkingBytes }),
        certificate_only: true,
      }
    )
    const invalid = () => invalidResponse('Invalid conflict review')
    if (isRecord(value) && value.kind === 'too_large') {
      throw backendFailure(
        'file_too_large',
        'Conflict file exceeds the supported size'
      )
    }
    if (
      !isRecord(value) ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      !Array.isArray(value.stages)
    ) {
      throw invalid()
    }
    const stages = new Set<number>()
    for (const item of value.stages) {
      if (
        !isRecord(item) ||
        (item.stage !== 1 && item.stage !== 2 && item.stage !== 3) ||
        stages.has(item.stage)
      ) {
        throw invalid()
      }
      stages.add(item.stage)
    }
    if (!stages.has(2) && !stages.has(3)) {
      throw invalid()
    }
    const working = value.working
    if (working === null && allowNonRegular) {
      return {
        basis: value.basis,
        sha256: null,
        size: null,
        ours: stages.has(2),
        theirs: stages.has(3),
      }
    }
    if (
      !isRecord(working) ||
      (working.kind !== 'regular' &&
        working.kind !== 'absent' &&
        !(allowNonRegular && working.kind === 'symlink'))
    ) {
      throw backendFailure(
        'unsupported',
        'Conflict file type cannot be reviewed'
      )
    }
    const hashed = working.kind === 'regular' || working.kind === 'symlink'
    if (
      hashed &&
      (typeof working.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(working.sha256) ||
        typeof working.size !== 'number' ||
        !Number.isSafeInteger(working.size) ||
        working.size < 0)
    ) {
      throw invalid()
    }
    return {
      basis: value.basis,
      sha256:
        hashed && typeof working.sha256 === 'string' ? working.sha256 : null,
      size: hashed && typeof working.size === 'number' ? working.size : null,
      ours: stages.has(2),
      theirs: stages.has(3),
    }
  }

  /** Recheck a conflicted path and resolve it with a journaled Rust operation. */
  async repositoryResolveManualConflict(
    repositoryPath: string,
    path: string,
    choice: 'ours' | 'theirs' | 'delete' | 'edited',
    expected: { readonly ours: boolean; readonly theirs: boolean }
  ): Promise<void> {
    const detail = await this.rendererRequestFn(
      repositoryPath,
      'conflict_detail',
      { path }
    )
    if (
      !isRecord(detail) ||
      typeof detail.basis !== 'string' ||
      !/^[0-9a-f]{64}$/.test(detail.basis)
    )
      throw invalidResponse('Invalid conflict review; refresh the repository')
    if (!Array.isArray(detail.stages))
      throw invalidResponse('Invalid conflict stages')
    const stages = new Set<number>()
    for (const stage of detail.stages) {
      if (
        !isRecord(stage) ||
        (stage.stage !== 1 && stage.stage !== 2 && stage.stage !== 3) ||
        stages.has(stage.stage)
      )
        throw invalidResponse('Invalid conflict stages')
      stages.add(stage.stage)
    }
    if (stages.has(2) !== expected.ours || stages.has(3) !== expected.theirs)
      throw backendFailure(
        'conflict_changed',
        'Conflict sides changed; refresh and review the resolution'
      )
    let result: unknown
    try {
      result =
        choice === 'edited'
          ? await this.rendererRequestFn(repositoryPath, 'stage_conflict', {
              path,
              basis: detail.basis,
              allow_markers: true,
            })
          : await this.rendererRequestFn(repositoryPath, 'resolve_conflict', {
              path,
              basis: detail.basis,
              choice,
            })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the conflict and recovery history before retrying`,
        retryable: false,
        recoveryId: cause.recoveryId,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.undo_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(result.undo_id)
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Conflict resolution outcome is uncertain; inspect the conflict and recovery history',
        retryable: false,
      })
  }

  async repositoryReadSnapshot(
    repositoryPath: string,
    method: 'renderer_staged_diff' | 'renderer_working_file',
    params: Record<string, unknown>,
    expectedSha256?: string
  ): Promise<Uint8Array | null> {
    if (
      expectedSha256 !== undefined &&
      (method !== 'renderer_working_file' ||
        !/^[a-f0-9]{64}$/.test(expectedSha256))
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid working file certificate'
      )
    }
    const requestedLimit = params.max_bytes
    if (
      requestedLimit !== undefined &&
      (method !== 'renderer_working_file' ||
        typeof requestedLimit !== 'number' ||
        !Number.isSafeInteger(requestedLimit) ||
        requestedLimit < 0 ||
        requestedLimit > 70_000_000)
    ) {
      throw backendFailure('invalid_request', 'Invalid working file size limit')
    }
    const maxBytes =
      typeof requestedLimit === 'number'
        ? requestedLimit
        : method === 'renderer_staged_diff'
          ? 10 * 1024 * 1024
          : 70_000_000
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      const value = await this.rendererRequestFn(
        repositoryPath,
        method,
        expectedSha256 === undefined ? params : { ...params, sha256: true }
      )
      if (
        method === 'renderer_working_file' &&
        requestedLimit !== undefined &&
        isRecord(value) &&
        value.kind === 'too_large'
      )
        throw backendFailure(
          'file_too_large',
          'Working file exceeds the supported size'
        )
      const result = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        method === 'renderer_staged_diff',
        maxBytes
      )
      if (result !== null && !(result instanceof Uint8Array))
        throw invalidResponse('Invalid comparison snapshot')
      if (
        expectedSha256 !== undefined &&
        (!isRecord(value) || value.sha256 !== expectedSha256)
      ) {
        throw backendFailure(
          'conflict_changed',
          'Conflict file changed while reading'
        )
      }
      return result
    } finally {
      releaseTurn()
    }
  }

  async repositoryResolutionDiff(
    repositoryPath: string,
    path: string,
    options: { content: string } | { stage: 'ours' | 'theirs' },
    hideWhitespace: boolean
  ): Promise<{ oldContents: string; newContents: string; raw: Uint8Array }> {
    const releaseTurn = await this.comparisonSession.acquireTurn()
    let uploadId: string | undefined
    try {
      const content = new TextEncoder().encode(
        'content' in options ? options.content : ''
      )
      if (content.length > 70_000_000)
        throw backendFailure(
          'invalid_request',
          'Resolution content exceeds the supported size'
        )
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
      )
        throw invalidResponse('Invalid resolution upload')
      uploadId = upload.id
      for (let offset = 0; offset < content.length; ) {
        const chunk = content.subarray(offset, offset + 24 * 1024)
        const data = btoa(String.fromCharCode(...chunk))
        const result = await this.rendererRequestFn(
          repositoryPath,
          'renderer_resolution_append',
          { snapshot_id: uploadId, offset, data }
        )
        offset += chunk.length
        if (!isRecord(result) || result.size !== offset)
          throw invalidResponse('Invalid resolution upload progress')
      }
      const value = await this.rendererRequestFn(
        repositoryPath,
        'renderer_resolution_diff',
        {
          snapshot_id: uploadId,
          size: content.length,
          path,
          stage: 'stage' in options ? (options.stage === 'ours' ? 2 : 3) : null,
          hide_whitespace: hideWhitespace,
        }
      )
      const result = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false
      )
      if (!(result instanceof Uint8Array) || result.length < 8)
        throw invalidResponse('Invalid resolution preview')
      const lengths = new DataView(result.buffer, result.byteOffset, 8)
      const oldLength = lengths.getUint32(0)
      const newLength = lengths.getUint32(4)
      const end = 8 + oldLength + newLength
      if (end > result.length)
        throw invalidResponse('Invalid resolution preview lengths')
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
      return {
        oldContents: decoder.decode(result.subarray(8, 8 + oldLength)),
        newContents: decoder.decode(result.subarray(8 + oldLength, end)),
        raw: result.subarray(end),
      }
    } finally {
      if (uploadId !== undefined)
        await this.comparisonSession.releaseComparisonSnapshot(uploadId)
      releaseTurn()
    }
  }

  /** Capture a review basis without publishing the selected index or committing. */
  async verifySelectedIndex(
    repositoryPath: string,
    review: Pick<ISelectedCommitReview, 'tree' | 'head' | 'branch'>
  ): Promise<boolean> {
    const operation = {
      method: 'verify_selected_index',
      tree: review.tree,
      head: review.head,
      branch: review.branch,
    }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'selected_commit_preview',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            operation.method,
            operation
          )
    if (!isRecord(value) || typeof value.matches !== 'boolean')
      throw invalidResponse('Invalid staged tree verification')
    return value.matches
  }

  /** Live output is best-effort and bounded; the result contains the final output tails. */
  async repositoryInterpretTrailers(
    repositoryPath: string,
    message: string,
    trailers: ReadonlyArray<{ readonly token: string; readonly value: string }>,
    parse: boolean,
    unfold: boolean,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    const operation = {
      method: 'interpret_trailers',
      message,
      trailers,
      parse,
      unfold,
      environment: serializeGitEnvironment(environment),
    }
    const size = new TextEncoder().encode(
      JSON.stringify({
        ...operation,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transportKind() === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure(
        'invalid_request',
        'Commit trailer request exceeds the transport limit'
      )
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'interpret_trailers',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            operation.method,
            operation
          )
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
      throw invalidResponse('Invalid Git trailer response')
    return value
  }
}
