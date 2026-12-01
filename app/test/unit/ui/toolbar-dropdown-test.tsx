import assert from 'node:assert'
import { describe, it } from 'vitest'
import * as React from 'react'
import { fireEvent, render, screen } from '../../helpers/ui/vitest-render'
import { ToolbarDropdown } from '../../../src/ui/toolbar/dropdown'

describe('ToolbarDropdown secondary action', () => {
  it('renders an independent action beside the dropdown trigger', () => {
    let opened = 0
    let checked = 0
    render(
      <ToolbarDropdown
        title="Current branch"
        dropdownState="closed"
        onDropdownStateChanged={() => {
          opened++
        }}
        dropdownContentRenderer={() => null}
        secondaryAction={
          <button
            type="button"
            onClick={() => {
              checked++
            }}
          >
            PR checks
          </button>
        }
      />
    )

    const branch = screen.getByRole('button', { name: 'Current branch' })
    const checks = screen.getByRole('button', { name: 'PR checks' })
    assert.strictEqual(branch.contains(checks), false)

    fireEvent.click(checks)
    assert.strictEqual(checked, 1)
    assert.strictEqual(opened, 0)

    fireEvent.click(branch)
    assert.strictEqual(opened, 1)
    assert.strictEqual(checked, 1)
  })
})
