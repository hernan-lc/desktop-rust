import assert from 'node:assert'
import { describe, it, vi } from 'vitest'

// Browser runtimes cannot propagate ownership across await; the assisted
// pipeline must admit its nested operations through explicit scopes instead.
vi.mock('node:async_hooks', async () =>
  vi.importActual('../../src/web/async_hooks')
)

import { AssistedCommitCoordinator } from '../../src/lib/assisted-commit/coordinator'
import { IAssistedCommitRepository } from '../../src/lib/assisted-commit/types'
import { readAssistedCommitHead } from '../../src/lib/git/assisted-commit'
import { PopupManager } from '../../src/lib/popup-manager'
import { Branch, BranchType } from '../../src/models/branch'
import { ICopilotAssistedCommitRequest } from '../../src/models/copilot-assisted-commit'
import { TipState } from '../../src/models/tip'
import {
  createTestAccountsStore,
  createTestRepositoryStateCache,
} from '../helpers/app-store-test-harness'
import { count, seed } from '../helpers/assisted-commit'
import {
  createMockPlanner,
  makeCopilotAccount,
} from '../helpers/copilot-assisted-commit'

describe('assisted coordinator without async context propagation', () => {
  it('completes prepare and create through explicit scopes', async t => {
    const previousPreview = process.env.GITHUB_DESKTOP_PREVIEW_FEATURES
    process.env.GITHUB_DESKTOP_PREVIEW_FEATURES = '1'
    t.onTestFinished(() => {
      if (previousPreview === undefined) {
        delete process.env.GITHUB_DESKTOP_PREVIEW_FEATURES
      } else {
        process.env.GITHUB_DESKTOP_PREVIEW_FEATURES = previousPreview
      }
    })
    const repository = await seed(t, { file: 'unchanged\n' })
    const cache = createTestRepositoryStateCache()
    const credentials = createTestAccountsStore()
    const account = await credentials.addAccount(makeCopilotAccount())
    assert.ok(account !== null)
    const planner = createMockPlanner(t)
    const runtimeAvailable = vi
      .spyOn(planner.store, 'isAssistedCommitRuntimeAvailable')
      .mockResolvedValue(true)
    t.onTestFinished(() => runtimeAvailable.mockRestore())
    const synchronizeHead = async () => {
      const head = await readAssistedCommitHead(repository)
      const sha = head.sha
      const ref = head.ref
      assert.ok(sha !== null && ref !== null)
      cache.updateBranchesState(repository, state => ({
        ...state,
        tip: {
          kind: TipState.Valid,
          branch: new Branch(
            ref.replace(/^refs\/heads\//, ''),
            null,
            { sha },
            BranchType.Local,
            ref
          ),
        },
      }))
    }
    await synchronizeHead()
    cache.update(repository, state => ({
      allowEmptyCommit: true,
      changesState: {
        ...state.changesState,
        commitMode: 'copilot',
        commitMessage: {
          summary: 'Retained manual title',
          description: 'Retained manual body',
          timestamp: 123,
        },
      },
    }))
    const host: IAssistedCommitRepository = {
      getCurrent: repository => repository,
      push: async () => {
        throw new Error('Local-only coordinator test must not push')
      },
      recordPush: () =>
        assert.fail('Local-only coordinator test must not record a push'),
      refresh: synchronizeHead,
      refreshAll: synchronizeHead,
      loadHistory: async () => {},
      recordCommit: async () => {},
    }
    const coordinator = new AssistedCommitCoordinator(
      cache,
      credentials,
      planner.store,
      new PopupManager(),
      host,
      () => ({
        accounts: [account],
        providers: [],
        models: new Map(),
        selectedRepository: repository,
        hideWhitespace: false,
      }),
      async () => {
        throw new Error('Empty commits must never resolve a model')
      },
      { changed: () => {}, error: () => {} }
    )
    const request: ICopilotAssistedCommitRequest = {
      files: [],
      trailers: [],
      skipCommitHooks: false,
      signOffCommits: false,
      allowEmptyCommit: true,
    }
    const prepared = await coordinator.prepare(repository, request)
    const outcome = await coordinator.create(repository, prepared)
    assert.strictEqual(outcome.kind, 'local-ready')
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(cache.get(repository).isCommitting, false)
    assert.strictEqual(
      cache.get(repository).changesState.assistedCommit.kind,
      'idle'
    )
  })
})
