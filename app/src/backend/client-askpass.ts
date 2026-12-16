/** Interactive askpass prompt routing shared by backend transports. */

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
 * Invalid events are refused immediately; without a handler — or when it
 * throws — the prompt is refused immediately so ssh children never hang on
 * a dead end.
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
    reply(null)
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
