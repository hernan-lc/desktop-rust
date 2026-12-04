import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'vitest'
import { createPersistedBooleanSetting } from '../../../src/lib/stores/persisted-boolean-setting'

describe('createPersistedBooleanSetting', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('assigns, persists, runs the post-persist hook, and emits in order', async () => {
    const events: Array<string> = []
    let assigned = false
    const persist = createPersistedBooleanSetting(() => events.push('emit'))

    await persist(
      'test-boolean-setting',
      true,
      value => {
        assigned = value
        events.push('assign')
      },
      () => events.push('after-persist')
    )

    assert.equal(assigned, true)
    assert.equal(localStorage.getItem('test-boolean-setting'), '1')
    assert.deepEqual(events, ['assign', 'after-persist', 'emit'])
  })

  it('persists false without requiring a post-persist hook', async () => {
    let emitted = false
    const persist = createPersistedBooleanSetting(() => {
      emitted = true
    })

    await persist('test-boolean-setting', false, () => {})

    assert.equal(localStorage.getItem('test-boolean-setting'), '0')
    assert.equal(emitted, true)
  })
})
