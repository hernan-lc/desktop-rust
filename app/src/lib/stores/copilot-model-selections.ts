/**
 * Persistence and hygiene for per-account Copilot model selections.
 * Pure transformations extracted from AppStore — state ownership stays
 * with the caller; these functions only read/write localStorage and
 * compute new values.
 */
import type { Account } from '../../models/account'
import type { Model } from '../copilot/types'
import { IBYOKProvider, parseModelKey } from '../copilot/byok'
import {
  migrateCopilotModelSelectionsToAccounts,
  type CopilotModelSelections,
  type CopilotModelSelectionsByAccount,
  type CopilotFeature,
} from './copilot-store'

const selectedCopilotModelsKey = 'selected-copilot-models'
const selectedCopilotModelsByAccountKey = 'selected-copilot-models-by-account'

/** Read the pre-migration global selections, ignoring invalid payloads. */
export function loadLegacyCopilotModelSelections(): CopilotModelSelections {
  const raw = localStorage.getItem(selectedCopilotModelsKey)
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        return parsed as CopilotModelSelections
      }
    } catch {
      // fall through to migration
    }
  }

  return {}
}

/** Read the persisted per-account selections, ignoring invalid payloads. */
export function loadCopilotModelSelectionsByAccount(): CopilotModelSelectionsByAccount {
  const raw = localStorage.getItem(selectedCopilotModelsByAccountKey)
  if (raw === null) {
    return new Map()
  }

  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null) {
      return new Map(Object.entries(parsed)) as CopilotModelSelectionsByAccount
    }
  } catch {
    // Ignore invalid persisted selections.
  }

  return new Map()
}

/** Persist the per-account selections, removing the key when empty. */
export function saveCopilotModelSelectionsByAccount(
  selections: CopilotModelSelectionsByAccount
): void {
  if (selections.size === 0) {
    localStorage.removeItem(selectedCopilotModelsByAccountKey)
    return
  }

  localStorage.setItem(
    selectedCopilotModelsByAccountKey,
    JSON.stringify(Object.fromEntries(selections))
  )
}

/**
 * Fold any legacy global selections into the per-account map and clear the
 * legacy key. Returns the merged map when a migration happened, undefined
 * when there was nothing to migrate. The legacy key is always removed,
 * matching the original inline behavior.
 */
export function migrateCopilotModelSelections(
  current: CopilotModelSelectionsByAccount,
  accounts: ReadonlyArray<Account>
): CopilotModelSelectionsByAccount | undefined {
  const legacySelections = loadLegacyCopilotModelSelections()
  const migrated =
    Object.keys(legacySelections).length > 0
      ? migrateCopilotModelSelectionsToAccounts(
          legacySelections,
          current,
          accounts
        )
      : undefined

  localStorage.removeItem(selectedCopilotModelsKey)
  return migrated
}

/** Drop selections referencing unknown BYOK or Copilot models. */
export function scrubCopilotModelSelections(
  selections: CopilotModelSelections,
  byokProviders: ReadonlyArray<IBYOKProvider>,
  copilotModels?: ReadonlyArray<Model> | null
): CopilotModelSelections {
  const updated: CopilotModelSelections = {}

  for (const [feature, raw] of Object.entries(selections)) {
    if (raw === undefined) {
      continue
    }
    const key = parseModelKey(raw)
    if (key.kind === 'byok') {
      const provider = byokProviders.find(p => p.id === key.providerId)
      if (
        provider === undefined ||
        !provider.models.some(m => m.id === key.modelId)
      ) {
        continue
      }
    } else if (
      key.kind === 'copilot' &&
      key.modelId !== '' &&
      copilotModels !== undefined &&
      copilotModels !== null &&
      !copilotModels.some(m => m.id === key.modelId)
    ) {
      continue
    }
    updated[feature as CopilotFeature] = raw
  }

  return Object.keys(updated).length === Object.keys(selections).length
    ? selections
    : updated
}

/**
 * Scrub every account's selections against its known models. Returns the
 * cleaned map when anything changed, undefined when nothing did.
 */
export function scrubMissingCopilotModelSelections(
  selectedByAccount: CopilotModelSelectionsByAccount,
  copilotModelsByAccount: ReadonlyMap<string, ReadonlyArray<Model> | null>,
  byokProviders: ReadonlyArray<IBYOKProvider>
): CopilotModelSelectionsByAccount | undefined {
  const selectionsByAccount = new Map<string, CopilotModelSelections>()

  for (const [accountKey, selections] of selectedByAccount) {
    const updated = scrubCopilotModelSelections(
      selections,
      byokProviders,
      copilotModelsByAccount.get(accountKey)
    )
    if (Object.keys(updated).length > 0) {
      selectionsByAccount.set(accountKey, updated)
    }
  }

  const changed =
    selectionsByAccount.size !== selectedByAccount.size ||
    [...selectionsByAccount].some(
      ([key, selections]) => selections !== selectedByAccount.get(key)
    )

  return changed
    ? (selectionsByAccount as CopilotModelSelectionsByAccount)
    : undefined
}
