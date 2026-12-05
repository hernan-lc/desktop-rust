/**
 * Support layer for the backend client: wire types, validation guards,
 * error mapping, and the Wry/WebSocket transport implementations.
 * Extracted from client.ts — behavior unchanged, pure move.
 */

import { Capabilities, ReadyPayload } from './contracts'
import { randomUUID } from '../web/random-uuid'
import { isRecord } from '../lib/is-record'
import {
  BackendError,
  cloneCancellationGraceMs,
  deliverFetchProgress,
  invalidResponse,
  pendingLimitFromHealth,
  toBackendError,
} from './client-support-types'
import type {
  BackendRequestOptions,
  FetchProgressChunk,
} from './client-support-types'

export {
  AssistedCommitPathLayoutError,
  validateRemoteProxy,
  cloneCancellationGraceMs,
  isFetchProgressChunk,
  deliverFetchProgress,
  isCommitCheckpointState,
  isLowercaseGitObjectId,
  isBackendGitPath,
  isCopilotCommitDiff,
  copilotDeadline,
  BackendError,
  backendFailure,
  invalidResponse,
  FetchPreviewUnsupported,
  NativePushHooksUnsupported,
  fetchErrorKinds,
  pushErrorKinds,
  toBackendError,
  uncertainSideEffectCodes,
  rewriteUncertainSideEffectError,
  pendingLimitFromHealth,
} from './client-support-types'
export type {
  IHostFileStat,
  BackendRequestOptions,
  FetchProgressChunk,
  AssistedCommitHeadResult,
  AssistedCommitConfigEntry,
  AssistedCommitRef,
  RemoteProxy,
  INativeCloneAccount,
  INativeCloneRequest,
  INativeCloneRecoveryRecord,
  INativeCloneCompletion,
  INativeCloneRecoveryResult,
  BackendGitPath,
  ICustomEditorCommand,
  IRemoteBranchDeletionReview,
  IRemoteBranchDeletionResult,
  ISelectedCommitReview,
  SelectedCommitSelection,
  CommitCheckpointState,
  CommitCheckpoint,
  IPublishedSelectedCommit,
  ICommitHookProgress,
  CommitCheckpointInspection,
  BackendReadableGitSetting,
  ICopilotAccount,
  ICopilotCommitOptions,
  ICopilotCommitDiff,
  IDiscardRecoveryRecord,
  FetchErrorKind,
  FetchFailure,
  PullFailure,
  PushErrorKind,
  PushFailure,
} from './client-support-types'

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
