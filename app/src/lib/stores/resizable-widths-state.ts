import type { IConstrainedValue } from '../app-state'
import { clamp } from '../clamp'
import { getNumber, setNumber } from '../local-storage'

const defaultSidebarWidth: number = 250
const sidebarWidthConfigKey: string = 'sidebar-width'

const defaultCommitSummaryWidth: number = 250
const commitSummaryWidthConfigKey: string = 'commit-summary-width'

const defaultStashedFilesWidth: number = 250
const stashedFilesWidthConfigKey: string = 'stashed-files-width'

const defaultPullRequestFileListWidth: number = 250
const pullRequestFileListConfigKey: string = 'pull-request-files-width'

const defaultBranchDropdownWidth: number = 230
const branchDropdownWidthConfigKey: string = 'branch-dropdown-width'

const defaultWorktreeDropdownWidth: number = 230
const worktreeDropdownWidthConfigKey: string = 'worktree-dropdown-width'

const defaultPushPullButtonWidth: number = 230
const pushPullButtonWidthConfigKey: string = 'push-pull-button-width'

function constrain(
  value: IConstrainedValue | number,
  min = -Infinity,
  max = Infinity
): IConstrainedValue {
  // Match CSS's behavior where min-width takes precedence over max-width
  // See https://stackoverflow.com/a/16063871
  const constrainedMax = max < min ? min : max
  return {
    value: typeof value === 'number' ? value : value.value,
    min,
    max: constrainedMax,
  }
}

export type ResizableWidthKey =
  | 'sidebar'
  | 'commitSummary'
  | 'stashedFiles'
  | 'pullRequestFileList'
  | 'branchDropdown'
  | 'worktreeDropdown'
  | 'pushPullButton'

const resizableWidthKeys: ReadonlyArray<ResizableWidthKey> = [
  'sidebar',
  'commitSummary',
  'stashedFiles',
  'pullRequestFileList',
  'branchDropdown',
  'worktreeDropdown',
  'pushPullButton',
]

interface IWidthDefinition {
  readonly storageKey: string
  readonly defaultValue: number
}

const widthDefinitions: Readonly<Record<ResizableWidthKey, IWidthDefinition>> =
  {
    sidebar: {
      storageKey: sidebarWidthConfigKey,
      defaultValue: defaultSidebarWidth,
    },
    commitSummary: {
      storageKey: commitSummaryWidthConfigKey,
      defaultValue: defaultCommitSummaryWidth,
    },
    stashedFiles: {
      storageKey: stashedFilesWidthConfigKey,
      defaultValue: defaultStashedFilesWidth,
    },
    pullRequestFileList: {
      storageKey: pullRequestFileListConfigKey,
      defaultValue: defaultPullRequestFileListWidth,
    },
    branchDropdown: {
      storageKey: branchDropdownWidthConfigKey,
      defaultValue: defaultBranchDropdownWidth,
    },
    worktreeDropdown: {
      storageKey: worktreeDropdownWidthConfigKey,
      defaultValue: defaultWorktreeDropdownWidth,
    },
    pushPullButton: {
      storageKey: pushPullButtonWidthConfigKey,
      defaultValue: defaultPushPullButtonWidth,
    },
  }

/**
 * Resizable pane width state.
 *
 * Owns persisted width values and their window-dependent constraints. The
 * AppStore keeps the public dispatcher-facing methods and emission timing;
 * this object only mutates the width state.
 */
export class ResizableWidthsState {
  private readonly widths: Record<ResizableWidthKey, IConstrainedValue> = {
    sidebar: constrain(defaultSidebarWidth),
    commitSummary: constrain(defaultCommitSummaryWidth),
    stashedFiles: constrain(defaultStashedFilesWidth),
    pullRequestFileList: constrain(defaultPullRequestFileListWidth),
    branchDropdown: constrain(defaultBranchDropdownWidth),
    worktreeDropdown: constrain(defaultWorktreeDropdownWidth),
    pushPullButton: constrain(defaultPushPullButtonWidth),
  }

  public constructor(
    private readonly windowWidth: () => number,
    private readonly worktreeDropdownVisible: () => boolean,
    private readonly tutorialActive: () => boolean
  ) {}

  public get sidebar(): IConstrainedValue {
    return this.widths.sidebar
  }

  public get commitSummary(): IConstrainedValue {
    return this.widths.commitSummary
  }

  public get stashedFiles(): IConstrainedValue {
    return this.widths.stashedFiles
  }

  public get pullRequestFileList(): IConstrainedValue {
    return this.widths.pullRequestFileList
  }

  public get branchDropdown(): IConstrainedValue {
    return this.widths.branchDropdown
  }

  public get worktreeDropdown(): IConstrainedValue {
    return this.widths.worktreeDropdown
  }

  public get pushPullButton(): IConstrainedValue {
    return this.widths.pushPullButton
  }

  /** Load persisted widths before the initial constraints are calculated. */
  public loadPersistedWidths(): void {
    for (const key of resizableWidthKeys) {
      const definition = widthDefinitions[key]
      this.widths[key] = constrain(
        getNumber(definition.storageKey, definition.defaultValue)
      )
    }
  }

  /** Recalculate width constraints after window or toolbar visibility changes. */
  public updateConstraints(): void {
    const showWorktreeDropdown = this.worktreeDropdownVisible()

    // The combined width of the toolbar buttons (worktree, branch, push/pull).
    // Since the repository list toolbar button width is tied to the width of
    // the sidebar we can't let it push these buttons off screen.
    const toolbarButtonsMinWidth =
      defaultPushPullButtonWidth +
      defaultBranchDropdownWidth +
      (showWorktreeDropdown ? defaultWorktreeDropdownWidth : 0)
    const numButtons = 2 + (showWorktreeDropdown ? 1 : 0)

    let available = this.windowWidth()

    // The tutorial currently has a fixed-width sidebar which we have to account
    // for so it makes sense to limit the width of the file list in order to
    // give the tutorial enough space to show its content.
    const tutorialMinWidth = this.tutorialActive() ? 650 : 0

    // Working our way from left to right (i.e. giving priority to the leftmost
    // pane when we need to constrain the width)
    //
    // 220 was determined as the minimum value since it is the smallest width
    // that will still fit the placeholder text in the branch selector textbox
    // of the history tab
    const maxSidebarWidth =
      available - Math.max(toolbarButtonsMinWidth, tutorialMinWidth)
    this.widths.sidebar = constrain(this.widths.sidebar, 220, maxSidebarWidth)

    available -= clamp(this.widths.sidebar)

    // This is a pretty silly width for a diff but it will fit ~9 chars per line
    // in unified mode after subtracting the width of the unified gutter and ~4
    // chars per side in split diff mode. No one would want to use it this way
    // but it doesn't break the layout and it allows users to temporarily
    // maximize the width of the file list to see long path names.
    const diffPaneMinWidth = 150
    const filesMax = available - diffPaneMinWidth

    this.widths.commitSummary = constrain(
      this.widths.commitSummary,
      100,
      filesMax
    )
    this.widths.stashedFiles = constrain(
      this.widths.stashedFiles,
      100,
      filesMax
    )

    // Allocate worktree first (highest priority), then branch, then
    // push-pull. The foldouts are laid out in this order, so the width
    // constraints should follow the same order. Each subsequent allocation
    // uses the clamped value of the previous to prevent the total from
    // exceeding the available space.
    const worktreeDropdownMax =
      available - defaultBranchDropdownWidth - defaultPushPullButtonWidth
    this.widths.worktreeDropdown = constrain(
      this.widths.worktreeDropdown,
      Math.min(available / numButtons - 10, 170),
      worktreeDropdownMax
    )

    const branchDropdownMax =
      available -
      (showWorktreeDropdown ? clamp(this.widths.worktreeDropdown) : 0) -
      defaultPushPullButtonWidth
    const minimumBranchDropdownWidth =
      defaultBranchDropdownWidth > available / numButtons
        ? available / numButtons - 10
        : defaultBranchDropdownWidth
    this.widths.branchDropdown = constrain(
      this.widths.branchDropdown,
      minimumBranchDropdownWidth,
      branchDropdownMax
    )

    const pushPullButtonMaxWidth =
      available -
      clamp(this.widths.branchDropdown) -
      (showWorktreeDropdown ? clamp(this.widths.worktreeDropdown) : 0)
    const minimumPushPullToolBarWidth =
      defaultPushPullButtonWidth > available / numButtons
        ? available / numButtons
        : defaultPushPullButtonWidth
    this.widths.pushPullButton = constrain(
      this.widths.pushPullButton,
      minimumPushPullToolBarWidth,
      pushPullButtonMaxWidth
    )
  }

  /** Recalculate width constraints for the pull request dialog file list. */
  public updatePullRequestConstraints(): void {
    // TODO: Get width of PR dialog -> determine if we will have default width
    // for pr dialog. The goal is for it expand to fill some percent of
    // available window so it will change on window resize. We may have some max
    // value and min value of where to derive a default is we cannot obtain the
    // width for some reason (like initialization nad no pr dialog is open)
    // Thoughts -> ß
    // 1. Use dialog id to grab dialog if exists, else use default
    // 2. Pass dialog width up when and call this contrainst on dialog mounting
    //    to initialize and subscribe to window resize inside dialog to be able
    //    to pass up dialog width on window resize.

    const available = 850
    const dialogPadding = 20
    const diffPaneMinWidth = 150
    const filesListMax = available - dialogPadding - diffPaneMinWidth

    this.widths.pullRequestFileList = constrain(
      this.widths.pullRequestFileList,
      100,
      filesListMax
    )
  }

  /** Set and persist a width, then recalculate its constraints. */
  public setWidth(key: ResizableWidthKey, width: number): void {
    const definition = widthDefinitions[key]
    this.widths[key] = { ...this.widths[key], value: width }
    setNumber(definition.storageKey, width)
    this.updateWidthConstraints(key)
  }

  /** Reset a width to its default, then recalculate its constraints. */
  public resetWidth(key: ResizableWidthKey): void {
    const definition = widthDefinitions[key]
    this.widths[key] = {
      ...this.widths[key],
      value: definition.defaultValue,
    }
    localStorage.removeItem(definition.storageKey)
    this.updateWidthConstraints(key)
  }

  private updateWidthConstraints(key: ResizableWidthKey): void {
    if (key === 'pullRequestFileList') {
      this.updatePullRequestConstraints()
    } else {
      this.updateConstraints()
    }
  }
}
