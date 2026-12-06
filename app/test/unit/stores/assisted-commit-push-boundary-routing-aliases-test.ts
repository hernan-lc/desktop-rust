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
  it('fences an explicit GIT_DIR alias independently of linked commondir and configuration paths', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const foreign = await boundaryModules.fixtures.seed(t, {
      unrelated: 'Foreign checkout\n',
    })
    await boundaryModules.fixtures.rawGit(foreign, [
      'remote',
      'add',
      '--',
      'origin',
      remote.path,
    ])
    const linked = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'linked'
    )
    await boundaryModules.fixtures.rawGit(source, [
      'worktree',
      'add',
      '-b',
      'linked-source',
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
    await FileSystem.writeFile(join(directory, 'commondir'), `${common}\n`)
    await boundaryModules.fixtures.rawGit(source, [
      'config',
      '--local',
      '--',
      'branch.linked-source.remote',
      'origin',
    ])
    await boundaryModules.fixtures.rawGit(source, [
      'config',
      '--local',
      '--',
      'branch.linked-source.merge',
      'refs/heads/linked-source',
    ])
    await remote.read([
      'update-ref',
      'refs/heads/linked-source',
      remote.originalTip,
    ])
    const route = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'git-dir'
    )
    await FileSystem.symlink(directory, route, 'junction')
    const foreignFetchHead = await boundaryModules.fixtures.optionalBytes(
      join(foreign.path, '.git', 'FETCH_HEAD')
    )
    const previous = process.env.GIT_DIR
    process.env.GIT_DIR = route
    try {
      await FileSystem.writeFile(join(linked, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(linkedRepository)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.afterPush = async () => {
        boundaryState.afterPush = undefined
        await FileSystem.unlink(route)
        await FileSystem.symlink(join(foreign.path, '.git'), route, 'junction')
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.deepStrictEqual(
        await boundaryModules.fixtures.optionalBytes(
          join(foreign.path, '.git', 'FETCH_HEAD')
        ),
        foreignFetchHead
      )
      assert.ok(outcome.refreshError)
      assert.strictEqual(
        await remote.read([
          'rev-parse',
          '--verify',
          'refs/heads/linked-source',
        ]),
        outcome.result.head.sha
      )
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    } finally {
      if (previous === undefined) {
        delete process.env.GIT_DIR
      } else {
        process.env.GIT_DIR = previous
      }
    }
    assert.strictEqual(
      await boundaryModules.fixtures.count(linkedRepository),
      2
    )
    assert.strictEqual(await boundaryModules.fixtures.count(foreign), 1)
  })

  it('cleans original publication locks before expiring an execution alias held by a foreign lease', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source, {
      publish: false,
    })
    const foreign = await boundaryModules.fixtures.seed(t, {
      unrelated: 'Foreign checkout\n',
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
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    const branch = remote.branchRef.slice('refs/heads/'.length)
    const lock = join(source.path, '.git', 'config.lock')
    boundaryState.denyConfigKey = `branch.${branch}.merge`
    boundaryState.denyUnlink =
      await boundaryModules.fixtures.createPathMatcher(lock)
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
    assert.strictEqual(
      h.assisted.state['runs'].get(repository.id)?.lease,
      undefined
    )
    assert.strictEqual((await FileSystem.lstat(lock)).isFile(), true)
    boundaryState.denyConfigKey = undefined
    boundaryState.denyUnlink = undefined
    await FileSystem.unlink(alias)
    await FileSystem.symlink(foreign.path, alias, 'junction')
    const lease =
      await boundaryModules.operations.acquireAssistedCommitGitLease(
        foreign.path
      )
    let timer: NodeJS.Timeout | undefined
    const retry = h.dispatcher.retryCopilotAssistedCommitRecovery(
      new boundaryModules.repositories.Repository(
        source.path,
        repository.id,
        null,
        false
      ),
      state.runId
    )
    try {
      const completed = await Promise.race([
        retry.then(() => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), 1000)
        }),
      ])
      assert.strictEqual(completed, true)
      await assert.rejects(FileSystem.lstat(lock), { code: 'ENOENT' })
      const settled = h.state(repository).changesState.assistedCommit
      assert.ok(settled.kind === 'error')
      assert.strictEqual(settled.retry, null)
      assert.strictEqual(settled.settling, false)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    } finally {
      clearTimeout(timer)
      lease.release()
      await retry
    }
    assert.strictEqual(await boundaryModules.fixtures.count(foreign), 1)
  })

  it('never recursively fetches into an unadmitted submodule repository after acknowledged push', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const child = await boundaryModules.fixtures.seed(t, { child: 'before\n' })
    const childRemote = await boundaryModules.remotes.addBareRemote(t, child)
    await childRemote.read(['symbolic-ref', 'HEAD', childRemote.branchRef])
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    await boundaryModules.fixtures.rawGit(source, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--',
      childRemote.path,
      'module',
    ])
    await boundaryModules.fixtures.rawGit(source, [
      'commit',
      '-m',
      'Add clean submodule',
    ])
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const foreignPath = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'foreign-child'
    )
    await boundaryModules.fixtures.rawGit(child, [
      'clone',
      '--',
      childRemote.path,
      foreignPath,
    ])
    const foreign = new boundaryModules.repositories.Repository(
      foreignPath,
      -1,
      null,
      false
    )
    await boundaryModules.fixtures.rawGit(foreign, [
      'config',
      '--local',
      '--',
      'protocol.file.allow',
      'always',
    ])
    const foreignRef = `refs/remotes/origin/${childRemote.branchRef.slice(
      'refs/heads/'.length
    )}`
    const foreignTip = await boundaryModules.fixtures.rawGit(foreign, [
      'rev-parse',
      '--verify',
      foreignRef,
    ])
    const foreignFetchHead = await boundaryModules.fixtures.optionalBytes(
      join(foreign.path, '.git', 'FETCH_HEAD')
    )
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let receiverTip: string | undefined
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      boundaryState.capturePushes = false
      try {
        await FileSystem.writeFile(
          join(child.path, 'child'),
          'Receiver child\n'
        )
        await boundaryModules.fixtures.rawGit(child, ['add', '--', 'child'])
        await boundaryModules.fixtures.rawGit(child, [
          'commit',
          '-m',
          'Receiver child update',
        ])
        await boundaryModules.fixtures.rawGit(child, [
          'push',
          '--',
          'origin',
          childRemote.branchRef,
        ])
        const childTip = await boundaryModules.fixtures.tip(child)
        const parentTip = await remote.tip()
        const entries = await remote.read(['ls-tree', `${parentTip}^{tree}`])
        const updated = entries.replace(
          /160000 commit [0-9a-f]+\tmodule(?=\n|$)/,
          `160000 commit ${childTip}\tmodule`
        )
        assert.notStrictEqual(updated, entries)
        const tree = await boundaryModules.fixtures.rawGit(
          source,
          ['--git-dir', remote.path, 'mktree'],
          { stdin: `${updated}\n` }
        )
        receiverTip = await remote.read([
          'commit-tree',
          tree,
          '-p',
          parentTip,
          '-m',
          'Receiver submodule update',
        ])
        await remote.read([
          'update-ref',
          remote.branchRef,
          receiverTip,
          parentTip,
        ])
        const modulePath = join(source.path, '.git', 'modules', 'module')
        await FileSystem.rename(modulePath, `${modulePath}-original`)
        await FileSystem.symlink(
          join(foreign.path, '.git'),
          modulePath,
          'junction'
        )
      } finally {
        boundaryState.capturePushes = true
      }
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(
      await boundaryModules.fixtures.rawGit(foreign, [
        'rev-parse',
        '--verify',
        foreignRef,
      ]),
      foreignTip
    )
    assert.deepStrictEqual(
      await boundaryModules.fixtures.optionalBytes(
        join(foreign.path, '.git', 'FETCH_HEAD')
      ),
      foreignFetchHead
    )
    assert.strictEqual(await remote.tip(), receiverTip)
    assert.strictEqual(
      await boundaryModules.fixtures.tip(source),
      outcome.result.head.sha
    )
    assert.strictEqual(await boundaryModules.fixtures.count(source), 3)
    assert.strictEqual(await boundaryModules.fixtures.count(foreign), 1)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
    assert.strictEqual(h.propose.mock.calls.length, 1)
  })

  for (const variable of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'] as const) {
    it(`preserves literal ${
      __WIN32__ ? 'space-and-apostrophe' : 'newline-bearing'
    } ${variable} paths during certification`, async t => {
      reset()
      t.onTestFinished(reset)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      nodeBackend(t)
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      const target = join(
        await boundaryModules.temporary.createTempDirectory(t),
        __WIN32__
          ? "missing configuration's literal path"
          : 'missing\nconfiguration'
      )
      const failure = Object.assign(
        new Error('Literal configuration input EIO'),
        {
          code: 'EIO',
        }
      )
      const previous = process.env[variable]
      const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM
      process.env[variable] = target
      process.env.GIT_CONFIG_NOSYSTEM = '0'
      boundaryState.configurationReadFailure = { path: target, error: failure }
      try {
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
        assert.strictEqual(h.propose.mock.calls.length, 0)
        assert.strictEqual(await remote.tip(), remote.originalTip)
        assert.strictEqual(await boundaryModules.fixtures.count(source), 1)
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

  it('refuses follow-up fetch through a substituted object-pack directory without writing foreign packs', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Unrelated checkout\n',
    })
    await boundaryModules.fixtures.rawGit(source, [
      'config',
      '--local',
      '--',
      'fetch.unpackLimit',
      '1',
    ])
    const foreign = join(replacement.path, '.git', 'objects', 'pack')
    const route = join(source.path, '.git', 'objects', 'pack')
    await FileSystem.mkdir(foreign, { recursive: true })
    await FileSystem.mkdir(route, { recursive: true })
    const original = await FileSystem.readdir(foreign)
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let replaced = false
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      const tree = await remote.read([
        'rev-parse',
        '--verify',
        `${remote.originalTip}^{tree}`,
      ])
      const extra = await remote.read([
        'commit-tree',
        tree,
        '-p',
        remote.originalTip,
        '-m',
        'Receiver-only packed commit',
      ])
      await remote.read(['update-ref', 'refs/heads/unfetched', extra])
      await FileSystem.rename(route, `${route}-original`)
      await FileSystem.symlink(foreign, route, 'junction')
      replaced = true
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(replaced, true)
    assert.deepStrictEqual(await FileSystem.readdir(foreign), original)
    assert.ok(outcome.refreshError)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  it('refuses retargeted effective GIT_WORK_TREE routing after acknowledged push', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout\n',
    })
    await FileSystem.writeFile(
      join(replacement.path, 'foreign'),
      'Foreign changes\n'
    )
    const route = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'worktree'
    )
    await FileSystem.symlink(source.path, route, 'junction')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const previous = process.env.GIT_WORK_TREE
    process.env.GIT_WORK_TREE = route
    try {
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.afterPush = async () => {
        boundaryState.afterPush = undefined
        await FileSystem.unlink(route)
        await FileSystem.symlink(replacement.path, route, 'junction')
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.strictEqual(
        h
          .state(repository)
          .changesState.workingDirectory.files.some(
            file => file.path === 'foreign'
          ),
        false
      )
      assert.ok(outcome.refreshError)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    } finally {
      if (previous === undefined) {
        delete process.env.GIT_WORK_TREE
      } else {
        process.env.GIT_WORK_TREE = previous
      }
    }
  })

  it('refuses follow-up fetch through a substituted reflog directory without appending foreign bytes', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    await boundaryModules.fixtures.rawGit(source, [
      'config',
      '--local',
      '--',
      'core.logAllRefUpdates',
      'true',
    ])
    const foreign = await boundaryModules.temporary.createTempDirectory(t)
    const sentinel = join(foreign, 'unfetched')
    const bytes = Buffer.from('Never append a foreign reflog\n')
    await FileSystem.writeFile(sentinel, bytes)
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let replaced = false
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      const tree = await remote.read([
        'rev-parse',
        '--verify',
        `${remote.originalTip}^{tree}`,
      ])
      const extra = await remote.read([
        'commit-tree',
        tree,
        '-p',
        remote.originalTip,
        '-m',
        'Receiver-only reflog branch',
      ])
      await remote.read(['update-ref', 'refs/heads/unfetched', extra])
      const path = join(
        source.path,
        '.git',
        'logs',
        'refs',
        'remotes',
        'origin'
      )
      await FileSystem.rename(path, `${path}-original`)
      await FileSystem.symlink(foreign, path, 'junction')
      replaced = true
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(replaced, true)
    assert.deepStrictEqual(await FileSystem.readFile(sentinel), bytes)
    assert.ok(outcome.refreshError)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  for (const route of ['FETCH_HEAD', 'index']) {
    it(`refuses post-ACK ${route} symlink routing without foreign writes or Changes`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const replacement = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
        foreign: 'Foreign index entry\n',
      })
      const sentinel = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'sentinel'
      )
      const sentinelBytes = Buffer.from('Never overwrite foreign metadata\n')
      await FileSystem.writeFile(sentinel, sentinelBytes)
      const target =
        route === 'index' ? join(replacement.path, '.git', 'index') : sentinel
      const originalTarget = await FileSystem.readFile(target)
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      boundaryState.afterPush = async () => {
        boundaryState.afterPush = undefined
        const path = join(source.path, '.git', route)
        await FileSystem.rm(path, { force: true })
        await FileSystem.symlink(target, path, 'file')
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.deepStrictEqual(await FileSystem.readFile(target), originalTarget)
      assert.strictEqual(
        h
          .state(repository)
          .changesState.workingDirectory.files.some(
            file => file.path === 'foreign'
          ),
        false
      )
      assert.ok(outcome.refreshError)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    })
  }

  it('rejects an alias changed after canonical lookup but before capture', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout\n',
    })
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
    boundaryState.statusFailure = new Error('Synthetic first refresh failure')
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    let replaced = false
    boundaryState.aliasResolutionPath = alias
    boundaryState.beforeAliasFenceCapture = async () => {
      boundaryState.beforeAliasFenceCapture = undefined
      await FileSystem.unlink(alias)
      await FileSystem.symlink(replacement.path, alias, 'junction')
      replaced = true
    }
    await h.dispatcher.retryCopilotAssistedCommitRecovery(
      requested,
      state.runId
    )
    assert.strictEqual(replaced, true)
    const refused = h.state(repository).changesState.assistedCommit
    assert.ok(refused.kind === 'error')
    assert.strictEqual(refused.retry, null)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  it('never installs a foreign untracked image during accepted reader settlement', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout\n',
    })
    const originalImage = await FileSystem.readFile(
      join(
        'app',
        'test',
        'fixtures',
        'repo-with-image-changes',
        'new-image.png'
      )
    )
    const foreignImage = await FileSystem.readFile(
      join(
        'app',
        'test',
        'fixtures',
        'detect-conflict-in-binary-file',
        'my-cool-image.png'
      )
    )
    assert.ok(!originalImage.equals(foreignImage))
    await FileSystem.writeFile(join(source.path, 'image.png'), originalImage)
    await FileSystem.writeFile(
      join(replacement.path, 'image.png'),
      foreignImage
    )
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
    const image = h
      .state(repository)
      .changesState.workingDirectory.files.find(
        file => file.path === 'image.png'
      )
    assert.ok(image !== undefined)
    await h.dispatcher.changeFileIncluded(repository, image, false)
    await h.dispatcher.selectWorkingDirectoryFiles(repository, [image])
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let retargeted = false
    let readerError: unknown
    let injected = false
    let foreignFrames = 0
    const emit = h.appStore['emitUpdate'].bind(h.appStore)
    h.appStore['emitUpdate'] = () => {
      const selection = h.state(repository).changesState.selection
      if (
        selection.kind ===
          boundaryModules.selectionStates.ChangesSelectionKind
            .WorkingDirectory &&
        selection.diff?.kind === boundaryModules.diffs.DiffType.Image &&
        selection.diff.current?.contents === foreignImage.toString('base64')
      ) {
        foreignFrames++
      }
      emit()
    }
    const finish = h.assisted.readers['finish'].bind(h.assisted.readers)
    h.assisted.readers['finish'] = async run => {
      if (run.pushSucceeded && !injected) {
        injected = true
        boundaryState.beforeImageRead = async () => {
          boundaryState.beforeImageRead = undefined
          await FileSystem.unlink(alias)
          await FileSystem.symlink(replacement.path, alias, 'junction')
          retargeted = true
        }
        try {
          await h.appStore['updateChangesWorkingDirectoryDiff'](repository)
        } catch (error) {
          readerError = error
        }
      }
      return finish(run)
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.strictEqual(retargeted, true)
    assert.strictEqual(foreignFrames, 0)
    const selection = h.state(repository).changesState.selection
    assert.ok(
      selection.kind ===
        boundaryModules.selectionStates.ChangesSelectionKind.WorkingDirectory
    )
    assert.ok(
      selection.diff?.kind !== boundaryModules.diffs.DiffType.Image ||
        selection.diff.current?.contents !== foreignImage.toString('base64')
    )
    assert.ok(outcome.refreshError)
    assert.ok(readerError instanceof Error)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.deepStrictEqual(
      await FileSystem.readFile(join(source.path, 'image.png')),
      originalImage
    )
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  it('never fetches into a substituted object-directory alias after acknowledged push', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const replacement = await boundaryModules.fixtures.seed(t, {
      foreign: 'Foreign checkout\n',
    })
    const objects = join(source.path, '.git', 'objects')
    const otherObjects = join(replacement.path, '.git', 'objects')
    const pool = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'objects'
    )
    await FileSystem.rename(objects, pool)
    await FileSystem.symlink(pool, objects, 'junction')
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let receiverOnly: string | undefined
    let retargeted = false
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      await FileSystem.cp(pool, otherObjects, { recursive: true })
      const tree = await remote.read([
        'rev-parse',
        '--verify',
        `${remote.originalTip}^{tree}`,
      ])
      receiverOnly = await remote.read([
        'commit-tree',
        tree,
        '-p',
        remote.originalTip,
        '-m',
        'Receiver-only unfetched commit',
      ])
      await remote.read(['update-ref', 'refs/heads/unfetched', receiverOnly])
      await FileSystem.unlink(objects)
      await FileSystem.symlink(otherObjects, objects, 'junction')
      retargeted = true
    }
    boundaryState.capturePushes = true
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.strictEqual(retargeted, true)
      assert.ok(receiverOnly !== undefined)
      const foreignObject = await boundaryModules.actualExec(
        ['cat-file', '-e', receiverOnly],
        replacement.path
      )
      assert.notStrictEqual(foreignObject.exitCode, 0)
      assert.ok(outcome.refreshError)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(
        await boundaryModules.fixtures.tip(source),
        outcome.result.head.sha
      )
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(await boundaryModules.fixtures.count(replacement), 1)
      assert.strictEqual(
        await FileSystem.readFile(join(replacement.path, 'foreign'), 'utf8'),
        'Foreign checkout\n'
      )
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    } finally {
      if (retargeted) {
        await FileSystem.unlink(objects)
        await FileSystem.symlink(pool, objects, 'junction')
      }
    }
  })
})
