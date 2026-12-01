import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Account } from '../../src/models/account'

const mocks = vi.hoisted(() => ({
  push: vi.fn(async () => undefined),
  backend: {
    initializeDesktopRepository: vi.fn(async () => undefined),
    writeRepositoryCreationFile: vi.fn(async () => undefined),
    createInitialCommit: vi.fn(async () => undefined),
    manageRepositoryRemote: vi.fn(async () => undefined),
  },
  createRepository: vi.fn(async () => ({
    default_branch: 'main',
    clone_url: 'https://github.com/octocat/desktop-tutorial.git',
  })),
  pathExists: vi.fn(async () => false),
}))

vi.mock('../../src/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  API: class {
    createRepository = mocks.createRepository
  },
}))
vi.mock('../../src/lib/git/push', () => ({ push: mocks.push }))
vi.mock('../../src/lib/path-exists', () => ({
  pathExists: mocks.pathExists,
}))
vi.mock('../../src/backend/client', () => ({
  backend: () => mocks.backend,
}))

import { createTutorialRepository } from '../../src/lib/stores/helpers/create-tutorial-repository'

const account = new Account(
  'octocat',
  'https://api.github.com',
  'token-never-sent',
  [],
  '',
  42,
  'Octocat',
  'free'
)

describe('createTutorialRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.push.mockResolvedValue(undefined)
    mocks.pathExists.mockResolvedValue(false)
  })

  it('pushes with the explicit account instead of trampoline credentials', async () => {
    await createTutorialRepository(
      account,
      'desktop-tutorial',
      '/tutorial/path',
      () => {}
    )
    expect(mocks.push).toHaveBeenCalledTimes(1)
    const options = (mocks.push.mock.calls[0] as unknown[])[5]
    expect(options).toEqual({
      account: {
        endpoint: 'https://api.github.com',
        login: 'octocat',
        id: 42,
      },
    })
    expect(options).not.toHaveProperty('trampoline')
  })

  it('refuses to push for an account without a numeric identity', async () => {
    const anonymous = new Account(
      'ghost',
      'https://api.github.com',
      'token',
      [],
      '',
      -1,
      '',
      'free'
    )
    await expect(
      createTutorialRepository(
        anonymous,
        'desktop-tutorial',
        '/tutorial/path',
        () => {}
      )
    ).rejects.toThrow('missing its numeric identity')
    expect(mocks.push).not.toHaveBeenCalled()
  })
})
