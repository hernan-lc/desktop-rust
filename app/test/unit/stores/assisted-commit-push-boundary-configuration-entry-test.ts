/* eslint-disable no-sync */
import assert from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'vitest'
import * as FileSystem from 'fs/promises'
import * as FileSystemSync from 'fs'
import { basename, join, sep } from 'path'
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

  for (const empty of [false, true]) {
    it(`never publishes tracking into configuration covered by a foreign lease, empty ${empty}`, async t => {
      reset()
      t.onTestFinished(reset)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        publish: false,
      })
      const foreign = await boundaryModules.fixtures.seed(t, {
        foreign: 'Foreign checkout\n',
      })
      const sourceConfig = join(source.path, '.git', 'config')
      const foreignConfig = join(foreign.path, '.git', 'config')
      const configuration = await FileSystem.readFile(sourceConfig)
      await FileSystem.writeFile(foreignConfig, configuration)
      await FileSystem.unlink(sourceConfig)
      await FileSystem.symlink(foreignConfig, sourceConfig, 'file')
      if (!empty) {
        await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      }
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      h.dispatcher.updateCommitOptions(repository, { allowEmptyCommit: empty })
      const lease =
        await boundaryModules.operations.acquireAssistedCommitGitLease(
          foreign.path
        )
      let releasedForTimeout = false
      const timer = setTimeout(() => {
        releasedForTimeout = true
        lease.release()
      }, 60000)
      boundaryState.capturePushes = true
      try {
        const request = await h.dispatcher.prepareCopilotAssistedCommitRequest(
          repository,
          h.request(repository)
        )
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          request
        )
        assert.deepStrictEqual(
          await FileSystem.readFile(foreignConfig),
          configuration
        )
        assert.ok(outcome.kind === 'push-error')
        assert.strictEqual(outcome.attempted, false)
        assert.strictEqual(
          await remote.read([
            'for-each-ref',
            '--format=%(objectname)',
            remote.remoteRef,
          ]),
          ''
        )
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(boundaryState.pushArguments.length, 0)
        assert.strictEqual(h.propose.mock.calls.length, empty ? 0 : 1)
        assert.strictEqual(releasedForTimeout, false)
      } finally {
        clearTimeout(timer)
        lease.release()
      }
    })
  }

  for (const input of ['global', 'system', 'include'] as const) {
    it(`certifies unresolved ${input} traversal without collapsing its native pathname`, async t => {
      reset()
      t.onTestFinished(reset)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const directory = await boundaryModules.temporary.createTempDirectory(t)
      const target = `${directory}${sep}absent-route${sep}..${sep}missing-config`
      if (input === 'include') {
        await boundaryModules.fixtures.rawGit(source, [
          'config',
          '--local',
          '--',
          'includeIf.onbranch:another-layer5-branch.path',
          target,
        ])
      }
      nodeBackend(t)
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      const variable =
        input === 'system' ? 'GIT_CONFIG_SYSTEM' : 'GIT_CONFIG_GLOBAL'
      const previous = process.env[variable]
      const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM
      if (input !== 'include') {
        process.env[variable] = target
        process.env.GIT_CONFIG_NOSYSTEM = '0'
      }
      const failure = Object.assign(
        new Error('Uncollapsed configuration path EIO'),
        {
          code: 'EIO',
          syscall: 'lstat',
        }
      )
      boundaryState.configurationReadFailure = { path: target, error: failure }
      try {
        if (input === 'include') {
          await assert.rejects(
            h.dispatcher.prepareCopilotAssistedCommitRequest(
              repository,
              h.request(repository)
            ),
            error =>
              boundaryModules.errors
                .assistedCommitErrorCauses(error)
                .includes(failure)
          )
          assert.strictEqual(await boundaryModules.fixtures.count(source), 1)
          assert.strictEqual(h.propose.mock.calls.length, 0)
        } else {
          const outcome = await h.dispatcher.createCopilotAssistedCommits(
            repository,
            h.request(repository)
          )
          assert.ok(outcome.kind === 'push-error')
          assert.strictEqual(outcome.attempted, false)
          assert.strictEqual(boundaryState.pushArguments.length, 0)
          assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
          assert.strictEqual(h.propose.mock.calls.length, 1)
        }
        assert.strictEqual(await remote.tip(), remote.originalTip)
      } finally {
        if (previous === undefined) {
          delete process.env[variable]
        } else {
          process.env[variable] = previous
        }
        if (previousNoSystem === undefined) {
          delete process.env.GIT_CONFIG_NOSYSTEM
        } else {
          process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem
        }
      }
    })
  }

  it('rejects configuration staging through a nonregular replacement after tracking probes and releases its lock', async t => {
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
    const config = join(source.path, '.git', 'config')
    const original = await FileSystem.readFile(config)
    boundaryState.afterPublicationTrackingProbe = async () => {
      await FileSystem.rename(config, `${config}-original`)
      await FileSystem.mkdir(config)
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    await assert.rejects(FileSystem.lstat(`${config}.lock`), { code: 'ENOENT' })
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, null)
    assert.strictEqual(state.settling, false)
    await FileSystem.rmdir(config)
    await FileSystem.rename(`${config}-original`, config)
    assert.deepStrictEqual(await FileSystem.readFile(config), original)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
    h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
    assert.strictEqual(
      h.state(repository).changesState.assistedCommit.kind,
      'idle'
    )
  })

  it('reads final publication bytes through a pinned host descriptor tied to the owned lock', async t => {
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
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(outcome.refreshError, undefined)
    assert.ok(
      boundaryState.publicationLockVerifiedReads.some(
        path => basename(path) === 'config.lock'
      )
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
  })

  it('refuses a same-byte replacement between the final publication stat and descriptor open', async t => {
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
    const config = join(source.path, '.git', 'config')
    const original = await FileSystem.readFile(config)
    let lockPath: string | undefined
    let replacement: Buffer | undefined
    boundaryState.verifiedReadDescriptorHook = path => {
      if (basename(path) !== 'config.lock') {
        return
      }
      boundaryState.verifiedReadDescriptorHook = undefined
      lockPath = path
      replacement = FileSystemSync.readFileSync(path)
      const mode = FileSystemSync.statSync(path).mode & 0o777
      FileSystemSync.renameSync(path, `${path}-original`)
      FileSystemSync.writeFileSync(path, replacement, { mode })
    }
    t.onTestFinished(() => {
      boundaryState.verifiedReadDescriptorHook = undefined
    })
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.ok(outcome.refreshError)
    assert.deepStrictEqual(await FileSystem.readFile(config), original)
    assert.ok(lockPath !== undefined && replacement !== undefined)
    assert.deepStrictEqual(await FileSystem.readFile(lockPath), replacement)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.retry, 'refresh')
    await FileSystem.rename(lockPath, `${lockPath}-foreign`)
    await FileSystem.unlink(`${lockPath}-original`)
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      repository,
      state.runId
    )
    const recovered = h.state(repository).changesState.assistedCommit
    assert.strictEqual(
      recovered.kind,
      'idle',
      recovered.kind === 'error'
        ? boundaryModules.errors
            .assistedCommitErrorCauses(recovered.error)
            .map(cause =>
              cause instanceof Error ? cause.message : String(cause)
            )
            .join('\n')
        : recovered.kind
    )
    assert.deepStrictEqual(
      await FileSystem.readFile(`${lockPath}-foreign`),
      replacement
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  for (const empty of [false, true]) {
    it(`preserves local ${
      empty ? 'Empty' : 'selected'
    } execution when optional push configuration graph changes during capture`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const directory = await boundaryModules.temporary.createTempDirectory(t)
      const globalConfiguration = join(directory, 'global-config')
      const included = join(directory, 'empty-include')
      await FileSystem.writeFile(globalConfiguration, '')
      await FileSystem.writeFile(included, '')
      if (!empty) {
        await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      }
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      await h.dispatcher.setCommitMessage(repository, {
        summary: 'Preserved manual draft',
        description: 'Preserved description',
        timestamp: 1,
      })
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      h.dispatcher.updateCommitOptions(repository, { allowEmptyCommit: empty })
      const previous = process.env.GIT_CONFIG_GLOBAL
      process.env.GIT_CONFIG_GLOBAL = globalConfiguration
      let changed = false
      boundaryState.afterConfigurationRead = async () => {
        boundaryState.afterConfigurationRead = undefined
        await FileSystem.appendFile(
          globalConfiguration,
          `[include]\n\tpath = "${included.replace(/\\/g, '\\\\')}"\n`
        )
        changed = true
      }
      boundaryState.capturePushes = true
      try {
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          h.request(repository)
        )
        assert.strictEqual(
          changed,
          true,
          'The configuration graph mutation must execute'
        )
        assert.ok(outcome.kind === 'push-error', JSON.stringify(outcome))
        assert.strictEqual(outcome.attempted, false)
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(await remote.tip(), remote.originalTip)
        assert.strictEqual(boundaryState.pushArguments.length, 0)
        assert.strictEqual(h.propose.mock.calls.length, empty ? 0 : 1)
        assert.strictEqual(h.commits.mock.calls.length, 1)
        assert.ok(
          boundaryModules.errors
            .assistedCommitErrorCauses(outcome.error)
            .some(
              cause =>
                cause instanceof Error &&
                cause.message.includes('Configuration dependencies changed')
            )
        )
        if (empty) {
          assert.strictEqual(
            await boundaryModules.fixtures.rawGit(source, [
              'show',
              '-s',
              '--format=%s',
              'HEAD',
            ]),
            'Empty commit'
          )
        }
        assert.strictEqual(
          h.state(repository).changesState.commitMessage.summary,
          'Preserved manual draft'
        )
      } finally {
        if (previous === undefined) {
          delete process.env.GIT_CONFIG_GLOBAL
        } else {
          process.env.GIT_CONFIG_GLOBAL = previous
        }
      }
    })
  }

  it('stops branch-conditional follow-up fetch after a successful hook changes symbolic HEAD', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    await boundaryModules.fixtures.rawGit(source, [
      'branch',
      '--',
      'other',
      remote.originalTip,
    ])
    const tree = await boundaryModules.fixtures.rawGit(source, [
      'rev-parse',
      'HEAD^{tree}',
    ])
    const unrelated = await boundaryModules.fixtures.rawGit(source, [
      'commit-tree',
      tree,
      '-m',
      'Independent unrelated root',
    ])
    await boundaryModules.fixtures.rawGit(source, [
      'update-ref',
      'refs/heads/unrelated',
      unrelated,
    ])
    const target = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'branch-config'
    )
    await FileSystem.writeFile(
      target,
      `[remote "origin"]\n\tfetch = +${remote.branchRef}:refs/heads/unrelated\n`
    )
    await boundaryModules.fixtures.rawGit(source, [
      'config',
      '--local',
      '--',
      'includeIf.onbranch:other.path',
      target,
    ])
    await boundaryModules.fixtures.writeHook(
      source,
      'pre-push',
      'git symbolic-ref HEAD refs/heads/other'
    )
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
      await boundaryModules.fixtures.rawGit(source, [
        'rev-parse',
        '--verify',
        'refs/heads/unrelated',
      ]),
      unrelated
    )
    assert.ok(outcome.refreshError)
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(source, ['symbolic-ref', 'HEAD']),
      'refs/heads/other'
    )
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(source, [
        'rev-parse',
        '--verify',
        remote.branchRef,
      ]),
      outcome.result.head.sha
    )
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(source, [
        'rev-list',
        '--count',
        remote.branchRef,
        '--',
      ]),
      '2'
    )
    assert.strictEqual(
      await FileSystem.readFile(join(source.path, 'file'), 'utf8'),
      'after\n'
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  it('stops branch-conditional follow-up fetch after a successful hook introduces a symbolic branch alias', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    await boundaryModules.fixtures.rawGit(source, [
      'branch',
      '--',
      'other',
      remote.originalTip,
    ])
    const tree = await boundaryModules.fixtures.rawGit(source, [
      'rev-parse',
      'HEAD^{tree}',
    ])
    const unrelated = await boundaryModules.fixtures.rawGit(source, [
      'commit-tree',
      tree,
      '-m',
      'Independent unrelated root',
    ])
    await boundaryModules.fixtures.rawGit(source, [
      'update-ref',
      'refs/heads/unrelated',
      unrelated,
    ])
    const target = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'branch-config'
    )
    await FileSystem.writeFile(
      target,
      `[remote "origin"]\n\tfetch = +${remote.branchRef}:refs/heads/unrelated\n`
    )
    await boundaryModules.fixtures.rawGit(source, [
      'config',
      '--local',
      '--',
      'includeIf.onbranch:other.path',
      target,
    ])
    const headPath = join(source.path, '.git', 'HEAD')
    const originalHead = await FileSystem.readFile(headPath)
    await boundaryModules.fixtures.writeHook(
      source,
      'pre-push',
      `git symbolic-ref ${remote.branchRef} refs/heads/other`
    )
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
      await boundaryModules.fixtures.rawGit(source, [
        'rev-parse',
        '--verify',
        'refs/heads/unrelated',
      ]),
      unrelated
    )
    assert.ok(outcome.refreshError)
    assert.deepStrictEqual(await FileSystem.readFile(headPath), originalHead)
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(source, [
        'symbolic-ref',
        '--no-recurse',
        remote.branchRef,
      ]),
      'refs/heads/other'
    )
    assert.ok(outcome.result.head.sha !== null)
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(source, [
        'rev-list',
        '--count',
        outcome.result.head.sha,
        '--',
      ]),
      '2'
    )
    assert.strictEqual(
      await FileSystem.readFile(join(source.path, 'file'), 'utf8'),
      'after\n'
    )
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  for (const empty of [false, true]) {
    it(`refuses same-root alternate-edge drift while freezing raw routes, empty ${empty}`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const original = await boundaryModules.fixtures.seed(t, {
        original: 'Original objects\n',
      })
      const foreign = await boundaryModules.fixtures.seed(t, {
        foreign: 'Foreign objects\n',
      })
      await boundaryModules.fixtures.rawGit(foreign, [
        'remote',
        'add',
        '--',
        'receiver',
        remote.path,
      ])
      await boundaryModules.fixtures.rawGit(foreign, [
        'push',
        '--',
        'receiver',
        'HEAD:refs/heads/borrowed',
      ])
      const directory = await boundaryModules.temporary.createTempDirectory(t)
      const oldAlias = join(directory, 'old-alternate')
      const newAlias = join(directory, 'new-alternate')
      for (const alias of [oldAlias, newAlias]) {
        await FileSystem.symlink(
          join(original.path, '.git', 'objects'),
          alias,
          'junction'
        )
      }
      const info = join(source.path, '.git', 'objects', 'info')
      await FileSystem.mkdir(info, { recursive: true })
      const routingFile = join(info, 'alternates')
      await FileSystem.writeFile(routingFile, `${oldAlias}\n`)
      if (!empty) {
        await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      }
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      await h.dispatcher.setCommitMessage(repository, {
        summary: 'Preserved manual draft',
        description: 'Preserved manual details',
        timestamp: Date.now(),
      })
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      h.dispatcher.updateCommitOptions(repository, { allowEmptyCommit: empty })
      const lease =
        await boundaryModules.operations.acquireAssistedCommitGitLease(
          foreign.path
        )
      let releasedForTimeout = false
      const timer = setTimeout(() => {
        releasedForTimeout = true
        lease.release()
      }, 60000)
      let changed = false
      boundaryState.afterAlternateRoutingRead = async path => {
        if (
          (await FileSystem.realpath(path)) !==
          (await FileSystem.realpath(routingFile))
        ) {
          return
        }
        boundaryState.afterAlternateRoutingRead = undefined
        await FileSystem.writeFile(routingFile, `${newAlias}\n`)
        changed = true
      }
      boundaryState.afterPush = async () => {
        boundaryState.afterPush = undefined
        await FileSystem.unlink(newAlias)
        await FileSystem.symlink(
          join(foreign.path, '.git', 'objects'),
          newAlias,
          'junction'
        )
      }
      boundaryState.capturePushes = true
      try {
        const request = await h.dispatcher.prepareCopilotAssistedCommitRequest(
          repository,
          h.request(repository)
        )
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          request
        )
        assert.strictEqual(changed, true)
        assert.strictEqual(
          await boundaryModules.fixtures.rawGit(source, [
            'for-each-ref',
            '--format=%(objectname)',
            'refs/remotes/origin/borrowed',
          ]),
          ''
        )
        assert.ok(outcome.kind === 'push-error')
        assert.strictEqual(outcome.attempted, false)
        assert.strictEqual(releasedForTimeout, false)
        assert.strictEqual(await remote.tip(), remote.originalTip)
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(boundaryState.pushArguments.length, 0)
        assert.strictEqual(h.propose.mock.calls.length, empty ? 0 : 1)
        if (empty) {
          assert.strictEqual(
            await boundaryModules.fixtures.rawGit(source, [
              'show',
              '-s',
              '--format=%s',
              'HEAD',
            ]),
            'Empty commit'
          )
        }
        assert.strictEqual(
          h.state(repository).changesState.commitMessage.summary,
          'Preserved manual draft'
        )
      } finally {
        clearTimeout(timer)
        lease.release()
      }
    })
  }

  for (const route of ['environment', 'file', 'transitive'] as const) {
    it(`refuses a retargeted raw ${route} alternate alias after acknowledgement`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const original = await boundaryModules.fixtures.seed(t, {
        original: 'Original objects\n',
      })
      const intermediate = await boundaryModules.fixtures.seed(t, {
        intermediate: 'Intermediate objects\n',
      })
      const foreign = await boundaryModules.fixtures.seed(t, {
        foreign: 'Foreign objects\n',
      })
      await boundaryModules.fixtures.rawGit(foreign, [
        'remote',
        'add',
        '--',
        'receiver',
        remote.path,
      ])
      await boundaryModules.fixtures.rawGit(foreign, [
        'push',
        '--',
        'receiver',
        'HEAD:refs/heads/borrowed',
      ])
      const alias = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'alternate'
      )
      await FileSystem.symlink(
        join(original.path, '.git', 'objects'),
        alias,
        'junction'
      )
      const lease =
        await boundaryModules.operations.acquireAssistedCommitGitLease(
          foreign.path
        )
      const previous = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
      let releasedForTimeout = false
      const timer = setTimeout(() => {
        releasedForTimeout = true
        lease.release()
      }, 60000)
      try {
        if (route === 'environment') {
          process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = alias
        } else {
          const info = join(source.path, '.git', 'objects', 'info')
          await FileSystem.mkdir(info, { recursive: true })
          if (route === 'transitive') {
            const intermediateInfo = join(
              intermediate.path,
              '.git',
              'objects',
              'info'
            )
            await FileSystem.mkdir(intermediateInfo, { recursive: true })
            await FileSystem.writeFile(
              join(intermediateInfo, 'alternates'),
              `${alias}\n`
            )
          }
          await FileSystem.writeFile(
            join(info, 'alternates'),
            `${
              route === 'transitive'
                ? join(intermediate.path, '.git', 'objects')
                : alias
            }\n`
          )
        }
        await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
        const h =
          await boundaryModules.harness.createAssistedCommitRunHarness(t)
        const repository = await h.register(source)
        h.dispatcher.setPushAfterAssistedCommit(repository, true)
        boundaryState.afterPush = async () => {
          boundaryState.afterPush = undefined
          await FileSystem.unlink(alias)
          await FileSystem.symlink(
            join(foreign.path, '.git', 'objects'),
            alias,
            'junction'
          )
        }
        boundaryState.capturePushes = true
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          h.request(repository)
        )
        assert.ok(outcome.kind === 'pushed')
        assert.strictEqual(
          await boundaryModules.fixtures.rawGit(source, [
            'for-each-ref',
            '--format=%(objectname)',
            'refs/remotes/origin/borrowed',
          ]),
          ''
        )
        assert.strictEqual(releasedForTimeout, false)
        assert.ok(outcome.refreshError)
        assert.strictEqual(await remote.tip(), outcome.result.head.sha)
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(boundaryState.pushArguments.length, 1)
      } finally {
        clearTimeout(timer)
        lease.release()
        if (previous === undefined) {
          delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
        } else {
          process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = previous
        }
      }
    })
  }
})
