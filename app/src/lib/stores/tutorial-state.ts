import { assertNever } from '../fatal-error'
import { IRepositoryState } from '../app-state'
import { StatsStore } from '../stats'
import {
  isValidTutorialStep,
  orderedTutorialSteps,
  TutorialStep,
} from '../../models/tutorial-step'
import { Repository } from '../../models/repository'
import { OnboardingTutorialAssessor } from './helpers/tutorial-assessor'

/** Onboarding tutorial progression state and user-driven tutorial actions. */
export class TutorialState {
  /** Which step the user needs to complete next in the onboarding tutorial. */
  public currentStep = TutorialStep.NotApplicable

  private readonly assessor: OnboardingTutorialAssessor

  public constructor(
    private readonly getRepositoryState: (
      repository: Repository
    ) => IRepositoryState,
    private readonly emitUpdate: () => void,
    private readonly statsStore: StatsStore,
    getResolvedExternalEditor: () => string | null
  ) {
    this.assessor = new OnboardingTutorialAssessor(getResolvedExternalEditor)
  }

  public isInTutorial(): boolean {
    return this.currentStep !== TutorialStep.NotApplicable
  }

  public isPickEditorStep(): boolean {
    return this.currentStep === TutorialStep.PickEditor
  }

  public exitIfNotTutorialRepository(repository: unknown): void {
    if (
      this.isInTutorial() &&
      (!(repository instanceof Repository) || !repository.isTutorialRepository)
    ) {
      this.currentStep = TutorialStep.NotApplicable
    }
  }

  /** Figure out what step of the tutorial the user needs to do next. */
  public async updateCurrentStep(repository: Repository): Promise<void> {
    const currentStep = await this.assessor.getCurrentStep(
      repository.isTutorialRepository,
      this.getRepositoryState(repository)
    )

    if (currentStep !== this.currentStep) {
      this.currentStep = currentStep
      log.info(`Current tutorial step is now ${currentStep}`)
      this.recordTutorialStepCompleted(currentStep)
      this.emitUpdate()
    }
  }

  private recordTutorialStepCompleted(step: TutorialStep): void {
    if (!isValidTutorialStep(step)) {
      return
    }

    this.statsStore.recordHighestTutorialStepCompleted(
      orderedTutorialSteps.indexOf(step)
    )

    switch (step) {
      case TutorialStep.PickEditor:
        break
      case TutorialStep.CreateBranch:
        this.statsStore.recordTutorialEditorInstalled()
        break
      case TutorialStep.EditFile:
        this.statsStore.recordTutorialBranchCreated()
        break
      case TutorialStep.MakeCommit:
        this.statsStore.recordTutorialFileEdited()
        break
      case TutorialStep.PushBranch:
        this.statsStore.recordTutorialCommitCreated()
        break
      case TutorialStep.OpenPullRequest:
        this.statsStore.recordTutorialBranchPushed()
        break
      case TutorialStep.AllDone:
        this.statsStore.recordTutorialPrCreated()
        this.statsStore.recordTutorialCompleted()
        break
      case TutorialStep.Announced:
        break
      default:
        assertNever(step, 'Unaccounted for step type')
    }
  }

  public async resume(repository: Repository) {
    this.assessor.resumeTutorial()
    await this.updateCurrentStep(repository)
  }

  public async pause(repository: Repository) {
    this.assessor.pauseTutorial()
    await this.updateCurrentStep(repository)
  }

  public async skipPickEditor(repository: Repository) {
    this.assessor.skipPickEditor()
    await this.updateCurrentStep(repository)
  }

  public async markPullRequestStepAsComplete(repository: Repository) {
    this.assessor.markPullRequestTutorialStepAsComplete()
    await this.updateCurrentStep(repository)
  }

  public async markCompletionAsAnnounced(repository: Repository) {
    this.assessor.markTutorialCompletionAsAnnounced()
    await this.updateCurrentStep(repository)
  }

  public onNewTutorialRepository(): void {
    this.assessor.onNewTutorialRepository()
  }
}
