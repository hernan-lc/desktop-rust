import { normalizeError } from '../normalize-error'

/**
 * Formats an error for log file output. Use this instead of
 * multiple calls to log.error.
 */
export function formatError(error: Error, title?: string) {
  const normalized = normalizeError(error)
  const summary = normalized.message
    ? `${normalized.name}: ${normalized.message}`
    : normalized.name
  const stack = normalized.stack?.trim()
  const details = !stack
    ? summary
    : stack === summary ||
        stack.startsWith(`${summary}\n`) ||
        stack.startsWith(`${summary}\r\n`)
      ? stack
      : `${summary}\n${stack}`
  return title ? `${title}\n${details}` : details
}
