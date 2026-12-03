import { afterEach, describe, expect, it, vi } from 'vitest'

// The store only formats supplied conflict data here; Git context discovery is
// outside this test and pulls in native-only packages.
vi.mock('../../src/lib/copilot-conflict-context', () => ({
  formatConflictContextForPrompt: () => '',
}))

import { CopilotStore } from '../../src/lib/stores/copilot-store'
import { Account } from '../../src/models/account'

describe('Copilot generation during backend migration', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__desktop')
    vi.restoreAllMocks()
  })

  it('resolves the selected built-in model and its supported effort for Rust', async () => {
    const account = new Account(
      'octocat',
      'https://api.github.com',
      'token',
      [],
      '',
      1,
      'Octocat'
    )
    const accounts = {
      onDidUpdate: vi.fn(),
      getAll: vi.fn(async () => [account]),
    }
    const store = new CopilotStore(accounts as never)
    vi.spyOn(store as any, 'getCachedModels').mockResolvedValue([
      { id: 'selected-model', supportedReasoningEfforts: ['high', 'medium'] },
    ])
    await expect(
      store.resolveCommitMessageModel(account, {
        kind: 'copilot',
        modelId: 'selected-model',
      })
    ).resolves.toEqual({ modelId: 'selected-model', reasoningEffort: 'medium' })
  })
})
