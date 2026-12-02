import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { GitErrorKind } from '../../src/lib/git/error-kind'
import { parseError } from '../helpers/git-error-parser'

describe('GitErrorKind', () => {
  it('freezes the numeric legacy parser vocabulary at the boundary values', () => {
    // These values are a wire contract with the Rust backend's typed
    // classification; renumbering breaks callers that persist or compare them.
    assert.equal(GitErrorKind.BadConfigValue, 0)
    assert.equal(GitErrorKind.PushNotFastForward, 11)
    assert.equal(GitErrorKind.PushWithPrivateEmail, 50)
    assert.equal(GitErrorKind.PushWithSecretDetected, 59)
  })

  it('parses canonical stderr shapes into the matching kind', () => {
    assert.equal(
      parseError("(non-fast-forward)\nerror: failed to push some refs to 'x'"),
      GitErrorKind.PushNotFastForward
    )
    assert.equal(
      parseError('fatal: the remote end hung up unexpectedly'),
      GitErrorKind.RemoteDisconnection
    )
    assert.equal(
      parseError(
        'fatal: not a git repository (or any of the parent directories): .git'
      ),
      GitErrorKind.NotAGitRepository
    )
    assert.equal(parseError('unrecognized failure text'), null)
  })
})
