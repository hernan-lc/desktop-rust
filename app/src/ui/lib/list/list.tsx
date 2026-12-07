import * as React from 'react'
import { Grid, AutoSizer } from 'react-virtualized'
import { shallowEquals, arrayEquals } from '../../../lib/equality'
import { FocusContainer } from '../../lib/focus-container'
import { ListRow } from './list-row'
import {
  findNextSelectableRow,
  SelectionSource,
  SelectionDirection,
  ISelectAllSource,
  findLastSelectableRow,
} from './selection'
import { createUniqueId, releaseUniqueId } from '../../lib/id-pool'
import {
  InsertionFeedbackType,
  ListItemInsertionOverlay,
} from './list-item-insertion-overlay'
import { DragData } from '../../../models/drag-drop'
import { memoizeOne } from '../../../lib/memoize-one'
import { RowIndexPath } from './list-row-index-path'
import { sendNonFatalException } from '../../../lib/helpers/non-fatal-exception'
import { classNames } from '../../../lib/classnames'
import { cancelImmediate, scheduleImmediate } from '../../../lib/immediate'

import {
  ClickSource,
  createSelectionBetween,
  IListProps,
  IListState,
  IRowRendererParams,
  KeyboardInsertionData,
  getGridElement,
} from './list-support'

export type { ClickSource, IRowRendererParams, KeyboardInsertionData }

export class List extends React.Component<IListProps, IListState> {
  private fakeScroll: HTMLDivElement | null = null
  private focusRow = -1

  private readonly rowRefs = new Map<number, HTMLDivElement>()

  private readonly keyboardInsertionElementRef =
    React.createRef<HTMLDivElement>()

  /**
   * The style prop for our child Grid. We keep this here in order
   * to not create a new object on each render and thus forcing
   * the Grid to re-render even though nothing has changed.
   */
  private gridStyle: React.CSSProperties = { overflowX: 'hidden' }

  /**
   * On Win32 we use a fake scroll bar. This variable keeps track of
   * which of the actual scroll container and the fake scroll container
   * received the scroll event first to avoid bouncing back and forth
   * causing jerky scroll bars and more importantly making the mouse
   * wheel scroll speed appear different when scrolling over the
   * fake scroll bar and the actual one.
   */
  private lastScroll: 'grid' | 'fake' | null = null

  private list: HTMLDivElement | null = null
  private grid: Grid | null = null
  private readonly resizeObserver: ResizeObserver | null = null
  private updateSizeTimeoutId: number | null = null

  /**
   * Get the props for the inner scroll container (called containerProps on the
   * Grid component). This is memoized to avoid causing the Grid component to
   * rerender every time the list component rerenders (the Grid component is a
   * pure component so a complex object like containerProps being instantiated
   * on each render would cause it to rerender constantly).
   */
  private getContainerProps = memoizeOne(
    (
      activeDescendant: string | undefined
    ): React.HTMLProps<HTMLDivElement> => ({
      onKeyDown: this.onKeyDown,
      'aria-activedescendant': activeDescendant,
      'aria-multiselectable':
        this.props.selectionMode === 'multi' ||
        this.props.selectionMode === 'range'
          ? 'true'
          : undefined,
    })
  )

  public constructor(props: IListProps) {
    super(props)

    this.state = { keyboardInsertionIndexPath: null }

    const ResizeObserverClass: typeof ResizeObserver = (window as any)
      .ResizeObserver

    if (ResizeObserver || false) {
      this.resizeObserver = new ResizeObserverClass(entries => {
        for (const { target, contentRect } of entries) {
          if (target === this.list && this.list !== null) {
            // We might end up causing a recursive update by updating the state
            // when we're reacting to a resize so we'll defer it until after
            // react is done with this frame.
            if (this.updateSizeTimeoutId !== null) {
              cancelImmediate(this.updateSizeTimeoutId)
            }

            this.updateSizeTimeoutId = scheduleImmediate(
              this.onResized,
              this.list,
              contentRect
            )
          }
        }
      })
    }
  }

  private getRowId(row: number): string | undefined {
    if (this.props.rowId) {
      return this.props.rowId(row)
    }

    return this.state.rowIdPrefix === undefined
      ? undefined
      : `${this.state.rowIdPrefix}-${row}`
  }

  private onResized = (target: HTMLElement, contentRect: ClientRect) => {
    this.updateSizeTimeoutId = null

    const [width, height] = [target.offsetWidth, target.offsetHeight]

    if (this.state.width !== width || this.state.height !== height) {
      this.setState({ width, height })
    }
  }

  private onSelectAll = (event: Event | React.SyntheticEvent<any>) => {
    const selectionMode = this.props.selectionMode

    if (selectionMode !== 'range' && selectionMode !== 'multi') {
      return
    }

    event.preventDefault()

    if (this.props.rowCount <= 0) {
      return
    }

    const source: ISelectAllSource = { kind: 'select-all' }
    const firstRow = 0
    const lastRow = this.props.rowCount - 1

    if (this.props.onSelectionChanged) {
      const newSelection = createSelectionBetween(firstRow, lastRow)
      this.props.onSelectionChanged(newSelection, source)
    }

    if (selectionMode === 'range' && this.props.onSelectedRangeChanged) {
      this.props.onSelectedRangeChanged(firstRow, lastRow, source)
    }
  }

  private onRef = (element: HTMLDivElement | null) => {
    if (element === null && this.list !== null) {
      this.list.removeEventListener('select-all', this.onSelectAll)
    }

    this.list = element

    if (element !== null) {
      // This is a custom event that desktop emits through <App />
      // when the user selects the Edit > Select all menu item. We
      // hijack it and select all list items rather than let it bubble
      // to the webview's default behavior which is to select all selectable
      // text in the renderer.
      element.addEventListener('select-all', this.onSelectAll)
    }

    if (this.resizeObserver) {
      this.resizeObserver.disconnect()

      if (element !== null) {
        this.resizeObserver.observe(element)
      } else {
        this.setState({ width: undefined, height: undefined })
      }
    }
  }

  private onKeyDown = (event: React.KeyboardEvent<any>) => {
    if (this.props.onRowKeyDown) {
      for (const row of this.props.selectedRows) {
        this.props.onRowKeyDown(row, event)
      }
    }

    // The consumer is given a change to prevent the default behavior for
    // keyboard navigation so that they can customize its behavior as needed.
    if (event.defaultPrevented) {
      return
    }

    const source: SelectionSource = { kind: 'keyboard', event }

    // Home is Cmd+ArrowUp on macOS, end is Cmd+ArrowDown, see
    // https://github.com/desktop/desktop/pull/8644#issuecomment-645965884
    const isHomeKey = __DARWIN__
      ? event.metaKey && event.key === 'ArrowUp'
      : event.key === 'Home'
    const isEndKey = __DARWIN__
      ? event.metaKey && event.key === 'ArrowDown'
      : event.key === 'End'

    const { keyboardInsertionData } = this.props

    if (keyboardInsertionData !== undefined) {
      if (event.key === 'Escape') {
        this.props.onCancelKeyboardInsertion?.()
        event.preventDefault()
        return
      }

      const { keyboardInsertionIndexPath } = this.state
      if (event.key === 'Enter' && keyboardInsertionIndexPath) {
        this.props.onConfirmKeyboardInsertion?.(
          keyboardInsertionIndexPath,
          keyboardInsertionData
        )
        event.preventDefault()
        return
      }

      const { rowCount } = this.props
      let row = -1

      if (isHomeKey) {
        row = 0
      } else if (isEndKey) {
        // There is no -1 here because you can insert _after_ the last row
        row = rowCount
      } else if (keyboardInsertionIndexPath) {
        if (event.key === 'ArrowUp') {
          row = Math.max(keyboardInsertionIndexPath.row - 1, 0)
        } else if (event.key === 'ArrowDown') {
          row = Math.min(
            keyboardInsertionIndexPath.row + 1,
            // There is no -1 here because you can insert _after_ the last row
            rowCount
          )
        } else {
          return
        }
      } else {
        return
      }

      const indexPath: RowIndexPath = { section: 0, row }
      this.setState({ keyboardInsertionIndexPath: indexPath })
      this.props.onKeyboardInsertionIndexPathChanged?.(indexPath)

      this.moveSelectionTo(Math.min(row, rowCount - 1), source)

      event.preventDefault()
      return
    }

    const isRangeSelection =
      event.shiftKey &&
      this.props.selectionMode !== undefined &&
      this.props.selectionMode !== 'single'

    if (isHomeKey || isEndKey) {
      const direction = isHomeKey ? 'up' : 'down'
      if (isRangeSelection) {
        this.addSelectionToLastSelectableRow(direction, source)
      } else {
        this.moveSelectionToLastSelectableRow(direction, source)
      }
      event.preventDefault()
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const direction = event.key === 'ArrowUp' ? 'up' : 'down'
      if (isRangeSelection) {
        this.addSelection(direction, source)
      } else {
        this.moveSelection(direction, source)
      }
      event.preventDefault()
    } else if (!__DARWIN__ && event.key === 'a' && event.ctrlKey) {
      // On Windows Chromium will steal the Ctrl+A shortcut before
      // the webview gets its hands on it meaning that the Select all
      // menu item can't be invoked by means of keyboard shortcuts
      // on Windows. Clicking on the menu item still emits the
      // 'select-all' custom DOM event.
      this.onSelectAll(event)
    } else if (event.key === 'PageUp' || event.key === 'PageDown') {
      const direction = event.key === 'PageUp' ? 'up' : 'down'
      if (isRangeSelection) {
        this.addSelectionByPage(direction, source)
      } else {
        this.moveSelectionByPage(direction, source)
      }
      event.preventDefault()
    }
  }

  private get inKeyboardInsertionMode() {
    return this.props.keyboardInsertionData !== undefined
  }

  private moveSelectionByPage(
    direction: SelectionDirection,
    source: SelectionSource
  ) {
    const newSelection = this.getNextPageRowIndex(direction)
    this.moveSelectionTo(newSelection, source)
  }

  private addSelectionByPage(
    direction: SelectionDirection,
    source: SelectionSource
  ) {
    const { selectedRows } = this.props
    const newSelection = this.getNextPageRowIndex(direction)
    const firstSelection = selectedRows[0] ?? 0
    const range = createSelectionBetween(firstSelection, newSelection)

    if (this.props.onSelectionChanged) {
      this.props.onSelectionChanged(range, source)
    }

    if (this.props.onSelectedRangeChanged) {
      this.props.onSelectedRangeChanged(
        range[0],
        range[range.length - 1],
        source
      )
    }

    this.scrollRowToVisible(newSelection)
  }

  private getNextPageRowIndex(direction: SelectionDirection) {
    const { selectedRows } = this.props
    const lastSelection = selectedRows.at(-1) ?? 0

    return this.findNextPageSelectableRow(lastSelection, direction)
  }

  private getRowHeight(index: number) {
    const { rowHeight } = this.props
    return typeof rowHeight === 'number' ? rowHeight : rowHeight({ index })
  }

  private findNextPageSelectableRow(
    fromRow: number,
    direction: SelectionDirection
  ) {
    const { height: listHeight } = this.state
    const { rowCount } = this.props

    if (listHeight === undefined) {
      return fromRow
    }

    let offset = 0
    let newSelection = fromRow
    const delta = direction === 'up' ? -1 : 1

    // Starting from the last selected row, move up or down depending
    // on the direction, keeping a sum of the height of all the rows
    // we've seen until the accumulated height is about to exceed that
    // of the list height. Once we've found the index of the item that
    // just about exceeds the height we'll pick that one as the next
    // selection.
    for (let i = fromRow; i < rowCount && i >= 0; i += delta) {
      const h = this.getRowHeight(i)

      if (offset + h > listHeight) {
        break
      }
      offset += h

      if (this.canSelectRow(i)) {
        newSelection = i
      }
    }

    return newSelection
  }

  private onRowKeyDown = (
    indexPath: RowIndexPath,
    event: React.KeyboardEvent<any>
  ) => {
    if (this.inKeyboardInsertionMode) {
      return
    }

    if (this.props.onRowKeyDown) {
      this.props.onRowKeyDown(indexPath.row, event)
    }

    const hasModifier =
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey

    // We give consumers the power to prevent the onRowClick event by subscribing
    // to the onRowKeyDown event and calling event.preventDefault. This lets
    // consumers add their own semantics for keyboard presses.
    if (
      !event.defaultPrevented &&
      !hasModifier &&
      (event.key === 'Enter' || event.key === ' ')
    ) {
      this.toggleSelection(event)
      event.preventDefault()
    }
  }

  private onFocusContainerKeyDown = (event: React.KeyboardEvent<any>) => {
    if (this.inKeyboardInsertionMode) {
      return
    }

    const hasModifier =
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey

    if (
      !event.defaultPrevented &&
      !hasModifier &&
      (event.key === 'Enter' || event.key === ' ')
    ) {
      this.toggleSelection(event)
      event.preventDefault()
    }
  }

  private onFocusWithinChanged = (focusWithin: boolean) => {
    // So the grid lost focus (we manually focus the grid if the focused list
    // item is unmounted) so we mustn't attempt to refocus the previously
    // focused list item if it scrolls back into view.
    if (!focusWithin) {
      this.focusRow = -1

      // If we're in keyboard insertion mode, we need to cancel it
      // when the list loses focus.
      if (this.inKeyboardInsertionMode) {
        this.props.onCancelKeyboardInsertion?.()
      }
    } else if (this.props.selectedRows.length === 0) {
      const firstSelectableRowIndexPath = this.getFirstSelectableRowIndexPath()
      if (firstSelectableRowIndexPath !== null) {
        this.moveSelectionTo(firstSelectableRowIndexPath, { kind: 'focus' })
      }
    }
  }

  private toggleSelection = (event: React.KeyboardEvent<any>) => {
    this.props.selectedRows.forEach(row => {
      if (!this.props.onRowClick) {
        return
      }

      const { rowCount } = this.props

      if (row < 0 || row >= rowCount) {
        log.debug(
          `[List.toggleSelection] unable to onRowClick for row ${row} as it is outside the bounds of the array [0, ${rowCount}]`
        )
        return
      }

      this.props.onRowClick(row, { kind: 'keyboard', event })
    })
  }

  private onRowFocus = (
    indexPath: RowIndexPath,
    e: React.FocusEvent<HTMLDivElement>
  ) => {
    this.focusRow = indexPath.row
    this.props.onRowFocus?.(indexPath.row, e)
  }

  private onRowKeyboardFocus = (
    indexPath: RowIndexPath,
    e: React.KeyboardEvent<HTMLDivElement>
  ) => {
    this.focusRow = indexPath.row
    this.props.onRowKeyboardFocus?.(indexPath.row, e)
  }

  private onRowBlur = (
    indexPath: RowIndexPath,
    e: React.FocusEvent<HTMLDivElement>
  ) => {
    if (this.focusRow === indexPath.row) {
      this.focusRow = -1
    }
    this.props.onRowBlur?.(indexPath.row, e)
  }

  private onRowContextMenu = (
    indexPath: RowIndexPath,
    e: React.MouseEvent<HTMLDivElement>
  ) => {
    this.props.onRowContextMenu?.(indexPath.row, e)
  }

  /** Convenience method for invoking canSelectRow callback when it exists */
  private canSelectRow = (rowIndex: number) => {
    return this.props.canSelectRow ? this.props.canSelectRow(rowIndex) : true
  }

  private getFirstSelectableRowIndexPath(): number | null {
    for (let i = 0; i < this.props.rowCount; i++) {
      if (this.canSelectRow(i)) {
        return i
      }
    }

    return null
  }

  private addSelection(direction: SelectionDirection, source: SelectionSource) {
    if (this.props.selectedRows.length === 0) {
      return this.moveSelection(direction, source)
    }

    const lastSelection =
      this.props.selectedRows[this.props.selectedRows.length - 1]

    const selectionOrigin = this.props.selectedRows[0]

    const newRow = findNextSelectableRow(
      this.props.rowCount,
      { direction, row: lastSelection, wrap: false },
      this.canSelectRow
    )

    if (newRow != null) {
      if (this.props.onSelectionChanged) {
        const newSelection = createSelectionBetween(selectionOrigin, newRow)
        this.props.onSelectionChanged(newSelection, source)
      }

      if (
        this.props.selectionMode === 'range' &&
        this.props.onSelectedRangeChanged
      ) {
        this.props.onSelectedRangeChanged(selectionOrigin, newRow, source)
      }

      this.scrollRowToVisible(newRow)
    }
  }

  private moveSelection(
    direction: SelectionDirection,
    source: SelectionSource
  ) {
    const lastSelection =
      this.props.selectedRows.length > 0
        ? this.props.selectedRows[this.props.selectedRows.length - 1]
        : -1

    const newRow = findNextSelectableRow(
      this.props.rowCount,
      { direction, row: lastSelection },
      this.canSelectRow
    )

    if (newRow != null) {
      this.moveSelectionTo(newRow, source)
    }
  }

  private moveSelectionToLastSelectableRow(
    direction: SelectionDirection,
    source: SelectionSource
  ) {
    const { canSelectRow, props } = this
    const { rowCount } = props
    const row = findLastSelectableRow(direction, rowCount, canSelectRow)

    if (row !== null) {
      this.moveSelectionTo(row, source)
    }
  }

  private addSelectionToLastSelectableRow(
    direction: SelectionDirection,
    source: SelectionSource
  ) {
    const { canSelectRow, props } = this
    const { rowCount, selectedRows } = props
    const row = findLastSelectableRow(direction, rowCount, canSelectRow)

    if (row === null) {
      return
    }

    const firstSelection = selectedRows[0] ?? 0
    const range = createSelectionBetween(firstSelection, row)

    this.props.onSelectionChanged?.(range, source)

    const from = range.at(0) ?? 0
    const to = range.at(-1) ?? 0

    this.props.onSelectedRangeChanged?.(from, to, source)

    this.scrollRowToVisible(row)
  }

  private moveSelectionTo(row: number, source: SelectionSource) {
    if (this.props.onSelectionChanged && !this.inKeyboardInsertionMode) {
      this.props.onSelectionChanged([row], source)
    }

    if (this.props.onSelectedRowChanged && !this.inKeyboardInsertionMode) {
      const rowCount = this.props.rowCount

      if (row < 0 || row >= rowCount) {
        log.debug(
          `[List.moveSelection] unable to onSelectedRowChanged for row '${row}' as it is outside the bounds of the array [0, ${rowCount}]`
        )
        return
      }

      this.props.onSelectedRowChanged(row, source)
    }

    this.scrollRowToVisible(row)
  }

  private scrollRowToVisible(row: number, moveFocus = true) {
    if (this.grid !== null) {
      this.grid.scrollToCell({ rowIndex: row, columnIndex: 0 })

      if (moveFocus) {
        this.focusRow = row
        this.rowRefs.get(row)?.focus({ preventScroll: true })
      }
    }
  }

  public componentDidMount() {
    const { props, grid } = this
    const { selectedRows, scrollToRow, setScrollTop } = props

    // Prefer scrollTop position over scrollToRow
    if (grid !== null && setScrollTop === undefined) {
      if (scrollToRow !== undefined) {
        grid.scrollToCell({ rowIndex: scrollToRow, columnIndex: 0 })
      } else if (selectedRows.length > 0) {
        // If we have a selected row when we're about to mount
        // we'll scroll to it immediately.
        grid.scrollToCell({ rowIndex: selectedRows[0], columnIndex: 0 })
      }
    }
  }

  public componentDidUpdate(prevProps: IListProps, prevState: IListState) {
    const { scrollToRow, setScrollTop } = this.props
    if (scrollToRow !== undefined && prevProps.scrollToRow !== scrollToRow) {
      // Prefer scrollTop position over scrollToRow
      if (setScrollTop === undefined) {
        this.scrollRowToVisible(scrollToRow, false)
      }
    }

    if (this.grid) {
      // A non-exhaustive set of checks to see if our current update has already
      // triggered a re-render of the Grid. In order to do this perfectly we'd
      // have to do a shallow compare on all the props we pass to Grid but
      // this should cover the majority of cases.
      const gridHasUpdatedAlready =
        this.props.rowCount !== prevProps.rowCount ||
        this.state.width !== prevState.width ||
        this.state.height !== prevState.height

      if (!gridHasUpdatedAlready) {
        const selectedRowChanged = !arrayEquals(
          prevProps.selectedRows,
          this.props.selectedRows
        )

        const invalidationPropsChanged = !shallowEquals(
          prevProps.invalidationProps,
          this.props.invalidationProps
        )

        // Now we need to figure out whether anything changed in such a way that
        // the Grid has to update regardless of its props. Previously we passed
        // our selectedRow and invalidationProps down to Grid and figured that
        // it, being a pure component, would do the right thing but that's not
        // quite the case since invalidationProps is a complex object.
        if (selectedRowChanged || invalidationPropsChanged) {
          this.grid.forceUpdate()
        }
      }
    }

    // When the list enters into "keyboard insertion mode", set an initial
    // insertion index path using either the first selected row or the first
    // row of the list.
    if (
      prevProps.keyboardInsertionData === undefined &&
      this.props.keyboardInsertionData !== undefined
    ) {
      this.setState({
        keyboardInsertionIndexPath:
          this.props.selectedRows.length > 0
            ? { section: 0, row: this.props.selectedRows[0] }
            : { section: 0, row: 0 },
      })
    }

    if (
      prevState.keyboardInsertionIndexPath !==
      this.state.keyboardInsertionIndexPath
    ) {
      this.updateKeyboardInsertionElementPosition()
    }
  }

  public componentWillMount() {
    this.setState({ rowIdPrefix: createUniqueId('ListRow') })
  }

  public componentWillUnmount() {
    if (this.updateSizeTimeoutId !== null) {
      cancelImmediate(this.updateSizeTimeoutId)
      this.updateSizeTimeoutId = null
    }

    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
    }

    if (this.state.rowIdPrefix) {
      releaseUniqueId(this.state.rowIdPrefix)
    }
  }

  private onRowRef = (
    indexPath: RowIndexPath,
    element: HTMLDivElement | null
  ) => {
    if (element === null) {
      this.rowRefs.delete(indexPath.row)
    } else {
      this.rowRefs.set(indexPath.row, element)
    }

    if (indexPath.row === this.focusRow) {
      // The currently focused row is going being unmounted so we'll move focus
      // programmatically to the grid so that keyboard navigation still works
      if (element === null) {
        const grid = getGridElement(this.grid)
        if (grid instanceof HTMLElement) {
          grid.focus({ preventScroll: true })
        }
      } else {
        // A previously focused row is being mounted again, we'll move focus
        // back to it
        element.focus({ preventScroll: true })
      }
    }
  }

  private getCustomRowClassNames = (rowIndex: number) => {
    const { rowCustomClassNameMap } = this.props
    if (rowCustomClassNameMap === undefined) {
      return undefined
    }

    const customClasses = new Array<string>()
    rowCustomClassNameMap.forEach(
      (rows: ReadonlyArray<number>, className: string) => {
        if (rows.includes(rowIndex)) {
          customClasses.push(className)
        }
      }
    )

    return customClasses.length === 0 ? undefined : customClasses.join(' ')
  }

  private getRowRenderer = (firstSelectableRowIndex: number | null) => {
    return (params: IRowRendererParams) => {
      const { selectedRows, keyboardInsertionData, shouldDisableTabFocus } =
        this.props
      const { keyboardInsertionIndexPath } = this.state
      const rowIndex = params.rowIndex
      const selectable = this.canSelectRow(rowIndex)
      const selected = selectedRows.indexOf(rowIndex) !== -1
      const customClasses = this.getCustomRowClassNames(rowIndex)

      // An unselectable row shouldn't be focusable
      let tabIndex: number | undefined = undefined
      if (shouldDisableTabFocus === true) {
        tabIndex = -1
      } else if (selectable) {
        tabIndex =
          (selected && selectedRows[0] === rowIndex) ||
          (selectedRows.length === 0 && firstSelectableRowIndex === rowIndex)
            ? 0
            : -1
      }

      const row = this.props.rowRenderer(rowIndex)
      let forcedFeedbackType = InsertionFeedbackType.None

      if (keyboardInsertionData && keyboardInsertionIndexPath) {
        if (keyboardInsertionIndexPath.row === rowIndex) {
          forcedFeedbackType = InsertionFeedbackType.Top
        } else if (keyboardInsertionIndexPath.row === rowIndex + 1) {
          forcedFeedbackType = InsertionFeedbackType.Bottom
        }
      }

      const element =
        this.props.insertionDragType !== undefined ? (
          <ListItemInsertionOverlay
            isKeyboardInsertion={this.inKeyboardInsertionMode}
            onDropDataInsertion={this.onDropDataInsertion}
            itemIndex={{ section: 0, row: rowIndex }}
            dragType={this.props.insertionDragType}
            forcedFeedbackType={forcedFeedbackType}
          >
            {row}
          </ListItemInsertionOverlay>
        ) : (
          row
        )

      const id = this.getRowId(rowIndex)

      const ariaLabel =
        this.props.getRowAriaLabel !== undefined
          ? this.props.getRowAriaLabel(rowIndex)
          : undefined

      return (
        <ListRow
          key={params.key}
          id={id}
          role={this.props.role === 'list' ? 'listitem' : 'option'}
          onRowRef={this.onRowRef}
          rowCount={this.props.rowCount}
          rowIndex={{ section: 0, row: rowIndex }}
          sectionHasHeader={false}
          selected={selected}
          selectedForKeyboardInsertion={
            keyboardInsertionData !== undefined &&
            keyboardInsertionData.itemIndices.includes(rowIndex)
          }
          inKeyboardInsertionMode={this.inKeyboardInsertionMode}
          ariaLabel={ariaLabel}
          onRowClick={this.onRowClick}
          onRowDoubleClick={this.onRowDoubleClick}
          onRowKeyDown={this.onRowKeyDown}
          onRowMouseDown={this.onRowMouseDown}
          onRowMouseUp={this.onRowMouseUp}
          onRowFocus={this.onRowFocus}
          onRowKeyboardFocus={this.onRowKeyboardFocus}
          onRowBlur={this.onRowBlur}
          onContextMenu={this.onRowContextMenu}
          style={params.style}
          tabIndex={tabIndex}
          children={element}
          selectable={selectable}
          className={customClasses}
          hasKeyboardFocus={this.focusRow === rowIndex}
          renderRowFocusTooltip={this.props.renderRowFocusTooltip}
        />
      )
    }
  }

  public render() {
    let content: React.JSX.Element[] | React.JSX.Element | null
    if (this.resizeObserver) {
      content = this.renderContents(
        this.state.width ?? 0,
        this.state.height ?? 0
      )
    } else {
      // Legacy in the event that we don't have ResizeObserver
      content = (
        <AutoSizer disableWidth={true} disableHeight={true}>
          {({ width, height }: { width: number; height: number }) =>
            this.renderContents(width, height)
          }
        </AutoSizer>
      )
    }

    return (
      <div ref={this.onRef} id={this.props.id} className="list">
        {content}
        {this.renderKeyboardInsertionElement()}
      </div>
    )
  }

  private renderKeyboardInsertionElement = () => {
    const { keyboardInsertionData, keyboardInsertionElementRenderer } =
      this.props
    const { keyboardInsertionIndexPath } = this.state

    if (!keyboardInsertionData || !keyboardInsertionIndexPath) {
      return null
    }

    if (!this.list) {
      return
    }

    const listRect = this.list.getBoundingClientRect()

    type U = number | string
    const renderOverlay = (top: U, left: U, width: U, height: U) => (
      <div style={{ top, left, width, height }} className="overlay" />
    )

    return (
      <>
        {renderOverlay(0, 0, '100%', listRect.top)}
        {renderOverlay(listRect.top, 0, listRect.left, listRect.height)}
        {renderOverlay(listRect.top, listRect.right, '100%', listRect.height)}
        {renderOverlay(listRect.bottom, 0, '100%', '100%')}
        <div
          className="keyboard-insertion-element"
          style={{ top: 0, left: 0 }}
          ref={this.keyboardInsertionElementRef}
        >
          {keyboardInsertionElementRenderer?.(keyboardInsertionData)}
        </div>
      </>
    )
  }

  private updateKeyboardInsertionElementPosition = () => {
    const { keyboardInsertionData } = this.props
    const { keyboardInsertionIndexPath } = this.state
    const element = this.keyboardInsertionElementRef.current

    if (!keyboardInsertionData || !keyboardInsertionIndexPath || !element) {
      return
    }

    const rowElement = this.rowRefs.get(keyboardInsertionIndexPath.row)

    if (!rowElement || !this.list) {
      return
    }

    const rowRect = rowElement.getBoundingClientRect()
    const listRect = this.list.getBoundingClientRect()

    const top = Math.min(
      Math.max(listRect.top, rowRect.top),
      listRect.top + listRect.height - element.clientHeight
    )
    element.style.top = `${top}px`
    element.style.left = `${rowRect.right + 20}px`
  }

  /**
   * Renders the react-virtualized Grid component and optionally
   * a fake scroll bar component if running on Windows.
   *
   * @param width - The width of the Grid as given by AutoSizer
   * @param height - The height of the Grid as given by AutoSizer
   */
  private renderContents(width: number, height: number) {
    if (__WIN32__) {
      return (
        <>
          {this.renderGrid(width, height)}
          {this.renderFakeScroll(height)}
        </>
      )
    }

    return this.renderGrid(width, height)
  }

  private onGridRef = (ref: Grid | null) => {
    this.grid = ref
  }

  private onFakeScrollRef = (ref: HTMLDivElement | null) => {
    this.fakeScroll = ref
  }

  /**
   * Renders the react-virtualized Grid component
   *
   * @param width - The width of the Grid as given by AutoSizer
   * @param height - The height of the Grid as given by AutoSizer
   */
  private renderGrid(width: number, height: number) {
    // It is possible to send an invalid array such as [-1] to this component,
    // if you do, you get weird focus problems. We shouldn't be doing this.. but
    // if we do, send a non fatal exception to tell us about it.
    if (this.props.selectedRows[0] < 0) {
      sendNonFatalException(
        'invalidListSelection',
        new Error(
          `Invalid selected rows that contained a negative number passed to List component. This will cause keyboard navigation and focus problems.`
        )
      )
    }

    // The currently selected list item is focusable but if there's no focused
    // item the list itself needs to be focusable so that you can reach it with
    // keyboard navigation and select an item.
    const tabIndex =
      this.props.shouldDisableTabFocus === true
        ? -1
        : this.props.selectedRows.length < 1
          ? 0
          : -1

    // we select the last item from the selection array for this prop
    const activeDescendant =
      this.props.selectedRows.length && this.state.rowIdPrefix
        ? this.getRowId(
            this.props.selectedRows[this.props.selectedRows.length - 1]
          )
        : undefined

    const containerProps = this.getContainerProps(activeDescendant)

    const className = classNames('list-focus-container', {
      'in-keyboard-insertion-mode': this.inKeyboardInsertionMode,
    })

    return (
      <FocusContainer
        className={className}
        onKeyDown={this.onFocusContainerKeyDown}
        onFocusWithinChanged={this.onFocusWithinChanged}
      >
        <Grid
          id={this.props.accessibleListId}
          aria-labelledby={this.props.ariaLabelledBy}
          aria-label={this.props.ariaLabel}
          role={this.props.role ?? 'listbox'}
          ref={this.onGridRef}
          autoContainerWidth={true}
          containerRole="presentation"
          containerProps={containerProps}
          width={width}
          height={height}
          columnWidth={width}
          columnCount={1}
          aria-multiselectable={
            this.props.selectionMode !== 'single' ? true : undefined
          }
          rowCount={this.props.rowCount}
          rowHeight={this.props.rowHeight}
          cellRenderer={this.getRowRenderer(
            this.getFirstSelectableRowIndexPath()
          )}
          onScroll={this.onScroll}
          scrollTop={this.props.setScrollTop}
          overscanRowCount={4}
          style={this.gridStyle}
          tabIndex={tabIndex}
        />
      </FocusContainer>
    )
  }

  /**
   * Renders a fake scroll container which sits on top of the
   * react-virtualized Grid component in order for us to be
   * able to have nice looking scrollbars on Windows.
   *
   * The fake scroll bar synchronizes its position
   *
   * NB: Should only be used on win32 platforms and needs to
   * be coupled with styling that hides scroll bars on Grid
   * and accurately positions the fake scroll bar.
   *
   * @param height The height of the Grid as given by AutoSizer
   */
  private renderFakeScroll(height: number) {
    let totalHeight: number = 0

    if (typeof this.props.rowHeight === 'number') {
      totalHeight = this.props.rowHeight * this.props.rowCount
    } else {
      for (let i = 0; i < this.props.rowCount; i++) {
        totalHeight += this.props.rowHeight({ index: i })
      }
    }

    return (
      <div
        className="fake-scroll"
        ref={this.onFakeScrollRef}
        style={{ height }}
        onScroll={this.onFakeScroll}
      >
        <div style={{ height: totalHeight, pointerEvents: 'none' }} />
      </div>
    )
  }

  // Set the scroll position of the actual Grid to that
  // of the fake scroll bar. This is for mousewheel/touchpad
  // scrolling on top of the fake Grid or actual dragging of
  // the scroll thumb.
  private onFakeScroll = (e: React.UIEvent<HTMLDivElement>) => {
    // We're getting this event in reaction to the Grid
    // having been scrolled and subsequently updating the
    // fake scrollTop, ignore it
    if (this.lastScroll === 'grid') {
      this.lastScroll = null
      return
    }

    this.lastScroll = 'fake'

    // Use scrollToPosition instead of directly setting element.scrollTop.
    // Direct DOM mutation doesn't properly update react-virtualized's internal
    // state, which can cause rows to not render correctly after keyboard
    // navigation followed by scrollbar dragging.
    // See https://github.com/desktop/desktop/issues/21940
    this.grid?.scrollToPosition({
      scrollLeft: 0,
      scrollTop: e.currentTarget.scrollTop,
    })
  }

  private onRowMouseDown = (
    indexPath: RowIndexPath,
    event: React.MouseEvent<any>
  ) => {
    if (this.inKeyboardInsertionMode) {
      return
    }

    const { row } = indexPath

    if (this.canSelectRow(row)) {
      if (this.props.onRowMouseDown) {
        this.props.onRowMouseDown(row, event)
      }

      // macOS allow emulating a right click by holding down the ctrl key while
      // performing a "normal" click.
      const isRightClick =
        event.button === 2 ||
        (__DARWIN__ && event.button === 0 && event.ctrlKey)

      // prevent the right-click event from changing the selection if not necessary
      if (isRightClick && this.props.selectedRows.includes(row)) {
        return
      }

      const multiSelectKey = __DARWIN__ ? event.metaKey : event.ctrlKey

      if (
        event.shiftKey &&
        this.props.selectedRows.length &&
        this.props.selectionMode &&
        this.props.selectionMode !== 'single'
      ) {
        /*
         * if [shift] is pressed and selectionMode is different than 'single',
         * select all in-between first selection and current row
         */
        const selectionOrigin = this.props.selectedRows[0]

        if (this.props.onSelectionChanged) {
          const newSelection = createSelectionBetween(selectionOrigin, row)
          this.props.onSelectionChanged(newSelection, {
            kind: 'mouseclick',
            event,
          })
        }
        if (
          this.props.selectionMode === 'range' &&
          this.props.onSelectedRangeChanged
        ) {
          this.props.onSelectedRangeChanged(selectionOrigin, row, {
            kind: 'mouseclick',
            event,
          })
        }
      } else if (multiSelectKey && this.props.selectionMode === 'multi') {
        /*
         * if [ctrl] is pressed and selectionMode is 'multi',
         * toggle selection of the targeted row
         */
        if (this.props.onSelectionChanged) {
          let newSelection: ReadonlyArray<number>
          if (this.props.selectedRows.includes(row)) {
            // remove the ability to deselect the last item
            if (this.props.selectedRows.length === 1) {
              return
            }
            newSelection = this.props.selectedRows.filter(ix => ix !== row)
          } else {
            newSelection = [...this.props.selectedRows, row]
          }

          this.props.onSelectionChanged(newSelection, {
            kind: 'mouseclick',
            event,
          })
        }
      } else if (
        (this.props.selectionMode === 'range' ||
          this.props.selectionMode === 'multi') &&
        this.props.selectedRows.length > 1 &&
        this.props.selectedRows.includes(row)
      ) {
        // Do nothing. Multiple rows are already selected. We assume the user is
        // pressing down on multiple and may desire to start dragging. We will
        // invoke the single selection `onRowMouseUp` if they let go here and no
        // special keys are being pressed.
      } else if (
        this.props.selectedRows.length !== 1 ||
        (this.props.selectedRows.length === 1 &&
          row !== this.props.selectedRows[0])
      ) {
        /*
         * if no special key is pressed, and that the selection is different,
         * single selection occurs
         */
        this.selectSingleRowAfterMouseEvent(row, event)
      }
    }
  }

  private onRowMouseUp = (
    indexPath: RowIndexPath,
    event: React.MouseEvent<any>
  ) => {
    if (this.inKeyboardInsertionMode) {
      return
    }

    const { row } = indexPath

    if (!this.canSelectRow(row)) {
      return
    }

    // macOS allow emulating a right click by holding down the ctrl key while
    // performing a "normal" click.
    const isRightClick =
      event.button === 2 || (__DARWIN__ && event.button === 0 && event.ctrlKey)

    // prevent the right-click event from changing the selection if not necessary
    if (isRightClick && this.props.selectedRows.includes(row)) {
      return
    }

    const multiSelectKey = __DARWIN__ ? event.metaKey : event.ctrlKey

    if (
      !event.shiftKey &&
      !multiSelectKey &&
      this.props.selectedRows.length > 1 &&
      this.props.selectedRows.includes(row) &&
      (this.props.selectionMode === 'range' ||
        this.props.selectionMode === 'multi')
    ) {
      // No special keys are depressed and multiple rows were selected. The
      // onRowMouseDown event was ignored for this scenario because the user may
      // desire to started dragging multiple. However, if they let go, we want a
      // new single selection to occur.
      this.selectSingleRowAfterMouseEvent(row, event)
    }
  }

  private selectSingleRowAfterMouseEvent(
    row: number,
    event: React.MouseEvent<any>
  ): void {
    if (this.props.onSelectionChanged) {
      this.props.onSelectionChanged([row], { kind: 'mouseclick', event })
    }

    if (this.props.onSelectedRangeChanged) {
      this.props.onSelectedRangeChanged(row, row, {
        kind: 'mouseclick',
        event,
      })
    }

    if (this.props.onSelectedRowChanged) {
      const { rowCount } = this.props

      if (row < 0 || row >= rowCount) {
        log.debug(
          `[List.selectSingleRowAfterMouseEvent] unable to onSelectedRowChanged for row '${row}' as it is outside the bounds of the array [0, ${rowCount}]`
        )
        return
      }

      this.props.onSelectedRowChanged(row, { kind: 'mouseclick', event })
    }
  }

  private onDropDataInsertion = (indexPath: RowIndexPath, data: DragData) => {
    this.props.onDropDataInsertion?.(indexPath.row, data)
  }

  private onRowClick = (
    indexPath: RowIndexPath,
    event: React.MouseEvent<any>
  ) => {
    if (this.inKeyboardInsertionMode) {
      return
    }

    if (this.canSelectRow(indexPath.row) && this.props.onRowClick) {
      const rowCount = this.props.rowCount

      if (indexPath.row < 0 || indexPath.row >= rowCount) {
        log.debug(
          `[List.onRowClick] unable to onRowClick for row ${indexPath.row} as it is outside the bounds of the array [0, ${rowCount}]`
        )
        return
      }

      this.props.onRowClick(indexPath.row, { kind: 'mouseclick', event })
    }
  }

  private onRowDoubleClick = (
    indexPath: RowIndexPath,
    event: React.MouseEvent<any>
  ) => {
    if (this.inKeyboardInsertionMode) {
      return
    }

    if (!this.props.onRowDoubleClick) {
      return
    }

    this.props.onRowDoubleClick(indexPath.row, { kind: 'mouseclick', event })
  }

  private onScroll = ({
    scrollTop,
    clientHeight,
  }: {
    scrollTop: number
    clientHeight: number
  }) => {
    if (this.props.onScroll) {
      this.props.onScroll(scrollTop, clientHeight)
    }

    // Set the scroll position of the fake scroll bar to that
    // of the actual Grid. This is for mousewheel/touchpad scrolling
    // on top of the Grid.
    if (__WIN32__ && this.fakeScroll) {
      // We're getting this event in reaction to the fake scroll
      // having been scrolled and subsequently updating the
      // Grid scrollTop, ignore it.
      if (this.lastScroll === 'fake') {
        this.lastScroll = null
        return
      }

      this.lastScroll = 'grid'

      this.fakeScroll.scrollTop = scrollTop
    }

    this.updateKeyboardInsertionElementPosition()
  }

  /**
   * Explicitly put keyboard focus on the list or the selected item in the list.
   *
   * If the list a selected item it will be scrolled (if it's not already
   * visible) and it will receive keyboard focus. If the list has no selected
   * item the list itself will receive focus. From there keyboard navigation
   * can be used to select the first or last items in the list.
   *
   * This method is a noop if the list has not yet been mounted.
   */
  /** Return the scrollable grid element for parent components. */
  public getGridElement(): HTMLElement | null {
    return getGridElement(this.grid)
  }

  public focus() {
    const { selectedRows, rowCount } = this.props
    const lastSelectedRow = selectedRows.at(-1)

    if (lastSelectedRow !== undefined && lastSelectedRow < rowCount) {
      this.scrollRowToVisible(lastSelectedRow)
    } else {
      if (this.grid) {
        const element = getGridElement(this.grid)
        if (element) {
          element.focus()
        }
      }
    }
  }
}
