import { seed } from './assisted-commit'
import { writeFile } from 'fs/promises'
import { getWorkingDirectoryDiff } from '../../src/lib/git/diff'
import assert from 'node:assert'
import { join } from 'path'
import { hostIpc } from '../../src/web/host-bridge'
import { AppStore } from '../../src/lib/stores/app-store'
import { AccountsStore } from '../../src/lib/stores/accounts-store'
import { AliveStore } from '../../src/lib/stores/alive-store'
import { NotificationsStore } from '../../src/lib/stores/notifications-store'
import { PullRequestCoordinator } from '../../src/lib/stores/pull-request-coordinator'
import { Dispatcher } from '../../src/ui/dispatcher'
import { StatsStore } from '../../src/lib/stats'
import { Repository } from '../../src/models/repository'
import { ICopilotAssistedCommitRequest } from '../../src/models/copilot-assisted-commit'
import { DiffSelectionType, DiffType } from '../../src/models/diff'
import {
  createTestRepositoriesStore,
  createTestStores,
} from './app-store-test-harness'
import { TestStatsDatabase } from './databases/test-stats-database'
import { TestActivityMonitor } from './test-activity-monitor'
import { fakePost } from '../fake-stats-post'
import {
  createMockPlanner,
  makeCopilotAccount,
  wholeSelectionResponse,
} from './copilot-assisted-commit'
import { vi } from 'vitest'
import { onTestCleanup, type TestCleanupContext } from './temp'

let harnessDatabaseSequence = 0

/** Real AppStore/Dispatcher and Git, with synthetic model/auth and UI clock only. */
export async function createAssistedCommitRunHarness(
  t: TestCleanupContext,
  accountsStore?: AccountsStore
) {
  const previousSend = hostIpc.send
  hostIpc.send = () => {}
  onTestCleanup(t, () => {
    hostIpc.send = previousSend
  })
  const setTimeoutSpy = vi
    .spyOn(window, 'setTimeout')
    .mockImplementation(
      () => 0 as unknown as ReturnType<typeof window.setTimeout>
    )
  const addEventListenerSpy = vi
    .spyOn(window, 'addEventListener')
    .mockImplementation(() => {})
  onTestCleanup(t, () => {
    setTimeoutSpy.mockRestore()
    addEventListenerSpy.mockRestore()
  })
  const previousPreviewFeatures = process.env.GITHUB_DESKTOP_PREVIEW_FEATURES
  process.env.GITHUB_DESKTOP_PREVIEW_FEATURES = '1'
  onTestCleanup(t, () => {
    localStorage.clear()
    if (previousPreviewFeatures === undefined) {
      delete process.env.GITHUB_DESKTOP_PREVIEW_FEATURES
    } else {
      process.env.GITHUB_DESKTOP_PREVIEW_FEATURES = previousPreviewFeatures
    }
  })
  const databaseSequence = ++harnessDatabaseSequence
  const stores = createTestStores(
    accountsStore,
    createTestRepositoriesStore(
      `TestRepositoriesDatabase-assisted-${databaseSequence}`
    )
  )
  const account = await stores.accountsStore.addAccount(makeCopilotAccount())
  if (account === null) {
    throw new Error('Could not install the synthetic credential session')
  }
  const statsDb = new TestStatsDatabase(
    `TestStatsDatabase-assisted-${databaseSequence}`
  )
  const statsStore = new StatsStore(
    statsDb,
    new TestActivityMonitor(),
    fakePost
  )
  const commits = vi.spyOn(statsStore, 'recordCommit')
  const coordinator = new PullRequestCoordinator(
    stores.pullRequestStore,
    stores.repositoriesStore
  )
  const alive = new AliveStore(stores.accountsStore)
  vi.spyOn(alive, 'setEnabled').mockImplementation(() => {})
  const notifications = new NotificationsStore(
    stores.accountsStore,
    alive,
    coordinator,
    statsStore,
    stores.repositoriesStore
  )
  const planner = createMockPlanner(t)
  const runtime = vi
    .spyOn(planner.store, 'isAssistedCommitRuntimeAvailable')
    .mockImplementation(async () => true)
  const defaultProposal: typeof planner.store.proposeAssistedCommitPlan =
    async (_account, analysis) =>
      wholeSelectionResponse(analysis, 'Commit selected changes')
  const propose = vi
    .spyOn(planner.store, 'proposeAssistedCommitPlan')
    .mockImplementation(defaultProposal)
  vi.spyOn(planner.store, 'getQuotaSnapshots').mockImplementation(
    async () => null
  )
  const appStore = new AppStore(
    stores.gitHubUserStore,
    stores.cloningRepositoriesStore,
    stores.issuesStore,
    statsStore,
    stores.signInStore,
    stores.accountsStore,
    stores.repositoriesStore,
    coordinator,
    stores.repositoryStateCache,
    stores.apiRepositoriesStore,
    notifications,
    planner.store
  )
  appStore['accounts'] = [account]
  appStore['windowState'] = 'hidden'
  const assisted = appStore['assistedCommits']
  assisted.dialogs['lastConsent'] = Date.now()
  const dispatcher = new Dispatcher(
    appStore,
    stores.repositoryStateCache,
    statsStore,
    stores.commitStatusStore
  )

  const register = async (source: Repository) => {
    const id = await stores.repositoriesStore['db'].repositories.add({
      path: source.path,
      gitHubRepositoryID: null,
      missing: false,
      alias: null,
      gitDir: join(source.path, '.git'),
      lastStashCheckDate: null,
    })
    const repository = new Repository(
      source.path,
      id,
      source.gitHubRepository,
      false,
      null,
      {},
      false,
      join(source.path, '.git')
    )
    await appStore._loadStatus(repository)
    await appStore['updateChangesWorkingDirectoryDiff'](repository)
    dispatcher.setCommitMode(repository, 'copilot')
    return repository
  }
  const request = (
    repository: Repository,
    overrides: Partial<ICopilotAssistedCommitRequest> = {}
  ): ICopilotAssistedCommitRequest => {
    const state = stores.repositoryStateCache.get(repository)
    return {
      files: state.changesState.workingDirectory.files.filter(
        file => file.selection.getSelectionType() !== DiffSelectionType.None
      ),
      trailers: [],
      skipCommitHooks: state.skipCommitHooks,
      signOffCommits: state.signOffCommits,
      allowEmptyCommit: state.allowEmptyCommit,
      ...overrides,
    }
  }
  const state = (repository: Repository) =>
    stores.repositoryStateCache.get(repository)
  const cancel = (repository: Repository) => {
    const run = state(repository).changesState.assistedCommit
    if (run.kind !== 'idle') {
      dispatcher.cancelCopilotAssistedCommits(repository, run.runId)
    }
  }
  return {
    appStore,
    assisted,
    dispatcher,
    planner,
    propose,
    runtime,
    stores,
    statsStore,
    commits,
    register,
    request,
    state,
    cancel,
  }
}

/** Create a real two-hunk change with only one hunk selected. */
export async function partialSelectionFixture(
  t: TestCleanupContext,
  selectedHunk = 0,
  whitespaceSuffix = false
) {
  const base = Array.from({ length: 60 }, (_, index) => `line ${index + 1}\n`)
  const source = await seed(t, { file: base.join('') })
  const current = [...base]
  current[3] = 'selected prefix\n'
  current[49] = whitespaceSuffix ? 'line 50    \n' : 'selected suffix\n'
  await writeFile(join(source.path, 'file'), current.join(''))
  const h = await createAssistedCommitRunHarness(t)
  const repository = await h.register(source)
  const file = h.request(repository).files[0]
  const diff = await getWorkingDirectoryDiff(repository, file)
  assert.ok(diff.kind === DiffType.Text && diff.hunks.length === 2)
  let selection = file.selection
  for (const [hunkIndex, hunk] of diff.hunks.entries()) {
    if (hunkIndex !== selectedHunk) {
      for (const [index, line] of hunk.lines.entries()) {
        if (line.isIncludeableLine()) {
          selection = selection.withLineSelection(
            hunk.unifiedDiffStart + index,
            false
          )
        }
      }
    }
  }
  await h.dispatcher.changeFileLineSelection(repository, file, selection)
  return { h, repository, current }
}
