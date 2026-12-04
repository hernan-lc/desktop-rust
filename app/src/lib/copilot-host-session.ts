import type { AssistantMessageEvent, SessionConfig } from '@github/copilot-sdk'
import { backend } from '../backend/client'
import {
  getCopilotPaymentRequiredErrorFromSessionError,
  CopilotError,
} from './copilot-error'
import { isRecord } from './is-record'
import type {
  ICopilotMessageSession,
  ICopilotPlanningClient,
  ICopilotPlanningSession,
} from './copilot-operation'

/**
 * Machine-readable envelope the Rust host prefixes to session errors so the
 * renderer can reconstruct payment-required failures with the same fidelity
 * the SDK `session.error` event payload carried. The JSON object extends to
 * the end of the error message. See `native_turn.rs`.
 */
const hostSessionErrorPrefix = 'copilot_session_error:'

/**
 * Reconstruct a domain error from a host-rejected Copilot operation.
 *
 * Payment-required (402) failures become `CopilotError` instances carrying
 * the quota/billing metadata the UI keys on; other session errors preserve
 * the runtime's message. Errors without the envelope pass through unchanged.
 */
export function mapHostCopilotError(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return error
  }
  const at = error.message.indexOf(hostSessionErrorPrefix)
  if (at === -1) {
    return error
  }
  let detail: unknown
  try {
    detail = JSON.parse(
      error.message.slice(at + hostSessionErrorPrefix.length).trim()
    )
  } catch {
    return error
  }
  if (!isRecord(detail)) {
    return error
  }
  const data = {
    message: typeof detail.message === 'string' ? detail.message : undefined,
    statusCode:
      typeof detail.statusCode === 'number' ? detail.statusCode : undefined,
    errorCode:
      typeof detail.errorCode === 'string' ? detail.errorCode : undefined,
  }
  const payment = getCopilotPaymentRequiredErrorFromSessionError(data)
  if (payment !== null) {
    return payment
  }
  if (data.statusCode !== undefined || data.message !== undefined) {
    return new CopilotError(
      data.message ?? 'Copilot session failed',
      data.statusCode ?? 500
    )
  }
  return error
}

function hostAssistantMessageEvent(content: string): AssistantMessageEvent {
  // The host consumes the runtime event stream internally and returns the
  // final assistant message content; consumers only read `data.content` and
  // discriminate on `agentId` being absent.
  return {
    type: 'assistant.message',
    data: { content },
  } as AssistantMessageEvent
}

/**
 * An `ICopilotMessageSession` backed by the Rust host's native Copilot
 * runtime session instead of the bundled SDK.
 *
 * Semantic differences from the SDK surface, by design:
 * - `onSessionError` never fires: the host surfaces session failures as
 *   rejections of the in-flight send, already mapped through
 *   `mapHostCopilotError` so 402/quota detection still works.
 * - Cancellation travels with the request `signal` into the host, where the
 *   in-flight turn is abandoned and the runtime session becomes unusable —
 *   matching the SDK's "failed turns cannot retry" contract.
 */
export function getHostCopilotMessageSession(
  sessionId: string,
  repositoryPath: string,
  signal?: AbortSignal
): ICopilotMessageSession {
  return {
    onSessionError: () => () => {},
    sendAndWait: async (options, timeoutMs) => {
      const result = await backend()
        .copilotSendMessage(sessionId, options.prompt, {
          signal,
          repositoryPath,
          timeout_ms: timeoutMs > 0 ? Math.ceil(timeoutMs) : undefined,
        })
        .catch(error => {
          throw mapHostCopilotError(error)
        })
      if (typeof result.content !== 'string' || result.content.length === 0) {
        return undefined
      }
      return hostAssistantMessageEvent(result.content)
    },
    disconnect: async () => {
      await backend()
        .copilotCloseSession(sessionId, { repositoryPath })
        .catch(error => {
          log.error('Copilot: host session close failed', error)
        })
    },
  }
}

/**
 * An `ICopilotPlanningSession` over the host round trip.
 *
 * The planner's event composition (`sendCopilotPlanningRequest`) only needs
 * the final `assistant.message` and a following `session.idle` — the host
 * consumes intermediate streaming internally. Events are emitted to
 * subscribed handlers in the SDK's order (message, then idle) before `send`
 * resolves, so the existing completion logic works unchanged.
 */
export function getHostCopilotPlanningSession(
  sessionId: string,
  repositoryPath: string,
  signal?: AbortSignal
): ICopilotPlanningSession {
  const messageSession = getHostCopilotMessageSession(
    sessionId,
    repositoryPath,
    signal
  )
  const assistantHandlers = new Set<(event: AssistantMessageEvent) => void>()
  const idleHandlers = new Set<() => void>()
  return {
    ...messageSession,
    onAssistantMessage: handler => {
      assistantHandlers.add(handler)
      return () => assistantHandlers.delete(handler)
    },
    onIdle: handler => {
      idleHandlers.add(handler)
      return () => idleHandlers.delete(handler)
    },
    send: async options => {
      try {
        const result = await backend().copilotSendMessage(
          sessionId,
          options.prompt,
          { signal, repositoryPath }
        )
        if (typeof result.content === 'string' && result.content.length > 0) {
          const event = hostAssistantMessageEvent(result.content)
          assistantHandlers.forEach(handler => handler(event))
        }
        idleHandlers.forEach(handler => handler())
        return result.session_id
      } catch (error) {
        throw mapHostCopilotError(error)
      }
    },
  }
}

/**
 * Create host-backed planning sessions with no SDK client involvement.
 *
 * `stop`/`forceStop` close every session this client created; the host also
 * reaps sessions whose runtime exits, so teardown is idempotent.
 */
export function getHostCopilotPlanningClient(
  account: {
    readonly host: string
    readonly login: string
    readonly id: number
  },
  repositoryPath: string,
  signal?: AbortSignal
): ICopilotPlanningClient {
  const openSessions = new Set<string>()
  const closeAll = async () => {
    const sessions = [...openSessions]
    openSessions.clear()
    const errors: Array<Error> = []
    for (const id of sessions) {
      try {
        await backend().copilotCloseSession(id, { repositoryPath })
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)))
      }
    }
    return errors
  }
  return {
    createSession: async (config: SessionConfig) => {
      const provider = config.provider as
        | {
            type?: 'anthropic' | 'azure' | 'openai'
            baseUrl: string
            wireApi?: 'completions' | 'responses'
            apiKey?: string
            bearerToken?: string
            azure?: { apiVersion?: string }
            wireModel?: string
          }
        | undefined
      const handle = await backend().copilotCreateSession(
        {
          model: config.model,
          reasoning_effort: config.reasoningEffort,
          system_message:
            config.systemMessage?.mode === 'append' ||
            config.systemMessage?.mode === 'replace'
              ? config.systemMessage.content
              : undefined,
          account,
          provider:
            provider === undefined
              ? undefined
              : {
                  type: provider.type ?? 'openai',
                  baseUrl: provider.baseUrl,
                  wireApi: provider.wireApi,
                  apiKey: provider.apiKey,
                  bearerToken: provider.bearerToken,
                  wireModel: provider.wireModel,
                  ...(provider.azure?.apiVersion === undefined
                    ? {}
                    : { azure: { apiVersion: provider.azure.apiVersion } }),
                },
        },
        { signal, repositoryPath }
      )
      openSessions.add(handle.id)
      const session = getHostCopilotPlanningSession(
        handle.id,
        repositoryPath,
        signal
      )
      const disconnect = session.disconnect
      return {
        ...session,
        disconnect: async () => {
          openSessions.delete(handle.id)
          await disconnect()
        },
      }
    },
    stop: () => closeAll(),
    forceStop: async () => {
      await closeAll()
    },
  }
}
