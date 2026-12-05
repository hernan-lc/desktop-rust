import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { FoldoutType } from '../../../src/lib/app-state'
import { UiChromeState } from '../../../src/lib/stores/ui-chrome-state'
import { BannerType } from '../../../src/models/banner'
import { resizableComponentClass } from '../../../src/ui/resizable'
import { DragElement, DragType } from '../../../src/models/drag-drop'

function createChrome(repositoryIndicatorsEnabled = false) {
  const events = {
    updates: 0,
    constraints: 0,
    repositoryIndicators: 0,
    welcomeTerminated: 0,
  }
  const chrome = new UiChromeState(
    () => events.updates++,
    () => events.constraints++,
    () => events.repositoryIndicators++,
    () => repositoryIndicatorsEnabled,
    () => events.welcomeTerminated++
  )
  return { chrome, events }
}

describe('UiChromeState', () => {
  it('shows a worktree foldout and recalculates constraints when it closes', async () => {
    const { chrome, events } = createChrome()

    await chrome.showFoldout({ type: FoldoutType.Worktree })

    assert.equal(chrome.currentFoldout?.type, FoldoutType.Worktree)
    assert.equal(events.constraints, 1)
    assert.equal(events.updates, 1)

    await chrome.closeFoldout(FoldoutType.Worktree)

    assert.equal(chrome.currentFoldout, null)
    assert.equal(events.constraints, 2)
    assert.equal(events.updates, 2)
  })

  it('starts repository indicators only for an enabled repository foldout', async () => {
    const { chrome, events } = createChrome(true)

    await chrome.showFoldout({ type: FoldoutType.Branch })
    assert.equal(events.repositoryIndicators, 0)

    await chrome.closeCurrentFoldout()
    await chrome.showFoldout({ type: FoldoutType.Repository })

    assert.equal(events.repositoryIndicators, 1)
  })

  it('does not close a different foldout type', async () => {
    const { chrome } = createChrome()
    await chrome.showFoldout({ type: FoldoutType.Branch })

    await chrome.closeFoldout(FoldoutType.Repository)

    assert.equal(chrome.currentFoldout?.type, FoldoutType.Branch)
  })

  it('sets and clears banners using the existing type matching semantics', () => {
    const { chrome, events } = createChrome()
    chrome.setBanner({
      type: BannerType.BranchAlreadyUpToDate,
      ourBranch: 'main',
    })

    assert.equal(chrome.currentBanner?.type, BannerType.BranchAlreadyUpToDate)
    assert.equal(events.updates, 1)

    chrome.clearBanner(BannerType.ConflictsFound)
    assert.equal(chrome.currentBanner?.type, BannerType.BranchAlreadyUpToDate)

    chrome.clearBanner(BannerType.BranchAlreadyUpToDate)
    assert.equal(chrome.currentBanner, null)
  })

  it('initializes and ends the welcome flow with the existing persistence', async () => {
    localStorage.clear()
    const { chrome, events } = createChrome()

    chrome.initializeWelcomeFlow()
    assert.equal(chrome.showWelcomeFlow, true)

    await chrome.endWelcomeFlow()

    assert.equal(chrome.showWelcomeFlow, false)
    assert.equal(localStorage.getItem('has-shown-welcome-flow'), '1')
    assert.equal(events.updates, 1)
    assert.equal(events.welcomeTerminated, 1)
  })

  it('loads and persists last-thank-you state using the unchanged guard', () => {
    localStorage.clear()
    const { chrome, events } = createChrome()
    const value = { version: '1.0', checkedUsers: ['mona'] }

    chrome.setLastThankYou(value)

    assert.equal(chrome.lastThankYou, value)
    assert.equal(
      localStorage.getItem('version-and-users-of-last-thank-you'),
      JSON.stringify(value)
    )
    assert.equal(events.updates, 1)

    chrome.setLastThankYou({ version: '1.0', checkedUsers: ['mona'] })
    assert.equal(events.updates, 1)

    const reloaded = createChrome().chrome
    reloaded.loadLastThankYou()
    assert.deepEqual(reloaded.lastThankYou, value)
  })

  it('tracks commit-message focus and drag element state', async () => {
    const { chrome, events } = createChrome()

    chrome.setCommitMessageFocus(false)
    assert.equal(events.updates, 0)

    chrome.setCommitMessageFocus(true)
    assert.equal(chrome.focusCommitMessage, true)
    assert.equal(events.updates, 1)

    const dragElement = {
      type: DragType.Commit,
      commit: undefined,
      selectedCommits: [],
      gitHubRepository: null,
    } as unknown as DragElement
    await chrome.setDragElement(dragElement)

    assert.equal(chrome.currentDragElement, dragElement)
    assert.equal(events.updates, 2)
  })

  it('tracks whether the focused element is a resize pane', () => {
    const { chrome, events } = createChrome()
    const element = document.createElement('div')
    element.className = resizableComponentClass
    element.tabIndex = 0
    document.body.append(element)
    element.focus()

    chrome.appFocusedElementChanged()

    assert.equal(chrome.resizablePaneActive, true)
    assert.equal(events.updates, 1)
    element.remove()
  })

  it('stores and transforms the application menu', async () => {
    const { chrome, events } = createChrome()

    await chrome.setAppMenuState(menu => menu)
    assert.equal(events.updates, 0)

    await chrome.setAppMenu({ type: 'menu', items: [] })

    assert.ok(chrome.appMenu)
    assert.equal(chrome.appMenu.openMenus.length, 1)
    assert.equal(events.updates, 1)

    const original = chrome.appMenu
    await chrome.setAppMenuState(menu => menu)

    assert.equal(chrome.appMenu, original)
    assert.equal(events.updates, 2)
  })

  it('updates visibility and access-key state only when needed', async () => {
    const { chrome, events } = createChrome()

    await chrome.setAccessKeyHighlightState(false)
    assert.equal(events.updates, 0)

    await chrome.setAccessKeyHighlightState(true)
    assert.equal(chrome.highlightAccessKeys, true)
    assert.equal(events.updates, 1)

    chrome.setUpdateBannerVisibility(true)
    chrome.setUpdateShowCaseVisibility(true)

    assert.equal(chrome.isUpdateAvailableBannerVisible, true)
    assert.equal(chrome.isUpdateShowcaseVisible, true)
    assert.equal(events.updates, 3)
  })
})
