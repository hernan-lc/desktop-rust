import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getProxyCommandPath: vi.fn(() => '/proxy'),
  mkdtemp: vi.fn(async () => '/unused'),
  cp: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  failNextListen: false,
}))

vi.mock('process-proxy', async () => {
  const { Server } = await import('node:net')
  return {
    getProxyCommandPath: mocks.getProxyCommandPath,
    createProxyProcessServer: () => {
      const server = new Server()
      if (mocks.failNextListen) {
        mocks.failNextListen = false
        // Mirror the webview shim semantics: the listener "opens" but reports
        // no usable address, so the hooks env falls back to the originals.
        server.address = () => null
      }
      return server
    },
  }
})

vi.mock('../../src/web/fs-promises', () => ({
  mkdtemp: mocks.mkdtemp,
  cp: mocks.cp,
  rm: mocks.rm,
}))

vi.mock('../../src/lib/hooks/config', () => ({
  getHooksEnvEnabled: () => true,
  getCacheHooksEnv: () => false,
  getGitHookEnvShell: () => 'git-bash',
}))

vi.mock('../../src/lib/hooks/get-repo-hooks', () => ({
  discoverRepoHooks: async () => ({ path: '/original', hooks: ['pre-push'] }),
}))

import { withHooksEnv } from '../helpers/legacy-hooks/with-hooks-env'

describe('withHooksEnv', () => {
  it('uses the original hooks when the renderer cannot open a proxy socket', async () => {
    mocks.failNextListen = true
    const env = { GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/original'" }
    const operate = vi.fn(
      async (
        _env: typeof env | Record<string, string | undefined> | undefined
      ) => 'done'
    )

    expect(
      await withHooksEnv(operate, '/repo', {
        env,
        interceptHooks: ['pre-push'],
      })
    ).toBe('done')
    expect(operate).toHaveBeenCalledExactlyOnceWith(env)
    expect(mocks.getProxyCommandPath).not.toHaveBeenCalled()
    expect(mocks.mkdtemp).not.toHaveBeenCalled()
    expect(mocks.cp).not.toHaveBeenCalled()
  })
})
