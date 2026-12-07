/**
 * Commit domain endpoints for the backend client: commit creation,
 * review, checkpoints and the assisted-commit pipeline — including
 * validation. Extracted from client.ts; behavior unchanged.
 */

import {
  CommitCheckpointInspection,
  SelectedCommitSelection,
  AssistedCommitConfigEntry,
  AssistedCommitHeadResult,
  AssistedCommitRef,
  CommitCheckpoint,
  BackendError,
  backendFailure,
  invalidResponse,
  isBackendGitPath,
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
import { CommitCheckpointBackend } from './client-commit-checkpoints'
import { CommitConfigHostBackend } from './client-commit-config-host'
import { CommitObjectBackend } from './client-commit-objects'
import { CommitPrivateFileBackend } from './client-commit-private-files'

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
    respondHookDecisionFn: (
      requestId: unknown,
      decisionId: string,
      ignore: boolean
    ) => void,
    private readonly comparisonSession: ComparisonSession
  ) {
    this.checkpoints = new CommitCheckpointBackend(
      transportKind,
      requestFn,
      repositoryReadFn,
      respondHookDecisionFn
    )
    this.commitConfigHost = new CommitConfigHostBackend(
      rendererRequestFn,
      repositoryReadFn
    )
    this.commitObjects = new CommitObjectBackend(
      repositoryReadFn,
      respondHookDecisionFn,
      comparisonSession
    )
    this.commitPrivateFiles = new CommitPrivateFileBackend(
      transportKind,
      requestFn,
      repositoryReadFn
    )
  }

  private readonly checkpoints: CommitCheckpointBackend
  private readonly commitConfigHost: CommitConfigHostBackend
  private readonly commitObjects: CommitObjectBackend
  private readonly commitPrivateFiles: CommitPrivateFileBackend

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
    return this.commitConfigHost.repositoryAssistedCommitConfig(repositoryPath)
  }

  async repositoryAssistedCommitPushConfiguration(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<{ origin: string; key: string; value: string }>> {
    return this.commitConfigHost.repositoryAssistedCommitPushConfiguration(
      repositoryPath,
      environment
    )
  }

  async repositoryAssistedCommitConfigValues(
    repositoryPath: string,
    key: string,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<string>> {
    return this.commitConfigHost.repositoryAssistedCommitConfigValues(
      repositoryPath,
      key,
      environment
    )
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
    return this.commitConfigHost.repositoryAssistedCommitAttributeSource(
      repositoryPath,
      variable,
      environment
    )
  }

  async repositoryAssistedCommitConfigPath(
    repositoryPath: string,
    variable: 'GIT_CONFIG_SYSTEM' | 'GIT_CONFIG_GLOBAL',
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    return this.commitConfigHost.repositoryAssistedCommitConfigPath(
      repositoryPath,
      variable,
      environment
    )
  }

  async repositoryAssistedCommitRefFormat(
    repositoryPath: string,
    reference: string
  ): Promise<boolean> {
    return this.commitConfigHost.repositoryAssistedCommitRefFormat(
      repositoryPath,
      reference
    )
  }

  async repositoryAssistedCommitStagedConfigValues(
    repositoryPath: string,
    key: string,
    input: Buffer,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<string>> {
    return this.commitConfigHost.repositoryAssistedCommitStagedConfigValues(
      repositoryPath,
      key,
      input,
      environment
    )
  }

  async repositoryAssistedCommitRefs(
    repositoryPath: string
  ): Promise<ReadonlyArray<AssistedCommitRef>> {
    return this.commitConfigHost.repositoryAssistedCommitRefs(repositoryPath)
  }

  async repositoryAssistedCommitIndexEntries(
    repositoryPath: string
  ): Promise<Buffer> {
    return this.commitConfigHost.repositoryAssistedCommitIndexEntries(
      repositoryPath
    )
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
    return this.commitConfigHost.repositoryAssistedCommitIndexState(
      repositoryPath,
      path
    )
  }

  async repositoryAssistedCommitRealpath(
    repositoryPath: string,
    path: string
  ): Promise<string | null> {
    return this.commitConfigHost.repositoryAssistedCommitRealpath(
      repositoryPath,
      path
    )
  }

  async repositoryAssistedCommitStat(
    repositoryPath: string,
    path: string
  ): Promise<IHostFileStat | null> {
    return this.commitConfigHost.repositoryAssistedCommitStat(
      repositoryPath,
      path
    )
  }

  async repositoryAssistedCommitReadFile(
    repositoryPath: string,
    path: string,
    maxBytes: number
  ): Promise<Buffer | null> {
    return this.commitConfigHost.repositoryAssistedCommitReadFile(
      repositoryPath,
      path,
      maxBytes
    )
  }

  async repositoryAssistedCommitReadLink(
    repositoryPath: string,
    path: string
  ): Promise<Buffer | null> {
    return this.commitConfigHost.repositoryAssistedCommitReadLink(
      repositoryPath,
      path
    )
  }

  async repositoryAssistedCommitVerifiedRead(
    repositoryPath: string,
    path: string,
    maxBytes: number
  ): Promise<
    | { readonly physical: string; readonly bytes: Buffer }
    | { readonly physical: null; readonly bytes: null }
  > {
    return this.commitConfigHost.repositoryAssistedCommitVerifiedRead(
      repositoryPath,
      path,
      maxBytes
    )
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
    return this.commitConfigHost.repositoryAssistedCommitVerifiedReadMany(
      repositoryPath,
      paths,
      maxBytes
    )
  }

  async repositoryAssistedCommitWorkspaceCreate(
    repositoryPath: string
  ): Promise<{ readonly path: string; readonly stat: IHostFileStat }> {
    return this.commitConfigHost.repositoryAssistedCommitWorkspaceCreate(
      repositoryPath
    )
  }

  async repositoryAssistedCommitWorkspaceRemove(
    repositoryPath: string,
    path: string,
    dev: number,
    ino: number
  ): Promise<void> {
    return this.commitConfigHost.repositoryAssistedCommitWorkspaceRemove(
      repositoryPath,
      path,
      dev,
      ino
    )
  }

  async repositoryAssistedCommitRename(
    repositoryPath: string,
    from: string,
    to: string
  ): Promise<void> {
    return this.commitConfigHost.repositoryAssistedCommitRename(
      repositoryPath,
      from,
      to
    )
  }

  async repositoryAssistedCommitUnlink(
    repositoryPath: string,
    path: string
  ): Promise<void> {
    return this.commitConfigHost.repositoryAssistedCommitUnlink(
      repositoryPath,
      path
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
    return this.commitConfigHost.repositoryAssistedCommitSelectedFileState(
      repositoryPath,
      path
    )
  }

  async repositoryAssistedCommitReadDir(
    repositoryPath: string,
    path: string
  ): Promise<ReadonlyArray<string> | null> {
    return this.commitConfigHost.repositoryAssistedCommitReadDir(
      repositoryPath,
      path
    )
  }

  async repositoryAssistedCommitPushParentsVerify(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<
    { readonly kind: 'ok' } | { readonly kind: 'unsafe'; readonly path: string }
  > {
    return this.commitConfigHost.repositoryAssistedCommitPushParentsVerify(
      repositoryPath,
      paths
    )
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
    return this.commitConfigHost.repositoryAssistedCommitSelectedFilesVerify(
      repositoryPath,
      files
    )
  }

  async repositoryAssistedCommitPushDirectoryScan(
    repositoryPath: string,
    path: string
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'mismatch'; readonly path: string }
  > {
    return this.commitConfigHost.repositoryAssistedCommitPushDirectoryScan(
      repositoryPath,
      path
    )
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
    return this.commitObjects.repositoryAssistedCommitTreeEntry(
      repositoryPath,
      tree,
      path,
      environment
    )
  }

  async repositoryAssistedCommitTreeRevision(
    repositoryPath: string,
    revision: string,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    return this.commitObjects.repositoryAssistedCommitTreeRevision(
      repositoryPath,
      revision,
      environment
    )
  }

  async repositoryAssistedCommitCaptureConfig(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly filemode: boolean | null
    readonly symlinks: boolean | null
    readonly filterOutput: string
  }> {
    return this.commitObjects.repositoryAssistedCommitCaptureConfig(
      repositoryPath,
      environment
    )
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
    return this.commitObjects.repositoryAssistedCommitIndexTree(
      repositoryPath,
      base,
      options
    )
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
    return this.commitObjects.repositoryAssistedCommitDiffDriver(
      repositoryPath,
      path,
      environment
    )
  }

  async repositoryAssistedCommitBlob(
    repositoryPath: string,
    sha: string,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    return this.commitObjects.repositoryAssistedCommitBlob(
      repositoryPath,
      sha,
      environment
    )
  }

  async repositoryAssistedCommitHashBlob(
    repositoryPath: string,
    bytes: Buffer,
    path: string | undefined,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    return this.commitObjects.repositoryAssistedCommitHashBlob(
      repositoryPath,
      bytes,
      path,
      environment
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
    return this.commitObjects.repositoryAssistedCommitVerifyCreatedCommit(
      repositoryPath,
      sha,
      parent,
      tree,
      environment
    )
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
    return this.commitObjects.repositoryAssistedCommitValidateMessages(
      repositoryPath,
      initialSha,
      trees,
      messages,
      signOff,
      environment,
      signal
    )
  }

  async repositoryAssistedCommitPrivateTip(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<string | null> {
    return this.commitObjects.repositoryAssistedCommitPrivateTip(
      repositoryPath,
      environment
    )
  }

  async repositoryAssistedCommitFrozenDiff(
    repositoryPath: string,
    base: string,
    tree: string,
    paths: ReadonlyArray<string>,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    return this.commitObjects.repositoryAssistedCommitFrozenDiff(
      repositoryPath,
      base,
      tree,
      paths,
      environment
    )
  }

  async repositoryAssistedCommitCertifyDiff(
    repositoryPath: string,
    base: string | null,
    path: string,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    return this.commitObjects.repositoryAssistedCommitCertifyDiff(
      repositoryPath,
      base,
      path,
      environment
    )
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
    return this.commitObjects.repositoryAssistedCommitNativeFullConversion(
      repositoryPath,
      baseTree,
      revision,
      path,
      bytes,
      mode,
      filterOutput,
      environment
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
    return this.commitObjects.repositoryAssistedCommitCreate(
      repositoryPath,
      message,
      options
    )
  }

  async repositoryAssistedCommitGitPath(
    repositoryPath: string,
    gitPath: string
  ): Promise<string> {
    return this.commitObjects.repositoryAssistedCommitGitPath(
      repositoryPath,
      gitPath
    )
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
    return this.commitObjects.repositoryAssistedCommitPushPaths(
      repositoryPath,
      branchRef,
      environment
    )
  }

  async repositoryAssistedCommitSafety(
    repositoryPath: string
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    return this.commitObjects.repositoryAssistedCommitSafety(repositoryPath)
  }

  async repositoryAssistedCommitHead(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<AssistedCommitHeadResult> {
    return this.commitObjects.repositoryAssistedCommitHead(
      repositoryPath,
      environment
    )
  }

  async repositoryAssistedCommitFenceCapture(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    mode: 'versions' | 'mutable_file' | 'mutable_tree' | 'object_tree',
    budget = 4096
  ): Promise<string> {
    return this.commitPrivateFiles.repositoryAssistedCommitFenceCapture(
      repositoryPath,
      paths,
      mode,
      budget
    )
  }

  async repositoryAssistedCommitFenceVerify(
    repositoryPath: string,
    fenceId: string
  ): Promise<string | null> {
    return this.commitPrivateFiles.repositoryAssistedCommitFenceVerify(
      repositoryPath,
      fenceId
    )
  }

  async repositoryAssistedCommitFenceVerifyMany(
    repositoryPath: string,
    fenceIds: ReadonlyArray<string>
  ): Promise<string | null> {
    return this.commitPrivateFiles.repositoryAssistedCommitFenceVerifyMany(
      repositoryPath,
      fenceIds
    )
  }

  async repositoryAssistedCommitFenceRelease(
    repositoryPath: string,
    fenceId: string
  ): Promise<void> {
    return this.commitPrivateFiles.repositoryAssistedCommitFenceRelease(
      repositoryPath,
      fenceId
    )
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
    return this.commitPrivateFiles.repositoryAssistedCommitLockAcquire(
      repositoryPath,
      path,
      mode,
      createParent
    )
  }

  async repositoryAssistedCommitLockRelease(
    repositoryPath: string,
    lockId: number,
    closeOnly = false
  ): Promise<void> {
    return this.commitPrivateFiles.repositoryAssistedCommitLockRelease(
      repositoryPath,
      lockId,
      closeOnly
    )
  }

  async repositoryAssistedCommitLockConsume(
    repositoryPath: string,
    lockId: number
  ): Promise<void> {
    return this.commitPrivateFiles.repositoryAssistedCommitLockConsume(
      repositoryPath,
      lockId
    )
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
    return this.commitPrivateFiles.repositoryAssistedCommitLockWrite(
      repositoryPath,
      lockId,
      write
    )
  }

  async repositoryAssistedCommitInstallFile(
    repositoryPath: string,
    lockId: number,
    targetPath: string,
    expectedPreState: 'unchanged' | 'may_exist' | 'missing'
  ): Promise<void> {
    return this.commitPrivateFiles.repositoryAssistedCommitInstallFile(
      repositoryPath,
      lockId,
      targetPath,
      expectedPreState
    )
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
    return this.commitPrivateFiles.repositoryAssistedCommitInitializePrivate(
      repositoryPath,
      input
    )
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

  async prepareSelectedCommit(
    repositoryPath: string,
    selection: SelectedCommitSelection,
    basis: string,
    options: Pick<BackendRequestOptions, 'signal' | 'deadlineMs'> = {}
  ): Promise<string> {
    return this.checkpoints.prepareSelectedCommit(
      repositoryPath,
      selection,
      basis,
      options
    )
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
      readonly onHookFailure?: (
        hookName: string,
        output: Uint8Array
      ) => Promise<'abort' | 'ignore'>
      readonly onOutput?: (output: {
        readonly stream: 'stdout' | 'stderr'
        readonly bytes: Uint8Array
      }) => void
    } = {}
  ): Promise<IPublishedSelectedCommit> {
    return this.checkpoints.publishSelectedCommit(
      repositoryPath,
      id,
      message,
      options
    )
  }

  async listCommitCheckpoints(
    repositoryPath: string
  ): Promise<ReadonlyArray<CommitCheckpoint>> {
    return this.checkpoints.listCommitCheckpoints(repositoryPath)
  }

  async forgetCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<void> {
    return this.checkpoints.forgetCommitCheckpoint(repositoryPath, id)
  }

  async inspectCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<CommitCheckpointInspection> {
    return this.checkpoints.inspectCommitCheckpoint(repositoryPath, id)
  }

  async recoverPublishedCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<string> {
    return this.checkpoints.recoverPublishedCommitCheckpoint(repositoryPath, id)
  }

  async closeUnchangedCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<void> {
    return this.checkpoints.closeUnchangedCommitCheckpoint(repositoryPath, id)
  }

  async revalidateCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<{ readonly basis: string; readonly matches: boolean }> {
    return this.checkpoints.revalidateCommitCheckpoint(repositoryPath, id)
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
    return this.checkpoints.revertReviewedCommit(
      repositoryPath,
      commit,
      expected
    )
  }
}
