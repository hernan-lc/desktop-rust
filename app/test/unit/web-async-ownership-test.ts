import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ canonical: vi.fn(), realpath: vi.fn() }))
vi.mock('node:async_hooks', async () =>
  vi.importActual('../../src/web/async_hooks')
)
vi.mock('fs/promises', () => ({
  realpath: mocks.realpath,
  default: { realpath: mocks.realpath },
}))
vi.mock('../../src/backend/client', () => ({
  backend: () => ({
    transportKind: 'ws',
    canonicalMutationPath: mocks.canonical,
  }),
}))
vi.mock('../../src/lib/git/core', () => ({ git: vi.fn() }))

import { createRepositoryOperationContext } from '../../src/lib/git/repository-operation-context'
import {
  acquireAssistedCommitGitLease,
  getRepositoryGitErrorPropagation,
  getRepositoryGitReadEnvironment,
  hasRepositoryGitOperationAccess,
  verifyRepositoryGitSpawnFence,
  withRepositoryGitErrorPropagation,
  withRepositoryGitOperation,
  withRepositoryGitSpawnFence,
} from '../../src/lib/git/repository-operation'

describe('browser assisted transaction ownership', () => {
  it('identifies the shim as unable to propagate ownership across awaits', async () => {
    const context = createRepositoryOperationContext<string>()
    expect(context.supportsAsyncPropagation).toBe(false)
    await context.run('owner', async () => {
      expect(context.getStore()).toBe('owner')
      await Promise.resolve()
      expect(context.getStore()).toBeUndefined()
    })
  })

  it('admits explicitly scoped work after awaits and rejects lost ownership', async () => {
    mocks.canonical.mockImplementation(async (path: string) => path)
    const lease = await acquireAssistedCommitGitLease('/repo')
    const fence = vi.fn()
    try {
      await lease.run(async scope => {
        await Promise.resolve()
        expect(hasRepositoryGitOperationAccess('/repo', scope)).toBe(true)
        expect(hasRepositoryGitOperationAccess('/repo')).toBe(false)
        const result = await withRepositoryGitOperation(
          '/repo',
          'mutation',
          async () => {
            await Promise.resolve()
            return withRepositoryGitOperation(
              '/repo',
              'read',
              async () => 'admitted',
              false,
              undefined,
              scope
            )
          },
          false,
          undefined,
          scope
        )
        expect(result).toBe('admitted')
        await expect(
          withRepositoryGitOperation('/repo', 'read', async () => {})
        ).rejects.toMatchObject({ code: 'busy' })
        await withRepositoryGitErrorPropagation(async strictScope => {
          await Promise.resolve()
          expect(getRepositoryGitErrorPropagation(strictScope)).toBe(true)
          expect(getRepositoryGitReadEnvironment(strictScope)).toEqual({
            GIT_OPTIONAL_LOCKS: '0',
          })
          await withRepositoryGitSpawnFence(
            fence,
            async fencedScope => {
              await Promise.resolve()
              verifyRepositoryGitSpawnFence(fencedScope)
              await withRepositoryGitOperation(
                '/repo',
                'read',
                async () => {},
                false,
                undefined,
                fencedScope
              )
            },
            strictScope
          )
        }, scope)
      })
      expect(fence).toHaveBeenCalledTimes(3)
    } finally {
      lease.release()
    }
  })
})
