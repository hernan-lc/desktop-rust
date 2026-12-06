/**
 * Assisted-commit endpoint implementations extracted from client-commit.ts;
 * behavior unchanged.
 */

import {
  serializeGitEnvironment,
  AssistedCommitHeadResult,
  backendFailure,
  invalidResponse,
  isLowercaseGitObjectId,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { ComparisonSession } from './client-comparison-session'
import type { RepositoryReadFn } from './client-branch'

export class CommitObjectBackend {
  public constructor(
    private readonly repositoryReadFn: RepositoryReadFn,
    private readonly respondHookDecisionFn: (
      requestId: unknown,
      decisionId: string,
      ignore: boolean
    ) => void,
    private readonly comparisonSession: ComparisonSession
  ) {}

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
}
