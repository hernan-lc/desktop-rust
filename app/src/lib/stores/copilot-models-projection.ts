/**
 * Copilot model-list projection: mirrors the CopilotStore model cache into
 * synchronous per-account state for UI consumption. Parallel to the quota
 * projection; both are state-owning slices of the copilot vertical
 * extracted from AppStore.
 */
import type { Account } from '../../models/account'
import type { Model } from '../copilot/types'
import {
  getCopilotAccountCacheKey,
  type CopilotModelsByAccount,
  type CopilotStore,
} from './copilot-store'

export class CopilotModelsProjection {
  private modelsByAccount: CopilotModelsByAccount = new Map()

  public constructor(
    private readonly copilotStore: CopilotStore,
    private readonly settingsAccounts: () => ReadonlyArray<Account>,
    private readonly emitUpdate: () => void,
    private readonly scrubMissingSelections: () => void
  ) {}

  /** The current per-account model-list mirror, exposed for state projection. */
  public get byAccount(): CopilotModelsByAccount {
    return this.modelsByAccount
  }

  public syncFromCache(): void {
    const accounts = this.settingsAccounts()
    const copilotModelsByAccount = new Map<
      string,
      ReadonlyArray<Model> | null
    >()

    for (const account of accounts) {
      copilotModelsByAccount.set(
        getCopilotAccountCacheKey(account),
        this.copilotStore.getCachedModelList(account)
      )
    }

    this.modelsByAccount = copilotModelsByAccount
  }

  public updateForCurrentAccount(): void {
    const accounts = this.settingsAccounts()

    if (
      accounts.length === 0 ||
      accounts.every(
        account => this.copilotStore.getCachedModelList(account) !== null
      )
    ) {
      return
    }

    this.fetchForCurrentAccounts().catch(e => {
      log.warn(
        'AppStore: Failed to fetch Copilot models after account update',
        e
      )
    })
  }

  public async fetchForCurrentAccounts(): Promise<void> {
    const accounts = this.settingsAccounts()
    if (accounts.length === 0) {
      this.modelsByAccount = new Map()
      this.emitUpdate()
      return
    }

    const copilotModelsByAccount = new Map(this.modelsByAccount)

    for (const account of accounts) {
      const models = await this.copilotStore.listModels(account)
      const key = getCopilotAccountCacheKey(account)
      copilotModelsByAccount.set(key, models === null ? null : [...models])
    }

    this.modelsByAccount = copilotModelsByAccount
    if ([...copilotModelsByAccount.values()].some(models => models !== null)) {
      this.scrubMissingSelections()
    }
    this.emitUpdate()
  }
}
