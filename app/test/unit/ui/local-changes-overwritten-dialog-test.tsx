import assert from 'node:assert'
import { it, onTestFinished } from 'vitest'
import * as React from 'react'

import { Repository } from '../../../src/models/repository'
import { RetryAction, RetryActionType } from '../../../src/models/retry-actions'
import { Dispatcher } from '../../../src/ui/dispatcher'
import { LocalChangesOverwrittenDialog } from '../../../src/ui/local-changes-overwritten/local-changes-overwritten-dialog'
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '../../helpers/ui/vitest-render'

const repository = new Repository('/repo', 1, null, false)
const retryAction: RetryAction = {
  type: RetryActionType.Pull,
  repository,
}

async function stubHostIpc() {
  const hostBridge = await import('../../../src/web/host-bridge')
  const previousSend = hostBridge.hostIpc.send
  hostBridge.hostIpc.send = () => {}
  onTestFinished(() => {
    hostBridge.hostIpc.send = previousSend
  })
}

it('offers to move transitioned submodules aside instead of stashing', async () => {
  await stubHostIpc()
  let retried: RetryAction | undefined
  let stashAttempts = 0
  let dismissed = 0
  const dispatcher = {
    performRetry: async (action: RetryAction) => {
      retried = action
    },
    createStashForCurrentBranch: async () => {
      stashAttempts++
      return true
    },
  } as unknown as Dispatcher

  const view = render(
    <LocalChangesOverwrittenDialog
      repository={repository}
      dispatcher={dispatcher}
      hasExistingStash={false}
      retryAction={retryAction}
      onDismissed={() => dismissed++}
      files={[]}
      submoduleTransitions={['gemoji', 'app/static/common/gitignore']}
    />
  )

  assert.ok(
    screen.getByText(/incoming changes replace initialized submodules/i)
  )
  assert.equal(view.container.querySelectorAll('.files-list li').length, 2)
  assert.ok(screen.getByText(/Nothing in those backup folders is deleted/i))
  assert.equal(screen.queryByText(/stash your changes/i), null)

  fireEvent.click(
    screen.getByRole('button', {
      name: /move submodules aside and continue/i,
      hidden: true,
    })
  )

  await waitFor(() => assert.equal(dismissed, 1))
  assert.equal(stashAttempts, 0)
  assert.deepEqual(retried, {
    ...retryAction,
    moveSubmodulesAside: true,
  })
})

it('keeps the existing stash recovery when no submodule transition is reported', async () => {
  await stubHostIpc()
  const dispatcher = {
    createStashForCurrentBranch: async () => false,
  } as unknown as Dispatcher

  render(
    <LocalChangesOverwrittenDialog
      repository={repository}
      dispatcher={dispatcher}
      hasExistingStash={false}
      retryAction={retryAction}
      onDismissed={() => {}}
      files={['README.md']}
    />
  )

  assert.ok(screen.getByText(/stash your changes/i))
  assert.ok(
    screen.getByRole('button', {
      name: /stash changes and continue/i,
      hidden: true,
    })
  )
  assert.equal(
    screen.queryByRole('button', {
      name: /move submodules aside and continue/i,
      hidden: true,
    }),
    null
  )
})
