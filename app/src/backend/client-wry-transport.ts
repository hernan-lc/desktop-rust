/** Wry/Tao backend transport implementation. */

import { Capabilities } from './contracts'
import { randomUUID } from '../web/random-uuid'
import { isRecord } from '../lib/is-record'
import {
  BackendError,
  cloneCancellationGraceMs,
  deliverFetchProgress,
  pendingLimitFromHealth,
  toBackendError,
} from './client-support-types'
import type { BackendRequestOptions } from './client-support-types'
import { routeAskpassPrompt } from './client-askpass'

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
