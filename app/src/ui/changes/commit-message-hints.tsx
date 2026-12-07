import * as React from 'react'
import { classNames } from '../../lib/classnames'
import { assertNever } from '../../lib/fatal-error'
import { Button } from '../lib/button'
import { TooltipDirection } from '../lib/tooltip'
import { ToggledtippedContent } from '../lib/toggletipped-content'
import { Octicon } from '../octicons'
import * as octicons from '../octicons/octicons.generated'
import {
  ICommitMessageProps,
  ICommitMessageState,
} from './commit-message-types'

export function renderSummaryLengthHint(): React.JSX.Element | null {
  return (
    <ToggledtippedContent
      delay={0}
      tooltip={
        <>
          <div className="title">
            Great commit summaries contain fewer than 50 characters
          </div>
          <div className="description">
            Place extra information in the description field.
          </div>
        </>
      }
      ariaLiveMessage={
        'Great commit summaries contain fewer than 50 characters. Place extra information in the description field.'
      }
      direction={TooltipDirection.NORTH}
      className="length-hint"
      tooltipClassName="length-hint-tooltip"
      ariaLabel="Open Summary Length Info"
    >
      <Octicon symbol={octicons.lightBulb} />
    </ToggledtippedContent>
  )
}

export function renderRepoRuleCommitMessageFailureHint(
  state: ICommitMessageState,
  onToggleRuleFailurePopover: () => void
): React.JSX.Element | null {
  // enableRepoRules FF is checked before this method

  if (state.repoRuleCommitMessageFailures.status === 'pass') {
    return null
  }

  const canBypass = state.repoRuleCommitMessageFailures.status === 'bypass'

  let ariaLabelPrefix: string
  let bypassMessage = ''
  if (canBypass) {
    ariaLabelPrefix = 'Warning'
    bypassMessage = ', but you can bypass them'
  } else {
    ariaLabelPrefix = 'Error'
  }

  return (
    <button
      id="commit-message-failure-hint"
      className="commit-message-failure-hint button-component"
      aria-label={`${ariaLabelPrefix}: Commit message fails repository rules${bypassMessage}. View details.`}
      aria-haspopup="dialog"
      aria-expanded={state.isRuleFailurePopoverOpen}
      onClick={onToggleRuleFailurePopover}
    >
      <Octicon
        symbol={canBypass ? octicons.alert : octicons.stop}
        className={canBypass ? 'warning-icon' : 'error-icon'}
      />
    </button>
  )
}

export function renderCommitProgress(props: ICommitMessageProps) {
  const { isCommitting, hookProgress, onShowCommitProgress } = props
  if (!isCommitting || !hookProgress) {
    return null
  }

  const { status, hookName } = hookProgress

  const text =
    hookName === 'pre-auto-gc' && status === 'finished'
      ? 'Optimizing repository…'
      : status === 'started'
        ? `${hookName} hook running…`
        : status === 'finished'
          ? `${hookName} hook finished`
          : status === 'failed'
            ? `${hookName} hook failed`
            : assertNever(status, `Unknown hook status: ${status}`)

  const cn = classNames('commit-progress', {
    'with-button': onShowCommitProgress !== undefined,
  })
  return (
    <div className={cn}>
      <div className="description">{text}</div>
      {onShowCommitProgress && (
        <Button tooltip="Show commit progress" onClick={onShowCommitProgress}>
          <Octicon symbol={octicons.terminal} />
        </Button>
      )}
    </div>
  )
}
