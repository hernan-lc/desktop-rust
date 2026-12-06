/**
 * Shared backend wire types, validation guards, and error mapping.
 * Extracted from client-support.ts — behavior unchanged, pure move.
 */

import { IBackendError } from './contracts'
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
  /** Initialized submodule roots replaced upstream by ordinary files. */
  readonly submoduleTransitions?: ReadonlyArray<string>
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
