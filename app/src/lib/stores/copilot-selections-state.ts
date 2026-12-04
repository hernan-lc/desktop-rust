/**
 * Copilot model-selections state: the per-account selection map and all
 * operations that mutate it, extracted from AppStore as the third
 * state-owning slice of the copilot vertical. Persistence itself lives in
 * the pure copilot-model-selections functions; this class orchestrates
 * state, persistence, and emission.
 */
import type { Account } from '../../models/account'
import type { Model } from '../copilot/types'
import type { IBYOKProvider } from '../copilot/byok'
import {
  getCopilotAccountCacheKey,
  type CopilotModelSelections,
  type CopilotModelSelectionsByAccount,
  type CopilotFeature,
} from './copilot-store'
import {
  loadCopilotModelSelectionsByAccount,
  saveCopilotModelSelectionsByAccount,
  migrateCopilotModelSelections,
  scrubMissingCopilotModelSelections,
} from './copilot-model-selections'

export class CopilotSelectionsState {
  private selectionsByAccount: CopilotModelSelectionsByAccount = new Map()

  public constructor(
    private readonly accounts: () => ReadonlyArray<Account>,
    private readonly copilotModelsByAccount: () => ReadonlyMap<
      string,
      ReadonlyArray<Model> | null
    >,
    private readonly byokProviders: () => ReadonlyArray<IBYOKProvider>,
    private readonly emitUpdate: () => void
  ) {}

  /** The current selections map, exposed for state projection. */
  public get byAccount(): CopilotModelSelectionsByAccount {
    return this.selectionsByAccount
  }

  /** Initial load from persistence; performed once at startup. */
  public initialize(): void {
    this.selectionsByAccount = loadCopilotModelSelectionsByAccount()
    this.migrate()
  }

  // TODO: to be removed after the migration period. Now Copilot models are
  // stored per account, not globally.
  private migrate(): void {
    const migrated = migrateCopilotModelSelections(
      this.selectionsByAccount,
      this.accounts()
    )
    if (migrated !== undefined) {
      this.selectionsByAccount = migrated
      saveCopilotModelSelectionsByAccount(migrated)
    }
  }

  public getSelected(account: Account): CopilotModelSelections {
    return (
      this.selectionsByAccount.get(getCopilotAccountCacheKey(account)) ?? {}
    )
  }

  /** Update one feature's selection for an account; no-op when unchanged. */
  public setSelectedModel(
    account: Account,
    feature: CopilotFeature,
    model: string | null
  ): void {
    const accountKey = getCopilotAccountCacheKey(account)
    const currentSelections = this.selectionsByAccount.get(accountKey) ?? {}
    const current = currentSelections[feature] ?? null
    if (model === current) {
      return
    }

    const updatedSelections = { ...currentSelections }
    if (model === null) {
      delete updatedSelections[feature]
    } else {
      updatedSelections[feature] = model
    }

    const updatedByAccount = new Map(this.selectionsByAccount)
    if (Object.keys(updatedSelections).length === 0) {
      updatedByAccount.delete(accountKey)
    } else {
      updatedByAccount.set(accountKey, updatedSelections)
    }
    this.selectionsByAccount = updatedByAccount
    saveCopilotModelSelectionsByAccount(this.selectionsByAccount)
    this.emitUpdate()
  }

  /** Replace the full map (Preferences save path), scrubbing stale models. */
  public setAll(modelsByAccount: CopilotModelSelectionsByAccount): void {
    this.selectionsByAccount = new Map(
      [...modelsByAccount].map(([key, models]) => [key, { ...models }])
    )
    // The Preferences dialog keeps its own copy of the selections in
    // component state. If the user deletes/edits a BYOK provider through
    // the popup stack while the dialog is open, that local copy can still
    // reference a model that no longer exists; scrub on save so we never
    // resurrect a stale selection.
    this.scrubMissing()
    saveCopilotModelSelectionsByAccount(this.selectionsByAccount)
    this.emitUpdate()
  }

  /** Drop selections referencing models that no longer exist. */
  public scrubMissing(): void {
    const scrubbed = scrubMissingCopilotModelSelections(
      this.selectionsByAccount,
      this.copilotModelsByAccount(),
      this.byokProviders()
    )
    if (scrubbed !== undefined) {
      this.selectionsByAccount = scrubbed
      saveCopilotModelSelectionsByAccount(scrubbed)
    }
  }
}
