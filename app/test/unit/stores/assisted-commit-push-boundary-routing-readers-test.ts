/* eslint-disable no-sync */
import assert from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'vitest'
import * as FileSystem from 'fs/promises'
import * as FileSystemSync from 'fs'
import { join } from 'path'
import {
  installNodeHostBridge,
  uninstallNodeHostBridge,
} from '../../helpers/node-host-bridge'
import {
  boundaryModules,
  boundaryState,
  nodeBackend,
  reset,
} from './assisted-commit-push-boundary-support'

describe('assisted native push boundary', () => {
  beforeEach(() => installNodeHostBridge())
  afterEach(() => uninstallNodeHostBridge())
  for (const reader of ['refresh', 'status'] as const) {
    it(`rejects a substituted accepted ${reader} alias before waiting on a foreign lease`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const foreign = await boundaryModules.fixtures.seed(t, {
        foreign: 'Foreign checkout\n',
      })
      const alias = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'execution-alias'
      )
      await FileSystem.symlink(source.path, alias, 'junction')
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(
        new boundaryModules.repositories.Repository(
          alias,
          source.id,
          null,
          false
        )
      )
      h.appStore['selectedRepository'] = repository
      let renderedRetry: string | null | undefined
      let renderedError: Error | undefined
      const subscription = h.appStore.onDidUpdate(state => {
        const selected = state.selectedState
        if (
          selected?.type ===
          boundaryModules.selectionStates.SelectionType.Repository
        ) {
          const assisted = selected.state.changesState.assistedCommit
          if (assisted.kind === 'error') {
            renderedRetry = assisted.retry
            renderedError = assisted.error
          }
        }
      })
      t.onTestFinished(() => subscription.dispose())
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      const failure = new Error('Synthetic acknowledged refresh failure')
      boundaryState.afterPush = async () => {
        boundaryState.afterPush = undefined
        boundaryState.statusFailure = failure
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, 'refresh')
      assert.strictEqual(renderedRetry, 'refresh')
      await FileSystem.unlink(alias)
      await FileSystem.symlink(foreign.path, alias, 'junction')
      const lease =
        await boundaryModules.operations.acquireAssistedCommitGitLease(
          foreign.path
        )
      let timer: NodeJS.Timeout | undefined
      const refresh =
        reader === 'refresh'
          ? h.appStore._refreshRepository(repository)
          : h.appStore._loadStatus(repository)
      try {
        const error = await Promise.race([
          refresh.then(
            () => undefined,
            error => error
          ),
          new Promise<Error>(resolve => {
            timer = setTimeout(
              () =>
                resolve(new Error('Accepted refresh waited on foreign lease')),
              2000
            )
          }),
        ])
        assert.ok(error instanceof Error)
        assert.notStrictEqual(
          error.message,
          'Accepted refresh waited on foreign lease'
        )
        assert.ok(
          boundaryModules.errors
            .assistedCommitErrorCauses(error)
            .some(
              cause =>
                cause instanceof Error &&
                cause.message.includes('original repository owner changed')
            )
        )
        const settled = h.state(repository).changesState.assistedCommit
        assert.ok(settled.kind === 'error')
        assert.strictEqual(settled.retry, null)
        assert.strictEqual(renderedRetry, null)
        assert.strictEqual(renderedError, settled.error)
        assert.strictEqual(await remote.tip(), outcome.result.head.sha)
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(boundaryState.pushArguments.length, 1)
        assert.strictEqual(h.propose.mock.calls.length, 1)
        assert.strictEqual(
          h.assisted.state['selectionReaders'].has(repository.id),
          false
        )
      } finally {
        clearTimeout(timer)
        lease.release()
        await refresh.catch(() => {})
      }
      assert.strictEqual(await boundaryModules.fixtures.count(foreign), 1)
    })
  }

  it('rejects canonical checkout substitution during accepted reader registration before foreign admission', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const foreign = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout\n',
    })
    const alias = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'execution-alias'
    )
    await FileSystem.symlink(source.path, alias, 'junction')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(
      new boundaryModules.repositories.Repository(alias, source.id, null, false)
    )
    h.appStore['selectedRepository'] = repository
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      boundaryState.statusFailure = new Error(
        'Synthetic acknowledged refresh failure'
      )
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, 'refresh')
    const lease =
      await boundaryModules.operations.acquireAssistedCommitGitLease(
        foreign.path
      )
    const parked = `${source.path}-original`
    let moved = false
    const subscription = h.appStore.onDidUpdate(() => {
      if (!moved && h.assisted.state['selectionReaders'].has(repository.id)) {
        FileSystemSync.renameSync(source.path, parked)
        FileSystemSync.symlinkSync(foreign.path, source.path, 'junction')
        moved = true
      }
    })
    let timer: NodeJS.Timeout | undefined
    const reading = h.appStore._loadStatus(repository)
    try {
      const error = await Promise.race([
        reading.then(
          () => undefined,
          error => error
        ),
        new Promise<Error>(resolve => {
          timer = setTimeout(
            () =>
              resolve(new Error('Registered reader waited on foreign lease')),
            2000
          )
        }),
      ])
      assert.strictEqual(moved, true)
      assert.ok(error instanceof Error)
      assert.notStrictEqual(
        error.message,
        'Registered reader waited on foreign lease'
      )
      assert.strictEqual(
        h.assisted.state['selectionReaders'].has(repository.id),
        false
      )
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      assert.strictEqual(h.propose.mock.calls.length, 1)
    } finally {
      clearTimeout(timer)
      subscription.dispose()
      if (moved) {
        await FileSystem.unlink(source.path)
        await FileSystem.rename(parked, source.path)
      }
      lease.release()
      await reading.catch(() => {})
    }
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(await boundaryModules.fixtures.count(foreign), 1)
  })

  for (const retry of ['push', 'refresh'] as const) {
    it(`refuses canonical substitution during ${retry} retry admission without waiting on foreign recovery`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const foreign = await boundaryModules.fixtures.seed(t, {
        foreign: 'Foreign checkout\n',
      })
      const alias = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'execution-alias'
      )
      await FileSystem.symlink(source.path, alias, 'junction')
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(
        new boundaryModules.repositories.Repository(
          alias,
          source.id,
          null,
          false
        )
      )
      h.appStore['selectedRepository'] = repository
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      if (retry === 'push') {
        boundaryState.reportPushFailure = new Error(
          'Synthetic remote response lost'
        )
      } else {
        boundaryState.afterPush = async () => {
          boundaryState.afterPush = undefined
          boundaryState.statusFailure = new Error(
            'Synthetic acknowledged refresh failure'
          )
        }
      }
      boundaryState.capturePushes = true
      const initial = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.strictEqual(
        initial.kind,
        retry === 'push' ? 'push-error' : 'pushed'
      )
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'push-error' || state.kind === 'error')
      const lease =
        await boundaryModules.operations.acquireAssistedCommitGitLease(
          foreign.path
        )
      const parked = `${source.path}-original`
      let moved = false
      const subscription = h.appStore.onDidUpdate(() => {
        const current = h.state(repository).changesState.assistedCommit
        if (
          !moved &&
          current.kind === (retry === 'push' ? 'preparing-push' : 'refreshing')
        ) {
          FileSystemSync.renameSync(source.path, parked)
          FileSystemSync.symlinkSync(foreign.path, source.path, 'junction')
          moved = true
        }
      })
      let timer: NodeJS.Timeout | undefined
      const retrying =
        retry === 'push'
          ? h.dispatcher.retryCopilotAssistedCommitPush(repository, state.runId)
          : h.dispatcher.retryCopilotAssistedCommitRecovery(
              repository,
              state.runId
            )
      try {
        const completed = await Promise.race([
          retrying.then(() => true),
          new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), 2000)
          }),
        ])
        assert.strictEqual(moved, true)
        assert.strictEqual(
          completed,
          true,
          'Retry waited on foreign recovery lease'
        )
        const settled = h.state(repository).changesState.assistedCommit
        assert.ok(settled.kind === 'push-error' || settled.kind === 'error')
        assert.strictEqual(settled.settling, false)
        assert.strictEqual(boundaryState.pushArguments.length, 1)
        assert.strictEqual(h.propose.mock.calls.length, 1)
      } finally {
        clearTimeout(timer)
        subscription.dispose()
        if (moved) {
          await FileSystem.unlink(source.path)
          await FileSystem.rename(parked, source.path)
        }
        lease.release()
        await retrying
      }
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(await boundaryModules.fixtures.count(foreign), 1)
      assert.strictEqual(
        await remote.tip(),
        await boundaryModules.fixtures.tip(source)
      )
    })
  }

  it('never resumes accepted deferred History through a substituted execution alias', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout\n',
    })
    const alias = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'alias'
    )
    await FileSystem.symlink(source.path, alias, 'junction')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(
      new boundaryModules.repositories.Repository(alias, source.id, null, false)
    )
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let retargetedAt = 0
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      await FileSystem.cp(
        join(source.path, '.git', 'objects'),
        join(replacement.path, '.git', 'objects'),
        { recursive: true }
      )
      const accepted = await boundaryModules.fixtures.tip(source)
      h.dispatcher.changeCommitSelection(repository, [accepted], true)
      h.assisted.readers['deferredHistory'].set(repository.id, repository)
      await FileSystem.unlink(alias)
      await FileSystem.symlink(replacement.path, alias, 'junction')
      retargetedAt = boundaryState.allExecutions.length
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    assert.ok(retargetedAt > 0)
    assert.strictEqual(
      boundaryState.allExecutions
        .slice(retargetedAt)
        .some(
          call =>
            call.path === alias &&
            (call.args.includes('log') || call.args.includes('diff'))
        ),
      false
    )
    assert.strictEqual(
      h.assisted.readers['deferredHistory'].has(repository.id),
      false
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(await boundaryModules.fixtures.count(replacement), 1)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  for (const phase of ['deferred refresh', 'selection readers'] as const) {
    it(`returns acknowledged push with actual ${phase} settlement error`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      const failure = Object.assign(new Error(`Synthetic final ${phase} EIO`), {
        code: 'EIO',
      })
      let injected = false
      if (phase === 'deferred refresh') {
        const update = h.assisted.state['set'].bind(h.assisted.state)
        h.assisted.state['set'] = (run, state) => {
          update(run, state)
          if (run.pushSucceeded && state.kind === 'idle' && !injected) {
            injected = true
            h.assisted.readers['deferredRefreshes'].set(
              repository.id,
              repository
            )
            boundaryState.statusFailure = failure
          }
        }
      } else {
        const finish = h.assisted.readers['finish'].bind(h.assisted.readers)
        h.assisted.readers['finish'] = async run => {
          await finish(run)
          if (run.pushSucceeded && !injected) {
            injected = true
            h.assisted.readers['invalidate'](repository, run, failure)
          }
        }
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.strictEqual(injected, true)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, 'refresh')
      assert.ok(outcome.refreshError)
      assert.ok(
        boundaryModules.errors
          .assistedCommitErrorCauses(outcome.refreshError)
          .includes(failure)
      )
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(
        await boundaryModules.fixtures.tip(source),
        outcome.result.head.sha
      )
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      await h.dispatcher.retryCopilotAssistedCommitRecovery(
        repository,
        state.runId
      )
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    })
  }

  for (const retry of [false, true]) {
    it(`returns actual final deferred History error after acknowledged push, retry ${retry}`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.capturePushes = true
      const failed = retry
        ? await (async () => {
            boundaryState.reportPushFailure = new Error(
              'Synthetic initial response lost'
            )
            return h.dispatcher.createCopilotAssistedCommits(
              repository,
              h.request(repository)
            )
          })()
        : undefined
      if (retry) {
        assert.ok(failed?.kind === 'push-error')
      }
      const failure = Object.assign(
        new Error('Synthetic final deferred History EIO'),
        { code: 'EIO' }
      )
      let queued = false
      const update = h.assisted.state['set'].bind(h.assisted.state)
      h.assisted.state['set'] = (run, state) => {
        update(run, state)
        if (run.pushSucceeded && state.kind === 'idle' && !queued) {
          queued = true
          const sha = run.result?.head.sha
          assert.ok(sha !== undefined && sha !== null)
          h.dispatcher.changeCommitSelection(repository, [sha], true)
          h.assisted.readers['deferredHistory'].set(repository.id, repository)
          boundaryState.historyFailure = failure
        }
      }
      const state = h.state(repository).changesState.assistedCommit
      const outcome = retry
        ? await (async () => {
            assert.ok(state.kind === 'push-error')
            return h.dispatcher.retryCopilotAssistedCommitPush(
              repository,
              state.runId
            )
          })()
        : await h.dispatcher.createCopilotAssistedCommits(
            repository,
            h.request(repository)
          )
      assert.ok(outcome?.kind === 'pushed')
      assert.strictEqual(queued, true)
      assert.ok(outcome.refreshError)
      assert.ok(
        boundaryModules.errors
          .assistedCommitErrorCauses(outcome.refreshError)
          .includes(failure)
      )
      const error = h.state(repository).changesState.assistedCommit
      assert.ok(error.kind === 'error')
      assert.strictEqual(error.retry, 'refresh')
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, retry ? 2 : 1)
      assert.strictEqual(h.propose.mock.calls.length, 1)
      await h.dispatcher.retryCopilotAssistedCommitRecovery(
        repository,
        error.runId
      )
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, retry ? 2 : 1)
    })
  }

  it('checks accepted History ownership before installing an awaited changeset result', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout\n',
    })
    const alias = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'alias'
    )
    await FileSystem.symlink(source.path, alias, 'junction')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(
      new boundaryModules.repositories.Repository(alias, source.id, null, false)
    )
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let before = h.state(repository).commitSelection.changesetData
    let retargeted = false
    let queued = false
    const update = h.assisted.state['set'].bind(h.assisted.state)
    h.assisted.state['set'] = (run, state) => {
      update(run, state)
      if (run.pushSucceeded && state.kind === 'idle' && !queued) {
        queued = true
        const sha = run.result?.head.sha
        assert.ok(sha !== undefined && sha !== null)
        h.dispatcher.changeCommitSelection(repository, [sha], true)
        before = h.state(repository).commitSelection.changesetData
        h.assisted.readers['deferredHistory'].set(repository.id, repository)
        boundaryState.afterHistoryRead = async () => {
          boundaryState.afterHistoryRead = undefined
          await FileSystem.unlink(alias)
          await FileSystem.symlink(replacement.path, alias, 'junction')
          retargeted = true
        }
      }
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(queued, true)
    assert.strictEqual(retargeted, true)
    assert.ok(outcome.refreshError)
    assert.strictEqual(
      h.state(repository).commitSelection.changesetData,
      before
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(await boundaryModules.fixtures.count(replacement), 1)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  for (const replacement of [false, true]) {
    it(`refuses changed publication lock contents after awaited close, replacement ${replacement}`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        publish: false,
      })
      const configPath = join(source.path, '.git', 'config')
      const originalConfig = await FileSystem.readFile(configPath)
      const foreign = Buffer.from(
        '[unrelated]\n\tvalue = "Never install this"\n'
      )
      let substituted = false
      let closedPath: string | undefined
      boundaryState.afterPublicationLockClose = async path => {
        boundaryState.afterPublicationLockClose = undefined
        if (replacement) {
          await FileSystem.rename(path, `${path}-original`)
        }
        await FileSystem.writeFile(path, foreign)
        closedPath = path
        substituted = true
      }
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.strictEqual(substituted, true)
      assert.ok(outcome.refreshError)
      assert.deepStrictEqual(
        await FileSystem.readFile(configPath),
        originalConfig
      )
      if (replacement) {
        assert.ok(closedPath !== undefined)
        assert.deepStrictEqual(await FileSystem.readFile(closedPath), foreign)
      }
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    })
  }

  it('never refreshes a changed deferred alias while settling push-only retry', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'before\n',
    })
    await FileSystem.writeFile(
      join(replacement.path, 'foreign'),
      'Foreign edits\n'
    )
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    const alias = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'alias'
    )
    await FileSystem.symlink(source.path, alias, 'junction')
    const requested = new boundaryModules.repositories.Repository(
      alias,
      repository.id,
      null,
      false
    )
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    boundaryState.reportPushFailure = new Error(
      'Synthetic first push response lost'
    )
    const failed = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(failed.kind === 'push-error')
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'push-error')
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      h.assisted.readers['deferredRefreshes'].set(repository.id, requested)
      await FileSystem.unlink(alias)
      await FileSystem.symlink(replacement.path, alias, 'junction')
    }
    const outcome = await h.dispatcher.retryCopilotAssistedCommitPush(
      requested,
      state.runId
    )
    assert.ok(outcome?.kind === 'pushed')
    assert.ok(outcome.refreshError)
    assert.strictEqual(
      boundaryState.allExecutions.some(
        call => call.path === requested.path && call.args.includes('status')
      ),
      false
    )
    assert.strictEqual(
      h
        .state(repository)
        .changesState.workingDirectory.files.some(
          file => file.path === 'foreign'
        ),
      false
    )
    const refused = h.state(repository).changesState.assistedCommit
    assert.ok(refused.kind === 'error')
    assert.strictEqual(refused.retry, null)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(h.propose.mock.calls.length, 1)
    assert.strictEqual(boundaryState.pushArguments.length, 2)
  })

  for (const boundary of ['creation', 'marker-release'] as const) {
    it(`never adopts or deletes unrelated publication files at staging ${boundary}`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        publish: false,
      })
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      let foreignDirectory = join(source.path, '.git', 'unrelated-publication')
      await FileSystem.mkdir(foreignDirectory)
      await FileSystem.writeFile(
        join(foreignDirectory, 'sentinel'),
        'Never delete unrelated publication files\n'
      )
      const substitute = async (directory: string) => {
        boundaryState.afterStagingDirectoryCreation = undefined
        boundaryState.afterMarkerUnlink = undefined
        await FileSystem.rename(directory, `${directory}-original`)
        await FileSystem.rename(foreignDirectory, directory)
        foreignDirectory = directory
      }
      if (boundary === 'creation') {
        boundaryState.afterStagingDirectoryCreation = substitute
      } else {
        boundaryState.afterMarkerUnlink = path => substitute(join(path, '..'))
      }
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.strictEqual(outcome.refreshError, undefined)
      assert.strictEqual(boundaryState.stagingDirectoryCreations, 0)
      assert.strictEqual(
        await FileSystem.readFile(join(foreignDirectory, 'sentinel'), 'utf8'),
        'Never delete unrelated publication files\n'
      )
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    })
  }

  it('cannot strand publication recovery through a failed staging marker open', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.markerOpenFailure = Object.assign(
      new Error('Synthetic first staging marker open EIO'),
      { code: 'EIO' }
    )
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    const state = h.state(repository).changesState.assistedCommit
    if (state.kind === 'error') {
      assert.strictEqual(state.retry, 'refresh')
      await h.dispatcher.retryCopilotAssistedCommitRecovery(
        repository,
        state.runId
      )
    }
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
    assert.strictEqual(boundaryState.stagingDirectoryCreations, 0)
    assert.ok(boundaryState.markerOpenFailure !== undefined)
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'config',
        '--local',
        '--get',
        'branch.master.remote',
      ]),
      'origin'
    )
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'config',
        '--local',
        '--get',
        'branch.master.merge',
      ]),
      remote.remoteRef
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  it('rejects a changed requested recovery alias without reading another checkout', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'before\n',
    })
    await FileSystem.writeFile(
      join(replacement.path, 'foreign'),
      'Foreign edits\n'
    )
    const alias = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'alias'
    )
    await FileSystem.symlink(source.path, alias, 'junction')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    const requested = new boundaryModules.repositories.Repository(
      alias,
      repository.id,
      null,
      false
    )
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    boundaryState.statusFailure = new Error(
      'Synthetic post-ACK status failure before alias retry'
    )
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, 'refresh')
    await FileSystem.unlink(alias)
    await FileSystem.symlink(replacement.path, alias, 'junction')
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      requested,
      state.runId
    )
    const refused = h.state(repository).changesState.assistedCommit
    assert.ok(refused.kind === 'error')
    assert.strictEqual(
      boundaryState.allExecutions.some(
        call => call.path === requested.path && call.args.includes('status')
      ),
      false
    )
    assert.strictEqual(
      h
        .state(repository)
        .changesState.workingDirectory.files.some(
          file => file.path === 'foreign'
        ),
      false
    )
    assert.strictEqual(
      refused.retry,
      null,
      boundaryModules.errors
        .assistedCommitErrorCauses(refused.error)
        .map(cause =>
          cause instanceof Error
            ? (cause.stack ?? cause.message)
            : String(cause)
        )
        .join('\n')
    )
    assert.strictEqual(
      await FileSystem.readFile(join(replacement.path, 'foreign'), 'utf8'),
      'Foreign edits\n'
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(
      await boundaryModules.fixtures.tip(source),
      outcome.result.head.sha
    )
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })
})
