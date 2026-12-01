import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { formatError } from '../../src/lib/logging/format-error'

describe('formatError', () => {
  it('prepends the error name and message when the WebKit stack omits them', () => {
    const error = new Error('fatal: unable to read files to diff')
    error.name = 'BackendError'
    error.stack = 'fetch@desktop://localhost/index.js:1:42'

    assert.equal(
      formatError(error, 'Periodic fetch failed'),
      'Periodic fetch failed\nBackendError: fatal: unable to read files to diff\nfetch@desktop://localhost/index.js:1:42'
    )
  })

  it('does not duplicate a summary already present in the stack', () => {
    const error = new Error('offline')
    error.stack = 'Error: offline\n    at fetch (index.js:1:42)'

    assert.equal(formatError(error), error.stack)
  })

  it('formats the error name and message when no stack is available', () => {
    const error = new Error('offline')
    error.stack = undefined

    assert.equal(formatError(error), 'Error: offline')
  })
})
