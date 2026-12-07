import * as React from 'react'
import {
  TransitionGroup,
  CSSTransitionWithWrapper,
} from './lib/react-transition-group-compat'
import { FoldoutType } from '../lib/app-state'
import { assertNever } from '../lib/fatal-error'
import { updateStore } from './lib/update-store'
import { TitleBar } from './window'
import { AppMenuBar } from './app-menu'
import { UpdateAvailable, renderBanner } from './banners'
import { CommitDragElement } from './drag-elements/commit-drag-element'
import { DragType } from '../models/drag-drop'
import type { AppRenderHost } from './app-render-host'
import { bannerTransitionTimeout } from './app-constants'

/**
 * Conditionally renders a menu bar. The menu bar is currently only rendered
 * on Windows.
 */
export function renderAppMenuBar(app: AppRenderHost) {
  // Native Windows uses the in-app menu bar. The loopback/gpuijs host has no
  // native menu either, so expose the same menu there; the Tao/Wry shell keeps
  // its platform menu outside the renderer.
  if (!__WIN32__ && (window as any).__desktop?.__transport !== 'ws') {
    return null
  }

  // Have we received an app menu from the main process yet?
  if (!app.state.appMenuState.length) {
    return null
  }

  // Don't render the menu bar during the welcome flow
  if (app.state.showWelcomeFlow) {
    return null
  }

  const currentFoldout = app.state.currentFoldout

  // AppMenuBar requires us to pass a strongly typed AppMenuFoldout state or
  // null if the AppMenu foldout is not currently active.
  const foldoutState =
    currentFoldout && currentFoldout.type === FoldoutType.AppMenu
      ? currentFoldout
      : null

  return (
    <AppMenuBar
      appMenu={app.state.appMenuState}
      dispatcher={app.props.dispatcher}
      highlightAppMenuAccessKeys={app.state.highlightAccessKeys}
      foldoutState={foldoutState}
      onLostFocus={app.onMenuBarLostFocus}
    />
  )
}

export function renderTitlebar(app: AppRenderHost) {
  const inFullScreen = app.state.windowState === 'full-screen'

  const menuBarActive =
    app.state.currentFoldout &&
    app.state.currentFoldout.type === FoldoutType.AppMenu

  // Linux normally uses the classic native menu. The loopback/gpuijs host has
  // no native menu, so it uses the same in-app menu bar as Windows instead.
  if (__LINUX__ && (window as any).__desktop?.__transport !== 'ws') {
    return null
  }

  // When we're in full-screen mode on Windows we only need to render
  // the title bar when the menu bar is active. On other platforms we
  // never render the title bar while in full-screen mode.
  if (inFullScreen) {
    if (!__WIN32__ || !menuBarActive) {
      return null
    }
  }

  const showAppIcon = __WIN32__ && !app.state.showWelcomeFlow
  const inWelcomeFlow = app.state.showWelcomeFlow
  const inNoRepositoriesView = app.inNoRepositoriesViewState()

  // The light title bar style should only be used while we're in
  // the welcome flow as well as the no-repositories blank slate
  // on macOS. The latter case has to do with the application menu
  // being part of the title bar on Windows. We need to render
  // the app menu in the no-repositories blank slate on Windows but
  // the menu doesn't support the light style at the moment so we're
  // forcing it to use the dark style.
  const titleBarStyle =
    inWelcomeFlow || (__DARWIN__ && inNoRepositoriesView) ? 'light' : 'dark'

  return (
    <TitleBar
      showAppIcon={showAppIcon}
      titleBarStyle={titleBarStyle}
      windowState={app.state.windowState}
      windowZoomFactor={app.state.windowZoomFactor}
    >
      {renderAppMenuBar(app)}
    </TitleBar>
  )
}

/**
 * Render the current drag element based on it's type. Used in conjunction
 * with the `Draggable` component.
 */
export function renderCurrentDragElement(
  app: AppRenderHost
): React.JSX.Element | null {
  const { currentDragElement, emoji } = app.state
  if (currentDragElement === null) {
    return null
  }

  const { gitHubRepository, commit, selectedCommits } = currentDragElement
  switch (currentDragElement.type) {
    case DragType.Commit:
      return (
        <CommitDragElement
          gitHubRepository={gitHubRepository}
          commit={commit}
          selectedCommits={selectedCommits}
          emoji={emoji}
          accounts={app.state.accounts}
        />
      )
    default:
      return assertNever(
        currentDragElement.type,
        `Unknown drag element type: ${currentDragElement}`
      )
  }
}

// we currently only render one banner at a time
export function renderAppBanner(app: AppRenderHost): React.JSX.Element | null {
  // The inset light title bar style without the toolbar
  // can't support banners at the moment. So for the
  // no-repositories blank slate we'll have to live without
  // them.
  if (app.inNoRepositoriesViewState()) {
    return null
  }

  let banner = null
  if (app.state.currentBanner !== null) {
    banner = renderBanner(
      app.state.currentBanner,
      app.props.dispatcher,
      app.onBannerDismissed
    )
  } else if (
    app.state.isUpdateAvailableBannerVisible ||
    app.state.isUpdateShowcaseVisible
  ) {
    banner = renderUpdateBanner(app)
  }
  return (
    <div role="alert" aria-atomic="false">
      <TransitionGroup>
        {banner && (
          <CSSTransitionWithWrapper
            classNames="banner"
            timeout={bannerTransitionTimeout}
          >
            {banner}
          </CSSTransitionWithWrapper>
        )}
      </TransitionGroup>
    </div>
  )
}

export function renderUpdateBanner(app: AppRenderHost) {
  return (
    <UpdateAvailable
      dispatcher={app.props.dispatcher}
      newReleases={updateStore.state.newReleases}
      isX64ToARM64ImmediateAutoUpdate={
        updateStore.state.isX64ToARM64ImmediateAutoUpdate
      }
      prioritizeUpdate={updateStore.state.prioritizeUpdate}
      prioritizeUpdateInfoUrl={updateStore.state.prioritizeUpdateInfoUrl}
      onDismissed={app.onUpdateAvailableDismissed}
      isUpdateShowcaseVisible={app.state.isUpdateShowcaseVisible}
      emoji={app.state.emoji}
      key={'update-available'}
    />
  )
}
