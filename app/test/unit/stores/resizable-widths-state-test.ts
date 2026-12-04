import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'vitest'
import { ResizableWidthsState } from '../../../src/lib/stores/resizable-widths-state'

function createWidths(
  windowWidth = 1000,
  worktreeDropdownVisible = false,
  tutorialActive = false
) {
  return new ResizableWidthsState(
    () => windowWidth,
    () => worktreeDropdownVisible,
    () => tutorialActive
  )
}

describe('ResizableWidthsState', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('persists and resets a width', () => {
    const widths = createWidths()

    widths.setWidth('sidebar', 320)

    assert.equal(widths.sidebar.value, 320)
    assert.equal(localStorage.getItem('sidebar-width'), '320')

    widths.resetWidth('sidebar')

    assert.equal(widths.sidebar.value, 250)
    assert.equal(localStorage.getItem('sidebar-width'), null)
  })

  it('loads persisted widths', () => {
    localStorage.setItem('commit-summary-width', '315')
    localStorage.setItem('branch-dropdown-width', '280')
    const widths = createWidths()

    widths.loadPersistedWidths()

    assert.equal(widths.commitSummary.value, 315)
    assert.equal(widths.branchDropdown.value, 280)
    assert.equal(widths.sidebar.value, 250)
  })

  it('reserves toolbar width for a visible worktree dropdown', () => {
    const withoutWorktree = createWidths(1000, false)
    const withWorktree = createWidths(1000, true)

    withoutWorktree.updateConstraints()
    withWorktree.updateConstraints()

    assert.ok(
      withWorktree.branchDropdown.max < withoutWorktree.branchDropdown.max
    )
  })

  it('uses the pull-request constraint for the pull request file list', () => {
    const widths = createWidths(300)

    widths.setWidth('pullRequestFileList', 1000)

    assert.equal(widths.pullRequestFileList.max, 680)
  })
})
