import {
  DiffHunkExpansionType,
  DiffSelection,
  ITextDiff,
} from '../../models/diff'
import { IFileContents } from './syntax-highlighting'
import { ITokens } from '../../lib/highlighter/types'
import { ChangedFile } from './diff-helpers'
import { SearchResults, type ISelection } from './side-by-side-diff-utils'

export const isElement = (n: Node): n is Element =>
  n.nodeType === Node.ELEMENT_NODE
export const closestElement = (n: Node): Element | null =>
  isElement(n) ? n : n.parentElement

export const closestRow = (n: Node, container: Element) => {
  const row = closestElement(n)?.closest('div[role=row]')
  if (row && container.contains(row)) {
    const rowIndex =
      row.ariaRowIndex !== null ? parseInt(row.ariaRowIndex, 10) : NaN
    return isNaN(rowIndex) ? undefined : rowIndex
  }

  return undefined
}

export type SearchDirection = 'next' | 'previous'

export interface ISideBySideDiffProps {
  /** The file whose diff should be displayed. */
  readonly file: ChangedFile

  /** The initial diff */
  readonly diff: ITextDiff

  /**
   * Contents of the old and new files related to the current text diff.
   */
  readonly fileContents: IFileContents | null

  /**
   * Called when the includedness of lines or a range of lines has changed.
   * Only applicable when readOnly is false.
   */
  readonly onIncludeChanged?: (diffSelection: DiffSelection) => void

  /**
   * Called when the user wants to discard a selection of the diff.
   * Only applicable when readOnly is false.
   */
  readonly onDiscardChanges?: (
    diff: ITextDiff,
    diffSelection: DiffSelection
  ) => void

  /** Whether or not whitespace changes are hidden. */
  readonly hideWhitespaceInDiff: boolean

  /**
   * Whether we'll show a confirmation dialog when the user
   * discards changes.
   */
  readonly askForConfirmationOnDiscardChanges?: boolean

  /**
   * Whether we'll show the diff in a side-by-side layout.
   */
  readonly showSideBySideDiff: boolean

  /** Whether or not to show the diff check marks indicating inclusion in a commit */
  readonly showDiffCheckMarks: boolean

  /** Called when the user changes the hide whitespace in diffs setting. */
  readonly onHideWhitespaceInDiffChanged: (checked: boolean) => void
}

export interface ISideBySideDiffState {
  /** The diff that should be rendered */
  readonly diff: ITextDiff

  /**
   * The list of syntax highlighting tokens corresponding to
   * the previous contents of the file.
   */
  readonly beforeTokens?: ITokens
  /**
   * The list of syntax highlighting tokens corresponding to
   * the next contents of the file.
   */
  readonly afterTokens?: ITokens

  /**
   * Indicates whether the user is doing a text selection and in which
   * column is doing it. This allows us to limit text selection to that
   * specific column via CSS.
   */
  readonly selectingTextInRow: 'before' | 'after'

  /**
   * The current diff selection. This is used while
   * dragging the mouse over different lines to know where the user started
   * dragging and whether the selection is to add or remove lines from the
   * selection.
   **/
  readonly temporarySelection?: ISelection

  /**
   * Indicates the hunk that the user is currently hovering via the gutter.
   *
   * In this context, a hunk is not exactly equivalent to a diff hunk, but
   * instead marks a group of consecutive added/deleted lines.
   *
   * As an example, the following diff will contain a single diff hunk
   * (marked by the line starting with @@) but in this context we'll have two
   * hunks:
   *
   * |  @@ -1,4 +1,4 @@
   * |  line 1
   * |  -line 2
   * |  +line 2a
   * |  line 3
   * |  -line 4
   * |  +line 4a
   *
   * This differentiation makes selecting multiple lines by clicking on the
   * gutter more user friendly, since only consecutive modified lines get selected.
   */
  readonly hoveredHunk?: number

  readonly isSearching: boolean

  readonly searchQuery?: string

  readonly searchResults?: SearchResults

  readonly selectedSearchResult: number | undefined

  readonly ariaLiveMessage: string

  /** This tracks the last expanded hunk index so that we can refocus the expander after rerender */
  readonly lastExpandedHunk: {
    hunkIndex: number
    expansionType: DiffHunkExpansionType
  } | null
}
