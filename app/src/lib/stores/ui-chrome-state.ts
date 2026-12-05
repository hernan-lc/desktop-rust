import { Foldout, FoldoutType } from '../app-state'
import { Banner, BannerType } from '../../models/banner'
import { AppMenu, IMenu } from '../../models/app-menu'
import { resizableComponentClass } from '../../ui/resizable'
import { DragElement } from '../../models/drag-drop'
import { ILastThankYou } from '../../models/last-thank-you'
import { getObject, setObject } from '../local-storage'
import { hasShownWelcomeFlow, markWelcomeFlowComplete } from '../welcome'

const lastThankYouKey = 'version-and-users-of-last-thank-you'

/** Transient application chrome state: foldouts, banners and menu highlights. */
export class UiChromeState {
  public currentFoldout: Foldout | null = null
  public currentBanner: Banner | null = null
  public appMenu: AppMenu | null = null
  public highlightAccessKeys = false
  public isUpdateAvailableBannerVisible = false
  public isUpdateShowcaseVisible = false
  public resizablePaneActive = false
  public focusCommitMessage = false
  public currentDragElement: DragElement | null = null
  public showWelcomeFlow = false
  public lastThankYou: ILastThankYou | undefined

  public constructor(
    private readonly emitUpdate: () => void,
    private readonly updateResizableConstraints: () => void,
    private readonly startRepositoryIndicators: () => void,
    private readonly repositoryIndicatorsEnabled: () => boolean,
    private readonly recordWelcomeWizardTerminated: () => void
  ) {}

  public async showFoldout(foldout: Foldout): Promise<void> {
    this.currentFoldout = foldout

    // Showing the worktree foldout makes the worktree dropdown visible even
    // when there are no linked worktrees, so the toolbar width allocation has
    // to be recalculated to reserve space for it.
    if (foldout.type === FoldoutType.Worktree) {
      this.updateResizableConstraints()
    }

    this.emitUpdate()

    // If the user is opening the repository list and we haven't yet
    // started to refresh the repository indicators let's do so.
    if (
      foldout.type === FoldoutType.Repository &&
      this.repositoryIndicatorsEnabled()
    ) {
      // N.B: RepositoryIndicatorUpdater.prototype.start is
      // idempotent.
      this.startRepositoryIndicators()
    }

    return Promise.resolve()
  }

  public async closeCurrentFoldout(): Promise<void> {
    return this.closeFoldout()
  }

  public async closeFoldout(foldout?: FoldoutType): Promise<void> {
    if (this.currentFoldout == null) {
      return Promise.resolve()
    }

    if (foldout !== undefined && this.currentFoldout.type !== foldout) {
      return Promise.resolve()
    }

    const wasWorktreeFoldout = this.currentFoldout.type === FoldoutType.Worktree

    this.currentFoldout = null

    if (wasWorktreeFoldout) {
      this.updateResizableConstraints()
    }

    this.emitUpdate()
    return Promise.resolve()
  }

  public initializeWelcomeFlow(): void {
    this.showWelcomeFlow = !hasShownWelcomeFlow()
  }

  public endWelcomeFlow(): Promise<void> {
    this.showWelcomeFlow = false
    this.emitUpdate()

    markWelcomeFlowComplete()
    this.recordWelcomeWizardTerminated()

    return Promise.resolve()
  }

  public loadLastThankYou(): void {
    this.lastThankYou = getObject<ILastThankYou>(lastThankYouKey)
  }

  public setLastThankYou(lastThankYou: ILastThankYou): void {
    // don't update if same length and same version (assumption
    // is that update will be either adding a user or updating version)
    const sameVersion =
      this.lastThankYou !== undefined &&
      this.lastThankYou.version === lastThankYou.version

    const sameNumCheckedUsers =
      this.lastThankYou !== undefined &&
      this.lastThankYou.checkedUsers.length === lastThankYou.checkedUsers.length

    if (sameVersion && sameNumCheckedUsers) {
      return
    }

    setObject(lastThankYouKey, lastThankYou)
    this.lastThankYou = lastThankYou

    this.emitUpdate()
  }

  public setCommitMessageFocus(focus: boolean): void {
    if (this.focusCommitMessage !== focus) {
      this.focusCommitMessage = focus
      this.emitUpdate()
    }
  }

  public async setDragElement(dragElement: DragElement | null): Promise<void> {
    this.currentDragElement = dragElement
    this.emitUpdate()
  }

  public isResizePaneActive(): boolean {
    if (document.activeElement === null) {
      return false
    }

    const appMenuBar = document.getElementById('app-menu-bar')

    // Don't track windows menu items as focused elements for keeping
    // track of recently focused elements we want to act upon
    if (appMenuBar?.contains(document.activeElement)) {
      return this.resizablePaneActive
    }

    return (
      document.activeElement.closest(`.${resizableComponentClass}`) !== null
    )
  }

  public appFocusedElementChanged(): void {
    const resizablePaneActive = this.isResizePaneActive()

    if (resizablePaneActive !== this.resizablePaneActive) {
      this.resizablePaneActive = resizablePaneActive
      this.emitUpdate()
    }
  }

  /** Set the global application menu from the main process. */
  public setAppMenu(menu: IMenu): Promise<void> {
    if (this.appMenu) {
      this.appMenu = this.appMenu.withMenu(menu)
    } else {
      this.appMenu = AppMenu.fromMenu(menu)
    }

    this.emitUpdate()
    return Promise.resolve()
  }

  public setAppMenuState(update: (appMenu: AppMenu) => AppMenu): Promise<void> {
    if (this.appMenu) {
      this.appMenu = update(this.appMenu)
      this.emitUpdate()
    }
    return Promise.resolve()
  }

  public async setAccessKeyHighlightState(highlight: boolean): Promise<void> {
    if (this.highlightAccessKeys !== highlight) {
      this.highlightAccessKeys = highlight
      this.emitUpdate()
    }

    return Promise.resolve()
  }

  public setUpdateBannerVisibility(visibility: boolean): void {
    this.isUpdateAvailableBannerVisible = visibility
    this.emitUpdate()
  }

  public setUpdateShowCaseVisibility(visibility: boolean): void {
    this.isUpdateShowcaseVisible = visibility
    this.emitUpdate()
  }

  public setBanner(state: Banner): void {
    this.currentBanner = state
    this.emitUpdate()
  }

  public clearBanner(bannerType?: BannerType): void {
    const { currentBanner } = this
    if (currentBanner === null) {
      return
    }

    if (bannerType !== undefined && currentBanner.type !== bannerType) {
      return
    }

    this.currentBanner = null
    this.emitUpdate()
  }
}
