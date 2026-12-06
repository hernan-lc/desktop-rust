/**
 * Assisted-commit endpoint implementations extracted from client-commit.ts;
 * behavior unchanged.
 */

import {
  hostPathResult,
  serializeGitEnvironment,
  AssistedCommitConfigEntry,
  AssistedCommitPathLayoutError,
  AssistedCommitRef,
  backendFailure,
  invalidResponse,
} from './client-support'
import type { IHostFileStat } from './client-support'
import { isRecord } from '../lib/is-record'
import type { RepositoryReadFn } from './client-branch'

export class CommitConfigHostBackend {
  public constructor(
    private readonly rendererRequestFn: (
      repositoryPath: string,
      method: string,
      params: Record<string, unknown>
    ) => Promise<unknown>,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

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
}
