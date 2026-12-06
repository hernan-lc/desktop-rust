import { AppStore } from '../../lib/stores/app-store'
import { Banner } from '../../models/banner'
import { Popup, PopupType } from '../../models/popup'
import { Repository } from '../../models/repository'
import { CommitStatusStore } from '../../lib/stores/commit-status-store'
import { RepositoryStateCache } from '../../lib/stores/repository-state-cache'
import { StatsStore } from '../../lib/stats'

/** Shared store dependencies and cross-layer operations of the Dispatcher. */
export abstract class DispatcherCore {
  public constructor(
    protected readonly appStore: AppStore,
    protected readonly repositoryStateManager: RepositoryStateCache,
    protected readonly statsStore: StatsStore,
    protected readonly commitStatusStore: CommitStatusStore
  ) {}

  public abstract postError(error: Error): Promise<void>

  /**
   * Refresh the repository. This would be used, e.g., when the app gains focus.
   */
  public refreshRepository(repository: Repository): Promise<void> {
    return this.appStore._refreshOrRecoverRepository(repository)
  }

  /** Show the popup. This will close any current popup. */
  public showPopup(popup: Popup): Promise<void> {
    return this.appStore._showPopup(popup)
  }

  /**
   * Close the current popup, if found
   *
   * @param popupType only close the popup if it matches this `PopupType`
   */
  public closePopup(popupType?: PopupType) {
    return this.appStore._closePopup(popupType)
  }

  /**
   * Set the banner state for the application
   */
  public setBanner(state: Banner) {
    return this.appStore._setBanner(state)
  }
}
