/* eslint-disable no-sync */
import assert from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'vitest'
import * as FileSystem from 'fs/promises'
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

  it('stages publication into the real owned config despite a shadow introduced after native push', async t => {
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
    const shadow = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'config-shadow'
    )
    await FileSystem.writeFile(shadow, '')
    const config = await boundaryModules.actualExec(
      ['config', '--file', shadow, '--', 'remote.origin.url', remote.path],
      source.path
    )
    assert.strictEqual(config.exitCode, 0, config.stderr)
    const previous = process.env.GIT_CONFIG
    boundaryState.capturePushes = true
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      process.env.GIT_CONFIG = shadow
    }
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.strictEqual(outcome.refreshError, undefined)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      const actual = await boundaryModules.actualExec(
        ['config', '--local', '--get', 'branch.master.merge'],
        repository.path,
        { env: { GIT_CONFIG: undefined } }
      )
      assert.strictEqual(actual.exitCode, 0, actual.stderr)
      assert.strictEqual(actual.stdout.trim(), remote.remoteRef)
      const untouched = await boundaryModules.actualExec(
        ['config', '--file', shadow, '--get', 'branch.master.merge'],
        repository.path,
        { env: { GIT_CONFIG: undefined } }
      )
      assert.strictEqual(untouched.exitCode, 1)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    } finally {
      if (previous === undefined) {
        delete process.env.GIT_CONFIG
      } else {
        process.env.GIT_CONFIG = previous
      }
    }
  })

  for (const packed of [false, true]) {
    it(`expires publication intent when an external ref writer changes the ${
      packed ? 'packed' : 'loose'
    } branch during staging`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        publish: false,
      })
      const tree = await boundaryModules.fixtures.rawGit(source, [
        'rev-parse',
        '--verify',
        'HEAD^{tree}',
      ])
      const external = await boundaryModules.fixtures.rawGit(source, [
        'commit-tree',
        tree,
        '-p',
        remote.originalTip,
        '-m',
        'External independent tip',
      ])
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.capturePushes = true
      if (packed) {
        boundaryState.afterPush = async path => {
          boundaryState.afterPush = undefined
          const result = await boundaryModules.actualExec(
            ['pack-refs', '--all'],
            path
          )
          assert.strictEqual(result.exitCode, 0, result.stderr)
        }
      }
      let changed = false
      boundaryState.duringConfigWrite = async (_args, path) => {
        if (changed) {
          return
        }
        changed = true
        const result = await boundaryModules.actualExec(
          ['update-ref', remote.branchRef, external],
          path
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
        if (packed) {
          const pack = await boundaryModules.actualExec(
            ['pack-refs', '--all'],
            path
          )
          assert.strictEqual(pack.exitCode, 0, pack.stderr)
        }
      }
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      assert.strictEqual(changed, true)
      assert.strictEqual(
        await boundaryModules.fixtures.tip(repository),
        external
      )
      const accepted = outcome.result.head.sha
      assert.ok(accepted !== null)
      assert.strictEqual(await remote.tip(), accepted)
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(repository, [
          'cat-file',
          '-t',
          accepted,
        ]),
        'commit'
      )
      assert.strictEqual(
        (
          await boundaryModules.actualExec(
            ['config', '--local', '--get', 'branch.master.merge'],
            repository.path
          )
        ).exitCode,
        1
      )
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, null)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    })
  }

  it('cleans retained publication resources under frozen admission before expiring broken linked routing', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    const linked = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'linked'
    )
    await boundaryModules.fixtures.rawGit(source, [
      'worktree',
      'add',
      '-b',
      'waiting-linked',
      '--',
      linked,
      'HEAD',
    ])
    const linkedRepository = new boundaryModules.repositories.Repository(
      linked,
      source.id,
      null,
      false
    )
    const directory = await boundaryModules.fixtures.rawGit(linkedRepository, [
      'rev-parse',
      '--absolute-git-dir',
    ])
    const common = await boundaryModules.fixtures.rawGit(linkedRepository, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ])
    const missing = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'missing-common'
    )
    await FileSystem.writeFile(join(linked, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(linkedRepository)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    boundaryState.denyConfigKey = 'branch.waiting-linked.merge'
    boundaryState.denyUnlink = await boundaryModules.fixtures.createPathMatcher(
      join(common, 'config.lock')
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
    await FileSystem.lstat(join(common, 'config.lock'))
    boundaryState.denyConfigKey = undefined
    boundaryState.denyUnlink = undefined
    await FileSystem.writeFile(join(directory, 'commondir'), `${missing}\n`)
    try {
      await h.dispatcher.retryCopilotAssistedCommitRecovery(
        repository,
        state.runId
      )
      await assert.rejects(FileSystem.lstat(join(common, 'config.lock')), {
        code: 'ENOENT',
      })
      const settled = h.state(repository).changesState.assistedCommit
      assert.ok(settled.kind === 'error')
      assert.strictEqual(settled.retry, null)
      assert.strictEqual(
        await remote.read([
          'rev-parse',
          '--verify',
          'refs/heads/waiting-linked',
        ]),
        outcome.result.head.sha
      )
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    } finally {
      await FileSystem.writeFile(join(directory, 'commondir'), `${common}\n`)
      const current = h.state(repository).changesState.assistedCommit
      if (current.kind === 'error' && current.retry !== null) {
        await h.dispatcher.retryCopilotAssistedCommitRecovery(
          repository,
          state.runId
        )
      }
    }
  })

  it('expires missing-remote publication setup after acknowledged push without a permanent refresh lock', async t => {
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
    boundaryState.capturePushes = true
    boundaryState.afterPush = async path => {
      boundaryState.afterPush = undefined
      const result = await boundaryModules.actualExec(
        ['remote', 'remove', '--', 'origin'],
        path
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
    }
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, null)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
    h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
  })

  for (const initial of ['empty', 'missing'] as const) {
    it(`rejects a publication tracking choice concurrently installed in ${initial} worktree configuration`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        publish: false,
      })
      await boundaryModules.fixtures.rawGit(source, [
        'config',
        '--local',
        '--',
        'extensions.worktreeConfig',
        'true',
      ])
      const worktreeConfig = await boundaryModules.fixtures.rawGit(source, [
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'config.worktree',
      ])
      if (initial === 'empty') {
        await FileSystem.writeFile(worktreeConfig, '')
      }
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      let changed = false
      boundaryState.duringConfigWrite = async (_args, path) => {
        if (changed) {
          return
        }
        changed = true
        const result = await boundaryModules.actualExec(
          [
            'config',
            '--worktree',
            '--',
            'branch.master.merge',
            'refs/heads/external',
          ],
          path
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      assert.strictEqual(changed, true)
      assert.strictEqual(
        (
          await boundaryModules.actualExec(
            ['config', '--local', '--get', 'branch.master.merge'],
            repository.path
          )
        ).exitCode,
        1
      )
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(repository, [
          'config',
          '--get-all',
          'branch.master.merge',
        ]),
        'refs/heads/external'
      )
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, null)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    })
  }

  it('never installs publication metadata into substituted linked-worktree common resources', async t => {
    reset()
    t.onTestFinished(reset)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    const linked = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'linked'
    )
    await boundaryModules.fixtures.rawGit(source, [
      'worktree',
      'add',
      '-b',
      'published-linked',
      '--',
      linked,
      'HEAD',
    ])
    const linkedRepository = new boundaryModules.repositories.Repository(
      linked,
      source.id,
      null,
      false
    )
    const directory = await boundaryModules.fixtures.rawGit(linkedRepository, [
      'rev-parse',
      '--absolute-git-dir',
    ])
    const common = await boundaryModules.fixtures.rawGit(linkedRepository, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ])
    const replacement = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'copied-common'
    )
    await FileSystem.writeFile(join(linked, 'file'), 'after\n')
    nodeBackend(t)
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(linkedRepository)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    let substituted = false
    boundaryState.beforePublicationConfig = async () => {
      boundaryState.beforePublicationConfig = undefined
      await FileSystem.cp(common, replacement, { recursive: true })
      await FileSystem.writeFile(
        join(directory, 'commondir'),
        `${replacement}\n`
      )
      substituted = true
    }
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      assert.strictEqual(substituted, true)
      const tracking = await boundaryModules.actualExec(
        [
          'config',
          '--no-includes',
          '--file',
          join(replacement, 'config'),
          '--get',
          'branch.published-linked.merge',
        ],
        repository.path
      )
      assert.strictEqual(tracking.exitCode, 1)
      assert.strictEqual(
        await remote.read([
          'rev-parse',
          '--verify',
          'refs/heads/published-linked',
        ]),
        outcome.result.head.sha
      )
      assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, null)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    } finally {
      if (substituted) {
        await FileSystem.writeFile(join(directory, 'commondir'), `${common}\n`)
      }
    }
  })

  it('retains publication cleanup before expiring a stale tracking choice', async t => {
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
    boundaryState.capturePushes = true
    boundaryState.duringConfigWrite = async (_args, path) => {
      boundaryState.duringConfigWrite = undefined
      assert.ok(
        (await FileSystem.lstat(join(path, '.git', 'config.lock'))).isFile()
      )
      await FileSystem.appendFile(
        join(path, '.git', 'config'),
        '\n[branch "master"]\n\tmerge = refs/heads/external\n'
      )
    }
    boundaryState.denyUnlink = await boundaryModules.fixtures.createPathMatcher(
      join(repository.path, '.git', 'config.lock')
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
    h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'error'
    )
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)

    boundaryState.denyUnlink = undefined
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      repository,
      state.runId
    )
    const settled = h.state(repository).changesState.assistedCommit
    assert.ok(settled.kind === 'error')
    assert.strictEqual(settled.retry, null)
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'config',
        '--get',
        'branch.master.merge',
      ]),
      'refs/heads/external'
    )
    assert.strictEqual(boundaryState.pushArguments.length, 1)
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
    await assert.rejects(
      FileSystem.lstat(join(repository.path, '.git', 'config.lock')),
      { code: 'ENOENT' }
    )
  })

  it('publishes upstream as one owned configuration transaction, excluding an external writer between keys', async t => {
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
    let attempted = false
    boundaryState.duringConfigWrite = async (_args, path) => {
      if (attempted) {
        return
      }
      attempted = true
      const change = await boundaryModules.actualExec(
        [
          'config',
          '--local',
          '--',
          'branch.master.merge',
          'refs/heads/external',
        ],
        path
      )
      assert.notStrictEqual(change.exitCode, 0)
      assert.match(change.stderr.toString(), /lock|File exists/)
    }
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(outcome.refreshError, undefined)
    assert.strictEqual(attempted, true)
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'config',
        '--get',
        'branch.master.remote',
      ]),
      'origin'
    )
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'config',
        '--get',
        'branch.master.merge',
      ]),
      remote.remoteRef
    )
    assert.strictEqual(
      await remote.tip(),
      await boundaryModules.fixtures.tip(repository)
    )
  })

  it('expires stale publication setup without locking acknowledged history or pushing again', async t => {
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
    boundaryState.capturePushes = true
    boundaryState.beforePush = async path => {
      boundaryState.beforePush = undefined
      const commit = await boundaryModules.actualExec(
        ['commit', '--allow-empty', '-m', 'External after entry'],
        path
      )
      assert.strictEqual(commit.exitCode, 0)
    }
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, null)
    const fullTip = await boundaryModules.fixtures.tip(repository)
    h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 3)
    assert.strictEqual(await boundaryModules.fixtures.tip(repository), fullTip)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  it('keeps frozen destination URLs out of every native argument, including offline verification', async t => {
    reset()
    t.onTestFinished(reset)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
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
    assert.strictEqual(
      boundaryState.allArguments.some(args =>
        args.some(arg => arg === remote.path)
      ),
      false
    )
    assert.strictEqual(
      await remote.tip(),
      await boundaryModules.fixtures.tip(repository)
    )
  })

  it('retry refresh completes failed staged upstream setup without a partial installation or another native push', async t => {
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
    boundaryState.capturePushes = true
    boundaryState.denyConfigKey = 'branch.master.merge'
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    assert.strictEqual(
      await remote.tip(),
      await boundaryModules.fixtures.tip(repository)
    )
    assert.strictEqual(
      (
        await boundaryModules.actualExec(
          ['config', '--get', 'branch.master.remote'],
          repository.path
        )
      ).exitCode,
      1
    )
    assert.strictEqual(
      (
        await boundaryModules.actualExec(
          ['config', '--get', 'branch.master.merge'],
          repository.path
        )
      ).exitCode,
      1
    )
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, 'refresh')
    boundaryState.denyConfigKey = undefined
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      repository,
      state.runId
    )
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'config',
        '--get',
        'branch.master.merge',
      ]),
      remote.remoteRef
    )
    assert.strictEqual(boundaryState.pushArguments.length, 1)
    assert.strictEqual(h.propose.mock.calls.length, 1)
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
  })

  it('keeps every local SHA after an unknown remote response and retries only the same certified push', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    const transportFailure = new Error(
      'Synthetic response lost after remote acceptance'
    )
    boundaryState.capturePushes = true
    boundaryState.reportPushFailure = transportFailure
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'push-error')
    assert.ok(
      boundaryModules.errors
        .assistedCommitErrorCauses(outcome.error)
        .includes(transportFailure)
    )
    const fullTip = await boundaryModules.fixtures.tip(repository)
    assert.strictEqual(await remote.tip(), fullTip)
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'push-error')
    const retry = await h.dispatcher.retryCopilotAssistedCommitPush(
      repository,
      state.runId
    )
    assert.ok(retry?.kind === 'pushed')
    assert.strictEqual(await remote.tip(), fullTip)
    assert.strictEqual(await boundaryModules.fixtures.tip(repository), fullTip)
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    assert.strictEqual(h.propose.mock.calls.length, 1)
    assert.strictEqual(h.commits.mock.calls.length, 1)
    assert.strictEqual(boundaryState.pushArguments.length, 2)
    for (const args of boundaryState.pushArguments) {
      assert.ok(args.includes('--no-force'))
      assert.ok(args.includes('--no-follow-tags'))
      assert.ok(args.includes('--recurse-submodules=no'))
      assert.strictEqual(args.includes('--force-with-lease'), false)
      assert.strictEqual(args.includes('--no-verify'), false)
      assert.deepStrictEqual(args.slice(args.indexOf('--')), [
        '--',
        'origin',
        `${fullTip}:${remote.remoteRef}`,
      ])
    }
  })

  it('never broadens the source to an external commit made after entry and never rolls it back', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    boundaryState.beforePush = async path => {
      boundaryState.beforePush = undefined
      h.cancel(repository)
      const commit = await boundaryModules.actualExec(
        ['commit', '--allow-empty', '-m', 'External after entry'],
        path
      )
      assert.strictEqual(commit.exitCode, 0, commit.stderr.toString())
    }
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.notStrictEqual(
      await boundaryModules.fixtures.tip(repository),
      outcome.result.head.sha
    )
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 3)
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'show',
        '-s',
        '--format=%s',
        'HEAD',
      ]),
      'External after entry'
    )
    assert.strictEqual(h.commits.mock.calls.length, 1)
    assert.strictEqual(h.propose.mock.calls.length, 1)
  })

  it('never enters native push while pre-push fence cleanup retains ownership; retry is rollback only', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    const isHeadLock = await boundaryModules.fixtures.createPathMatcher(
      join(repository.path, '.git', 'HEAD.lock')
    )
    let latched = false
    boundaryState.denyUnlink = async path => {
      if (!(await isHeadLock(path))) {
        return false
      }
      latched ||=
        h.state(repository).changesState.assistedCommit.kind ===
        'preparing-push'
      return latched
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'error')
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, 'recovery')
    assert.strictEqual(boundaryState.pushArguments.length, 0)
    assert.strictEqual(await remote.tip(), remote.originalTip)
    assert.strictEqual(h.commits.mock.calls.length, 0)
    assert.strictEqual(
      await h.dispatcher.retryCopilotAssistedCommitPush(
        repository,
        state.runId
      ),
      undefined
    )
    boundaryState.denyUnlink = undefined
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      repository,
      state.runId
    )
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 1)
    assert.strictEqual(await remote.tip(), remote.originalTip)
    assert.strictEqual(boundaryState.pushArguments.length, 0)
    assert.strictEqual(h.propose.mock.calls.length, 1)
  })
})
