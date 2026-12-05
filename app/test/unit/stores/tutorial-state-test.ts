import assert from 'node:assert/strict'
import { beforeEach, describe, it, vi } from 'vitest'
import { IRepositoryState } from '../../../src/lib/app-state'
import { TutorialState } from '../../../src/lib/stores/tutorial-state'
import { StatsStore } from '../../../src/lib/stats'
import { Repository } from '../../../src/models/repository'
import { TutorialStep } from '../../../src/models/tutorial-step'

function createTutorialState() {
  const emitUpdate = vi.fn()
  const statsStore = {
    recordHighestTutorialStepCompleted: vi.fn(),
    recordTutorialEditorInstalled: vi.fn(),
    recordTutorialBranchCreated: vi.fn(),
    recordTutorialFileEdited: vi.fn(),
    recordTutorialCommitCreated: vi.fn(),
    recordTutorialBranchPushed: vi.fn(),
    recordTutorialPrCreated: vi.fn(),
    recordTutorialCompleted: vi.fn(),
  }
  const state = new TutorialState(
    () => ({}) as IRepositoryState,
    emitUpdate,
    statsStore as unknown as StatsStore,
    () => null
  )
  return { state, emitUpdate, statsStore }
}

function tutorialRepository(isTutorialRepository = true) {
  return new Repository(
    '/tmp/tutorial-repository',
    1,
    null,
    false,
    null,
    {},
    isTutorialRepository
  )
}

describe('TutorialState', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('pauses the tutorial and records the paused step in state', async () => {
    const { state, emitUpdate, statsStore } = createTutorialState()

    await state.pause(tutorialRepository())

    assert.equal(state.currentStep, TutorialStep.Paused)
    assert.equal(emitUpdate.mock.calls.length, 1)
    assert.equal(
      statsStore.recordHighestTutorialStepCompleted.mock.calls.length,
      0
    )
  })

  it('resumes a paused tutorial and records the next valid step', async () => {
    const { state, emitUpdate, statsStore } = createTutorialState()
    const repository = tutorialRepository()

    await state.pause(repository)
    await state.resume(repository)

    assert.equal(state.currentStep, TutorialStep.PickEditor)
    assert.equal(emitUpdate.mock.calls.length, 2)
    assert.deepEqual(
      statsStore.recordHighestTutorialStepCompleted.mock.calls.map(
        call => call[0]
      ),
      [0]
    )
  })

  it('exits tutorial state when selecting a non-tutorial repository', () => {
    const { state } = createTutorialState()
    state.currentStep = TutorialStep.CreateBranch

    state.exitIfNotTutorialRepository(tutorialRepository(false))

    assert.equal(state.currentStep, TutorialStep.NotApplicable)
  })

  it('keeps tutorial state when selecting the tutorial repository', () => {
    const { state } = createTutorialState()
    state.currentStep = TutorialStep.CreateBranch

    state.exitIfNotTutorialRepository(tutorialRepository())

    assert.equal(state.currentStep, TutorialStep.CreateBranch)
  })
})
