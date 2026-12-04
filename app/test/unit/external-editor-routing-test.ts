import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BackendClient,
  overrideBackendForTests,
} from '../../src/backend/client'
import { AppStore } from '../../src/lib/stores/app-store'
import { Repository } from '../../src/models/repository'

function appStoreWithState(state: {
  readonly selectedExternalEditor: string | null
  readonly useCustomEditor: boolean
  readonly customEditor: { path: string; arguments: string } | null
}): AppStore {
  const store = Object.create(AppStore.prototype) as AppStore
  const mutable = store as unknown as {
    getState: () => typeof state
    emitError: (error: unknown) => void
  }
  mutable.getState = () => state
  mutable.emitError = vi.fn()
  return store
}

describe('external editor repository-file routing', () => {
  afterEach(() => {
    overrideBackendForTests(null)
  })

  it('passes a repository-relative named-editor target to the host unchanged', async () => {
    const openNamedRepositoryEditor = vi.fn().mockResolvedValue(undefined)
    overrideBackendForTests({
      availableRustEditors: async () => [
        { editor: 'Test Editor', path: '/usr/bin/test-editor' },
      ],
      openNamedRepositoryEditor,
    } as unknown as BackendClient)

    const store = appStoreWithState({
      selectedExternalEditor: 'Test Editor',
      useCustomEditor: false,
      customEditor: null,
    })
    const repository = new Repository('/repo', 1, null, false)

    await store._openRepositoryFileInExternalEditor(
      repository,
      'src/conflicted file.txt'
    )

    expect(openNamedRepositoryEditor).toHaveBeenCalledWith(
      '/repo',
      'src/conflicted file.txt',
      'Test Editor'
    )
  })

  it('passes a repository-relative custom-editor target to the host unchanged', async () => {
    const openCustomRepositoryEditor = vi.fn().mockResolvedValue(undefined)
    overrideBackendForTests({
      openCustomRepositoryEditor,
    } as unknown as BackendClient)

    const store = appStoreWithState({
      selectedExternalEditor: null,
      useCustomEditor: true,
      customEditor: { path: '/usr/bin/custom-editor', arguments: '--wait' },
    })
    const repository = new Repository('/repo', 1, null, false)

    await store._openRepositoryFileInExternalEditor(
      repository,
      'nested/file.txt'
    )

    expect(openCustomRepositoryEditor).toHaveBeenCalledWith(
      '/repo',
      'nested/file.txt',
      {
        program: '/usr/bin/custom-editor',
        args: ['--wait'],
        macosApp: false,
      }
    )
  })
})
