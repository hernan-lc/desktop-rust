import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { RepositoryNavigation } from '../../../src/ui/dispatcher/repository-navigation'
import { AppStore } from '../../../src/lib/stores/app-store'
import { RepositoryStateCache } from '../../../src/lib/stores/repository-state-cache'
import { CloneRepositoryTab } from '../../../src/models/clone-repository-tab'
import { Popup, PopupType } from '../../../src/models/popup'
import { Repository } from '../../../src/models/repository'

function createNavigation(repositories: ReadonlyArray<Repository> = []) {
  const events = {
    popups: new Array<Popup>(),
    selected: new Array<Repository>(),
    cloneTabs: new Array<CloneRepositoryTab>(),
    openInDesktopCallbacks: 0,
  }
  const appStore = {
    getState: () => ({ repositories }),
    _startOpenInDesktop: (fn: () => void) => {
      events.openInDesktopCallbacks++
      fn()
      return Promise.resolve(null)
    },
  } as unknown as AppStore
  const navigation = new RepositoryNavigation(
    appStore,
    {} as RepositoryStateCache,
    repository => {
      if (repository instanceof Repository) {
        events.selected.push(repository)
      }
      return Promise.resolve(
        repository instanceof Repository ? repository : null
      )
    },
    popup => {
      events.popups.push(popup)
      return Promise.resolve()
    },
    repository => Promise.resolve(repository),
    () => Promise.resolve(),
    tab => {
      events.cloneTabs.push(tab)
      return Promise.resolve()
    }
  )
  return { navigation, events }
}

describe('RepositoryNavigation', () => {
  it('opens the generic clone flow for a clone-url CLI action', async () => {
    const { navigation, events } = createNavigation()

    await navigation.dispatchCLIAction({
      kind: 'clone-url',
      url: 'https://github.com/octocat/desktop.git',
    })

    assert.equal(events.openInDesktopCallbacks, 1)
    assert.deepEqual(events.cloneTabs, [CloneRepositoryTab.Generic])
    assert.deepEqual(events.popups, [
      {
        type: PopupType.CloneRepository,
        initialURL: 'https://github.com/octocat/desktop.git',
      },
    ])
  })

  it('selects an existing repository instead of opening the add flow', async () => {
    const repository = new Repository('/tmp/desktop-fixture', 1, null, false)
    const { navigation, events } = createNavigation([repository])

    await navigation.openOrAddRepository(repository.path)

    assert.deepEqual(events.selected, [repository])
    assert.equal(events.openInDesktopCallbacks, 0)
    assert.deepEqual(events.popups, [])
  })

  it('opens the add flow when the path is not registered', async () => {
    const { navigation, events } = createNavigation()

    await navigation.openOrAddRepository('/tmp/new-repository')

    assert.equal(events.openInDesktopCallbacks, 1)
    assert.deepEqual(events.popups, [
      { type: PopupType.AddRepository, path: '/tmp/new-repository' },
    ])
  })
})
