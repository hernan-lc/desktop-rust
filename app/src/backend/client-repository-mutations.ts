/**
 * Guarded repository mutation endpoints extracted from BackendClient:
 * ref transactions, initial-HEAD deletion, index checkout/reset and submodules.
 * Behavior unchanged.
 */

import {
  BackendError,
  BackendRequestOptions,
  backendFailure,
  invalidResponse,
  serializeGitEnvironment,
  toBackendError,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class RepositoryMutationBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn,
    private readonly hookDecisionFn: (
      requestId: unknown,
      decisionId: string,
      ignore: boolean
    ) => void
  ) {}

  /** Run a prepared ref transaction while the owning renderer verifies state. */
  async repositoryUpdateRefWithVerification(
    repositoryPath: string,
    input: {
      readonly reference: string
      readonly old_value: string
      readonly new_value: string | null
      readonly reason?: string
      readonly environment?: Record<string, string | undefined>
    },
    verify: () => Promise<void>,
    options: BackendRequestOptions = {}
  ): Promise<void> {
    const validOid = (value: string) =>
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
    const validReference = (value: string) =>
      value === 'HEAD' ||
      (value.startsWith('refs/') &&
        value.length <= 4096 &&
        value.split('/').every(
          part =>
            part.length > 0 &&
            !part.startsWith('.') &&
            !part.endsWith('.') &&
            !part.endsWith('.lock') &&
            !part.includes('..') &&
            [...part].every(character => {
              const code = character.charCodeAt(0)
              return (
                code > 0x20 && code !== 0x7f && !'~^:?*[\\'.includes(character)
              )
            })
        ))
    if (
      !validReference(input.reference) ||
      !validOid(input.old_value) ||
      (input.new_value !== null && !validOid(input.new_value)) ||
      (input.reason !== undefined &&
        (input.reason.length === 0 ||
          input.reason.length > 4096 ||
          [...input.reason].some(
            character =>
              character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f
          )))
    ) {
      throw backendFailure('invalid_request', 'Invalid guarded ref transaction')
    }

    let verification: Promise<void> | undefined
    let verificationError: unknown
    let verificationFailed = false
    const onCommitEvent = (event: unknown) => {
      if (
        !isRecord(event) ||
        event.event !== 'hook_decision' ||
        typeof event.decision_id !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(event.decision_id)
      ) {
        return
      }
      const decisionId = event.decision_id
      const requestId = event.request_id
      const respond = (verified: boolean) => {
        this.hookDecisionFn(requestId, decisionId, verified)
      }
      if (verification !== undefined) {
        respond(false)
        return
      }
      verification = (async () => {
        try {
          await verify()
          respond(true)
        } catch (error) {
          verificationError = error
          verificationFailed = true
          respond(false)
        }
      })()
    }

    const operation = {
      method: 'renderer_update_ref_transaction',
      reference: input.reference,
      old_value: input.old_value,
      new_value: input.new_value,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      environment: serializeGitEnvironment(input.environment),
    }
    const requestOptions: BackendRequestOptions = {
      ...options,
      deadlineMs: 125_000,
      onCommitEvent,
    }
    let operationError: unknown
    try {
      if (this.transportKind() === 'wry') {
        await this.requestFn(
          'git_info',
          {
            operation: {
              type: 'update_ref_transaction',
              repository_path: repositoryPath,
              operation,
            },
          },
          requestOptions
        )
      } else {
        await this.repositoryReadFn(
          repositoryPath,
          operation.method,
          operation,
          requestOptions
        )
      }
    } catch (error) {
      operationError = toBackendError(error)
    }
    await verification
    if (operationError !== undefined) {
      if (verificationFailed) {
        throw new AggregateError(
          [operationError, verificationError],
          'Git ref guard and guarded work failed'
        )
      }
      throw operationError
    }
    if (verificationFailed) {
      throw verificationError
    }
    if (verification === undefined) {
      throw invalidResponse('Git ref transaction did not prepare')
    }
  }

  async repositoryDeleteInitialHead(
    repositoryPath: string,
    expectedOid: string
  ): Promise<void> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(expectedOid))
      throw backendFailure('invalid_request', 'Invalid expected commit ID')
    const operation = {
      method: 'renderer_delete_initial_head',
      expected_oid: expectedOid,
    }
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'delete_initial_head',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryReadFn(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD and the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'HEAD deletion outcome is uncertain; inspect HEAD and the index',
        retryable: false,
      })
    if (value.code !== 0)
      throw backendFailure(
        'git_error',
        `${value.stderr || 'Unable to delete HEAD'}; inspect HEAD and the index`
      )
  }

  async repositoryMutateIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    action: 'checkout' | 'reset' | 'head'
  ): Promise<void> {
    if ((paths.length === 0 && action !== 'head') || paths.length > 4096)
      throw backendFailure('invalid_request', 'Invalid index selection')
    const operation = {
      method:
        action === 'checkout'
          ? 'renderer_checkout_index'
          : action === 'head'
            ? 'renderer_checkout_head_paths'
            : 'renderer_reset_index',
      paths,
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
        'Index selection exceeds the request limit'
      )
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: action === 'reset' ? 'reset_index' : 'checkout_index',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryReadFn(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the selected files before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Index operation outcome is uncertain; inspect the selected files',
        retryable: false,
      })
    if (value.code !== 0 && (action !== 'checkout' || value.code !== 1))
      throw backendFailure(
        'git_error',
        `${value.stderr || 'Index operation failed'}; inspect the selected files`
      )
  }

  async repositorySubmoduleStatus(repositoryPath: string): Promise<string> {
    const operation = { method: 'renderer_submodule_status' }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'submodule_status',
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
      throw invalidResponse('Invalid submodule status response')
    return value
  }

  async repositoryUpdateSubmodules(
    repositoryPath: string,
    allowFileProtocol: boolean
  ): Promise<void> {
    const operation = {
      method: 'renderer_update_submodules',
      allow_file_protocol: allowFileProtocol,
    }
    let value: unknown
    try {
      value =
        this.transportKind() === 'wry'
          ? await this.requestFn('git_info', {
              operation: {
                type: 'update_submodules',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryReadFn(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect submodules before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw invalidResponse(
        'Submodule update outcome is uncertain; inspect submodules'
      )
    if (value.code !== 0)
      throw backendFailure(
        'git_error',
        `${value.stderr || 'Submodule update failed'}; inspect submodules`
      )
  }
}
