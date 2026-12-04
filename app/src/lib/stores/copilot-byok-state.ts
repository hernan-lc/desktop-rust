/**
 * BYOK provider state: the user-configured provider list and its CRUD
 * operations, extracted from AppStore as the fourth state-owning slice of
 * the copilot vertical. Keychain writes are ordered before state mutation
 * exactly as the original inline logic — a failing secret write must never
 * strand a provider without credentials.
 */
import {
  type IBYOKProvider,
  loadBYOKProviders,
  saveBYOKProviders,
  setBYOKSecret,
  deleteBYOKSecret,
} from '../copilot/byok'

export class CopilotByokState {
  private providers: ReadonlyArray<IBYOKProvider> = []

  public constructor(
    private readonly invalidateProvider: (id: string) => void,
    private readonly scrubMissingSelections: () => void,
    private readonly emitUpdate: () => void
  ) {}

  /** The current provider list, exposed for state projection. */
  public get all(): ReadonlyArray<IBYOKProvider> {
    return this.providers
  }

  /** Initial load from persistence; performed once at startup. */
  public initialize(): void {
    this.providers = loadBYOKProviders()
  }

  public async addProvider(
    provider: IBYOKProvider,
    secret: string | null
  ): Promise<void> {
    // Write the secret first so a keychain failure doesn't leave a provider
    // in localStorage without its credentials.
    if (secret !== null && secret.length > 0) {
      await setBYOKSecret(provider.id, secret)
    }

    this.providers = [...this.providers, provider]
    saveBYOKProviders(this.providers)

    this.emitUpdate()
  }

  /**
   * Updates a BYOK provider in place. Pass `secret = undefined` to leave the
   * stored secret untouched, `null` to clear it, or a string to overwrite it.
   */
  public async updateProvider(
    provider: IBYOKProvider,
    secret: string | null | undefined
  ): Promise<void> {
    const idx = this.providers.findIndex(p => p.id === provider.id)
    if (idx === -1) {
      // Treat as add to keep the call idempotent from the UI's perspective.
      return this.addProvider(provider, secret ?? null)
    }
    this.invalidateProvider(provider.id)

    // Apply the keychain change first; if it throws, the persisted provider
    // and its in-memory copy stay consistent with the existing secret.
    if (secret === null) {
      await deleteBYOKSecret(provider.id)
    } else if (secret !== undefined && secret.length > 0) {
      await setBYOKSecret(provider.id, secret)
    }

    const updated = [...this.providers]
    updated[idx] = provider
    this.providers = updated
    saveBYOKProviders(this.providers)

    // If the user removed the model that was selected for any feature, fall
    // back to the default for that feature.
    this.scrubMissingSelections()

    this.emitUpdate()
  }

  public async deleteProvider(id: string): Promise<void> {
    if (!this.providers.some(p => p.id === id)) {
      return
    }
    this.invalidateProvider(id)

    // Purge the secret first; on failure we keep the provider visible so the
    // user can retry rather than ending up with an orphaned keychain entry
    // and no UI to manage it.
    await deleteBYOKSecret(id)

    this.providers = this.providers.filter(p => p.id !== id)
    saveBYOKProviders(this.providers)

    this.scrubMissingSelections()

    this.emitUpdate()
  }
}
