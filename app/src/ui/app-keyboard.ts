import { FoldoutType } from '../lib/app-state'
import { shouldRenderApplicationMenu } from './lib/features'
import { findItemByAccessKey, itemIsSelectable } from '../models/app-menu'
import type { IAppActionHost } from './app-types'

/**
 * Manages keyboard shortcuts specific to macOS.
 * - adds Shift+F10 to open the context menus (like on Windows so macOS
 *   keyboard users are not required to use VoiceOver to trigger context
 *   menus)
 */
export function handleMacOSWindowKeyDown(event: KeyboardEvent) {
  // We do not want to override Shift+F10 behavior for the context menu on Windows.
  if (!__DARWIN__) {
    return
  }

  if (event.defaultPrevented) {
    return
  }

  if (event.shiftKey && event.key === 'F10') {
    document.activeElement?.dispatchEvent(
      new Event('contextmenu', {
        bubbles: true, // Required for React's event system
      })
    )
  }
}

/**
 * On Windows pressing the Alt key and holding it down should
 * highlight the application menu.
 *
 * This method in conjunction with the onWindowKeyUp sets the
 * appMenuToolbarHighlight state when the Alt key (and only the
 * Alt key) is pressed.
 *
 * Returns true when the pressed key should be recorded as the last key
 * pressed.
 */
export function handleWindowKeyDown(
  app: IAppActionHost,
  event: KeyboardEvent,
  isShowingModal: boolean
): boolean {
  if (event.defaultPrevented) {
    return false
  }

  if (isShowingModal) {
    return false
  }

  if (shouldRenderApplicationMenu()) {
    if (event.key === 'Shift' && event.altKey) {
      app.props.dispatcher.setAccessKeyHighlightState(false)
    } else if (event.key === 'Alt') {
      if (event.shiftKey) {
        return false
      }
      // Immediately close the menu if open and the user hits Alt. This is
      // a Windows convention.
      if (
        app.state.currentFoldout &&
        app.state.currentFoldout.type === FoldoutType.AppMenu
      ) {
        // Only close it the menu when the key is pressed if there's an open
        // menu. If there isn't we should close it when the key is released
        // instead and that's taken care of in the onWindowKeyUp function.
        if (app.state.appMenuState.length > 1) {
          app.props.dispatcher.setAppMenuState(menu => menu.withReset())
          app.props.dispatcher.closeFoldout(FoldoutType.AppMenu)
        }
      }

      app.props.dispatcher.setAccessKeyHighlightState(true)
    } else if (event.altKey && !event.ctrlKey && !event.metaKey) {
      if (app.state.appMenuState.length) {
        const candidates = app.state.appMenuState[0].items
        const menuItemForAccessKey = findItemByAccessKey(event.key, candidates)

        if (menuItemForAccessKey && itemIsSelectable(menuItemForAccessKey)) {
          if (menuItemForAccessKey.type === 'submenuItem') {
            app.props.dispatcher.setAppMenuState(menu =>
              menu
                .withReset()
                .withSelectedItem(menuItemForAccessKey)
                .withOpenedMenu(menuItemForAccessKey, true)
            )

            app.props.dispatcher.showFoldout({
              type: FoldoutType.AppMenu,
              enableAccessKeyNavigation: true,
            })
          } else {
            app.props.dispatcher.executeMenuItem(menuItemForAccessKey)
          }

          event.preventDefault()
        }
      }
    } else if (!event.altKey) {
      app.props.dispatcher.setAccessKeyHighlightState(false)
    }
  }

  return true
}

/**
 * Open the application menu foldout when the Alt key is pressed.
 *
 * See onWindowKeyDown for more information.
 */
export function handleWindowKeyUp(
  app: IAppActionHost,
  event: KeyboardEvent,
  lastKeyPressed: string | null
) {
  if (event.defaultPrevented) {
    return
  }

  if (shouldRenderApplicationMenu()) {
    if (event.key === 'Alt') {
      app.props.dispatcher.setAccessKeyHighlightState(false)

      if (lastKeyPressed === 'Alt') {
        if (
          app.state.currentFoldout &&
          app.state.currentFoldout.type === FoldoutType.AppMenu
        ) {
          app.props.dispatcher.setAppMenuState(menu => menu.withReset())
          app.props.dispatcher.closeFoldout(FoldoutType.AppMenu)
        } else {
          app.props.dispatcher.showFoldout({
            type: FoldoutType.AppMenu,
            enableAccessKeyNavigation: true,
          })
        }
      }
    }
  }
}
