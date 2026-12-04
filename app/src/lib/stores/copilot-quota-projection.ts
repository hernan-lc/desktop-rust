/**
 * Copilot quota-snapshot projection: mirrors the CopilotStore cache into
 * synchronous per-account state for UI consumption. Extracted from AppStore
 * as the first state-owning slice of the copilot vertical — the projection
 * owns the mirror, AppStore owns the emission wiring.
 */
import type { Account } from '../../models/account'
import {
  getCopilotAccountCacheKey,
  type CopilotQuotaSnapshots,
  type CopilotQuotaSnapshotsByAccount,
  type CopilotStore,
} from './copilot-store'

export class CopilotQuotaProjection {
  private snapshotsByAccount: CopilotQuotaSnapshotsByAccount = new Map()

  public constructor(
    private readonly copilotStore: CopilotStore,
    private readonly settingsAccounts: () => ReadonlyArray<Account>,
    private readonly emitUpdate: () => void
  ) {}

  /** The current per-account snapshot mirror, exposed for state projection. */
  public get byAccount(): CopilotQuotaSnapshotsByAccount {
    return this.snapshotsByAccount
  }

  public syncFromCache(): void {
    const accounts = this.settingsAccounts()
    const copilotQuotaSnapshotsByAccount = new Map<
      string,
      CopilotQuotaSnapshots | null
    >()

    for (const account of accounts) {
      copilotQuotaSnapshotsByAccount.set(
        getCopilotAccountCacheKey(account),
        this.copilotStore.getCachedQuotaSnapshots(account)
      )
    }

    this.snapshotsByAccount = copilotQuotaSnapshotsByAccount
  }

  public updateForCurrentAccount(): void {
    const accounts = this.settingsAccounts()

    if (
      accounts.length === 0 ||
      accounts.every(
        account => this.copilotStore.getCachedQuotaSnapshots(account) !== null
      )
    ) {
      return
    }

    this.fetchForCurrentAccounts().catch(e => {
      log.warn(
        'AppStore: Failed to fetch Copilot quota snapshots after account update',
        e
      )
    })
  }

  public async fetchForCurrentAccounts(): Promise<void> {
    const accounts = this.settingsAccounts()
    if (accounts.length === 0) {
      this.snapshotsByAccount = new Map()
      this.emitUpdate()
      return
    }

    const copilotQuotaSnapshotsByAccount = new Map(this.snapshotsByAccount)

    for (const account of accounts) {
      copilotQuotaSnapshotsByAccount.set(
        getCopilotAccountCacheKey(account),
        await this.copilotStore.getQuotaSnapshots(account)
      )
    }

    this.snapshotsByAccount = copilotQuotaSnapshotsByAccount
    this.emitUpdate()
  }
}
