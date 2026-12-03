import type {
  AccountQuotaSnapshot,
  Model,
} from '../../../src/lib/copilot/types'
import assert from 'node:assert'
import {
  afterAll as after,
  beforeAll as before,
  describe,
  it,
  vi,
} from 'vitest'
import { getDotComAPIEndpoint } from '../../../src/lib/api'
import { AccountsStore } from '../../../src/lib/stores/accounts-store'
import {
  CommitMessageGenerationCancelledError,
  CopilotStore,
  DefaultCopilotModel,
  getCopilotGHHost,
  getCopilotAccountCacheKey,
  migrateCopilotModelSelectionsToAccounts,
  getCopilotModelCacheKey,
  getLowestReasoningEffort,
  getPreferredDefaultModel,
  getSupportedReasoningEffort,
} from '../../../src/lib/stores/copilot-store'
import { Account } from '../../../src/models/account'
import { AsyncInMemoryStore, InMemoryStore } from '../../helpers/stores'
import {
  type BackendClient,
  overrideBackendForTests,
} from '../../../src/backend/client'

const PreviewFeaturesEnv = 'GITHUB_DESKTOP_PREVIEW_FEATURES'

interface IAccountOverrides {
  readonly login?: string
  readonly endpoint?: string
  readonly token?: string
  readonly id?: number
  readonly name?: string
}

interface ITestableCopilotStore {
  fetchModelsFromBackend(account: Account): Promise<ReadonlyArray<Model>>
}

interface ITestableQuotaCopilotStore {
  fetchQuotaSnapshotsFromBackend(
    account: Account
  ): Promise<Record<string, Record<string, unknown>>>
}

type TestQuotaSnapshot = AccountQuotaSnapshot & {
  readonly tokenBasedBilling?: boolean
}

function makeAccount(overrides: IAccountOverrides = {}): Account {
  const login = overrides.login ?? 'monalisa'

  return new Account(
    login,
    overrides.endpoint ?? getDotComAPIEndpoint(),
    overrides.token ?? 'token',
    [],
    '',
    overrides.id ?? 1,
    overrides.name ?? login,
    'free'
  )
}

function createAccountsStore(): AccountsStore {
  return new AccountsStore(new InMemoryStore(), new AsyncInMemoryStore())
}

function createDeferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolveValue: ((value: T) => void) | null = null
  const promise = new Promise<T>(resolve => {
    resolveValue = resolve
  })

  if (resolveValue === null) {
    throw new Error('Deferred promise resolver was not initialized')
  }

  return { promise, resolve: resolveValue }
}

function createCopilotStoreWithModels(
  getModels: (
    account: Account
  ) => ReadonlyArray<Model> | Promise<ReadonlyArray<Model>>
): {
  readonly accountsStore: AccountsStore
  readonly store: CopilotStore
  readonly createClientAccounts: ReadonlyArray<Account>
} {
  const accountsStore = createAccountsStore()
  const store = new CopilotStore(accountsStore)
  const createClientAccounts: Array<Account> = []
  const testableStore = store as unknown as ITestableCopilotStore

  testableStore.fetchModelsFromBackend = async account => {
    createClientAccounts.push(account)
    return getModels(account)
  }

  return { accountsStore, store, createClientAccounts }
}

function createCopilotStoreWithQuotaSnapshots(
  quotaSnapshots: Readonly<Record<string, TestQuotaSnapshot | undefined>>,
  onFetch: () => Promise<void> = async () => {}
): {
  readonly accountsStore: AccountsStore
  readonly store: CopilotStore
  readonly fetchAccounts: ReadonlyArray<Account>
} {
  const accountsStore = createAccountsStore()
  const store = new CopilotStore(accountsStore)
  const fetchAccounts: Array<Account> = []
  const testableStore = store as unknown as ITestableQuotaCopilotStore

  testableStore.fetchQuotaSnapshotsFromBackend = async account => {
    fetchAccounts.push(account)
    await onFetch()
    return quotaSnapshots as unknown as Record<string, Record<string, unknown>>
  }

  return { accountsStore, store, fetchAccounts }
}

function makeQuotaSnapshot(): AccountQuotaSnapshot {
  return {
    isUnlimitedEntitlement: false,
    entitlementRequests: 100,
    usedRequests: 25,
    usageAllowedWithExhaustedQuota: false,
    remainingPercentage: 75,
    overage: 0,
    overageAllowedWithExhaustedQuota: false,
  }
}

function makeModel(
  overrides: Partial<Model> & Pick<Model, 'id' | 'name'>
): Model {
  return {
    capabilities: {
      supports: { vision: false, reasoningEffort: false },
      limits: { max_context_window_tokens: 128000 },
    },
    ...overrides,
  }
}


function assertCommitMessageGenerationCancelled(error: unknown): boolean {
  assert.ok(error instanceof CommitMessageGenerationCancelledError)
  return true
}


describe('Copilot runtime availability', () => {
  it('uses the host runtime probe', async () => {
    const capability = {
      available: true,
      reason: 'runtime at /runtime/copilot-runtime',
      runtime_path: '/runtime/copilot-runtime',
      sdk_version: '1.0.27-preview.1',
      min_protocol_version: 3,
    }
    const copilotProbe = vi.fn().mockResolvedValue(capability)
    overrideBackendForTests({ copilotProbe } as unknown as BackendClient)
    try {
      const store = new CopilotStore(createAccountsStore())
      assert.strictEqual(await store.isAssistedCommitRuntimeAvailable(), true)
      copilotProbe.mockResolvedValue({ ...capability, available: false })
      assert.strictEqual(await store.isAssistedCommitRuntimeAvailable(), false)
      assert.strictEqual(copilotProbe.mock.calls.length, 2)
    } finally {
      overrideBackendForTests(null)
    }
  })
})

describe('getCopilotModelCacheKey', () => {
  it('uses account id and endpoint', () => {
    const account = makeAccount({
      id: 42,
      endpoint: 'https://api.github.example.com',
    })

    assert.strictEqual(
      getCopilotModelCacheKey(account),
      '42:https://api.github.example.com'
    )
  })

  it('differs when account id or endpoint differs', () => {
    const account = makeAccount({ id: 1 })
    const sameEndpointDifferentId = makeAccount({ id: 2 })
    const sameIdDifferentEndpoint = makeAccount({
      id: 1,
      endpoint: 'https://api.github.example.com',
    })

    assert.notStrictEqual(
      getCopilotModelCacheKey(account),
      getCopilotModelCacheKey(sameEndpointDifferentId)
    )
    assert.notStrictEqual(
      getCopilotModelCacheKey(account),
      getCopilotModelCacheKey(sameIdDifferentEndpoint)
    )
  })
})

describe('migrateCopilotModelSelectionsToAccounts', () => {
  it('copies legacy selections to every account and preserves overrides', () => {
    const account = makeAccount({ id: 1 })
    const otherAccount = makeAccount({ id: 2 })
    const legacySelections = {
      'commit-message-generation': 'legacy-commit',
      'conflict-resolution': 'legacy-conflict',
    } as const
    const selectionsByAccount = new Map([
      [
        getCopilotAccountCacheKey(account),
        { 'commit-message-generation': 'account-commit' },
      ],
    ])

    const migrated = migrateCopilotModelSelectionsToAccounts(
      legacySelections,
      selectionsByAccount,
      [account, otherAccount]
    )

    assert.deepStrictEqual(migrated.get(getCopilotAccountCacheKey(account)), {
      'commit-message-generation': 'account-commit',
      'conflict-resolution': 'legacy-conflict',
    })
    assert.deepStrictEqual(
      migrated.get(getCopilotAccountCacheKey(otherAccount)),
      legacySelections
    )
  })
})

describe('getCopilotGHHost', () => {
  it('returns undefined for GitHub.com accounts', () => {
    assert.strictEqual(getCopilotGHHost(makeAccount()), undefined)
  })

  it('returns the endpoint host for Enterprise accounts', () => {
    const account = makeAccount({
      endpoint: 'https://github.example.com:8443/api/v3',
    })

    assert.strictEqual(getCopilotGHHost(account), 'github.example.com:8443')
  })
})

describe('CopilotStore model cache', () => {
  let previousPreviewFeatures: string | undefined

  before(() => {
    previousPreviewFeatures = process.env[PreviewFeaturesEnv]
    process.env[PreviewFeaturesEnv] = '1'
  })

  after(() => {
    if (previousPreviewFeatures === undefined) {
      delete process.env[PreviewFeaturesEnv]
    } else {
      process.env[PreviewFeaturesEnv] = previousPreviewFeatures
    }
  })

  it('reuses cached models for the same account', async () => {
    const account = makeAccount()
    const models = [makeModel({ id: 'model-a', name: 'Model A' })]
    const { accountsStore, store, createClientAccounts } =
      createCopilotStoreWithModels(() => models)

    await accountsStore.addAccount(account)

    assert.strictEqual(await store.listModels(account), models)
    assert.strictEqual(store.getCachedModelList(account), models)
    assert.strictEqual(await store.listModels(account), models)
    assert.strictEqual(createClientAccounts.length, 1)
  })

  it('keeps separate model caches for different accounts', async () => {
    const dotComAccount = makeAccount({ id: 1, login: 'dotcom' })
    const enterpriseAccount = makeAccount({
      id: 1,
      login: 'enterprise',
      endpoint: 'https://github.example.com/api/v3',
    })
    const dotComModels = [makeModel({ id: 'dotcom', name: 'Dotcom' })]
    const enterpriseModels = [
      makeModel({ id: 'enterprise', name: 'Enterprise' }),
    ]
    const { accountsStore, store, createClientAccounts } =
      createCopilotStoreWithModels(account =>
        account.endpoint === dotComAccount.endpoint
          ? dotComModels
          : enterpriseModels
      )

    await accountsStore.addAccount(dotComAccount)
    await accountsStore.addAccount(enterpriseAccount)

    assert.strictEqual(await store.listModels(dotComAccount), dotComModels)
    assert.strictEqual(
      await store.listModels(enterpriseAccount),
      enterpriseModels
    )
    assert.strictEqual(store.getCachedModelList(dotComAccount), dotComModels)
    assert.strictEqual(
      store.getCachedModelList(enterpriseAccount),
      enterpriseModels
    )
    assert.strictEqual(createClientAccounts.length, 2)
  })

  it('deduplicates concurrent fetches for the same account', async () => {
    const account = makeAccount()
    const models = [makeModel({ id: 'model-a', name: 'Model A' })]
    const deferred = createDeferred<ReadonlyArray<Model>>()
    const { accountsStore, store, createClientAccounts } =
      createCopilotStoreWithModels(() => deferred.promise)

    await accountsStore.addAccount(account)

    const first = store.listModels(account)
    const second = store.listModels(account)

    assert.strictEqual(createClientAccounts.length, 1)

    deferred.resolve(models)

    assert.strictEqual(await first, models)
    assert.strictEqual(await second, models)
    assert.strictEqual(store.getCachedModelList(account), models)
  })

  it('clears cached models when the account is logged out', async () => {
    const account = makeAccount()
    const models = [makeModel({ id: 'model-a', name: 'Model A' })]
    const { accountsStore, store } = createCopilotStoreWithModels(() => models)

    await accountsStore.addAccount(account)
    assert.strictEqual(await store.listModels(account), models)
    assert.strictEqual(store.getCachedModelList(account), models)

    await accountsStore.removeAccount(account)

    assert.strictEqual(store.getCachedModelList(account), null)
    assert.strictEqual(await store.listModels(account), null)
  })

  it('does not restore cached models when an in-flight fetch resolves after logout', async () => {
    const account = makeAccount()
    const models = [makeModel({ id: 'model-a', name: 'Model A' })]
    const deferred = createDeferred<ReadonlyArray<Model>>()
    const { accountsStore, store } = createCopilotStoreWithModels(
      () => deferred.promise
    )

    await accountsStore.addAccount(account)
    const fetch = store.listModels(account)

    await accountsStore.removeAccount(account)
    deferred.resolve(models)

    assert.strictEqual(await fetch, models)
    assert.strictEqual(store.getCachedModelList(account), null)
    assert.strictEqual(await store.listModels(account), null)
  })

  it('does not restore stale models when the account signs back in before an old fetch resolves', async () => {
    const account = makeAccount()
    const staleModels = [makeModel({ id: 'stale', name: 'Stale' })]
    const freshModels = [makeModel({ id: 'fresh', name: 'Fresh' })]
    const deferred = createDeferred<ReadonlyArray<Model>>()
    let fetchCount = 0
    const { accountsStore, store } = createCopilotStoreWithModels(() => {
      fetchCount++
      return fetchCount === 1 ? deferred.promise : freshModels
    })

    await accountsStore.addAccount(account)
    const staleFetch = store.listModels(account)

    await accountsStore.removeAccount(account)
    await accountsStore.addAccount(account)
    deferred.resolve(staleModels)

    assert.strictEqual(await staleFetch, staleModels)
    assert.strictEqual(store.getCachedModelList(account), null)
    assert.strictEqual(await store.listModels(account), freshModels)
    assert.strictEqual(store.getCachedModelList(account), freshModels)
  })
})

describe('CopilotStore quota snapshots', () => {
  let previousPreviewFeatures: string | undefined

  before(() => {
    previousPreviewFeatures = process.env[PreviewFeaturesEnv]
    process.env[PreviewFeaturesEnv] = '1'
  })

  after(() => {
    if (previousPreviewFeatures === undefined) {
      delete process.env[PreviewFeaturesEnv]
    } else {
      process.env[PreviewFeaturesEnv] = previousPreviewFeatures
    }
  })

  it('defaults missing token-based billing metadata without dropping snapshots', async () => {
    const account = makeAccount()
    const { accountsStore, store } = createCopilotStoreWithQuotaSnapshots({
      chat: { ...makeQuotaSnapshot(), tokenBasedBilling: true },
      completions: { ...makeQuotaSnapshot(), tokenBasedBilling: false },
      premium_interactions: makeQuotaSnapshot(),
      missing: undefined,
    })

    await accountsStore.addAccount(account)

    const snapshots = await store.getQuotaSnapshots(account)
    assert.strictEqual(snapshots?.size, 3)
    assert.strictEqual(snapshots?.get('chat')?.tokenBasedBilling, true)
    assert.strictEqual(snapshots?.get('completions')?.tokenBasedBilling, false)
    assert.strictEqual(
      snapshots?.get('premium_interactions')?.tokenBasedBilling,
      false
    )
    assert.strictEqual(snapshots?.has('missing'), false)
  })

  it('fetches quota through the host metadata operation for the selected account', async () => {
    const account = makeAccount()
    const { accountsStore, store, fetchAccounts } =
      createCopilotStoreWithQuotaSnapshots({ chat: makeQuotaSnapshot() })

    await accountsStore.addAccount(account)

    const snapshots = await store.getQuotaSnapshots(account)
    assert.strictEqual(snapshots?.size, 1)
    assert.deepStrictEqual(fetchAccounts, [account])
  })

  it('does not cache quota under a replacement sign-in while the host request is pending', async () => {
    const account = makeAccount()
    const { accountsStore, store, fetchAccounts } =
      createCopilotStoreWithQuotaSnapshots(
        { chat: makeQuotaSnapshot() },
        async () => {
          await accountsStore.removeAccount(account)
          await accountsStore.addAccount(account)
        }
      )
    await accountsStore.addAccount(account)

    const snapshots = await store.getQuotaSnapshots(account)
    assert.strictEqual(snapshots?.size, 1)
    assert.strictEqual((await store.getQuotaSnapshots(account))?.size, 1)
    assert.deepStrictEqual(fetchAccounts, [account, account])
  })
})

describe('CopilotStore commit message generation cancellation', () => {
  let previousPreviewFeatures: string | undefined

  before(() => {
    previousPreviewFeatures = process.env[PreviewFeaturesEnv]
    process.env[PreviewFeaturesEnv] = '1'
  })

  after(() => {
    if (previousPreviewFeatures === undefined) {
      delete process.env[PreviewFeaturesEnv]
    } else {
      process.env[PreviewFeaturesEnv] = previousPreviewFeatures
    }
  })

  it('honors already-aborted generation before requiring account credentials', async () => {
    const account = makeAccount()
    const { store, createClientAccounts } = createCopilotStoreWithModels(
      () => []
    )
    const controller = new AbortController()
    controller.abort()

    await assert.rejects(
      store.generateCommitMessage(
        account,
        'diff --git a/file b/file',
        '/path/to/repository',
        null,
        [],
        controller.signal
      ),
      assertCommitMessageGenerationCancelled
    )
    assert.strictEqual(createClientAccounts.length, 0)
  })

  it('does not create a commit-message client after cancellation during model resolution', async () => {
    const account = makeAccount()
    const models = [makeModel({ id: DefaultCopilotModel, name: 'Default' })]
    const deferred = createDeferred<ReadonlyArray<Model>>()
    const { accountsStore, store, createClientAccounts } =
      createCopilotStoreWithModels(() => deferred.promise)

    await accountsStore.addAccount(account)

    const controller = new AbortController()
    const generation = store.generateCommitMessage(
      account,
      'diff --git a/file b/file',
      '/path/to/repository',
      null,
      [],
      controller.signal
    )

    const sharedDiscovery = store.listModels(account)
    let cancelled = false
    const cancellation = assert
      .rejects(generation, assertCommitMessageGenerationCancelled)
      .then(() => {
        cancelled = true
      })
    controller.abort()
    try {
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(cancelled, true)
    } finally {
      deferred.resolve(models)
      await cancellation
    }

    assert.strictEqual(await sharedDiscovery, models)
    assert.strictEqual(createClientAccounts.length, 1)
  })



})

describe('getLowestReasoningEffort', () => {
  it('returns undefined when model has no supported reasoning efforts', () => {
    const model = makeModel({ id: 'a', name: 'A' })
    assert.strictEqual(getLowestReasoningEffort(model), undefined)
  })

  it('returns undefined when supportedReasoningEfforts is empty', () => {
    const model = makeModel({
      id: 'a',
      name: 'A',
      supportedReasoningEfforts: [],
    })
    assert.strictEqual(getLowestReasoningEffort(model), undefined)
  })

  it('returns low when it is the only supported effort', () => {
    const model = makeModel({
      id: 'a',
      name: 'A',
      supportedReasoningEfforts: ['low'],
    })
    assert.strictEqual(getLowestReasoningEffort(model), 'low')
  })

  it('returns low when multiple efforts are supported', () => {
    const model = makeModel({
      id: 'a',
      name: 'A',
      supportedReasoningEfforts: ['medium', 'high', 'low'],
    })
    assert.strictEqual(getLowestReasoningEffort(model), 'low')
  })

  it('returns medium when low is not supported', () => {
    const model = makeModel({
      id: 'a',
      name: 'A',
      supportedReasoningEfforts: ['high', 'medium'],
    })
    assert.strictEqual(getLowestReasoningEffort(model), 'medium')
  })

  it('returns xhigh when it is the only supported effort', () => {
    const model = makeModel({
      id: 'a',
      name: 'A',
      supportedReasoningEfforts: ['xhigh'],
    })
    assert.strictEqual(getLowestReasoningEffort(model), 'xhigh')
  })
})

describe('getSupportedReasoningEffort', () => {
  it('returns undefined when the model supports no reasoning efforts', () => {
    const model = makeModel({ id: 'a', name: 'A' })
    assert.strictEqual(getSupportedReasoningEffort(model, 'medium'), undefined)
  })

  it('returns the preferred effort when the model supports it', () => {
    const model = makeModel({
      id: 'a',
      name: 'A',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    })
    assert.strictEqual(getSupportedReasoningEffort(model, 'medium'), 'medium')
  })

  it('falls back to the lowest supported effort when preferred is unsupported', () => {
    const model = makeModel({
      id: 'a',
      name: 'A',
      supportedReasoningEfforts: ['high', 'xhigh'],
    })
    assert.strictEqual(getSupportedReasoningEffort(model, 'medium'), 'high')
  })
})

describe('getPreferredDefaultModel', () => {
  it('returns null for an empty model list', () => {
    assert.strictEqual(getPreferredDefaultModel([]), null)
  })

  it('returns the default model when it is in the list', () => {
    const defaultModel = makeModel({
      id: DefaultCopilotModel,
      name: 'Auto',
      billing: { multiplier: 1 },
    })
    const other = makeModel({
      id: 'other-model',
      name: 'Other',
      billing: { multiplier: 0.5 },
    })
    // Even though 'other' is cheaper, the default model is preferred
    const result = getPreferredDefaultModel([other, defaultModel])
    assert.strictEqual(result, defaultModel)
  })

  it('falls back to the cheapest model by billing multiplier', () => {
    const expensive = makeModel({
      id: 'expensive',
      name: 'Expensive',
      billing: { multiplier: 10 },
    })
    const cheap = makeModel({
      id: 'cheap',
      name: 'Cheap',
      billing: { multiplier: 0.1 },
    })
    const mid = makeModel({
      id: 'mid',
      name: 'Mid',
      billing: { multiplier: 2 },
    })
    const result = getPreferredDefaultModel([expensive, mid, cheap])
    assert.strictEqual(result, cheap)
  })

  it('falls back to the cheapest model by token prices', () => {
    const expensive = makeModel({
      id: 'expensive',
      name: 'Expensive',
      billing: {
        tokenPrices: {
          batchSize: 1000000,
          cachePrice: 500,
          inputPrice: 2000,
          outputPrice: 5000,
        },
      },
    })
    const cheap = makeModel({
      id: 'cheap',
      name: 'Cheap',
      billing: {
        tokenPrices: {
          batchSize: 1000000,
          cachePrice: 20,
          inputPrice: 200,
          outputPrice: 1200,
        },
      },
    })
    const mid = makeModel({
      id: 'mid',
      name: 'Mid',
      billing: {
        tokenPrices: {
          batchSize: 1000000,
          cachePrice: 100,
          inputPrice: 1000,
          outputPrice: 2500,
        },
      },
    })
    const result = getPreferredDefaultModel([expensive, mid, cheap])
    assert.strictEqual(result, cheap)
  })

  it('normalizes token price costs by batch size', () => {
    const smallerBatch = makeModel({
      id: 'smaller-batch',
      name: 'Smaller Batch',
      billing: {
        tokenPrices: {
          batchSize: 1000,
          inputPrice: 10,
          outputPrice: 10,
        },
      },
    })
    const largerBatch = makeModel({
      id: 'larger-batch',
      name: 'Larger Batch',
      billing: {
        tokenPrices: {
          batchSize: 1000000,
          inputPrice: 100,
          outputPrice: 100,
        },
      },
    })
    const result = getPreferredDefaultModel([smallerBatch, largerBatch])
    assert.strictEqual(result, largerBatch)
  })

  it('treats models without billing info as most expensive', () => {
    const noBilling = makeModel({
      id: 'no-billing',
      name: 'No Billing',
    })
    const withBilling = makeModel({
      id: 'with-billing',
      name: 'With Billing',
      billing: { multiplier: 5 },
    })
    const result = getPreferredDefaultModel([noBilling, withBilling])
    assert.strictEqual(result, withBilling)
  })

  it('returns the single model when only one is available', () => {
    const only = makeModel({
      id: 'only-model',
      name: 'Only Model',
      billing: { multiplier: 3 },
    })
    const result = getPreferredDefaultModel([only])
    assert.strictEqual(result, only)
  })

  it('prefers default model regardless of billing cost', () => {
    const defaultModel = makeModel({
      id: DefaultCopilotModel,
      name: 'Auto',
      billing: { multiplier: 100 },
    })
    const cheapModel = makeModel({
      id: 'cheap',
      name: 'Cheap',
      billing: { multiplier: 0.01 },
    })
    const result = getPreferredDefaultModel([cheapModel, defaultModel])
    assert.strictEqual(result, defaultModel)
  })

  it('treats models without token prices as most expensive in usage billing', () => {
    const noBilling = makeModel({
      id: 'no-billing',
      name: 'No Billing',
    })
    const withBilling = makeModel({
      id: 'with-billing',
      name: 'With Billing',
      billing: {
        tokenPrices: {
          batchSize: 1000000,
          inputPrice: 500,
          outputPrice: 1000,
        },
      },
    })
    const result = getPreferredDefaultModel([noBilling, withBilling])
    assert.strictEqual(result, withBilling)
  })

  it('treats models with incomplete token prices as most expensive in usage billing', () => {
    const incomplete = makeModel({
      id: 'incomplete',
      name: 'Incomplete',
      billing: {
        tokenPrices: {
          batchSize: 1000000,
          inputPrice: 1,
        },
      },
    })
    const complete = makeModel({
      id: 'complete',
      name: 'Complete',
      billing: {
        tokenPrices: {
          batchSize: 1000000,
          inputPrice: 100,
          outputPrice: 100,
        },
      },
    })

    const result = getPreferredDefaultModel([incomplete, complete])
    assert.strictEqual(result, complete)
  })
})
