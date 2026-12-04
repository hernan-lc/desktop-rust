/**
 * Support layer for the backend client: wire types, validation guards,
 * error mapping, and the Wry/WebSocket transport implementations.
 * Extracted from client.ts — behavior unchanged, pure move.
 */

import { Capabilities, IBackendError, ReadyPayload } from './contracts'
import { randomUUID } from '../web/random-uuid'
import { isRecord } from '../lib/is-record'

export interface IHostFileStat {
  readonly dev: number
  readonly ino: number
  readonly mode: number
  readonly size: number
  readonly nlink: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymlink: boolean
}

/** A host path failed layout checks (non-directory ancestor or symlink loop). */
export class AssistedCommitPathLayoutError extends Error {
  public readonly code = 'ENOTDIR'
  public constructor(message: string) {
    super(message)
    this.name = 'AssistedCommitPathLayoutError'
  }
}

export interface BackendRequestOptions {
  readonly repositoryId?: string
  /** A repository the server resolves for this request alone (no selection). */
  readonly repositoryPath?: string
  readonly accountId?: string
  readonly deadlineMs?: number
  readonly signal?: AbortSignal
  readonly onProgress?: (chunk: FetchProgressChunk) => void
  /** Internal request-owned commit output and hook events. */
  readonly onCommitEvent?: (event: unknown) => void
}

export interface FetchProgressChunk {
  readonly stream: 'stdout' | 'stderr' | 'lfs'
  readonly data: string
}

/** Typed assisted-commit HEAD state read by the Rust host. */
export type AssistedCommitHeadResult =
  | {
      readonly kind: 'ok'
      readonly gitDir: string
      readonly worktreeRoot: string
      readonly canonicalGitDir: string
      readonly canonicalWorktreeRoot: string
      readonly headBytesBase64: string
      readonly refFormat: string
      readonly ref: string | null
      readonly sha: string | null
    }
  | { readonly kind: 'invalid'; readonly message: string }

/** A validated configuration entry captured for an assisted-commit private view. */
export type AssistedCommitConfigEntry = {
  readonly section: string
  readonly subsection: string | null
  readonly name: string
  readonly value: string | null
}

/** A validated reference captured for an assisted-commit private view. */
export type AssistedCommitRef = {
  readonly objectId: string
  readonly name: string
  readonly target: string | null
}

/** Proxy settings explicitly resolved for one remote operation. */
export type RemoteProxy = {
  readonly http?: string
  readonly https?: string
}

export function validateRemoteProxy(
  proxy: RemoteProxy | undefined,
  operation: 'fetch' | 'pull' | 'push' | 'clone'
): void {
  if (
    proxy !== undefined &&
    [proxy.http, proxy.https].some(
      value =>
        value !== undefined &&
        (value.length === 0 ||
          value.length > 4096 ||
          [...value].some(
            character =>
              character.charCodeAt(0) < 0x20 || character === '\u007f'
          ))
    )
  ) {
    throw new BackendError({
      code: 'invalid_request',
      message: `Invalid ${operation} proxy`,
      retryable: false,
    })
  }
}

/** Account binding explicitly selected for one native clone. */
export interface INativeCloneAccount {
  readonly host: string
  readonly login: string
  readonly id: number
}

/** Parameters of an explicitly selected nonrecursive clone. */
export interface INativeCloneRequest {
  readonly url: string
  readonly path: string
  readonly account: INativeCloneAccount
  readonly default_branch?: string
}

/** Recovery metadata safe for the clone recovery UI. */
export interface INativeCloneRecoveryRecord {
  readonly id: string
  readonly destination: BackendGitPath
  readonly stage: BackendGitPath
  readonly recoverable: boolean
}

/** A finished selected clone whose repository remains deliberately unselected. */
export interface INativeCloneCompletion {
  readonly kind: 'clone_completed_unselected'
  readonly record: { readonly path: BackendGitPath }
  readonly retained_staging: BackendGitPath
}

/** A finished clone recovery whose staging directory is retained for cleanup. */
export interface INativeCloneRecoveryResult {
  readonly path: BackendGitPath
  readonly retained_staging: BackendGitPath
}

/** Keep destination reservations until the host replies or settlement becomes uncertain. */
export const cloneCancellationGraceMs = 5_000

export function isFetchProgressChunk(
  value: unknown
): value is FetchProgressChunk {
  return (
    isRecord(value) &&
    (value.stream === 'stdout' ||
      value.stream === 'stderr' ||
      value.stream === 'lfs') &&
    typeof value.data === 'string' &&
    value.data.length <= 1_400_000 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value.data
    )
  )
}

export function deliverFetchProgress(
  callback: ((chunk: FetchProgressChunk) => void) | undefined,
  value: unknown
): void {
  if (!callback || !isFetchProgressChunk(value)) return
  try {
    callback({ stream: value.stream, data: value.data })
  } catch {
    /* User progress handlers cannot terminate a backend operation. */
  }
}

export type BackendGitPath = string | { readonly bytes: ReadonlyArray<number> }

/** Explicit executable and arguments selected in Desktop's integration settings. */
export interface ICustomEditorCommand {
  readonly program: string
  readonly args: ReadonlyArray<string>
  readonly macosApp: boolean
}

/** A remote branch deletion reviewed against all configured push destinations. */
export interface IRemoteBranchDeletionReview {
  readonly basis: string
  readonly remote: string
  readonly reference: string
  readonly endpoints: ReadonlyArray<{
    readonly index: number
    readonly destination: string
    readonly displaySafe: boolean
    readonly expected: string | null
    readonly availableLocally: boolean
  }>
  readonly local?: {
    readonly name: string
    readonly tip: string
    readonly checkout: string | null
  }
}

export interface IRemoteBranchDeletionResult {
  readonly receipt: string
  readonly warnings: ReadonlyArray<string>
}

export interface ISelectedCommitReview {
  readonly basis: string
  readonly tree: string
  readonly head: string | null
  readonly branch: string | null
  readonly review: {
    readonly threshold_bytes: number
    readonly staged_count: number
    readonly files: ReadonlyArray<BackendGitPath>
    readonly large_files: ReadonlyArray<{
      readonly path: BackendGitPath
      readonly display_path: string
      readonly oid: string
      readonly size: number
      readonly tracked_by_lfs: boolean
    }>
  }
}

export type SelectedCommitSelection = Pick<
  ICopilotCommitOptions,
  | 'paths'
  | 'remove_paths'
  | 'partial_selections'
  | 'amend_head'
  | 'expected_head'
> & { readonly allow_empty?: boolean }
export type CommitCheckpointState =
  | 'prepared'
  | 'publishing'
  | 'published'
  | 'complete'
  | 'closed'
export function isCommitCheckpointState(
  value: unknown
): value is CommitCheckpointState {
  return (
    value === 'prepared' ||
    value === 'publishing' ||
    value === 'published' ||
    value === 'complete' ||
    value === 'closed'
  )
}
export type CommitCheckpoint =
  | {
      readonly id: string
      readonly state: CommitCheckpointState
      readonly head: string | null
      readonly branch: string | null
    }
  | { readonly id: string; readonly state: 'invalid' }
export interface IPublishedSelectedCommit {
  readonly oid: string
  readonly stdout: string
  readonly stderr: string
  readonly outputTruncated: boolean
}
export interface ICommitHookProgress {
  readonly hookName: string
  readonly status: 'started' | 'finished' | 'failed'
}
export interface CommitCheckpointInspection {
  readonly id: string
  readonly state: CommitCheckpointState
  readonly basis: string
  /** Git's proposed ref update; the ref may not have been published. */
  readonly prepared_oid: string | null
  readonly recorded_files_verified: true
  readonly index_coverage_verified: true
  readonly objects_verified: number
  readonly lfs_verified: number
  readonly shared_indexes_verified: number
  readonly head_matches: boolean
  readonly branch_matches: boolean
  readonly index_matches: boolean
  readonly operation_matches: boolean
}

export type BackendReadableGitSetting =
  | 'core.autocrlf'
  | 'core.safecrlf'
  | 'pull.ff'
  | 'pull.rebase'
  | 'trailer.separators'
  | 'commit.gpgsign'

export interface ICopilotAccount {
  readonly host: string
  readonly login: string
  readonly id: number
}

export interface ICopilotCommitOptions {
  readonly remove_paths?: ReadonlyArray<BackendGitPath>
  readonly paths?: ReadonlyArray<BackendGitPath>
  readonly system_prompt?: string
  readonly source?: 'staged' | 'working_tree'
  readonly partial_selections?: ReadonlyArray<{
    readonly path: BackendGitPath
    readonly original_path?: BackendGitPath
    readonly basis: string
    readonly lines: ReadonlyArray<number>
  }>
  readonly amend_head?: string
  readonly expected_head?: {
    readonly ref: string | null
    readonly sha: string | null
  }
  readonly rule_descriptions?: ReadonlyArray<string>
  readonly account?: ICopilotAccount
  readonly model?: string
  readonly reasoning_effort?: 'low' | 'medium' | 'high' | 'xhigh'
  readonly timeout_ms?: number
  readonly provider?: {
    readonly type: 'openai' | 'azure' | 'anthropic'
    readonly baseUrl: string
    readonly wireApi?: 'completions' | 'responses'
    readonly apiKey?: string
    readonly bearerToken?: string
    readonly azure?: { readonly apiVersion: string }
    readonly wireModel?: string
  }
}

export interface ICopilotCommitDiff {
  readonly path: BackendGitPath
  readonly basis: string
  readonly kind: string
  readonly can_select: boolean
  readonly hunks: ReadonlyArray<{
    readonly old_start: number
    readonly old_count: number
    readonly new_start: number
    readonly new_count: number
    readonly lines: ReadonlyArray<{
      readonly id: number
      readonly kind: string
      readonly text: string
      readonly old_line: number | null
      readonly new_line: number | null
      readonly no_newline: boolean
    }>
  }>
}

export interface IDiscardRecoveryRecord {
  readonly id: string
  readonly state: 'applied' | 'prepared' | 'undone' | 'invalid'
  readonly createdMs: number
  readonly purpose: 'discard' | 'conflict_choice' | 'conflict_stage' | 'unknown'
  readonly files: ReadonlyArray<string>
  readonly unavailableLfs: number
}

export function isLowercaseGitObjectId(value: unknown): value is string {
  return (
    typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
  )
}

export function isBackendGitPath(value: unknown): value is BackendGitPath {
  return (
    typeof value === 'string' ||
    (isRecord(value) &&
      Array.isArray(value.bytes) &&
      value.bytes.every(
        byte => Number.isInteger(byte) && byte >= 0 && byte <= 255
      ))
  )
}

export function isCopilotCommitDiff(
  value: unknown
): value is ICopilotCommitDiff {
  const count = (entry: unknown) =>
    typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0
  const lineNumber = (entry: unknown) => entry === null || count(entry)
  return (
    isRecord(value) &&
    isBackendGitPath(value.path) &&
    typeof value.basis === 'string' &&
    value.basis.length > 0 &&
    typeof value.kind === 'string' &&
    typeof value.can_select === 'boolean' &&
    Array.isArray(value.hunks) &&
    value.hunks.every(
      hunk =>
        isRecord(hunk) &&
        count(hunk.old_start) &&
        count(hunk.old_count) &&
        count(hunk.new_start) &&
        count(hunk.new_count) &&
        Array.isArray(hunk.lines) &&
        hunk.lines.every(
          line =>
            isRecord(line) &&
            count(line.id) &&
            (line.kind === 'context' ||
              line.kind === 'added' ||
              line.kind === 'deleted') &&
            typeof line.text === 'string' &&
            lineNumber(line.old_line) &&
            lineNumber(line.new_line) &&
            typeof line.no_newline === 'boolean'
        )
    )
  )
}

export function copilotDeadline(
  timeout: number | undefined,
  options: BackendRequestOptions
): BackendRequestOptions {
  return options.deadlineMs === undefined &&
    timeout !== undefined &&
    Number.isInteger(timeout) &&
    timeout >= 1 &&
    timeout <= 300_000
    ? { ...options, deadlineMs: Math.max(170_000, timeout + 30_000) }
    : options
}

export class BackendError extends Error implements IBackendError {
  readonly code: string
  readonly retryable: boolean
  readonly jobId?: string
  readonly recoveryId?: string
  readonly details?: Readonly<Record<string, unknown>>

  constructor(error: IBackendError) {
    super(error.message)
    this.code = error.code
    this.retryable = error.retryable
    this.jobId = error.jobId
    this.recoveryId = error.recoveryId
    this.details = error.details
    this.name = 'BackendError'
  }
}

/** Fetch review refused the URL before any network or ref mutation occurred. */
/** Construct a non-retryable wire error with the given code. */
export function backendFailure(code: string, message: string): BackendError {
  return new BackendError({ code, message, retryable: false })
}

/** Construct the standardized invalid-response wire error. */
export function invalidResponse(message: string): BackendError {
  return new BackendError({
    code: 'invalid_response',
    message,
    retryable: false,
  })
}

export class FetchPreviewUnsupported extends Error {}
export class NativePushHooksUnsupported extends Error {}

export const fetchErrorKinds = [
  'ssh_key_unverified',
  'ssh_authentication_failed',
  'ssh_permission_denied',
  'https_authentication_failed',
  'https_saml_reauth_required',
  'ssh_saml_reauth_required',
  'remote_disconnection',
  'host_down',
  'https_repository_not_found',
  'ssh_repository_not_found',
  'lock_file_exists',
  'bad_config_value',
  'no_submodule_mapping',
  'submodule_repository_does_not_exist',
  'invalid_submodule_sha',
  'remote_repository_unavailable',
  'remote_ref_not_found',
  'fetch_non_fast_forward',
  'fetch_tag_clobber',
  'host_resolution_failed',
] as const
export type FetchErrorKind = (typeof fetchErrorKinds)[number]
export interface FetchFailure {
  readonly exitCode: number
  readonly errorKind: FetchErrorKind | null
}
export interface PullFailure {
  readonly exitCode: number
  readonly errorKind:
    | FetchErrorKind
    | 'merge_conflicts'
    | 'rebase_conflicts'
    | 'merge_local_changes'
    | 'rebase_local_changes'
    | 'local_changes_overwritten'
    | 'unrelated_histories'
    | 'config_lock_exists'
    | 'no_matching_remote_branch'
    | 'no_existing_remote_branch'
    | 'missing_upstream'
    | null
}
export const pushErrorKinds = [
  'push_non_fast_forward',
  'push_file_too_large',
  'push_private_email',
  'push_review_required',
  'push_protected_force',
  'push_required_status',
  'push_force_rejected',
  'push_protection',
] as const
export type PushErrorKind = (typeof pushErrorKinds)[number]
export interface PushFailure {
  readonly exitCode: number
  readonly errorKind: FetchErrorKind | PushErrorKind | null
  readonly hookFailed?: boolean
}

export function toBackendError(value: unknown): BackendError {
  if (value instanceof BackendError) return value
  const anyValue = value as Partial<IBackendError> & {
    code?: unknown
    message?: unknown
    error_code?: unknown
    error?: unknown
  }
  const message =
    typeof anyValue?.message === 'string'
      ? anyValue.message
      : typeof anyValue?.error === 'string'
        ? anyValue.error
        : String(value ?? 'unknown backend error')
  const code =
    typeof anyValue?.code === 'string'
      ? anyValue.code
      : typeof anyValue?.error_code === 'string'
        ? anyValue.error_code
        : 'internal'
  return new BackendError({
    code,
    message,
    retryable:
      code === 'cancelled' ||
      code === 'queue_full' ||
      anyValue?.retryable === true,
    jobId: typeof anyValue?.jobId === 'string' ? anyValue.jobId : undefined,
    recoveryId:
      typeof anyValue?.recoveryId === 'string'
        ? anyValue.recoveryId
        : undefined,
    details: anyValue?.details as IBackendError['details'],
  })
}

export const uncertainSideEffectCodes = [
  'cancelled',
  'timeout',
  'ETIMEDOUT',
  'disconnected',
]

export function rewriteUncertainSideEffectError(
  error: unknown,
  uncertainty: string
): BackendError | undefined {
  const result = toBackendError(error)
  if (!result.retryable && !uncertainSideEffectCodes.includes(result.code)) {
    return undefined
  }
  return new BackendError({
    code: result.code,
    message: `${result.message}. ${uncertainty}`,
    retryable: false,
  })
}

/** Profile-derived pending limit. The Rust limits are the authority; the
 *  shim exposes `__health` with `pending_promises`. We default to the
 *  normal profile (128) and honour `low-memory` (64) when presented. */
export function pendingLimitFromHealth(): number {
  const desktop = (window as any)?.__desktop as
    | { pendingPromises?: number }
    | undefined
  if (typeof desktop?.pendingPromises === 'number')
    return desktop.pendingPromises
  const profile =
    typeof (window as any)?.__desktopEnv?.DESKTOP_RESOURCE_PROFILE === 'string'
      ? (window as any).__desktopEnv.DESKTOP_RESOURCE_PROFILE
      : typeof (window as any)?.DESKTOP_RESOURCE_PROFILE === 'string'
        ? (window as any).DESKTOP_RESOURCE_PROFILE
        : undefined
  return profile === 'low-memory' ? 64 : 128
}

export type WryBridge = {
  readonly __transport?: string
  supportsCancellation?: () => boolean
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  invokeWithProgress?: (
    channel: string,
    callback: (value: unknown) => void,
    ...args: unknown[]
  ) => Promise<unknown>
  send: (channel: string, ...args: unknown[]) => void
  on: (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => void
  ) => unknown
  off?: (channel: string, listener?: unknown) => void
}

// ---------------------------------------------------------------------------
// Wry transport
// ---------------------------------------------------------------------------

export class WryTransport {
  constructor(private readonly bridge: WryBridge) {}

  get ready(): boolean {
    return typeof this.bridge?.invoke === 'function'
  }

  capabilities(): Capabilities {
    return {
      cancel: this.bridge.supportsCancellation?.() ?? true,
      max_pending: pendingLimitFromHealth(),
    }
  }

  async request(
    method: string,
    params: unknown,
    opts: BackendRequestOptions
  ): Promise<unknown> {
    if (opts.signal?.aborted) {
      throw new BackendError({
        code: 'cancelled',
        message: 'Operation cancelled before start',
        retryable: true,
      })
    }
    if (method.startsWith('copilot_')) {
      throw new BackendError({
        code: 'unsupported',
        message:
          'Use a repository-scoped Copilot operation in the desktop shell',
        retryable: false,
      })
    }
    if (
      opts.repositoryId !== undefined ||
      opts.accountId !== undefined ||
      (method !== 'read' &&
        method !== 'copilot' &&
        method !== 'git_info' &&
        (opts.signal !== undefined || opts.deadlineMs !== undefined))
    ) {
      throw new BackendError({
        code: 'unsupported',
        message: 'Wry backend request options are not implemented',
        retryable: false,
      })
    }
    const channel = `desktop.backend.${method}`
    if (
      (opts.onProgress || opts.onCommitEvent) &&
      typeof this.bridge.invokeWithProgress !== 'function'
    ) {
      throw new BackendError({
        code: 'unsupported',
        message: 'Native operation progress is unavailable',
        retryable: false,
      })
    }
    if (method === 'read' || method === 'copilot' || method === 'git_info') {
      if (opts.signal && !this.capabilities().cancel) {
        throw new BackendError({
          code: 'unsupported',
          message: 'Cancellation requires the native IPC transport',
          retryable: false,
        })
      }
      const fetchMutation =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'fetch_remote' &&
        isRecord(params.operation.operation) &&
        (params.operation.operation.method === 'renderer_fetch' ||
          params.operation.operation.method === 'renderer_remote_head' ||
          params.operation.operation.method === 'renderer_push' ||
          params.operation.operation.method === 'renderer_pull')
      const cloneMutation =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        (params.operation.type === 'clone' ||
          params.operation.type === 'clone_selected' ||
          params.operation.type === 'recover_clone')
      const refTransactionMutation =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'update_ref_transaction'
      const assistedCommit =
        method === 'read' &&
        isRecord(params) &&
        params.method === 'assisted_commit_create'
      const maximum =
        fetchMutation || cloneMutation || assistedCommit
          ? 3_600_000
          : refTransactionMutation
            ? 125_000
            : method === 'copilot'
              ? 330_000
              : 60_000
      const deadline =
        opts.deadlineMs ??
        (fetchMutation || cloneMutation || assistedCommit
          ? 3_600_000
          : refTransactionMutation
            ? 125_000
            : method === 'copilot'
              ? 170_000
              : 60_000)
      if (!Number.isInteger(deadline) || deadline < 1 || deadline > maximum) {
        throw new BackendError({
          code: 'invalid_request',
          message: `deadlineMs must be between 1 and ${maximum}`,
          retryable: false,
        })
      }
      const requestId = randomUUID()
      const identityWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        ((params.operation.type === 'set' &&
          params.operation.key !== 'init.defaultbranch') ||
          params.operation.type === 'set_repository' ||
          params.operation.type === 'unset_repository')
      const settingsWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'set' &&
        params.operation.key === 'init.defaultbranch'
      const lfsWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        (params.operation.type === 'lfs_install' ||
          params.operation.type === 'lfs_install_repository')
      const configPathWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'global_config_path'
      const descriptionWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'set_description'
      const creationWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        (params.operation.type === 'write_creation_file' ||
          params.operation.type === 'initial_commit')
      const remoteWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'manage_remote'
      const ignoreWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'git_ignore' &&
        isRecord(params.operation.action) &&
        params.operation.action.type !== 'read'
      const discardWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'reviewed_discard' &&
        isRecord(params.operation.operation) &&
        (params.operation.operation.method === 'discard' ||
          params.operation.operation.method === 'discard_batch' ||
          params.operation.operation.method === 'undo_discard' ||
          params.operation.operation.method === 'forget_discard' ||
          params.operation.operation.method === 'stage_conflict' ||
          params.operation.operation.method === 'resolve_conflict')
      const recoveryWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        (params.operation.type === 'abort_git_operation' ||
          params.operation.type === 'finish_merge_commit')
      const initialization =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'initialize_repository'
      const assistedCommitFileWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'assisted_commit_file'
      const checkpointWrite =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'commit_checkpoint' &&
        isRecord(params.operation.operation) &&
        typeof params.operation.operation.method === 'string' &&
        [
          'prepare_selected_commit',
          'publish_selected_commit',
          'recover_published_commit_checkpoint',
          'close_unchanged_commit_checkpoint',
          'forget_commit_checkpoint',
        ].includes(params.operation.operation.method)
      const editorLaunch =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        (params.operation.type === 'open_named_editor' ||
          params.operation.type === 'open_global_git_config_editor')
      const terminalLaunch =
        method === 'git_info' &&
        isRecord(params) &&
        isRecord(params.operation) &&
        params.operation.type === 'open_terminal'
      const mutating =
        terminalLaunch ||
        editorLaunch ||
        cloneMutation ||
        identityWrite ||
        settingsWrite ||
        lfsWrite ||
        configPathWrite ||
        descriptionWrite ||
        creationWrite ||
        remoteWrite ||
        ignoreWrite ||
        discardWrite ||
        initialization ||
        checkpointWrite ||
        recoveryWrite ||
        assistedCommitFileWrite
      const nativeError = (error: unknown): BackendError => {
        const result = toBackendError(error)
        if (!mutating || !result.retryable) return result
        return new BackendError({
          code: result.code,
          message: editorLaunch
            ? `${result.message}. The editor may have launched; check before retrying.`
            : terminalLaunch
              ? `${result.message}. The terminal may have launched; check before retrying.`
              : result.message,
          retryable: false,
          jobId: result.jobId,
          recoveryId: result.recoveryId,
          details: result.details,
        })
      }
      return new Promise((resolve, reject) => {
        let settled = false
        let cloneCancellation: BackendError | undefined
        let timer: ReturnType<typeof setTimeout>
        const finish = (action: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onAbort)
          action()
        }
        const cancel = (code: string, message: string) => {
          if (cloneMutation && !settled) {
            if (cloneCancellation) return
            cloneCancellation = new BackendError({
              code,
              message,
              retryable: false,
            })
            clearTimeout(timer)
            opts.signal?.removeEventListener('abort', onAbort)
            timer = setTimeout(
              () =>
                finish(() =>
                  reject(
                    new BackendError({
                      code: 'disconnected',
                      message:
                        'Clone cancellation was not confirmed; inspect the destination',
                      retryable: false,
                    })
                  )
                ),
              cloneCancellationGraceMs
            )
            if (this.capabilities().cancel) {
              try {
                this.cancel(requestId)
              } catch {
                finish(() =>
                  reject(
                    new BackendError({
                      code: 'disconnected',
                      message:
                        'Clone cancellation could not be sent; inspect the destination and recovery history',
                      retryable: false,
                    })
                  )
                )
              }
            }
            return
          }
          finish(() => {
            try {
              if (this.capabilities().cancel) this.cancel(requestId)
            } finally {
              reject(
                new BackendError({
                  code,
                  message,
                  retryable:
                    method === 'read' ||
                    (method === 'git_info' &&
                      isRecord(params) &&
                      isRecord(params.operation) &&
                      (params.operation.type === 'read' ||
                        params.operation.type === 'version' ||
                        params.operation.type === 'lfs_status')),
                })
              )
            }
          })
        }
        const abort = () =>
          cancel(
            'cancelled',
            cloneMutation
              ? 'Clone cancelled; inspect the destination and recovery history before retrying'
              : editorLaunch
                ? 'Editor launch cancelled; the editor may already be open'
                : terminalLaunch
                  ? 'Terminal launch cancelled; the terminal may already be open'
                  : identityWrite
                    ? 'Git identity update cancelled; inspect Git settings before retrying'
                    : settingsWrite
                      ? 'Git setting update cancelled; inspect Git settings before retrying'
                      : configPathWrite
                        ? 'Git config preparation cancelled; check the configuration file before retrying'
                        : descriptionWrite
                          ? 'Description update cancelled; inspect the repository description before retrying'
                          : creationWrite
                            ? 'Repository creation operation cancelled; inspect the repository and index before retrying'
                            : remoteWrite
                              ? 'Remote update cancelled; inspect Git configuration before retrying'
                              : discardWrite
                                ? 'Discard operation cancelled; inspect the file and recovery history before retrying'
                                : checkpointWrite
                                  ? 'Commit operation cancelled; inspect commit checkpoints before retrying'
                                  : initialization
                                    ? 'Repository initialization cancelled; inspect the destination before retrying'
                                    : lfsWrite
                                      ? 'Git LFS setup cancelled; inspect Git settings and hooks before retrying'
                                      : 'Backend operation cancelled'
          )
        const onAbort = assistedCommit
          ? () => {
              try {
                this.cancel(requestId)
              } catch {
                /* Wait for the original request even if cancellation could not be sent. */
              }
            }
          : abort
        opts.signal?.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(
          () =>
            cancel(
              'ETIMEDOUT',
              cloneMutation
                ? 'Clone timed out; inspect the destination and recovery history before retrying'
                : editorLaunch
                  ? 'Editor launch timed out; the editor may already be open'
                  : terminalLaunch
                    ? 'Terminal launch timed out; the terminal may already be open'
                    : identityWrite
                      ? 'Git identity update timed out; inspect Git settings before retrying'
                      : settingsWrite
                        ? 'Git setting update timed out; inspect Git settings before retrying'
                        : configPathWrite
                          ? 'Git config preparation timed out; check the configuration file before retrying'
                          : descriptionWrite
                            ? 'Description update timed out; inspect the repository description before retrying'
                            : creationWrite
                              ? 'Repository creation operation timed out; inspect the repository and index before retrying'
                              : remoteWrite
                                ? 'Remote update timed out; inspect Git configuration before retrying'
                                : discardWrite
                                  ? 'Discard operation timed out; inspect the file and recovery history before retrying'
                                  : checkpointWrite
                                    ? 'Commit operation timed out; inspect commit checkpoints before retrying'
                                    : initialization
                                      ? 'Repository initialization timed out; inspect the destination before retrying'
                                      : lfsWrite
                                        ? 'Git LFS setup timed out; inspect Git settings and hooks before retrying'
                                        : 'Backend operation timed out'
            ),
          deadline
        )
        try {
          const args = {
            ...(params as object),
            request_id: requestId,
            deadline_ms: deadline,
          }
          const call =
            opts.onProgress || opts.onCommitEvent
              ? this.bridge.invokeWithProgress!(
                  channel,
                  value => {
                    if (!settled) {
                      if (isRecord(value) && value.event === 'askpass_prompt') {
                        routeAskpassPrompt(
                          secret =>
                            this.askpassReply(
                              typeof value.prompt_id === 'string'
                                ? value.prompt_id
                                : '',
                              secret
                            ),
                          undefined,
                          value.prompt_id,
                          value.prompt
                        )
                        return
                      }
                      deliverFetchProgress(opts.onProgress, value)
                      try {
                        opts.onCommitEvent?.(value)
                      } catch {
                        /* Progress callbacks must not affect the operation. */
                      }
                    }
                  },
                  args
                )
              : this.bridge.invoke(channel, args)
          call.then(
            value => finish(() => resolve(value)),
            error =>
              finish(() => {
                const backendError = nativeError(error)
                reject(
                  cloneCancellation &&
                    (backendError.code === 'cancelled' ||
                      backendError.code === 'ETIMEDOUT')
                    ? cloneCancellation
                    : backendError
                )
              })
          )
        } catch (error) {
          finish(() =>
            reject(
              cloneMutation
                ? new BackendError({
                    code: 'disconnected',
                    message:
                      'Clone submission could not be confirmed; inspect the destination',
                    retryable: false,
                  })
                : nativeError(error)
            )
          )
        }
      })
    }
    try {
      const value = await this.bridge.invoke(channel, params)
      return value
    } catch (error) {
      throw toBackendError(error)
    }
  }

  subscribe(event: string, listener: (...args: unknown[]) => void): () => void {
    const wrapped = (_event: unknown, ...args: unknown[]) => listener(...args)
    this.bridge.on(event, wrapped)
    return () => this.bridge.off?.(event, wrapped)
  }

  cancel(requestId: string): void {
    if (!this.capabilities().cancel) {
      throw new BackendError({
        code: 'unsupported',
        message: 'Cancellation requires the native IPC transport',
        retryable: false,
      })
    }
    this.bridge.send('desktop.backend.cancel', { request_id: requestId })
  }

  public hookDecision(decisionId: string, ignoreFailure: boolean): void {
    this.bridge.send('desktop.backend.hook_decision', {
      decision_id: decisionId,
      ignore_failure: ignoreFailure,
    })
  }

  public askpassReply(promptId: string, secret: string | null): void {
    this.bridge.send('desktop.backend.askpass_reply', {
      prompt_id: promptId,
      secret,
    })
  }
}

export type AskpassPromptHandler = (prompt: {
  readonly requestId: number | undefined
  readonly promptId: string
  readonly prompt: string
}) => void

let askpassPromptHandler: AskpassPromptHandler | null = null

/** Register the interactive askpass handler consumed by routeAskpassPrompt. */
export function registerAskpassPromptHandler(
  handler: AskpassPromptHandler | null
): void {
  askpassPromptHandler = handler
}

/**
 * Route one askpass prompt event to the registered interactive handler.
 * Invalid events are dropped; without a handler — or when it throws — the
 * prompt is refused immediately so ssh children never hang on a dead end.
 */
export function routeAskpassPrompt(
  reply: (secret: string | null) => void,
  requestId: number | undefined,
  promptId: unknown,
  prompt: unknown
): void {
  if (
    typeof promptId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(promptId) ||
    typeof prompt !== 'string' ||
    prompt.length === 0 ||
    prompt.length > 4096
  ) {
    return
  }
  if (!askpassPromptHandler) {
    reply(null)
    return
  }
  try {
    askpassPromptHandler({ requestId, promptId, prompt })
  } catch {
    reply(null)
  }
}

// ---------------------------------------------------------------------------
// WebSocket transport (Termux / desktop-rs serve)
// ---------------------------------------------------------------------------

interface BridgeRpcReply {
  id?: number
  result?: unknown
  error?: string
  error_code?: string
  event?: string
  snapshot?: unknown
  preferences?: unknown
  request_id?: number
  stream?: unknown
  data?: unknown
  prompt_id?: unknown
  prompt?: unknown
}

export function disconnectedError(): BackendError {
  return new BackendError({
    code: 'disconnected',
    message: 'Bridge socket closed',
    retryable: true,
  })
}

export function disconnectedInFlightError(): BackendError {
  return new BackendError({
    code: 'disconnected',
    message:
      'Bridge disconnected; the operation may have completed. Inspect state before retrying.',
    retryable: false,
  })
}

export function bridgeToken(): string | null {
  const fragment = new URLSearchParams(window.location.hash.slice(1))
  if (fragment.has('token')) {
    const token = fragment.get('token')
    if (token) return token
    try {
      sessionStorage.removeItem('desktopBridgeToken')
    } catch {}
    return null
  }
  try {
    return sessionStorage.getItem('desktopBridgeToken')
  } catch {
    return null
  }
}

export class WebSocketTransport {
  private socket: WebSocket | null = null
  private wsReady: Promise<ReadyPayload> | null = null
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void
      reject: (e: unknown) => void
      cleanup: () => void
      onProgress?: (chunk: FetchProgressChunk) => void
      onCommitEvent?: (event: unknown) => void
    }
  >()
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  private nextId = 1
  private readonly token: string
  private _ready: ReadyPayload | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private terminalError: BackendError | null = null
  private readyWaiters: Array<{
    resolve: (v: ReadyPayload) => void
    reject: (e: unknown) => void
  }> = []

  constructor(token: string) {
    this.token = token
    try {
      sessionStorage.setItem('desktopBridgeToken', token)
      const fragment = new URLSearchParams(window.location.hash.slice(1))
      if (fragment.has('token')) {
        fragment.delete('token')
        const rest = fragment.toString()
        window.history.replaceState(
          window.history.state,
          '',
          `${window.location.pathname}${window.location.search}${
            rest ? `#${rest}` : ''
          }`
        )
      }
    } catch {
      // Storage is optional while the token is still present in the URL.
    }
  }

  /** An independently queued connection using the same authenticated session. */
  auxiliary(): WebSocketTransport {
    if (this.closed) throw this.terminalError ?? disconnectedError()
    return new WebSocketTransport(this.token)
  }

  get ready(): boolean {
    return this._ready !== null
  }

  get readyPayload(): ReadyPayload | null {
    return this._ready
  }

  capabilities(): Capabilities {
    return this._ready?.capabilities ?? { cancel: true, max_pending: 32 }
  }

  connect(): Promise<ReadyPayload> {
    if (this._ready) return Promise.resolve(this._ready)
    if (this.closed) {
      return Promise.reject(this.terminalError ?? disconnectedError())
    }
    if (this.wsReady) return this.wsReady
    this.wsReady = new Promise<ReadyPayload>((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject })
    })
    const ready = this.wsReady
    if (!this.socket && !this.reconnectTimer) this.open()
    return ready
  }

  private open(): void {
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${scheme}//${window.location.host}/ws`
    let socket: WebSocket
    try {
      socket = new WebSocket(url)
    } catch {
      this.failReady(disconnectedError())
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    const handshakeTimer = setTimeout(() => {
      if (this.socket === socket && !this._ready && !this.closed) socket.close()
    }, 15_000)
    socket.onmessage = event => {
      if (this.socket !== socket || this.closed) return
      try {
        const data = JSON.parse(event.data) as BridgeRpcReply & {
          ready?: boolean
          version?: number
          capabilities?: Capabilities & { cancel: boolean; max_pending: number }
        }
        if (
          !data ||
          typeof data !== 'object' ||
          (!this._ready && data.ready !== true)
        ) {
          throw new Error('invalid bridge frame')
        }
        if (data.ready === true) {
          if (
            data.version !== 3 ||
            typeof data.capabilities?.cancel !== 'boolean' ||
            !Number.isSafeInteger(data.capabilities?.max_pending) ||
            data.capabilities!.max_pending < 1 ||
            data.capabilities!.max_pending > 4096
          ) {
            throw new Error('unsupported bridge handshake')
          }
          clearTimeout(handshakeTimer)
          this._ready = {
            ready: true,
            version: 3,
            capabilities: {
              cancel: data.capabilities.cancel,
              max_pending: data.capabilities.max_pending,
            },
          }
          this.flushReady()
          return
        }
        if (typeof data.id === 'number') {
          const entry = this.pending.get(data.id)
          if (entry) {
            this.pending.delete(data.id)
            entry.cleanup()
            if (data.error !== undefined) {
              entry.reject(
                new BackendError({
                  code: data.error_code ?? 'internal',
                  message: data.error,
                  retryable: data.error_code === 'queue_full',
                })
              )
            } else {
              entry.resolve(data.result)
            }
          }
          return
        }
        if (data.event === 'fetch_output') {
          if (Number.isSafeInteger(data.request_id)) {
            deliverFetchProgress(
              this.pending.get(data.request_id!)?.onProgress,
              data
            )
          }
          return
        }
        if (data.event === 'askpass_prompt') {
          const requestId = Number.isSafeInteger(data.request_id)
            ? (data.request_id as number)
            : undefined
          if (requestId !== undefined) {
            routeAskpassPrompt(
              secret =>
                typeof data.prompt_id === 'string'
                  ? this.askpassReply(
                      requestId,
                      data.prompt_id as string,
                      secret
                    )
                  : undefined,
              requestId,
              data.prompt_id,
              data.prompt
            )
          }
          return
        }
        if (
          data.event === 'commit_hook_progress' ||
          data.event === 'commit_output' ||
          data.event === 'hook_decision'
        ) {
          if (Number.isSafeInteger(data.request_id)) {
            try {
              this.pending.get(data.request_id!)?.onCommitEvent?.(data)
            } catch {
              /* Ignore callback errors. */
            }
          }
          return
        }
        if (data.event) {
          this.dispatch(
            data.event,
            'snapshot' in data
              ? data.snapshot
              : 'preferences' in data
                ? data.preferences
                : data
          )
        }
      } catch {
        clearTimeout(handshakeTimer)
        this.terminalError = new BackendError({
          code: 'protocol',
          message:
            'Invalid bridge message; inspect state before retrying an operation',
          retryable: false,
        })
        this.closed = true
        this.failReady(this.terminalError)
        this.rejectPending(this.terminalError)
        socket.close()
      }
    }
    socket.onopen = () => {
      if (this.socket !== socket || this.closed) return
      socket.send(JSON.stringify({ token: this.token }))
    }
    socket.onclose = event => {
      if (this.socket !== socket) return
      clearTimeout(handshakeTimer)
      this.socket = null
      this._ready = null
      if (event.code === 1008 && !this.closed) {
        this.closed = true
        this.terminalError = new BackendError({
          code: 'unauthorized',
          message: 'Bridge rejected the session token',
          retryable: false,
        })
        try {
          if (sessionStorage.getItem('desktopBridgeToken') === this.token)
            sessionStorage.removeItem('desktopBridgeToken')
        } catch {}
      }
      const error = this.terminalError ?? disconnectedError()
      this.failReady(error)
      this.rejectPending(this.terminalError ?? disconnectedInFlightError())
      if (!this.closed) this.scheduleReconnect()
    }
    socket.onerror = () => {
      // onclose follows; no extra handling.
    }
  }

  private flushReady(): void {
    if (!this._ready) return
    for (const w of this.readyWaiters.splice(0)) w.resolve(this._ready)
    this.wsReady = Promise.resolve(this._ready)
  }

  private failReady(error: unknown): void {
    this.wsReady = null
    for (const w of this.readyWaiters.splice(0)) w.reject(error)
  }

  private rejectPending(error: unknown): void {
    for (const entry of this.pending.values()) {
      entry.cleanup()
      entry.reject(error)
    }
    this.pending.clear()
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closed) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.socket) this.open()
    }, 1000)
  }

  async request(
    method: string,
    params: unknown,
    opts: BackendRequestOptions
  ): Promise<unknown> {
    if (opts.signal?.aborted) {
      throw new BackendError({
        code: 'cancelled',
        message: 'Operation cancelled before start',
        retryable: true,
      })
    }
    if (opts.accountId !== undefined) {
      throw new BackendError({
        code: 'unsupported',
        message: 'Account-scoped bridge requests are not implemented',
        retryable: false,
      })
    }
    const deadlineMs = opts.deadlineMs ?? 170_000
    if (
      !Number.isFinite(deadlineMs) ||
      deadlineMs <= 0 ||
      deadlineMs > 2_147_483_647
    ) {
      throw new BackendError({
        code: 'invalid_deadline',
        message: 'Invalid bridge request deadline',
        retryable: false,
      })
    }
    const deadline = Date.now() + deadlineMs
    if (!this._ready) await this.waitForReady(opts.signal, deadlineMs)
    if (opts.signal?.aborted) {
      throw new BackendError({
        code: 'cancelled',
        message: 'Operation cancelled before start',
        retryable: true,
      })
    }
    const socket = this.socket
    if (!this._ready || !socket || socket.readyState !== WebSocket.OPEN)
      throw disconnectedError()
    if (Date.now() >= deadline) {
      throw new BackendError({
        code: 'timeout',
        message: 'Bridge request deadline exceeded before start',
        retryable: true,
      })
    }
    const limit = this.capabilities().max_pending
    if (this.pending.size >= limit) {
      throw new BackendError({
        code: 'queue_full',
        message: `EBUSY: QUEUE_FULL, ${this.pending.size} RPCs already waiting`,
        retryable: true,
      })
    }
    const id = this.nextId++
    const cloneMutation =
      method === 'recover_clone' || method === 'clone_repository'
    const payload: Record<string, unknown> = {
      ...(params as Record<string, unknown>),
      id,
      method,
    }
    if (opts.repositoryId !== undefined)
      payload.repository_id = opts.repositoryId
    if (opts.repositoryPath !== undefined)
      payload.repository_path = opts.repositoryPath
    return new Promise<unknown>((resolve, reject) => {
      let onAbort: (() => void) | undefined
      const cleanup = () => {
        clearTimeout(timer)
        if (onAbort) opts.signal?.removeEventListener('abort', onAbort)
      }
      const rejectAndCancel = (error: BackendError) => {
        if (cloneMutation) {
          if (cloneCancellation) return
          cloneCancellation = error
          clearTimeout(timer)
          if (onAbort) opts.signal?.removeEventListener('abort', onAbort)
          timer = setTimeout(() => {
            if (!this.pending.delete(id)) return
            cleanup()
            reject(disconnectedInFlightError())
          }, cloneCancellationGraceMs)
          if (this.capabilities().cancel && !this.cancel(id)) {
            this.pending.delete(id)
            cleanup()
            reject(disconnectedInFlightError())
          }
          return
        }
        if (!this.pending.delete(id)) return
        cleanup()
        if (this.capabilities().cancel) this.cancel(id)
        reject(error)
      }
      let cloneCancellation: BackendError | undefined
      let timer = setTimeout(
        () => {
          rejectAndCancel(
            new BackendError({
              code: 'timeout',
              message: `RPC timeout: ${method}; inspect state before retrying a mutation`,
              retryable: false,
            })
          )
        },
        Math.max(0, deadline - Date.now())
      )
      this.pending.set(id, {
        resolve,
        reject: error =>
          reject(
            cloneCancellation &&
              error instanceof BackendError &&
              error.code === 'cancelled'
              ? cloneCancellation
              : error
          ),
        cleanup,
        onProgress: opts.onProgress,
        onCommitEvent: opts.onCommitEvent,
      })
      if (opts.signal) {
        onAbort =
          method === 'assisted_commit_create'
            ? () => {
                if (this.pending.has(id) && this.capabilities().cancel)
                  this.cancel(id)
              }
            : () =>
                rejectAndCancel(
                  new BackendError({
                    code: 'cancelled',
                    message:
                      'Cancellation requested; inspect state before retrying a mutation',
                    retryable: false,
                  })
                )
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        socket.send(JSON.stringify(payload))
      } catch (error) {
        this.pending.delete(id)
        cleanup()
        reject(
          cloneMutation ? disconnectedInFlightError() : toBackendError(error)
        )
      }
      if (opts.signal?.aborted) onAbort?.()
    })
  }

  private waitForReady(
    signal: AbortSignal | undefined,
    timeoutMs: number
  ): Promise<ReadyPayload> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      const abort = () => {
        cleanup()
        reject(
          new BackendError({
            code: 'cancelled',
            message: 'Operation cancelled before start',
            retryable: true,
          })
        )
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(
          new BackendError({
            code: 'timeout',
            message: 'Bridge connection deadline exceeded before start',
            retryable: true,
          })
        )
      }, timeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      this.connect().then(
        value => {
          cleanup()
          resolve(value)
        },
        error => {
          cleanup()
          reject(error)
        }
      )
      if (signal?.aborted) abort()
    })
  }

  cancel(requestId: string | number): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false
    const id = typeof requestId === 'string' ? Number(requestId) : requestId
    if (!Number.isSafeInteger(id) || id < 1) return false
    try {
      this.socket.send(
        JSON.stringify({ id: this.nextId++, method: 'cancel', request_id: id })
      )
      return true
    } catch {
      // The socket may close between the readiness check and send.
      return false
    }
  }

  public hookDecision(
    requestId: number,
    decisionId: string,
    ignoreFailure: boolean
  ): void {
    if (
      !this.socket ||
      this.socket.readyState !== WebSocket.OPEN ||
      !Number.isSafeInteger(requestId) ||
      requestId < 1
    ) {
      return
    }
    try {
      this.socket.send(
        JSON.stringify({
          id: this.nextId++,
          method: 'hook_decision',
          request_id: requestId,
          decision_id: decisionId,
          ignore_failure: ignoreFailure,
        })
      )
    } catch {
      // Closing the transport cancels the owning push, rather than approving it.
      this.socket.close()
    }
  }

  public askpassReply(
    requestId: number,
    promptId: string,
    secret: string | null
  ): void {
    if (
      !this.socket ||
      this.socket.readyState !== WebSocket.OPEN ||
      !Number.isSafeInteger(requestId) ||
      requestId < 1
    ) {
      return
    }
    try {
      this.socket.send(
        JSON.stringify({
          id: this.nextId++,
          method: 'askpass_reply',
          request_id: requestId,
          prompt_id: promptId,
          secret,
        })
      )
    } catch {
      // Closing the transport refuses the pending prompt rather than approving it.
      this.socket.close()
    }
  }

  subscribe(event: string, listener: (...args: unknown[]) => void): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return () => {
      set!.delete(listener)
    }
  }

  private dispatch(event: string, payload: unknown): void {
    for (const fn of this.listeners.get(event) ?? []) {
      try {
        fn(payload)
      } catch (error) {
        console.error(`[backend] listener failed for ${event}`, error)
      }
    }
  }

  close(): void {
    this.closed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this._ready = null
    const error = this.terminalError ?? disconnectedError()
    this.failReady(error)
    this.rejectPending(this.terminalError ?? disconnectedInFlightError())
    this.socket?.close()
  }
}

// ---------------------------------------------------------------------------
// Client facade — picks transport, exposes typed calls
// ---------------------------------------------------------------------------

export function serializeGitEnvironment(
  environment: Record<string, string | undefined> | undefined
): Record<string, string | null> | undefined {
  if (environment === undefined) {
    return undefined
  }
  return Object.fromEntries(
    Object.entries(environment).map(([key, value]) => [key, value ?? null])
  )
}

export function hostPathResult(
  value: unknown,
  what: string
): { kind: string; [key: string]: unknown } {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    throw invalidResponse(`Invalid ${what} response`)
  }
  return value as { kind: string; [key: string]: unknown }
}
