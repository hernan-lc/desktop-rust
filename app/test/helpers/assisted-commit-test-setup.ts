import { afterEach, beforeEach, vi } from 'vitest'
import { backend } from '../../src/backend/client'
import { setHooksEnvEnabled } from '../../src/lib/hooks/config'
import {
  installNodeHostBridge,
  uninstallNodeHostBridge,
} from './node-host-bridge'

/** Install the common isolated hostbridge and hooks environment for assisted-commit integration tests. */
export function setupAssistedCommitIntegrationHooks(): void {
  beforeEach(() => {
    // Drop per-test backend-method spies.
    vi.restoreAllMocks()
    installNodeHostBridge()
    setHooksEnvEnabled(false)
  })

  afterEach(() => {
    uninstallNodeHostBridge()
    localStorage.removeItem('git-hooks-env-enabled')
  })
}

/**
 * Records each host lock acquire's `lockId → path` so later operations can be
 * matched to a specific lock file.
 */
export function trackHostLockPaths(): Map<number, string> {
  const paths = new Map<number, string>()
  const original = backend().repositoryAssistedCommitLockAcquire.bind(backend())
  vi.spyOn(backend(), 'repositoryAssistedCommitLockAcquire').mockImplementation(
    async (repositoryPath, path, mode, createParent) => {
      const acquired = await original(repositoryPath, path, mode, createParent)
      paths.set(acquired.lockId, path)
      return acquired
    }
  )
  return paths
}
