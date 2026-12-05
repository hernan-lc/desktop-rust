import { vi } from 'vitest'
import type { BackendClient } from '../../src/backend/client'

// The snapshot transport is private in production; this shape keeps the
// request arguments checked when observing it in focused client tests.
export function rendererBackendOf(client: BackendClient) {
  return (
    client as unknown as {
      rendererBackend: {
        repositoryRendererRequest: (
          path: string,
          method: string,
          params: Record<string, unknown>
        ) => Promise<unknown>
      }
    }
  ).rendererBackend
}

export function comparisonSessionOf(client: BackendClient) {
  return (
    client as unknown as {
      comparisonSession: {
        releaseComparisonSnapshot: (id: string) => Promise<void>
      }
    }
  ).comparisonSession
}

export function installWryBridge(bridge: Record<string, unknown>) {
  Object.defineProperty(window, '__desktop', {
    configurable: true,
    value: { send: vi.fn(), on: vi.fn(), ...bridge },
  })
}
