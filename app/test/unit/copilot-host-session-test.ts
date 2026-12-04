import { describe, expect, it } from 'vitest'
import { mapHostCopilotError } from '../../src/lib/copilot-host-session'
import { CopilotError } from '../../src/lib/copilot-error'
import { HttpStatusCode } from '../../src/lib/http-status-code'

describe('mapHostCopilotError', () => {
  it('passes through errors without the host envelope', () => {
    const error = new Error('connection reset')
    expect(mapHostCopilotError(error)).toBe(error)
  })

  it('passes through non-error values', () => {
    expect(mapHostCopilotError('string failure')).toBe('string failure')
    expect(mapHostCopilotError(undefined)).toBeUndefined()
  })

  it('reconstructs a payment-required CopilotError from the envelope', () => {
    const detail = JSON.stringify({
      message:
        '402 You have reached your GitHub Copilot usage limit. (Request ID: abc)',
      statusCode: 402,
      errorCode: 'quota_exceeded',
    })
    const error = new Error(`copilot_session_error:${detail}`)
    const mapped = mapHostCopilotError(error)
    expect(mapped).toBeInstanceOf(CopilotError)
    const copilotError = mapped as CopilotError
    expect(copilotError.isPaymentRequiredError).toBe(true)
    expect(copilotError.code).toBe('quota_exceeded')
    expect(copilotError.message).not.toContain('Request ID')
    expect(copilotError.message).not.toMatch(/^\s*402/)
  })

  it('reconstructs a non-payment session error preserving the message', () => {
    const detail = JSON.stringify({
      message: 'model is unavailable',
      statusCode: 500,
      errorCode: null,
    })
    const error = new Error(`copilot_session_error:${detail}`)
    const mapped = mapHostCopilotError(error)
    expect(mapped).toBeInstanceOf(CopilotError)
    expect((mapped as CopilotError).isPaymentRequiredError).toBe(false)
    expect((mapped as Error).message).toBe('model is unavailable')
  })

  it('passes through malformed envelopes unchanged', () => {
    const error = new Error('copilot_session_error:{not json')
    expect(mapHostCopilotError(error)).toBe(error)
  })

  it('finds the envelope embedded in a wrapped message', () => {
    const detail = JSON.stringify({
      message: 'session quota reached',
      statusCode: HttpStatusCode.PaymentRequired,
      errorCode: 'session_quota_exceeded',
    })
    const error = new Error(`backend failed: copilot_session_error:${detail}`)
    const mapped = mapHostCopilotError(error) as CopilotError
    expect(mapped.isPaymentRequiredError).toBe(true)
    expect(mapped.code).toBe('session_quota_exceeded')
  })
})
