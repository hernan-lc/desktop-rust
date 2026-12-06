/* eslint-disable no-sync */
import assert from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'vitest'
import * as FileSystem from 'fs/promises'
import * as FileSystemSync from 'fs'
import { basename, join } from 'path'
import {
  setNodeHostBridgeLstatHook,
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

  it('refuses configuration-backed worktree redirection after acknowledged push', async t => {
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
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.afterPush = async path => {
      boundaryState.afterPush = undefined
      const result = await boundaryModules.actualExec(
        ['config', '--local', '--', 'core.worktree', replacement.path],
        path
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
    }
    boundaryState.capturePushes = true
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, null)
      assert.strictEqual(
        h
          .state(repository)
          .changesState.workingDirectory.files.some(
            file => file.path === 'foreign'
          ),
        false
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
    } finally {
      const result = await boundaryModules.actualExec(
        ['config', '--local', '--unset-all', '--', 'core.worktree'],
        source.path
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
    }
  })

  it('never installs another checkout into assisted state when Retry refresh owner changed', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout stays\n',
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
    boundaryState.capturePushes = true
    boundaryState.statusFailure = new Error('Synthetic post-ACK status failure')
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, 'refresh')
    await FileSystem.rename(alias, `${alias}-original`)
    await FileSystem.symlink(replacement.path, alias, 'junction')
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      repository,
      state.runId
    )
    const refused = h.state(repository).changesState.assistedCommit
    assert.ok(refused.kind === 'error')
    assert.strictEqual(refused.retry, null)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(
      await boundaryModules.fixtures.tip(source),
      outcome.result.head.sha
    )
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(
      await FileSystem.readFile(join(replacement.path, 'foreign'), 'utf8'),
      'Foreign checkout stays\n'
    )
    assert.strictEqual(boundaryState.pushArguments.length, 1)
    assert.strictEqual(
      h
        .state(repository)
        .changesState.workingDirectory.files.some(
          file => file.path === 'foreign'
        ),
      false
    )
    h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
  })

  it('never installs tracking into a configuration target retired after path certification', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    const alias = join(source.path, '.git', 'config')
    const bytes = await FileSystem.readFile(alias)
    const first = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'config'
    )
    const second = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'config'
    )
    await FileSystem.writeFile(first, bytes)
    await FileSystem.writeFile(second, bytes)
    await FileSystem.unlink(alias)
    await FileSystem.symlink(first, alias, 'file')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    const matches = await boundaryModules.fixtures.createPathMatcher(first)
    let retargeted = false
    setNodeHostBridgeLstatHook(async path => {
      if (boundaryState.pushArguments.length === 0 || !(await matches(path))) {
        return
      }
      setNodeHostBridgeLstatHook(undefined)
      await FileSystem.unlink(alias)
      await FileSystem.symlink(second, alias, 'file')
      retargeted = true
    })
    t.onTestFinished(() => setNodeHostBridgeLstatHook(undefined))
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    assert.strictEqual(retargeted, true)
    for (const file of [first, second]) {
      const result = await boundaryModules.actualExec(
        [
          'config',
          '--no-includes',
          '--file',
          file,
          '--get',
          'branch.master.merge',
        ],
        source.path
      )
      assert.strictEqual(result.exitCode, 1)
    }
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

  for (const branch of [
    'master',
    __WIN32__ ? "feature/quoted'branch" : 'feature/"quoted.branch',
  ]) {
    it(`round-trips literal tracking names through native stdin configuration for ${branch}`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      if (branch !== 'master') {
        await boundaryModules.fixtures.rawGit(source, [
          'branch',
          '--move',
          branch,
        ])
      }
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        name: __WIN32__ ? "o'rigin" : 'o"rigin',
        publish: false,
      })
      const configPath = join(source.path, '.git', 'config')
      const original = Buffer.concat([
        await FileSystem.readFile(configPath),
        Buffer.from('# Original comment without a final newline'),
      ])
      await FileSystem.writeFile(configPath, original)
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
      assert.strictEqual(outcome.refreshError, undefined)
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(repository, [
          'config',
          '--local',
          '--get',
          '--',
          `branch.${branch}.remote`,
        ]),
        remote.name
      )
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(repository, [
          'config',
          '--local',
          '--get',
          '--',
          `branch.${branch}.merge`,
        ]),
        remote.remoteRef
      )
      assert.ok(
        (await FileSystem.readFile(configPath))
          .subarray(0, original.length)
          .equals(original)
      )
      assert.strictEqual(
        boundaryState.allArguments.filter(
          args =>
            args[0] === 'config' &&
            args.includes('--get-all') &&
            args[args.indexOf('--file') + 1] === '-'
        ).length,
        2
      )
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      assert.strictEqual(h.propose.mock.calls.length, 1)
    })
  }

  for (const after of ['push', 'fetch'] as const) {
    it(`never fetches or fast-forwards a checkout substituted after acknowledged ${after}`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const replacement = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'replacement'
      )
      await FileSystem.cp(source.path, replacement, { recursive: true })
      const other = new boundaryModules.repositories.Repository(
        replacement,
        99,
        null,
        false
      )
      await boundaryModules.fixtures.rawGit(other, [
        'branch',
        'secondary',
        'HEAD',
      ])
      await boundaryModules.fixtures.rawGit(other, [
        'config',
        '--local',
        '--',
        'branch.secondary.remote',
        'origin',
      ])
      await boundaryModules.fixtures.rawGit(other, [
        'config',
        '--local',
        '--',
        'branch.secondary.merge',
        remote.remoteRef,
      ])
      const alias = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'alias'
      )
      const oldAlias = `${alias}-original`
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
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.capturePushes = true
      let retargeted = false
      const retarget = async () => {
        boundaryState.afterPush = undefined
        boundaryState.afterFollowUpFetch = undefined
        await FileSystem.rename(alias, oldAlias)
        await FileSystem.symlink(replacement, alias, 'junction')
        retargeted = true
      }
      if (after === 'push') {
        boundaryState.afterPush = retarget
      } else {
        boundaryState.afterFollowUpFetch = retarget
      }
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      assert.strictEqual(retargeted, true)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(
        await boundaryModules.fixtures.tip(source),
        outcome.result.head.sha
      )
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(
        await boundaryModules.fixtures.tip(other),
        remote.originalTip
      )
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(other, [
          'rev-parse',
          '--verify',
          'refs/remotes/origin/master',
        ]),
        remote.originalTip
      )
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(other, [
          'rev-parse',
          '--verify',
          'refs/heads/secondary',
        ]),
        remote.originalTip
      )
      assert.strictEqual(
        await FileSystem.readFile(join(other.path, 'file'), 'utf8'),
        'before\n'
      )
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, null)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    })
  }

  it('publishes and retries native configuration without creating or deleting private staging directories', async t => {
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
    const directory = join(source.path, '.git', 'desktop-publication-unrelated')
    await FileSystem.mkdir(directory)
    await FileSystem.writeFile(
      join(directory, 'sentinel'),
      'Unrelated metadata stays\n'
    )
    let attemptedRemove = false
    boundaryState.denyRemove = async path => {
      if (
        typeof path === 'string' &&
        basename(path).startsWith('desktop-publication-')
      ) {
        attemptedRemove = true
        return true
      }
      boundaryState.afterStagingDirectoryCreation = async () => {
        throw new Error(
          'Publication must not create a private staging directory'
        )
      }
      boundaryState.directoryStatFailure = Object.assign(
        new Error('Publication must not stat a private staging directory'),
        { code: 'EIO' }
      )
      boundaryState.retainDirectoryStatFailure = true
      boundaryState.denyConfigKey = 'branch.master.merge'
      return false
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
    assert.strictEqual(attemptedRemove, false)
    assert.strictEqual(boundaryState.failedDirectory, undefined)
    assert.strictEqual(boundaryState.stagingDirectoryCreations, 0)
    boundaryState.denyConfigKey = undefined
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      repository,
      state.runId
    )
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
    assert.strictEqual(
      await FileSystem.readFile(join(directory, 'sentinel'), 'utf8'),
      'Unrelated metadata stays\n'
    )
    assert.strictEqual(attemptedRemove, false)
    assert.strictEqual(boundaryState.failedDirectory, undefined)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  it('expires a dangling original configuration target after acknowledgement without restoring it', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    const config = join(source.path, '.git', 'config')
    const bytes = await FileSystem.readFile(config)
    const target = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'config'
    )
    await FileSystem.writeFile(target, bytes)
    await FileSystem.unlink(config)
    await FileSystem.symlink(target, config, 'file')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      assert.strictEqual(
        (await FileSystem.lstat(config)).isSymbolicLink(),
        true
      )
      await FileSystem.unlink(target)
      assert.strictEqual(
        (await FileSystem.lstat(config)).isSymbolicLink(),
        true
      )
    }
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, null)
      await assert.rejects(FileSystem.lstat(target), { code: 'ENOENT' })
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    } finally {
      await FileSystem.writeFile(target, bytes)
    }
  })

  it('expires a dangling worktree configuration target before capture can strand publication', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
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
    const config = await boundaryModules.fixtures.rawGit(source, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'config.worktree',
    ])
    const target = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'config'
    )
    await FileSystem.writeFile(target, '')
    await FileSystem.symlink(target, config, 'file')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      assert.strictEqual(
        (await FileSystem.lstat(config)).isSymbolicLink(),
        true
      )
      await FileSystem.unlink(target)
    }
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, null)
      await assert.rejects(FileSystem.lstat(target), { code: 'ENOENT' })
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    } finally {
      await FileSystem.writeFile(target, '')
    }
  })

  for (const scope of ['global', 'system'] as const) {
    it(`expires publication when the acknowledged remote moves to ${scope} scope`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        publish: false,
      })
      const config = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'config'
      )
      await FileSystem.writeFile(config, '')
      const variable =
        scope === 'global' ? 'GIT_CONFIG_GLOBAL' : 'GIT_CONFIG_SYSTEM'
      const previous = [
        { name: variable, value: process.env[variable] },
        { name: 'GIT_CONFIG_NOSYSTEM', value: process.env.GIT_CONFIG_NOSYSTEM },
      ]
      process.env[variable] = config
      if (scope === 'system') {
        process.env.GIT_CONFIG_NOSYSTEM = '0'
      }
      try {
        await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
        const h =
          await boundaryModules.harness.createAssistedCommitRunHarness(t)
        const repository = await h.register(source)
        h.dispatcher.setPushAfterAssistedCommit(repository, true)
        boundaryState.capturePushes = true
        boundaryState.afterPush = async path => {
          boundaryState.afterPush = undefined
          const moved = await boundaryModules.actualExec(
            [
              'config',
              '--file',
              config,
              '--',
              'remote.origin.url',
              remote.path,
            ],
            path
          )
          assert.strictEqual(moved.exitCode, 0, moved.stderr)
          const removed = await boundaryModules.actualExec(
            ['remote', 'remove', '--', 'origin'],
            path
          )
          assert.strictEqual(removed.exitCode, 0, removed.stderr)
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
      } finally {
        for (const { name, value } of previous) {
          if (value === undefined) {
            delete process.env[name]
          } else {
            process.env[name] = value
          }
        }
      }
    })
  }

  for (const cleanupFault of [false, true]) {
    it(`expires post-ACK unsupported includes only after owned cleanup, cleanup fault ${cleanupFault}`, async t => {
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
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.capturePushes = true
      const changeInclude = async (path: string) => {
        if (cleanupFault) {
          assert.ok(
            (await FileSystem.lstat(join(path, '.git', 'config.lock'))).isFile()
          )
          await FileSystem.appendFile(
            join(path, '.git', 'config'),
            '\n[include]\n\tpath = "%(prefix)/desktop-assisted-missing-post-push-config"\n'
          )
          return
        }
        const result = await boundaryModules.actualExec(
          [
            'config',
            '--local',
            '--',
            'include.path',
            '%(prefix)/desktop-assisted-missing-post-push-config',
          ],
          path
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
      }
      if (cleanupFault) {
        boundaryState.duringConfigWrite = async (_args, path) => {
          boundaryState.duringConfigWrite = undefined
          await changeInclude(path)
        }
        boundaryState.denyUnlink =
          await boundaryModules.fixtures.createPathMatcher(
            join(repository.path, '.git', 'config.lock')
          )
      } else {
        boundaryState.afterPush = async path => {
          boundaryState.afterPush = undefined
          await changeInclude(path)
        }
      }
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, cleanupFault ? 'refresh' : null)
      if (cleanupFault) {
        boundaryState.denyUnlink = undefined
        await h.dispatcher.retryCopilotAssistedCommitRecovery(
          repository,
          state.runId
        )
        const settled = h.state(repository).changesState.assistedCommit
        assert.ok(settled.kind === 'error')
        assert.strictEqual(settled.retry, null)
      }
      await assert.rejects(
        FileSystem.lstat(join(repository.path, '.git', 'config.lock')),
        { code: 'ENOENT' }
      )
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    })
  }

  for (const site of [
    'original-owner',
    'closing-owner',
    'closing-config',
  ] as const) {
    it(`retains acknowledged publication for retry after transient ${site} filesystem EIO`, async t => {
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
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      const target = await FileSystem.realpath(
        site === 'closing-config'
          ? join(repository.path, '.git', 'config')
          : repository.path
      )
      boundaryState.syncFailure = Object.assign(
        new Error('Synthetic transient metadata EIO'),
        { code: 'EIO' }
      )
      const inject = () => {
        boundaryState.denySyncStat = path =>
          typeof path === 'string' &&
          FileSystemSync.realpathSync(path) === target
      }
      if (site === 'original-owner') {
        boundaryState.afterPush = async () => {
          boundaryState.afterPush = undefined
          inject()
        }
      } else {
        boundaryState.duringConfigWrite = async () => {
          boundaryState.duringConfigWrite = undefined
          inject()
        }
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      assert.ok(
        boundaryModules.errors
          .assistedCommitErrorCauses(outcome.refreshError)
          .includes(boundaryState.syncFailure)
      )
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, 'refresh')
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'error'
      )
      await h.dispatcher.retryCopilotAssistedCommitRecovery(
        repository,
        state.runId
      )
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(repository, [
          'config',
          '--get',
          'branch.master.merge',
        ]),
        remote.remoteRef
      )
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      assert.strictEqual(h.propose.mock.calls.length, 1)
    })
  }

  for (const sourceKind of ['global', 'system'] as const) {
    it(`never certifies a stale ${sourceKind} include graph before a late destination rewrite`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const replacement = await boundaryModules.remotes.addBareRemote(
        t,
        source,
        {
          name: 'replacement',
          publish: false,
        }
      )
      await boundaryModules.fixtures.rawGit(source, [
        'push',
        '--',
        'replacement',
        remote.branchRef,
      ])
      const root = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'root-config'
      )
      const included = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'new-include'
      )
      await FileSystem.writeFile(root, '')
      await FileSystem.writeFile(included, '')
      const variable =
        sourceKind === 'global' ? 'GIT_CONFIG_GLOBAL' : 'GIT_CONFIG_SYSTEM'
      const previous = [
        { name: variable, value: process.env[variable] },
        { name: 'GIT_CONFIG_NOSYSTEM', value: process.env.GIT_CONFIG_NOSYSTEM },
      ]
      process.env[variable] = root
      if (sourceKind === 'system') {
        process.env.GIT_CONFIG_NOSYSTEM = '0'
      }
      try {
        await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
        const h =
          await boundaryModules.harness.createAssistedCommitRunHarness(t)
        const repository = await h.register(source)
        h.dispatcher.setPushAfterAssistedCommit(repository, true)
        let added = false
        boundaryState.afterConfigurationRead = async () => {
          if (
            added ||
            h.state(repository).changesState.assistedCommit.kind !==
              'preparing-push'
          ) {
            return
          }
          added = true
          boundaryState.afterConfigurationRead = undefined
          const result = await boundaryModules.actualExec(
            ['config', '--file', root, '--', 'include.path', included],
            repository.path
          )
          assert.strictEqual(result.exitCode, 0, result.stderr)
        }
        boundaryState.afterPinnedLookup = async () => {
          boundaryState.afterPinnedLookup = undefined
          const result = await boundaryModules.actualExec(
            [
              'config',
              '--file',
              included,
              '--',
              `url.${replacement.path}.insteadOf`,
              remote.path,
            ],
            repository.path
          )
          assert.strictEqual(result.exitCode, 0, result.stderr)
        }
        boundaryState.capturePushes = true
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          h.request(repository)
        )
        assert.ok(outcome.kind === 'push-error')
        assert.strictEqual(outcome.attempted, false)
        assert.strictEqual(added, true)
        assert.strictEqual(boundaryState.pushArguments.length, 0)
        assert.strictEqual(await remote.tip(), remote.originalTip)
        assert.strictEqual(await replacement.tip(), replacement.originalTip)
        assert.strictEqual(await boundaryModules.fixtures.count(repository), 2)
      } finally {
        for (const { name, value } of previous) {
          if (value === undefined) {
            delete process.env[name]
          } else {
            process.env[name] = value
          }
        }
      }
    })
  }

  it('rejects a newly discovered nested include before installing stale publication tracking', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    const root = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'root-config'
    )
    const first = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'first-include'
    )
    const nested = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'nested-include'
    )
    await FileSystem.writeFile(root, '')
    await FileSystem.writeFile(first, '')
    await FileSystem.writeFile(nested, '')
    const include = await boundaryModules.actualExec(
      ['config', '--file', root, '--', 'include.path', first],
      source.path
    )
    assert.strictEqual(include.exitCode, 0, include.stderr)
    const previous = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = root
    try {
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      let added = false
      boundaryState.afterConfigurationRead = async () => {
        if (boundaryState.pushArguments.length === 0) {
          return
        }
        boundaryState.afterConfigurationRead = undefined
        added = true
        const result = await boundaryModules.actualExec(
          ['config', '--file', first, '--', 'include.path', nested],
          repository.path
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
      }
      boundaryState.duringConfigWrite = async () => {
        boundaryState.duringConfigWrite = undefined
        const result = await boundaryModules.actualExec(
          [
            'config',
            '--file',
            nested,
            '--',
            'branch.master.merge',
            'refs/heads/external',
          ],
          repository.path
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
      assert.strictEqual(added, true)
      const tracking = await boundaryModules.actualExec(
        ['config', '--local', '--get', 'branch.master.merge'],
        repository.path
      )
      assert.strictEqual(tracking.exitCode, 1)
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
    } finally {
      if (previous === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL
      } else {
        process.env.GIT_CONFIG_GLOBAL = previous
      }
    }
  })

  it('expires unsupported symbolic post-push branch identity without holding publication forever', async t => {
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
        ['update-ref', 'refs/heads/alias-target', 'HEAD'],
        path
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
      const alias = await boundaryModules.actualExec(
        ['symbolic-ref', remote.branchRef, 'refs/heads/alias-target'],
        path
      )
      assert.strictEqual(alias.exitCode, 0, alias.stderr)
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
    assert.strictEqual(
      await boundaryModules.fixtures.tip(repository),
      outcome.result.head.sha
    )
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(repository, [
        'symbolic-ref',
        '--no-recurse',
        remote.branchRef,
      ]),
      'refs/heads/alias-target'
    )
    assert.strictEqual(boundaryState.pushArguments.length, 1)
    h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
  })

  it('expires an unavailable post-push HEAD after cleanup without restoring deleted metadata', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    const head = await boundaryModules.fixtures.rawGit(source, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'HEAD',
    ])
    const original = await FileSystem.readFile(head)
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.capturePushes = true
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      await FileSystem.unlink(head)
    }
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      const state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(
        state.retry,
        null,
        boundaryModules.errors
          .assistedCommitErrorCauses(state.error)
          .map(error =>
            error instanceof Error
              ? `${error.stack ?? error.message}\n${
                  'args' in error ? JSON.stringify(error.args) : ''
                }`
              : String(error)
          )
          .join('\n')
      )
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      await assert.rejects(FileSystem.lstat(head), { code: 'ENOENT' })
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    } finally {
      await FileSystem.writeFile(head, original)
    }
  })
})
