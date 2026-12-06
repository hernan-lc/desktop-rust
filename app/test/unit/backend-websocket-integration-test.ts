// @vitest-environment node
import { describe, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import {
  createBackendWebSocketHarness,
  enabled,
} from '../helpers/backend-websocket-harness'
import { runBridgeStartupPhase } from '../helpers/backend-websocket-integration/bridge-startup'
import { runRepositoryInitializationPhase } from '../helpers/backend-websocket-integration/repository-initialization'
import { runRepositoryConfigurationPhase } from '../helpers/backend-websocket-integration/repository-configuration'
import { runIndexAndHistoryPhase } from '../helpers/backend-websocket-integration/index-and-history'
import { runWorktreesBlobsAndStashPhase } from '../helpers/backend-websocket-integration/worktrees-blobs-and-stash'
import { runBranchCheckoutAndPicksPhase } from '../helpers/backend-websocket-integration/branch-checkout-and-picks'
import { runRebaseResetAndBranchesPhase } from '../helpers/backend-websocket-integration/rebase-reset-and-branches'
import { runSubmodulesAndSelectedChangesPhase } from '../helpers/backend-websocket-integration/submodules-and-selected-changes'
import { runAliasesAndMergeConflictsPhase } from '../helpers/backend-websocket-integration/aliases-and-merge-conflicts'
import { runExplicitRoutingAndCancellationPhase } from '../helpers/backend-websocket-integration/explicit-routing-and-cancellation'
import { runRenamesAndCommitHooksPhase } from '../helpers/backend-websocket-integration/renames-and-commit-hooks'
import { runUndoAndReconnectPhase } from '../helpers/backend-websocket-integration/undo-and-reconnect'
import { startedBackendWebSocketState } from '../helpers/backend-websocket-integration/session'

const route = vi.hoisted(() => ({
  client: undefined as BackendClient | undefined,
}))
vi.mock('../../src/lib/custom-integration', () => ({}))
vi.mock('../../src/backend/client', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/backend/client')>()),
  backend: () => {
    if (!route.client) throw new Error('No integration backend selected')
    return route.client
  },
}))
const { state } = createBackendWebSocketHarness(route)

describe.skipIf(!enabled || process.platform === 'win32')(
  'real Rust WebSocket bridge',
  () => {
    it('authenticates, cancels work, delivers events and reconnects without replay', async () => {
      const startup = {
        ...(await runBridgeStartupPhase({ state })),
        state: startedBackendWebSocketState(state),
      }
      const initialized = {
        ...startup,
        ...(await runRepositoryInitializationPhase(startup)),
      }
      await runRepositoryConfigurationPhase(initialized)
      const indexed = {
        ...initialized,
        ...(await runIndexAndHistoryPhase(initialized)),
      }
      const stashed = {
        ...indexed,
        ...(await runWorktreesBlobsAndStashPhase(indexed)),
      }
      await runBranchCheckoutAndPicksPhase(stashed)
      const rebased = {
        ...stashed,
        ...(await runRebaseResetAndBranchesPhase(stashed)),
      }
      const reviewed = {
        ...rebased,
        ...(await runSubmodulesAndSelectedChangesPhase(rebased)),
      }
      const merged = {
        ...reviewed,
        ...(await runAliasesAndMergeConflictsPhase(reviewed)),
      }
      await runExplicitRoutingAndCancellationPhase(merged)
      await runRenamesAndCommitHooksPhase(merged)
      await runUndoAndReconnectPhase(merged)
    }, 180_000)
  }
)
