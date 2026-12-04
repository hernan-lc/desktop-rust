/**
 * Commit domain endpoints for the backend client: commit creation,
 * review, checkpoints and the assisted-commit pipeline — including
 * validation. Extracted from client.ts; behavior unchanged.
 */

import {
  CommitCheckpointInspection,
  SelectedCommitSelection,
  hostPathResult,
  serializeGitEnvironment,
  AssistedCommitConfigEntry,
  AssistedCommitHeadResult,
  AssistedCommitPathLayoutError,
  AssistedCommitRef,
  CommitCheckpoint,
  BackendError,
  backendFailure,
  invalidResponse,
  isBackendGitPath,
  isCommitCheckpointState,
  isLowercaseGitObjectId,
  toBackendError,
} from './client-support'
import type {
  BackendGitPath,
  BackendRequestOptions,
  ICommitHookProgress,
  IHostFileStat,
  IPublishedSelectedCommit,
  ISelectedCommitReview,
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

export class CommitBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn,
    private readonly rendererRequestFn: (
      repositoryPath: string,
      method: string,
      params: Record<string, unknown>
    ) => Promise<unknown>,
    private readonly respondHookDecisionFn: (
      requestId: unknown,
      decisionId: string,
      ignore: boolean
    ) => void,
    private readonly comparisonSession: ComparisonSession
  ) {}

  async createInitialCommit(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    const params = { path: repositoryPath, paths }
    if (
      this.transportKind() !== 'wry' &&
      new TextEncoder().encode(
        JSON.stringify({
          ...params,
          method: 'create_initial_commit',
          id: Number.MAX_SAFE_INTEGER,
        })
      ).length > 65536
    ) {
      throw backendFailure(
        'invalid_request',
        'Initial commit paths exceed the bridge request limit'
      )
    }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'initial_commit',
              repository_path: repositoryPath,
              paths,
            },
          })
        : await this.requestFn('create_initial_commit', params)
    if (
      !isRecord(value) ||
      typeof value.code !== 'number' ||
      typeof value.stderr !== 'string'
    ) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Invalid initial commit response; inspect the repository before retrying',
        retryable: false,
      })
    }
    if (value.code !== 0) {
      throw backendFailure(
        'initial_commit_failed',
        `${value.stderr || 'Initial commit failed'}; inspect staged files before retrying`
      )
    }
  }

  async repositoryAssistedCommitConfig(
    repositoryPath: string
  ): Promise<ReadonlyArray<AssistedCommitConfigEntry>> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_config',
      {}
    )
    if (
      isRecord(value) &&
      Array.isArray(value.entries) &&
      value.entries.every(
        entry =>
          isRecord(entry) &&
          typeof entry.section === 'string' &&
          entry.section.length <= 1024 &&
          (entry.subsection === null ||
            (typeof entry.subsection === 'string' &&
              entry.subsection.length <= 16 * 1024 * 1024)) &&
          typeof entry.name === 'string' &&
          entry.name.length <= 1024 &&
          (entry.value === null ||
            (typeof entry.value === 'string' &&
              entry.value.length <= 16 * 1024 * 1024))
      )
    ) {
      return value.entries.map(entry => ({
        section: entry.section as string,
        subsection: entry.subsection as string | null,
        name: entry.name as string,
        value: entry.value as string | null,
      }))
    }
    throw invalidResponse('Invalid assisted-commit configuration response')
  }

  async repositoryAssistedCommitPushConfiguration(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<{ origin: string; key: string; value: string }>> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_push_config',
      { environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      Array.isArray(value.entries) &&
      value.entries.every(
        entry =>
          isRecord(entry) &&
          typeof entry.origin === 'string' &&
          entry.origin.length > 0 &&
          entry.origin.length <= 16 * 1024 * 1024 &&
          typeof entry.key === 'string' &&
          entry.key.length > 0 &&
          entry.key.length <= 16 * 1024 * 1024 &&
          typeof entry.value === 'string' &&
          entry.value.length <= 16 * 1024 * 1024
      )
    ) {
      return value.entries.map(entry => ({
        origin: entry.origin as string,
        key: entry.key as string,
        value: entry.value as string,
      }))
    }
    throw invalidResponse('Invalid assisted push configuration response')
  }

  async repositoryAssistedCommitConfigValues(
    repositoryPath: string,
    key: string,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<string>> {
    if (key.length === 0 || key.length > 4096 || key.includes('\0'))
      throw backendFailure('invalid_request', 'Invalid configuration key')
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_config_values',
      { key, environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      Array.isArray(value.values) &&
      value.values.every(
        item => typeof item === 'string' && item.length <= 16 * 1024 * 1024
      )
    ) {
      return value.values as string[]
    }
    throw invalidResponse('Invalid assisted configuration values response')
  }

  async repositoryAssistedCommitAttributeSource(
    repositoryPath: string,
    variable: 'GIT_ATTR_SYSTEM' | 'GIT_ATTR_GLOBAL',
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
  }> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_attribute_source',
      { variable, environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      (value.exit_code === 0 || value.exit_code === 1) &&
      typeof value.stdout === 'string' &&
      value.stdout.length <= 65536 &&
      typeof value.stderr === 'string' &&
      value.stderr.length <= 65536
    ) {
      return {
        exitCode: value.exit_code,
        stdout: value.stdout,
        stderr: value.stderr,
      }
    }
    throw invalidResponse('Invalid attribute source response')
  }

  async repositoryAssistedCommitConfigPath(
    repositoryPath: string,
    variable: 'GIT_CONFIG_SYSTEM' | 'GIT_CONFIG_GLOBAL',
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_config_path',
      { variable, environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      typeof value.stdout === 'string' &&
      value.stdout.length <= 65536
    ) {
      return value.stdout
    }
    throw invalidResponse('Invalid configuration path response')
  }

  async repositoryAssistedCommitRefFormat(
    repositoryPath: string,
    reference: string
  ): Promise<boolean> {
    if (
      reference.length === 0 ||
      reference.length > 4096 ||
      reference.includes('\0')
    )
      throw backendFailure('invalid_request', 'Invalid reference name')
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_ref_format',
      { reference }
    )
    if (isRecord(value) && typeof value.valid === 'boolean') {
      return value.valid
    }
    throw invalidResponse('Invalid reference format response')
  }

  async repositoryAssistedCommitStagedConfigValues(
    repositoryPath: string,
    key: string,
    input: Buffer,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<string>> {
    if (key.length === 0 || key.length > 4096 || key.includes('\0'))
      throw backendFailure('invalid_request', 'Invalid configuration key')
    if (input.length > 64 * 1024 * 1024)
      throw backendFailure(
        'invalid_request',
        'Configuration contents exceed the supported size'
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
      throw invalidResponse('Invalid configuration upload')
    const uploadId = upload.id
    try {
      for (let offset = 0; offset < input.length; ) {
        const chunk = input.subarray(offset, offset + 24 * 1024)
        const data = btoa(String.fromCharCode(...chunk))
        const result = await this.rendererRequestFn(
          repositoryPath,
          'renderer_resolution_append',
          { snapshot_id: uploadId, offset, data }
        )
        offset += chunk.length
        if (!isRecord(result) || result.size !== offset)
          throw invalidResponse('Invalid configuration upload progress')
      }
      const value = await this.repositoryReadFn(
        repositoryPath,
        'assisted_commit_staged_config_values',
        {
          key,
          snapshot_id: uploadId,
          size: input.length,
          environment: serializeGitEnvironment(environment),
        }
      )
      if (
        isRecord(value) &&
        Array.isArray(value.values) &&
        value.values.every(
          item => typeof item === 'string' && item.length <= 16 * 1024 * 1024
        )
      ) {
        return value.values as string[]
      }
      throw invalidResponse('Invalid staged configuration values response')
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

  async repositoryAssistedCommitRefs(
    repositoryPath: string
  ): Promise<ReadonlyArray<AssistedCommitRef>> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_refs',
      {}
    )
    if (
      isRecord(value) &&
      Array.isArray(value.refs) &&
      value.refs.every(
        reference =>
          isRecord(reference) &&
          typeof reference.object_id === 'string' &&
          [40, 64].includes(reference.object_id.length) &&
          typeof reference.name === 'string' &&
          reference.name.startsWith('refs/') &&
          reference.name.length <= 4096 &&
          (reference.target === null ||
            (typeof reference.target === 'string' &&
              reference.target.startsWith('refs/') &&
              reference.target.length <= 4096))
      )
    ) {
      return value.refs.map(reference => ({
        objectId: reference.object_id as string,
        name: reference.name as string,
        target: reference.target as string | null,
      }))
    }
    throw invalidResponse('Invalid assisted-commit refs response')
  }

  async repositoryAssistedCommitIndexEntries(
    repositoryPath: string
  ): Promise<Buffer> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_index_entries',
      {}
    )
    if (
      isRecord(value) &&
      typeof value.entries_base64 === 'string' &&
      value.entries_base64.length <= 512 * 1024 * 1024
    ) {
      return Buffer.from(value.entries_base64, 'base64')
    }
    throw invalidResponse('Invalid assisted-commit index entries response')
  }

  async repositoryAssistedCommitIndexState(
    repositoryPath: string,
    path: string
  ): Promise<
    | {
        readonly kind: 'ok'
        readonly state: {
          readonly bytesBase64: string
          readonly mode: number
          readonly atimeMs: number
          readonly mtimeMs: number
        } | null
      }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_index_state',
      { path }
    )
    if (!isRecord(value) || typeof value.kind !== 'string') {
      throw invalidResponse('Invalid assisted-commit index state response')
    }
    if (
      value.kind === 'invalid' &&
      typeof value.message === 'string' &&
      value.message.length <= 4096
    ) {
      return { kind: 'invalid', message: value.message }
    }
    if (value.kind !== 'ok') {
      throw invalidResponse('Invalid assisted-commit index state response')
    }
    if (value.state === null) {
      return { kind: 'ok', state: null }
    }
    const state = value.state
    if (
      !isRecord(state) ||
      typeof state.bytes_base64 !== 'string' ||
      state.bytes_base64.length > 512 * 1024 * 1024 ||
      !Number.isSafeInteger(state.mode) ||
      (state.mode as number) < 0 ||
      (state.mode as number) > 0o777 ||
      typeof state.atime_ms !== 'number' ||
      !Number.isFinite(state.atime_ms) ||
      typeof state.mtime_ms !== 'number' ||
      !Number.isFinite(state.mtime_ms)
    ) {
      throw invalidResponse('Invalid assisted-commit index state response')
    }
    return {
      kind: 'ok',
      state: {
        bytesBase64: state.bytes_base64,
        mode: state.mode as number,
        atimeMs: state.atime_ms,
        mtimeMs: state.mtime_ms,
      },
    }
  }

  private async assistedCommitHostPath(
    repositoryPath: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    return this.repositoryReadFn(repositoryPath, method, params)
  }

  async repositoryAssistedCommitRealpath(
    repositoryPath: string,
    path: string
  ): Promise<string | null> {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_realpath',
        {
          path,
        }
      ),
      'realpath'
    )
    if (value.kind === 'missing') {
      return null
    }
    if (value.kind === 'ok' && typeof value.path === 'string') {
      return value.path
    }
    if (value.kind === 'invalid' && typeof value.message === 'string') {
      throw new AssistedCommitPathLayoutError(value.message)
    }
    throw invalidResponse('Invalid realpath response')
  }

  async repositoryAssistedCommitStat(
    repositoryPath: string,
    path: string
  ): Promise<IHostFileStat | null> {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_stat',
        {
          path,
        }
      ),
      'stat'
    )
    if (value.kind === 'missing') {
      return null
    }
    const stat = value.stat
    if (
      value.kind === 'ok' &&
      isRecord(stat) &&
      Number.isSafeInteger(stat.dev) &&
      Number.isSafeInteger(stat.ino) &&
      Number.isSafeInteger(stat.mode) &&
      Number.isSafeInteger(stat.size) &&
      Number.isSafeInteger(stat.nlink) &&
      typeof stat.mtime_ms === 'number' &&
      Number.isFinite(stat.mtime_ms) &&
      typeof stat.ctime_ms === 'number' &&
      Number.isFinite(stat.ctime_ms) &&
      typeof stat.is_file === 'boolean' &&
      typeof stat.is_directory === 'boolean' &&
      typeof stat.is_symlink === 'boolean'
    ) {
      return {
        dev: stat.dev as number,
        ino: stat.ino as number,
        mode: stat.mode as number,
        size: stat.size as number,
        nlink: stat.nlink as number,
        mtimeMs: stat.mtime_ms,
        ctimeMs: stat.ctime_ms,
        isFile: stat.is_file,
        isDirectory: stat.is_directory,
        isSymlink: stat.is_symlink,
      }
    }
    if (value.kind === 'invalid' && typeof value.message === 'string') {
      throw new AssistedCommitPathLayoutError(value.message)
    }
    throw invalidResponse('Invalid stat response')
  }

  async repositoryAssistedCommitReadFile(
    repositoryPath: string,
    path: string,
    maxBytes: number
  ): Promise<Buffer | null> {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_read_file',
        { path, max_bytes: maxBytes }
      ),
      'read'
    )
    if (value.kind === 'missing') {
      return null
    }
    if (
      value.kind === 'ok' &&
      typeof value.bytes_base64 === 'string' &&
      value.bytes_base64.length <= Math.ceil((maxBytes * 4) / 3) + 8
    ) {
      return Buffer.from(value.bytes_base64, 'base64')
    }
    if (value.kind === 'invalid' && typeof value.message === 'string') {
      throw new AssistedCommitPathLayoutError(value.message)
    }
    throw invalidResponse('Invalid read response')
  }

  async repositoryAssistedCommitReadLink(
    repositoryPath: string,
    path: string
  ): Promise<Buffer | null> {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_read_link',
        { path }
      ),
      'readlink'
    )
    if (value.kind === 'missing') {
      return null
    }
    if (
      value.kind === 'ok' &&
      typeof value.bytes_base64 === 'string' &&
      value.bytes_base64.length <= 256 * 1024
    ) {
      return Buffer.from(value.bytes_base64, 'base64')
    }
    if (value.kind === 'invalid' && typeof value.message === 'string') {
      throw new AssistedCommitPathLayoutError(value.message)
    }
    throw invalidResponse('Invalid readlink response')
  }

  async repositoryAssistedCommitVerifiedRead(
    repositoryPath: string,
    path: string,
    maxBytes: number
  ): Promise<
    | { readonly physical: string; readonly bytes: Buffer }
    | { readonly physical: null; readonly bytes: null }
  > {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_verified_read',
        { path, max_bytes: maxBytes }
      ),
      'verified read'
    )
    if (
      value.kind === 'missing_parent' ||
      (value.kind === 'ok' &&
        value.physical === null &&
        value.bytes_base64 === null)
    ) {
      return { physical: null, bytes: null }
    }
    if (
      value.kind === 'ok' &&
      typeof value.physical === 'string' &&
      typeof value.bytes_base64 === 'string' &&
      value.bytes_base64.length <= Math.ceil((maxBytes * 4) / 3) + 8
    ) {
      return {
        physical: value.physical,
        bytes: Buffer.from(value.bytes_base64, 'base64'),
      }
    }
    if (value.kind === 'invalid' && typeof value.message === 'string') {
      throw new AssistedCommitPathLayoutError(value.message)
    }
    throw invalidResponse('Invalid verified read response')
  }

  async repositoryAssistedCommitVerifiedReadMany(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    maxBytes: number
  ): Promise<
    ReadonlyArray<
      | { readonly physical: string; readonly bytes: Buffer }
      | { readonly physical: null; readonly bytes: null }
    >
  > {
    const value = await this.assistedCommitHostPath(
      repositoryPath,
      'assisted_commit_verified_read_many',
      { paths, max_bytes: maxBytes }
    )
    if (
      !isRecord(value) ||
      !Array.isArray(value.results) ||
      value.results.length !== paths.length
    ) {
      throw invalidResponse('Invalid verified read-many response')
    }
    return value.results.map(entry => {
      if (!isRecord(entry)) {
        throw invalidResponse('Invalid verified read-many entry')
      }
      if (
        entry.kind === 'missing_parent' ||
        (entry.kind === 'ok' &&
          entry.physical === null &&
          entry.bytes_base64 === null)
      ) {
        return { physical: null, bytes: null }
      }
      if (
        entry.kind === 'ok' &&
        typeof entry.physical === 'string' &&
        typeof entry.bytes_base64 === 'string' &&
        entry.bytes_base64.length <= Math.ceil((maxBytes * 4) / 3) + 8
      ) {
        return {
          physical: entry.physical,
          bytes: Buffer.from(entry.bytes_base64, 'base64'),
        }
      }
      if (entry.kind === 'invalid' && typeof entry.message === 'string') {
        throw new AssistedCommitPathLayoutError(entry.message)
      }
      throw invalidResponse('Invalid verified read-many entry')
    })
  }

  async repositoryAssistedCommitWorkspaceCreate(
    repositoryPath: string
  ): Promise<{ readonly path: string; readonly stat: IHostFileStat }> {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_workspace_create',
        {}
      ),
      'workspace create'
    )
    const stat = value.stat
    if (
      value.kind === 'ok' &&
      typeof value.path === 'string' &&
      isRecord(stat) &&
      Number.isSafeInteger(stat.dev) &&
      Number.isSafeInteger(stat.ino)
    ) {
      return {
        path: value.path,
        stat: stat as unknown as IHostFileStat,
      }
    }
    throw invalidResponse('Invalid workspace create response')
  }

  async repositoryAssistedCommitWorkspaceRemove(
    repositoryPath: string,
    path: string,
    dev: number,
    ino: number
  ): Promise<void> {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_workspace_remove',
        { path, dev, ino }
      ),
      'workspace remove'
    )
    if (value.kind === 'ok') {
      return
    }
    if (value.kind === 'invalid' && typeof value.message === 'string') {
      throw new AssistedCommitPathLayoutError(value.message)
    }
    throw invalidResponse('Invalid workspace remove response')
  }

  async repositoryAssistedCommitRename(
    repositoryPath: string,
    from: string,
    to: string
  ): Promise<void> {
    await this.assistedCommitHostPath(
      repositoryPath,
      'assisted_commit_rename',
      {
        from,
        to,
      }
    )
  }

  async repositoryAssistedCommitUnlink(
    repositoryPath: string,
    path: string
  ): Promise<void> {
    await this.assistedCommitHostPath(
      repositoryPath,
      'assisted_commit_unlink',
      {
        path,
      }
    )
  }

  async repositoryAssistedCommitSelectedFileState(
    repositoryPath: string,
    path: string
  ): Promise<
    | { readonly kind: 'missing' }
    | { readonly kind: 'unsafe' | 'changed'; readonly message: string }
    | {
        readonly kind: 'directory'
        readonly mode: number
      }
    | {
        readonly kind: 'file' | 'symlink'
        readonly mode: number
        readonly bytesBase64: string
        readonly dev: number
        readonly ino: number
        readonly mtimeMs: number
        readonly ctimeMs: number
      }
  > {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_selected_file_state',
        { path }
      ),
      'selected file state'
    )
    if (value.kind === 'missing') {
      return { kind: 'missing' }
    }
    if (value.kind === 'directory' && typeof value.mode === 'number') {
      return { kind: 'directory', mode: value.mode }
    }
    if (
      (value.kind === 'file' || value.kind === 'symlink') &&
      typeof value.mode === 'number' &&
      typeof value.bytes_base64 === 'string' &&
      Number.isSafeInteger(value.dev) &&
      Number.isSafeInteger(value.ino) &&
      typeof value.mtime_ms === 'number' &&
      typeof value.ctime_ms === 'number'
    ) {
      return {
        kind: value.kind,
        mode: value.mode,
        bytesBase64: value.bytes_base64,
        dev: value.dev as number,
        ino: value.ino as number,
        mtimeMs: value.mtime_ms,
        ctimeMs: value.ctime_ms,
      }
    }
    if (
      (value.kind === 'unsafe' || value.kind === 'changed') &&
      typeof value.message === 'string' &&
      value.message.length <= 4096
    ) {
      return { kind: value.kind, message: value.message }
    }
    throw invalidResponse('Invalid selected file state response')
  }

  async repositoryAssistedCommitReadDir(
    repositoryPath: string,
    path: string
  ): Promise<ReadonlyArray<string> | null> {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_read_dir',
        {
          path,
        }
      ),
      'readdir'
    )
    if (value.kind === 'missing') {
      return null
    }
    if (
      value.kind === 'ok' &&
      Array.isArray(value.entries) &&
      value.entries.length <= 100_000 &&
      value.entries.every(
        entry => typeof entry === 'string' && entry.length <= 4096
      )
    ) {
      return value.entries as string[]
    }
    if (value.kind === 'invalid' && typeof value.message === 'string') {
      throw new AssistedCommitPathLayoutError(value.message)
    }
    throw invalidResponse('Invalid readdir response')
  }

  async repositoryAssistedCommitPushParentsVerify(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<
    { readonly kind: 'ok' } | { readonly kind: 'unsafe'; readonly path: string }
  > {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_push_parents_verify',
        { paths: [...paths] }
      ),
      'parents verify'
    )
    if (value.kind === 'ok') {
      return { kind: 'ok' }
    }
    if (
      value.kind === 'unsafe' &&
      typeof value.path === 'string' &&
      value.path.length <= 65536
    ) {
      return { kind: 'unsafe', path: value.path }
    }
    throw invalidResponse('Invalid parents verify response')
  }

  async repositoryAssistedCommitSelectedFilesVerify(
    repositoryPath: string,
    files: ReadonlyArray<{
      readonly path: string
      readonly expected: {
        readonly kind: 'missing' | 'directory' | 'file' | 'symlink'
        readonly mode: number
        readonly dev: number
        readonly ino: number
        readonly mtimeMs: number
        readonly ctimeMs: number
      }
    }>
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'mismatch'; readonly path: string }
    | { readonly kind: 'unsafe'; readonly path: string }
  > {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_selected_files_verify',
        {
          files: files.map(file => ({
            path: file.path,
            expected: {
              kind: file.expected.kind,
              mode: file.expected.mode,
              dev: file.expected.dev,
              ino: file.expected.ino,
              mtime_ms: file.expected.mtimeMs,
              ctime_ms: file.expected.ctimeMs,
            },
          })),
        }
      ),
      'selected files verify'
    )
    if (value.kind === 'ok') {
      return { kind: 'ok' }
    }
    if (
      (value.kind === 'mismatch' || value.kind === 'unsafe') &&
      typeof value.path === 'string' &&
      value.path.length <= 65536
    ) {
      return { kind: value.kind, path: value.path }
    }
    throw invalidResponse('Invalid selected files verify response')
  }

  async repositoryAssistedCommitPushDirectoryScan(
    repositoryPath: string,
    path: string
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'mismatch'; readonly path: string }
  > {
    const value = hostPathResult(
      await this.assistedCommitHostPath(
        repositoryPath,
        'assisted_commit_push_directory_scan',
        { path }
      ),
      'directory scan'
    )
    if (value.kind === 'ok') {
      return { kind: 'ok' }
    }
    if (
      value.kind === 'mismatch' &&
      typeof value.path === 'string' &&
      value.path.length <= 65536
    ) {
      return { kind: 'mismatch', path: value.path }
    }
    throw invalidResponse('Invalid directory scan response')
  }

  async repositoryAssistedCommitTreeEntry(
    repositoryPath: string,
    tree: string,
    path: string,
    environment?: Record<string, string | undefined>
  ): Promise<
    | { readonly kind: 'missing' }
    | { readonly kind: 'unsupported' }
    | { readonly kind: 'entry'; readonly mode: string; readonly sha: string }
  > {
    if (
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree) ||
      path.length === 0 ||
      path.length > 65536 ||
      path.includes('\0')
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted tree entry request'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_tree_entry',
      {
        tree,
        path,
        environment: serializeGitEnvironment(environment),
      }
    )
    if (isRecord(value) && value.kind === 'missing') {
      return { kind: 'missing' }
    }
    if (isRecord(value) && value.kind === 'unsupported') {
      return { kind: 'unsupported' }
    }
    if (
      isRecord(value) &&
      value.kind === 'entry' &&
      typeof value.mode === 'string' &&
      /^[0-7]{6}$/.test(value.mode) &&
      typeof value.sha === 'string' &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.sha)
    ) {
      return { kind: 'entry', mode: value.mode, sha: value.sha }
    }
    throw invalidResponse('Invalid assisted tree entry response')
  }

  async repositoryAssistedCommitTreeRevision(
    repositoryPath: string,
    revision: string,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    if (
      revision.length === 0 ||
      revision.length > 4096 ||
      revision.includes('\0')
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted tree revision request'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_tree_revision',
      { revision, environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      typeof value.tree === 'string' &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.tree)
    ) {
      return value.tree
    }
    throw invalidResponse('Invalid assisted tree revision response')
  }

  async repositoryAssistedCommitCaptureConfig(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly filemode: boolean | null
    readonly symlinks: boolean | null
    readonly filterOutput: string
  }> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_capture_config',
      { environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      (typeof value.filemode === 'boolean' || value.filemode === null) &&
      (typeof value.symlinks === 'boolean' || value.symlinks === null) &&
      typeof value.filter_output === 'string' &&
      value.filter_output.length <= 4 * 1024 * 1024
    ) {
      return {
        filemode: value.filemode,
        symlinks: value.symlinks,
        filterOutput: value.filter_output,
      }
    }
    throw invalidResponse('Invalid assisted capture configuration response')
  }

  async repositoryAssistedCommitIndexTree(
    repositoryPath: string,
    base: string | null,
    options: {
      readonly entries?: ReadonlyArray<{
        readonly path: string
        readonly entry: { readonly mode: string; readonly sha: string } | null
      }>
      readonly indexEntries?: Buffer
      readonly includeIndex?: boolean
      readonly useEnvironmentIndex?: boolean
      readonly environment?: Record<string, string | undefined>
    } = {}
  ): Promise<{ readonly tree: string; readonly index: Buffer | null }> {
    const entries = options.entries ?? []
    if (
      (base !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) ||
      entries.length > 100000 ||
      (options.indexEntries !== undefined && entries.length > 0) ||
      (options.indexEntries !== undefined &&
        options.indexEntries.length > 384 * 1024 * 1024) ||
      (options.useEnvironmentIndex === true &&
        (options.includeIndex === true ||
          typeof options.environment?.GIT_INDEX_FILE !== 'string' ||
          options.environment.GIT_INDEX_FILE.length === 0)) ||
      entries.some(
        entry =>
          entry.path.length === 0 ||
          entry.path.length > 65536 ||
          entry.path.includes('\0') ||
          (entry.entry === null
            ? false
            : !['100644', '100755', '120000'].includes(entry.entry.mode) ||
              !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.entry.sha))
      )
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted index tree request'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_index_tree',
      {
        base,
        entries: entries.map(entry => ({
          path: entry.path,
          mode: entry.entry?.mode ?? null,
          sha: entry.entry?.sha ?? null,
        })),
        index_entries_base64: options.indexEntries?.toString('base64') ?? null,
        include_index: options.includeIndex === true,
        use_environment_index: options.useEnvironmentIndex === true,
        environment: serializeGitEnvironment(options.environment),
      }
    )
    if (
      isRecord(value) &&
      typeof value.tree === 'string' &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.tree) &&
      (value.index_base64 === null ||
        (typeof value.index_base64 === 'string' &&
          value.index_base64.length <= 512 * 1024 * 1024))
    ) {
      return {
        tree: value.tree,
        index:
          value.index_base64 === null
            ? null
            : Buffer.from(value.index_base64 as string, 'base64'),
      }
    }
    throw invalidResponse('Invalid assisted index tree response')
  }

  async repositoryAssistedCommitDiffDriver(
    repositoryPath: string,
    path: string,
    environment?: Record<string, string | undefined>
  ): Promise<
    | { readonly kind: 'safe' }
    | { readonly kind: 'ambiguous-sentinel' }
    | { readonly kind: 'textconv' }
    | { readonly kind: 'fallback-textconv' }
  > {
    if (path.length === 0 || path.length > 65536 || path.includes('\0')) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted diff driver request'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_diff_driver',
      { path, environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      (value.kind === 'safe' ||
        value.kind === 'ambiguous-sentinel' ||
        value.kind === 'textconv' ||
        value.kind === 'fallback-textconv')
    ) {
      return { kind: value.kind }
    }
    throw invalidResponse('Invalid assisted diff driver response')
  }

  async repositoryAssistedCommitBlob(
    repositoryPath: string,
    sha: string,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      throw backendFailure('invalid_request', 'Invalid assisted blob request')
    }
    return this.comparisonSession.serializedComparison(async () => {
      const value = await this.repositoryReadFn(
        repositoryPath,
        'assisted_commit_blob',
        { sha, environment: serializeGitEnvironment(environment) }
      )
      const decoded = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false
      )
      if (decoded instanceof Uint8Array) {
        return Buffer.from(decoded)
      }
      throw invalidResponse('Invalid assisted blob response')
    })
  }

  async repositoryAssistedCommitHashBlob(
    repositoryPath: string,
    bytes: Buffer,
    path: string | undefined,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    if (
      path !== undefined &&
      (path.length === 0 || path.length > 65536 || path.includes('\0'))
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted hash blob request'
      )
    }
    return this.comparisonSession.withUploadedSessionBytes(
      repositoryPath,
      bytes,
      'assisted blob',
      async input => {
        const value = await this.repositoryReadFn(
          repositoryPath,
          'assisted_commit_hash_blob',
          {
            ...input,
            path: path ?? null,
            environment: serializeGitEnvironment(environment),
          }
        )
        if (
          isRecord(value) &&
          typeof value.sha === 'string' &&
          /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.sha)
        ) {
          return value.sha
        }
        throw invalidResponse('Invalid assisted hash blob response')
      }
    )
  }

  async repositoryAssistedCommitVerifyCreatedCommit(
    repositoryPath: string,
    sha: string,
    parent: string | null,
    tree: string,
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly replacementOrGraft: boolean
    readonly object: Buffer
    readonly hookIndexTree: string
  }> {
    if (
      !isLowercaseGitObjectId(sha) ||
      (parent !== null && !isLowercaseGitObjectId(parent)) ||
      !isLowercaseGitObjectId(tree)
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted commit verification request'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_verify_created_commit',
      { sha, parent, tree, environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      typeof value.replacement_or_graft === 'boolean' &&
      typeof value.object_base64 === 'string' &&
      value.object_base64.length <= 24 * 1024 * 1024 &&
      isLowercaseGitObjectId(value.hook_index_tree)
    ) {
      const object = Buffer.from(value.object_base64, 'base64')
      if (object.length <= 16 * 1024 * 1024) {
        return {
          replacementOrGraft: value.replacement_or_graft,
          object,
          hookIndexTree: value.hook_index_tree,
        }
      }
    }
    throw invalidResponse('Invalid assisted commit verification response')
  }

  async repositoryAssistedCommitValidateMessages(
    repositoryPath: string,
    initialSha: string | null,
    trees: ReadonlyArray<string>,
    messages: ReadonlyArray<string>,
    signOff: boolean,
    environment?: Record<string, string | undefined>,
    signal?: AbortSignal
  ): Promise<ReadonlyArray<Buffer>> {
    const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
    if (
      (initialSha !== null && !objectId.test(initialSha)) ||
      trees.length === 0 ||
      trees.length > 512 ||
      trees.length !== messages.length ||
      trees.some(tree => !objectId.test(tree)) ||
      messages.some(
        message => message.length > 1024 * 1024 || message.includes('\0')
      ) ||
      messages.reduce((sum, message) => sum + message.length, 0) >
        16 * 1024 * 1024
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted message validation request'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_validate_messages',
      {
        initial_sha: initialSha,
        trees: [...trees],
        messages: [...messages],
        sign_off: signOff,
        environment: serializeGitEnvironment(environment),
      },
      { signal }
    )
    if (
      isRecord(value) &&
      Array.isArray(value.objects_base64) &&
      value.objects_base64.length === trees.length &&
      value.objects_base64.every(
        object => typeof object === 'string' && object.length <= 2 * 1024 * 1024
      )
    ) {
      return value.objects_base64.map(object => Buffer.from(object, 'base64'))
    }
    throw invalidResponse('Invalid assisted message validation response')
  }

  async repositoryAssistedCommitPrivateTip(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<string | null> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_private_tip',
      { environment: serializeGitEnvironment(environment) }
    )
    if (
      isRecord(value) &&
      (value.sha === null ||
        (typeof value.sha === 'string' &&
          /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.sha)))
    ) {
      return value.sha
    }
    throw invalidResponse('Invalid assisted private tip response')
  }

  async repositoryAssistedCommitFrozenDiff(
    repositoryPath: string,
    base: string,
    tree: string,
    paths: ReadonlyArray<string>,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
    if (
      !objectId.test(base) ||
      !objectId.test(tree) ||
      paths.length === 0 ||
      paths.length > 1024 ||
      paths.some(
        path => path.length === 0 || path.length > 65536 || path.includes('\0')
      )
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted frozen diff request'
      )
    }
    return this.comparisonSession.serializedComparison(async () => {
      const value = await this.repositoryReadFn(
        repositoryPath,
        'assisted_commit_frozen_diff',
        {
          base,
          tree,
          paths: [...paths],
          environment: serializeGitEnvironment(environment),
        }
      )
      const decoded = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false,
        64 * 1024 * 1024
      )
      if (decoded instanceof Uint8Array) {
        return Buffer.from(decoded)
      }
      throw invalidResponse('Invalid assisted frozen diff response')
    })
  }

  async repositoryAssistedCommitCertifyDiff(
    repositoryPath: string,
    base: string | null,
    path: string,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
    if (
      (base !== null && !objectId.test(base)) ||
      path.length === 0 ||
      path.length > 65536 ||
      path.includes('\0')
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted certification diff request'
      )
    }
    return this.comparisonSession.serializedComparison(async () => {
      const value = await this.repositoryReadFn(
        repositoryPath,
        'assisted_commit_certify_diff',
        {
          base,
          path,
          environment: serializeGitEnvironment(environment),
        }
      )
      const decoded = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false,
        64 * 1024 * 1024
      )
      if (decoded instanceof Uint8Array) {
        return Buffer.from(decoded)
      }
      throw invalidResponse('Invalid assisted certification diff response')
    })
  }

  async repositoryAssistedCommitNativeFullConversion(
    repositoryPath: string,
    baseTree: string,
    revision: string,
    path: string,
    bytes: Buffer,
    mode: string,
    filterOutput: string,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
    if (
      !objectId.test(baseTree) ||
      !objectId.test(revision) ||
      path.length === 0 ||
      path.length > 65536 ||
      path.includes('\0') ||
      !['100644', '100755'].includes(mode) ||
      filterOutput.length > 2 * 1024 * 1024
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted native conversion request'
      )
    }
    return this.comparisonSession.withUploadedSessionBytes(
      repositoryPath,
      bytes,
      'native conversion',
      async input => {
        const value = await this.repositoryReadFn(
          repositoryPath,
          'assisted_commit_native_full_conversion',
          {
            base: baseTree,
            revision,
            path,
            ...input,
            mode,
            filter_output: filterOutput,
            environment: serializeGitEnvironment(environment),
          }
        )
        if (
          isRecord(value) &&
          typeof value.sha === 'string' &&
          objectId.test(value.sha)
        ) {
          return value.sha
        }
        throw invalidResponse('Invalid assisted native conversion response')
      }
    )
  }

  async repositoryAssistedCommitCreate(
    repositoryPath: string,
    message: string,
    options: {
      readonly skipHooks: boolean
      readonly signOff: boolean
      readonly allowEmpty: boolean
      readonly environment?: Record<string, string | undefined>
      readonly signal?: AbortSignal
      readonly onHookProgress?: (event: {
        readonly hookName: string
        readonly status: 'started' | 'finished' | 'failed'
      }) => void
      readonly onHookFailure?: (
        hookName: string,
        output: Uint8Array
      ) => Promise<'abort' | 'ignore'>
      readonly onOutput?: (output: {
        readonly stream: 'stdout' | 'stderr'
        readonly bytes: Uint8Array
      }) => void
    }
  ): Promise<{
    readonly code: number
    readonly stdout: Buffer
    readonly stderr: Buffer
  }> {
    if (message.length === 0 || message.length > 1024 * 1024) {
      throw backendFailure('invalid_request', 'Invalid assisted commit message')
    }
    const decisions = new Set<string>()
    let active = true
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_create',
      {
        message_base64: Buffer.from(message, 'utf8').toString('base64'),
        skip_hooks: options.skipHooks,
        sign_off: options.signOff,
        allow_empty: options.allowEmpty,
        environment: serializeGitEnvironment(options.environment),
        ...(options.onHookFailure === undefined
          ? {}
          : { interactive_hook_decision: true }),
      },
      {
        signal: options.signal,
        deadlineMs: 3_600_000,
        onCommitEvent: event => {
          if (!isRecord(event)) return
          if (event.event === 'hook_decision') {
            const decisionId = event.decision_id
            const requestId = event.request_id
            if (
              typeof decisionId !== 'string' ||
              !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
                decisionId
              ) ||
              decisions.has(decisionId)
            )
              return
            const respond = (ignore: boolean) => {
              if (!active) return
              this.respondHookDecisionFn(requestId, decisionId, ignore)
            }
            if (decisions.size >= 256) {
              respond(false)
              return
            }
            decisions.add(decisionId)
            const hookName = event.hook_name
            const output = event.output
            if (
              typeof hookName !== 'string' ||
              !['pre-commit', 'prepare-commit-msg', 'commit-msg'].includes(
                hookName
              ) ||
              typeof output !== 'string' ||
              output.length > 32768 ||
              !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
                output
              ) ||
              options.onHookFailure === undefined
            ) {
              respond(false)
              return
            }
            const bytes = Uint8Array.from(atob(output), char =>
              char.charCodeAt(0)
            )
            void Promise.resolve()
              .then(() =>
                active ? options.onHookFailure?.(hookName, bytes) : 'abort'
              )
              .then(
                choice => respond(choice === 'ignore'),
                () => respond(false)
              )
              .catch(() => {
                /* A closed transport cannot receive a decision. */
              })
            return
          }
          if (
            event.event === 'commit_hook_progress' &&
            typeof event.checkpoint_id === 'string' &&
            /^[a-f0-9-]{36}$/.test(event.checkpoint_id) &&
            typeof event.hook_name === 'string' &&
            [
              'pre-commit',
              'prepare-commit-msg',
              'commit-msg',
              'post-commit',
              'post-rewrite',
              'pre-auto-gc',
            ].includes(event.hook_name) &&
            (event.status === 'started' ||
              event.status === 'finished' ||
              event.status === 'failed')
          ) {
            options.onHookProgress?.({
              hookName: event.hook_name,
              status: event.status,
            })
            return
          }
          if (
            event.event === 'commit_output' &&
            (event.stream === 'stdout' || event.stream === 'stderr') &&
            typeof event.data === 'string' &&
            event.data.length <= 10924
          ) {
            const decoded = atob(event.data)
            options.onOutput?.({
              stream: event.stream,
              bytes: Uint8Array.from(decoded, character =>
                character.charCodeAt(0)
              ),
            })
          }
        },
      }
    ).finally(() => {
      active = false
    })
    if (
      isRecord(value) &&
      typeof value.code === 'number' &&
      Number.isInteger(value.code) &&
      typeof value.stdout_base64 === 'string' &&
      typeof value.stderr_base64 === 'string'
    ) {
      return {
        code: value.code,
        stdout: Buffer.from(value.stdout_base64, 'base64'),
        stderr: Buffer.from(value.stderr_base64, 'base64'),
      }
    }
    throw invalidResponse('Invalid assisted commit creation response')
  }

  async repositoryAssistedCommitGitPath(
    repositoryPath: string,
    gitPath: string
  ): Promise<string> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_git_path',
      { git_path: gitPath }
    )
    if (
      isRecord(value) &&
      typeof value.path === 'string' &&
      value.path.length > 0 &&
      value.path.length <= 65536
    ) {
      return value.path
    }
    throw invalidResponse('Invalid assisted-commit Git path response')
  }

  async repositoryAssistedCommitPushPaths(
    repositoryPath: string,
    branchRef: string,
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly gitDirectory: string
    readonly config: string
    readonly commonDirectory: string
    readonly branch: string
    readonly packedRefs: string
    readonly shallow: string
    readonly grafts: string
    readonly replace: string
  }> {
    if (
      branchRef.length === 0 ||
      branchRef.length > 4096 ||
      branchRef.includes('\0')
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid assisted-commit branch ref'
      )
    }
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_push_paths',
      {
        branch_ref: branchRef,
        environment: serializeGitEnvironment(environment),
      }
    )
    const validPath = (input: unknown): input is string =>
      typeof input === 'string' && input.length > 0 && input.length <= 65536
    if (
      isRecord(value) &&
      validPath(value.git_directory) &&
      validPath(value.config) &&
      validPath(value.common_directory) &&
      validPath(value.branch) &&
      validPath(value.packed_refs) &&
      validPath(value.shallow) &&
      validPath(value.grafts) &&
      validPath(value.replace)
    ) {
      return {
        gitDirectory: value.git_directory,
        config: value.config,
        commonDirectory: value.common_directory,
        branch: value.branch,
        packedRefs: value.packed_refs,
        shallow: value.shallow,
        grafts: value.grafts,
        replace: value.replace,
      }
    }
    throw invalidResponse('Invalid assisted-commit push paths response')
  }

  async repositoryAssistedCommitSafety(
    repositoryPath: string
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_safety',
      {}
    )
    if (
      isRecord(value) &&
      ((value.kind === 'ok' && Object.keys(value).length === 1) ||
        (value.kind === 'invalid' &&
          typeof value.message === 'string' &&
          value.message.length <= 4096))
    ) {
      return value as { kind: 'ok' } | { kind: 'invalid'; message: string }
    }
    throw invalidResponse('Invalid assisted-commit safety response')
  }

  async repositoryAssistedCommitHead(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<AssistedCommitHeadResult> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'assisted_commit_head',
      { environment: serializeGitEnvironment(environment) }
    )
    if (!isRecord(value) || typeof value.kind !== 'string') {
      throw invalidResponse('Invalid assisted-commit HEAD response')
    }
    if (
      value.kind === 'invalid' &&
      typeof value.message === 'string' &&
      value.message.length <= 4096
    ) {
      return { kind: 'invalid', message: value.message }
    }
    if (
      value.kind === 'ok' &&
      typeof value.git_dir === 'string' &&
      value.git_dir.length > 0 &&
      value.git_dir.length <= 65536 &&
      typeof value.worktree_root === 'string' &&
      value.worktree_root.length > 0 &&
      value.worktree_root.length <= 65536 &&
      typeof value.ref_format === 'string' &&
      value.ref_format.length > 0 &&
      value.ref_format.length <= 128 &&
      (value.ref === null || typeof value.ref === 'string') &&
      (value.sha === null || typeof value.sha === 'string') &&
      typeof value.canonical_git_dir === 'string' &&
      typeof value.canonical_worktree_root === 'string' &&
      typeof value.head_bytes_base64 === 'string' &&
      value.head_bytes_base64.length <= 1024 * 1024
    ) {
      return {
        kind: 'ok',
        gitDir: value.git_dir,
        worktreeRoot: value.worktree_root,
        canonicalGitDir: value.canonical_git_dir,
        canonicalWorktreeRoot: value.canonical_worktree_root,
        headBytesBase64: value.head_bytes_base64,
        refFormat: value.ref_format,
        ref: value.ref,
        sha: value.sha,
      }
    }
    throw invalidResponse('Invalid assisted-commit HEAD response')
  }

  private async assistedCommitFile(
    repositoryPath: string,
    operation: Record<string, unknown>
  ): Promise<unknown> {
    try {
      return this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'assisted_commit_file',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryReadFn(
            repositoryPath,
            operation.method as string,
            operation
          )
    } catch (error) {
      const result = toBackendError(error)
      const fencePrefix = 'ASSISTED_COMMIT_FENCE_MISMATCH: '
      if (result.message.startsWith(fencePrefix)) {
        let path: unknown
        try {
          path = JSON.parse(result.message.slice(fencePrefix.length))
        } catch {
          // An invalid host payload remains an ordinary backend error.
        }
        if (typeof path === 'string') {
          throw new BackendError({
            code: 'assisted_commit_file_version_mismatch',
            message: `Repository metadata changed before push entry: ${path}`,
            retryable: false,
            details: { path },
          })
        }
      }
      // The host prefixes lock failures with the Node-style errno the lock
      // callers branch on (`EEXIST`, `ENOENT`, `EBADF`); surface it as `code`.
      const errno = /^([A-Z][A-Z0-9]{1,15}): /.exec(result.message)?.[1]
      throw new BackendError({
        code: errno ?? result.code,
        message: result.message,
        retryable: result.retryable,
        details: result.details,
      })
    }
  }

  async repositoryAssistedCommitFenceCapture(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    mode: 'versions' | 'mutable_file' | 'mutable_tree' | 'object_tree',
    budget = 4096
  ): Promise<string> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_capture',
      paths,
      mode,
      budget,
    })
    if (
      !isRecord(value) ||
      typeof value.fence_id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(value.fence_id)
    ) {
      throw invalidResponse('Invalid assisted-commit fence capture response')
    }
    return value.fence_id
  }

  async repositoryAssistedCommitFenceVerify(
    repositoryPath: string,
    fenceId: string
  ): Promise<string | null> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_verify',
      fence_id: fenceId,
    })
    if (
      !isRecord(value) ||
      (value.mismatched_path !== null &&
        typeof value.mismatched_path !== 'string')
    ) {
      throw invalidResponse('Invalid assisted-commit fence verify response')
    }
    return value.mismatched_path
  }

  async repositoryAssistedCommitFenceVerifyMany(
    repositoryPath: string,
    fenceIds: ReadonlyArray<string>
  ): Promise<string | null> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_verify_many',
      fence_ids: fenceIds,
    })
    if (
      !isRecord(value) ||
      (value.mismatched_path !== null &&
        typeof value.mismatched_path !== 'string')
    ) {
      throw invalidResponse(
        'Invalid assisted-commit fence verify-many response'
      )
    }
    return value.mismatched_path
  }

  async repositoryAssistedCommitFenceRelease(
    repositoryPath: string,
    fenceId: string
  ): Promise<void> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_fence_release',
      fence_id: fenceId,
    })
    if (!isRecord(value) || Object.keys(value).length !== 0) {
      throw invalidResponse('Invalid assisted-commit fence release response')
    }
  }

  async repositoryAssistedCommitLockAcquire(
    repositoryPath: string,
    path: string,
    mode?: number,
    createParent = false
  ): Promise<{
    readonly lockId: number
    readonly dev: number
    readonly ino: number
    readonly mode: number
  }> {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_acquire',
      path,
      mode,
      create_parent: createParent,
    })
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.lock_id) ||
      (value.lock_id as number) < 1 ||
      !Number.isSafeInteger(value.dev) ||
      !Number.isSafeInteger(Number(value.ino)) ||
      !Number.isSafeInteger(value.mode)
    ) {
      throw invalidResponse('Invalid assisted-commit lock acquire response')
    }
    return {
      lockId: value.lock_id as number,
      dev: value.dev as number,
      ino: Number(value.ino),
      mode: value.mode as number,
    }
  }

  async repositoryAssistedCommitLockRelease(
    repositoryPath: string,
    lockId: number,
    closeOnly = false
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_release',
      lock_id: lockId,
      close_only: closeOnly,
    })
  }

  async repositoryAssistedCommitLockConsume(
    repositoryPath: string,
    lockId: number
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_consume',
      lock_id: lockId,
    })
  }

  async repositoryAssistedCommitLockWrite(
    repositoryPath: string,
    lockId: number,
    write: {
      readonly data?: Uint8Array
      readonly chmod?: number
      readonly atimeMs?: number
      readonly mtimeMs?: number
      readonly sync?: boolean
    }
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_lock_write',
      lock_id: lockId,
      data_base64:
        write.data === undefined
          ? undefined
          : Buffer.from(
              write.data.buffer,
              write.data.byteOffset,
              write.data.byteLength
            ).toString('base64'),
      chmod: write.chmod,
      atime_ms: write.atimeMs,
      mtime_ms: write.mtimeMs,
      sync: write.sync === true,
    })
  }

  async repositoryAssistedCommitInstallFile(
    repositoryPath: string,
    lockId: number,
    targetPath: string,
    expectedPreState: 'unchanged' | 'may_exist' | 'missing'
  ): Promise<void> {
    await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_install_file',
      lock_id: lockId,
      target_path: targetPath,
      expected_pre_state: expectedPreState,
    })
  }

  async repositoryAssistedCommitInitializePrivate(
    repositoryPath: string,
    input: {
      readonly directory: string
      readonly workTree: string
      readonly headBase64: string
      readonly indexPath: string
      readonly passthrough?: Record<string, string | undefined>
      readonly externalAttributesBase64?: string
    }
  ): Promise<
    | {
        readonly kind: 'ok'
        readonly environment: Record<string, string | undefined>
      }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    const value = await this.assistedCommitFile(repositoryPath, {
      method: 'assisted_commit_initialize_private',
      directory: input.directory,
      work_tree: input.workTree,
      head_base64: input.headBase64,
      index_path: input.indexPath,
      passthrough: serializeGitEnvironment(input.passthrough),
      ...(input.externalAttributesBase64 === undefined
        ? {}
        : {
            external_attributes_base64: input.externalAttributesBase64,
          }),
    })
    if (!isRecord(value) || typeof value.kind !== 'string') {
      throw invalidResponse(
        'Invalid assisted-commit private directory response'
      )
    }
    if (
      value.kind === 'invalid' &&
      typeof value.message === 'string' &&
      value.message.length <= 4096
    ) {
      return { kind: 'invalid', message: value.message }
    }
    if (value.kind !== 'ok' || !isRecord(value.environment)) {
      throw invalidResponse(
        'Invalid assisted-commit private directory response'
      )
    }
    const entries = Object.entries(value.environment)
    if (entries.length > 64) {
      throw invalidResponse(
        'Invalid assisted-commit private directory response'
      )
    }
    const environment: Record<string, string | undefined> = {}
    for (const [key, entry] of entries) {
      if (
        key.length === 0 ||
        key.length > 256 ||
        (entry !== null && (typeof entry !== 'string' || entry.length > 65536))
      ) {
        throw invalidResponse(
          'Invalid assisted-commit private directory response'
        )
      }
      environment[key] = entry === null ? undefined : entry
    }
    return { kind: 'ok', environment }
  }

  async repositoryHasMergeCommits(
    repositoryPath: string,
    range: string
  ): Promise<boolean> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'has_merge_commits',
      { range }
    )
    if (typeof value !== 'boolean') {
      throw invalidResponse('Invalid merge commit response')
    }
    return value
  }

  async repositoryRendererCommit(
    repositoryPath: string,
    revision: string
  ): Promise<string | null> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_commit',
      this.transportKind() === 'wry' ? { commitish: revision } : { revision }
    )
    if (
      value !== null &&
      (typeof value !== 'string' ||
        value.length > 3_000_000 ||
        value.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    ) {
      throw invalidResponse('Invalid commit metadata response')
    }
    return value as string | null
  }

  async repositoryRendererCommitChanges(
    repositoryPath: string,
    revision: string
  ): Promise<string> {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_commit_changes',
      this.transportKind() === 'wry' ? { commitish: revision } : { revision }
    )
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
      throw invalidResponse('Invalid changed files response')
    return value
  }

  async repositoryRendererCommitDiff(
    repositoryPath: string,
    revision: string,
    path: string,
    oldPath: string | undefined,
    hideWhitespace: boolean
  ): Promise<Uint8Array | { kind: 'unrenderable'; prefix: Uint8Array }> {
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      const params = {
        revision,
        path,
        old_path: oldPath ?? null,
        hide_whitespace: hideWhitespace,
      }
      let value: unknown
      try {
        value = await this.rendererRequestFn(
          repositoryPath,
          'renderer_commit_diff',
          { ...params, snapshot: true }
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (
          !/invalid typed repository request|invalid Git identity request|unknown field [`'“]?snapshot/i.test(
            message
          )
        )
          throw error
        value = await this.rendererRequestFn(
          repositoryPath,
          'renderer_commit_diff',
          params
        )
      }
      // Older hosts return a bare base64 string.
      if (typeof value === 'string') value = { kind: 'diff', data: value }
      const result = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false
      )
      if (result === null) throw invalidResponse('Invalid commit diff response')
      return result
    } finally {
      releaseTurn()
    }
  }

  async repositorySelectedCommitPreview(
    repositoryPath: string,
    selection: SelectedCommitSelection
  ): Promise<ISelectedCommitReview> {
    const operation = {
      method: 'selected_commit_preview',
      paths: selection.paths ?? [],
      remove_paths: selection.remove_paths ?? [],
      partial_selections: selection.partial_selections ?? [],
      allow_empty: selection.allow_empty ?? false,
      amend_head: selection.amend_head ?? null,
      expected_head: selection.expected_head ?? null,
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
        'Selected commit review exceeds the request limit'
      )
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
    if (
      !isRecord(value) ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      typeof value.tree !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.tree) ||
      !(
        value.head === null ||
        (typeof value.head === 'string' &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.head))
      ) ||
      !(
        value.branch === null ||
        (typeof value.branch === 'string' &&
          value.branch.length <= 4096 &&
          !value.branch.includes('\0'))
      )
    )
      throw invalidResponse('Invalid selected commit review response')
    const review = value.review
    const invalid = () => invalidResponse('Invalid selected index review')
    if (
      !isRecord(review) ||
      typeof review.threshold_bytes !== 'number' ||
      !Number.isSafeInteger(review.threshold_bytes) ||
      review.threshold_bytes <= 0 ||
      !Array.isArray(review.files) ||
      review.files.length > 32768 ||
      !review.files.every(isBackendGitPath) ||
      review.staged_count !== review.files.length ||
      !Array.isArray(review.large_files) ||
      review.large_files.length > 1000
    )
      throw invalid()
    const threshold = review.threshold_bytes
    const pathKey = (path: BackendGitPath): string => {
      const bytes =
        typeof path === 'string'
          ? [...new TextEncoder().encode(path)]
          : path.bytes
      if (bytes.length === 0 || bytes.includes(0)) throw invalid()
      return bytes.join(',')
    }
    const paths = new Set(review.files.map(pathKey))
    if (paths.size !== review.files.length) throw invalid()
    const largePaths = new Set<string>()
    for (const file of review.large_files) {
      if (
        !isRecord(file) ||
        !isBackendGitPath(file.path) ||
        typeof file.display_path !== 'string' ||
        typeof file.oid !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(file.oid) ||
        typeof file.size !== 'number' ||
        !Number.isSafeInteger(file.size) ||
        file.size <= threshold ||
        typeof file.tracked_by_lfs !== 'boolean'
      )
        throw invalid()
      const key = pathKey(file.path)
      if (!paths.has(key) || largePaths.has(key)) throw invalid()
      largePaths.add(key)
    }
    return value as unknown as ISelectedCommitReview
  }

  private async commitCheckpointRequest(
    repositoryPath: string,
    operation: Record<string, unknown>,
    options: Pick<
      BackendRequestOptions,
      'signal' | 'deadlineMs' | 'onCommitEvent'
    > = {}
  ): Promise<unknown> {
    return this.transportKind() === 'wry'
      ? this.requestFn(
          'git_info',
          {
            operation: {
              type: 'commit_checkpoint',
              repository_path: repositoryPath,
              operation,
            },
          },
          options
        )
      : this.repositoryReadFn(
          repositoryPath,
          operation.method as string,
          operation,
          options
        )
  }

  async prepareSelectedCommit(
    repositoryPath: string,
    selection: SelectedCommitSelection,
    basis: string,
    options: Pick<BackendRequestOptions, 'signal' | 'deadlineMs'> = {}
  ): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(basis))
      throw backendFailure('invalid_request', 'Invalid commit review basis')
    const operation = {
      method: 'prepare_selected_commit',
      paths: selection.paths ?? [],
      remove_paths: selection.remove_paths ?? [],
      partial_selections: selection.partial_selections ?? [],
      allow_empty: selection.allow_empty ?? false,
      amend_head: selection.amend_head ?? null,
      expected_head: selection.expected_head ?? null,
      basis,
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
        'Selected commit preparation exceeds the transport limit'
      )
    let value: unknown
    try {
      value = await this.commitCheckpointRequest(
        repositoryPath,
        operation,
        options
      )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect commit checkpoints before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      value.state !== 'prepared' ||
      value.basis !== basis ||
      typeof value.id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        value.id
      )
    )
      throw invalidResponse(
        'Preparation outcome is uncertain; inspect commit checkpoints'
      )
    return value.id
  }

  async publishSelectedCommit(
    repositoryPath: string,
    id: string,
    message: string,
    options: {
      readonly noVerify?: boolean
      readonly signOff?: boolean
      readonly allowLargeFiles?: boolean
      readonly signal?: AbortSignal
      readonly deadlineMs?: number
      readonly onHookProgress?: (progress: ICommitHookProgress) => void
      readonly onOutput?: (output: {
        readonly stream: 'stdout' | 'stderr'
        readonly bytes: Uint8Array
      }) => void
    } = {}
  ): Promise<IPublishedSelectedCommit> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        id
      ) ||
      message.trim().length === 0 ||
      message.includes('\0')
    )
      throw backendFailure(
        'invalid_request',
        'Invalid commit checkpoint or message'
      )
    if (
      this.transportKind() === 'wry' &&
      (window as any).__desktop?.supportsCommitRequestProgress !== true
    )
      throw new BackendError({
        code: 'unsupported',
        message:
          'Request-owned commit progress requires a matching desktop backend',
        retryable: false,
      })
    const operation = {
      method: 'publish_selected_commit',
      checkpoint_id: id,
      message,
      no_verify: options.noVerify ?? false,
      sign_off: options.signOff ?? false,
      allow_large_files: options.allowLargeFiles ?? false,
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
        'Commit message exceeds the transport limit'
      )
    const onCommitEvent =
      this.transportKind() !== 'wry' &&
      options.onHookProgress === undefined &&
      options.onOutput === undefined
        ? undefined
        : (event: unknown) => {
            if (!isRecord(event) || event.checkpoint_id !== id) return
            if (
              event.event === 'commit_hook_progress' &&
              typeof event.hook_name === 'string' &&
              [
                'pre-commit',
                'prepare-commit-msg',
                'commit-msg',
                'post-commit',
                'post-rewrite',
                'pre-auto-gc',
              ].includes(event.hook_name) &&
              (event.status === 'started' ||
                event.status === 'finished' ||
                event.status === 'failed')
            ) {
              options.onHookProgress?.({
                hookName: event.hook_name,
                status: event.status,
              })
            } else if (
              event.event === 'commit_output' &&
              (event.stream === 'stdout' || event.stream === 'stderr') &&
              typeof event.data === 'string' &&
              event.data.length <= 10924 &&
              /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
                event.data
              )
            ) {
              const decoded = atob(event.data)
              options.onOutput?.({
                stream: event.stream,
                bytes: Uint8Array.from(decoded, character =>
                  character.charCodeAt(0)
                ),
              })
            }
          }
    let value: unknown
    try {
      value = await this.commitCheckpointRequest(repositoryPath, operation, {
        signal: options.signal,
        deadlineMs: options.deadlineMs,
        onCommitEvent,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect commit checkpoints before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      value.id !== id ||
      value.state !== 'complete' ||
      typeof value.oid !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.oid) ||
      typeof value.stdout !== 'string' ||
      value.stdout.length > 131_072 ||
      typeof value.stderr !== 'string' ||
      value.stderr.length > 131_072 ||
      typeof value.output_truncated !== 'boolean'
    )
      throw invalidResponse(
        'Commit outcome is uncertain; inspect commit checkpoints'
      )
    return {
      oid: value.oid,
      stdout: value.stdout,
      stderr: value.stderr,
      outputTruncated: value.output_truncated,
    }
  }

  async listCommitCheckpoints(
    repositoryPath: string
  ): Promise<ReadonlyArray<CommitCheckpoint>> {
    const value = await this.commitCheckpointRequest(repositoryPath, {
      method: 'list_commit_checkpoints',
    })
    if (
      !isRecord(value) ||
      !Array.isArray(value.checkpoints) ||
      value.checkpoints.length > 1000
    )
      throw invalidResponse('Invalid commit checkpoint history')
    const ids = new Set<string>()
    for (const item of value.checkpoints) {
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          item.id
        ) ||
        (item.state !== 'invalid' &&
          (!isCommitCheckpointState(item.state) ||
            !(
              item.head === null ||
              (typeof item.head === 'string' &&
                /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.head))
            ) ||
            !(
              item.branch === null ||
              (typeof item.branch === 'string' &&
                item.branch.length <= 4096 &&
                !item.branch.includes('\0'))
            )))
      )
        throw invalidResponse('Invalid commit checkpoint history')
      if (ids.has(item.id))
        throw invalidResponse('Duplicate commit checkpoint ID')
      ids.add(item.id)
    }
    return value.checkpoints as CommitCheckpoint[]
  }

  async forgetCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
    )
      throw backendFailure('invalid_request', 'Invalid commit checkpoint ID')
    let value: unknown
    try {
      value = await this.commitCheckpointRequest(repositoryPath, {
        method: 'forget_commit_checkpoint',
        checkpoint_id: id,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect commit checkpoints before retrying`,
        retryable: false,
      })
    }
    if (!isRecord(value) || value.id !== id || value.forgotten !== true)
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Checkpoint deletion outcome is uncertain; inspect commit checkpoints',
        retryable: false,
      })
  }

  async inspectCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<CommitCheckpointInspection> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
    )
      throw backendFailure('invalid_request', 'Invalid commit checkpoint ID')
    const value = await this.commitCheckpointRequest(repositoryPath, {
      method: 'inspect_commit_checkpoint',
      checkpoint_id: id,
    })
    if (
      !isRecord(value) ||
      value.id !== id ||
      !isCommitCheckpointState(value.state) ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      !(
        value.prepared_oid === null ||
        (typeof value.prepared_oid === 'string' &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.prepared_oid))
      ) ||
      value.recorded_files_verified !== true ||
      value.index_coverage_verified !== true ||
      ![
        value.objects_verified,
        value.lfs_verified,
        value.shared_indexes_verified,
      ].every(
        count =>
          typeof count === 'number' &&
          Number.isSafeInteger(count) &&
          count >= 0 &&
          count <= 65536
      ) ||
      ![
        value.head_matches,
        value.branch_matches,
        value.index_matches,
        value.operation_matches,
      ].every(flag => typeof flag === 'boolean')
    )
      throw invalidResponse('Invalid commit checkpoint inspection')
    return value as unknown as CommitCheckpointInspection
  }

  async recoverPublishedCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<string> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
    )
      throw backendFailure('invalid_request', 'Invalid commit checkpoint ID')
    let value: unknown
    try {
      value = await this.commitCheckpointRequest(repositoryPath, {
        method: 'recover_published_commit_checkpoint',
        checkpoint_id: id,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect commit checkpoints before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      value.id !== id ||
      value.state !== 'complete' ||
      typeof value.oid !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.oid)
    )
      throw invalidResponse(
        'Recovery outcome is uncertain; inspect commit checkpoints'
      )
    return value.oid
  }

  async closeUnchangedCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
    )
      throw backendFailure('invalid_request', 'Invalid commit checkpoint ID')
    let value: unknown
    try {
      value = await this.commitCheckpointRequest(repositoryPath, {
        method: 'close_unchanged_commit_checkpoint',
        checkpoint_id: id,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect commit checkpoints before retrying`,
        retryable: false,
      })
    }
    if (!isRecord(value) || value.id !== id || value.state !== 'closed')
      throw invalidResponse(
        'Checkpoint outcome is uncertain; inspect commit checkpoints'
      )
  }

  async revalidateCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<{ readonly basis: string; readonly matches: boolean }> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
    )
      throw backendFailure('invalid_request', 'Invalid commit checkpoint ID')
    const value = await this.commitCheckpointRequest(repositoryPath, {
      method: 'revalidate_commit_checkpoint',
      checkpoint_id: id,
    })
    if (
      !isRecord(value) ||
      value.id !== id ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      typeof value.matches !== 'boolean'
    )
      throw invalidResponse('Invalid commit checkpoint revalidation')
    return { basis: value.basis, matches: value.matches }
  }

  async revertReviewedCommit(
    repositoryPath: string,
    commit: string,
    expected: {
      readonly head: string
      readonly branch: string | null
      readonly merge: boolean
    }
  ): Promise<void> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !oid.test(commit) ||
      !oid.test(expected.head) ||
      (expected.branch !== null && !expected.branch.startsWith('refs/heads/'))
    )
      throw backendFailure(
        'invalid_request',
        'A reviewed commit and current branch are required'
      )
    const call = (
      method: 'renderer_revert_preview' | 'renderer_revert',
      extra: Record<string, unknown> = {}
    ) =>
      this.transportKind() === 'wry'
        ? this.requestFn('git_info', {
            operation: {
              type: 'revert_commit',
              repository_path: repositoryPath,
              operation: { method, commit, ...extra },
            },
          })
        : this.repositoryReadFn(repositoryPath, method, { commit, ...extra })
    const preview = await call('renderer_revert_preview')
    if (
      !isRecord(preview) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis) ||
      preview.commit !== commit ||
      preview.head !== expected.head ||
      preview.branch !== expected.branch ||
      preview.mainline !== (expected.merge ? 1 : null)
    )
      throw new BackendError({
        code: 'revert_changed',
        message:
          'The selected commit or current branch changed; refresh before reverting',
        retryable: false,
      })
    let value: unknown
    try {
      value = await call('renderer_revert', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD, conflicts and revert state before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      value.commit !== commit ||
      value.head_before !== expected.head ||
      typeof value.head_after !== 'string' ||
      !oid.test(value.head_after) ||
      typeof value.stderr !== 'string' ||
      typeof value.stdout !== 'string' ||
      !['complete', 'conflict', 'failed'].includes(String(value.outcome))
    )
      throw invalidResponse(
        'Revert outcome is uncertain; inspect HEAD and revert state'
      )
    if (
      value.outcome === 'complete' &&
      value.code === 0 &&
      value.head_after !== expected.head
    )
      return
    if (
      value.outcome === 'conflict' &&
      value.code !== 0 &&
      value.head_after === expected.head
    )
      throw new BackendError({
        code: 'revert_conflict',
        message:
          'Revert has conflicts; resolve them or abort the revert before continuing',
        retryable: false,
      })
    throw backendFailure(
      'revert_failed',
      `${value.stderr || 'Revert did not complete'}; inspect HEAD and revert state before retrying`
    )
  }
}
