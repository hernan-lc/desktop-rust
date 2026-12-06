/* eslint-disable no-sync */
import assert from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'vitest'
import * as FileSystem from 'fs/promises'
import { join } from 'path'
import { AssistedCommitFileVersionMismatchError } from '../../../src/lib/git/file-version-fence'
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
  it('refuses an alternate pack route changed toward an unadmitted leased store after acknowledgement', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const originalAlternate = await boundaryModules.fixtures.seed(t, {
      original: 'Original alternate\n',
    })
    const foreign = await boundaryModules.fixtures.seed(t, {
      foreign: 'Packed foreign object\n',
    })
    await boundaryModules.fixtures.rawGit(foreign, ['repack', '-a', '-d'])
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
    const info = join(source.path, '.git', 'objects', 'info')
    const pack = join(originalAlternate.path, '.git', 'objects', 'pack')
    await FileSystem.mkdir(info, { recursive: true })
    await FileSystem.mkdir(pack, { recursive: true })
    await FileSystem.writeFile(
      join(info, 'alternates'),
      `${join(originalAlternate.path, '.git', 'objects')}\n`
    )
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    let lease:
      | Awaited<
          ReturnType<
            typeof boundaryModules.operations.acquireAssistedCommitGitLease
          >
        >
      | undefined
    let timer: NodeJS.Timeout | undefined
    let releasedForTimeout = false
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      lease = await boundaryModules.operations.acquireAssistedCommitGitLease(
        foreign.path
      )
      await FileSystem.rename(pack, `${pack}-original`)
      await FileSystem.symlink(
        join(foreign.path, '.git', 'objects', 'pack'),
        pack,
        'junction'
      )
      timer = setTimeout(() => {
        releasedForTimeout = true
        lease?.release()
      }, 5000)
    }
    boundaryState.capturePushes = true
    try {
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.strictEqual(releasedForTimeout, false)
      assert.strictEqual(
        await boundaryModules.fixtures.rawGit(source, [
          'for-each-ref',
          '--format=%(objectname)',
          'refs/remotes/origin/borrowed',
        ]),
        ''
      )
      assert.ok(outcome.refreshError)
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
    } finally {
      clearTimeout(timer)
      lease?.release()
    }
  })

  for (const empty of [false, true]) {
    it(`uses a native external object root with no unused default directory for ${
      empty ? 'Empty' : 'selected'
    } commits`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const defaultObjects = join(source.path, '.git', 'objects')
      const objects = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'external-objects'
      )
      await FileSystem.rename(defaultObjects, objects)
      const previous = process.env.GIT_OBJECT_DIRECTORY
      process.env.GIT_OBJECT_DIRECTORY = objects
      try {
        if (!empty) {
          await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
        }
        const h =
          await boundaryModules.harness.createAssistedCommitRunHarness(t)
        const repository = await h.register(source)
        h.dispatcher.setPushAfterAssistedCommit(repository, true)
        h.dispatcher.updateCommitOptions(repository, {
          allowEmptyCommit: empty,
        })
        boundaryState.capturePushes = true
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          h.request(repository)
        )
        assert.ok(outcome.kind === 'pushed')
        assert.strictEqual(outcome.refreshError, undefined)
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(await remote.tip(), outcome.result.head.sha)
        assert.ok(outcome.result.head.sha !== null)
        assert.strictEqual(
          await boundaryModules.fixtures.rawGit(
            source,
            [
              '--git-dir',
              remote.path,
              'cat-file',
              '-t',
              outcome.result.head.sha,
            ],
            { env: { GIT_OBJECT_DIRECTORY: undefined } }
          ),
          'commit'
        )
        assert.strictEqual(h.propose.mock.calls.length, empty ? 0 : 1)
        assert.strictEqual(boundaryState.pushArguments.length, 1)
        await assert.rejects(FileSystem.lstat(defaultObjects), {
          code: 'ENOENT',
        })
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
      } finally {
        if (previous === undefined) {
          delete process.env.GIT_OBJECT_DIRECTORY
        } else {
          process.env.GIT_OBJECT_DIRECTORY = previous
        }
      }
    })
  }

  it('never prunes through a substituted packed-refs target after acknowledged push', async t => {
    reset()
    t.onTestFinished(reset)
    nodeBackend(t)
    const source = await boundaryModules.fixtures.seed(t, { file: 'before\n' })
    const remote = await boundaryModules.remotes.addBareRemote(t, source)
    const foreignPath = join(
      await boundaryModules.temporary.createTempDirectory(t),
      'foreign-packed'
    )
    await boundaryModules.fixtures.rawGit(source, [
      'clone',
      '--',
      source.path,
      foreignPath,
    ])
    const foreign = new boundaryModules.repositories.Repository(
      foreignPath,
      -1,
      null,
      false
    )
    await boundaryModules.fixtures.rawGit(foreign, [
      'update-ref',
      'refs/remotes/origin/obsolete',
      remote.originalTip,
    ])
    await boundaryModules.fixtures.rawGit(foreign, [
      'pack-refs',
      '--all',
      '--prune',
    ])
    await boundaryModules.fixtures.rawGit(source, [
      'pack-refs',
      '--all',
      '--prune',
    ])
    const target = join(foreign.path, '.git', 'packed-refs')
    const original = await FileSystem.readFile(target)
    await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
    const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
    const repository = await h.register(source)
    h.dispatcher.setPushAfterAssistedCommit(repository, true)
    boundaryState.afterPush = async () => {
      boundaryState.afterPush = undefined
      const route = join(source.path, '.git', 'packed-refs')
      await FileSystem.rename(route, `${route}-original`)
      await FileSystem.symlink(target, route, 'file')
    }
    boundaryState.capturePushes = true
    const outcome = await h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    assert.ok(outcome.kind === 'pushed')
    assert.deepStrictEqual(await FileSystem.readFile(target), original)
    assert.ok(outcome.refreshError)
    const state = h.state(repository).changesState.assistedCommit
    assert.ok(state.kind === 'error')
    assert.strictEqual(state.pushed, true)
    assert.strictEqual(await remote.tip(), outcome.result.head.sha)
    assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
    assert.strictEqual(boundaryState.pushArguments.length, 1)
  })

  for (const route of ['primary', 'transitive'] as const) {
    it(`refuses a changed ${route} alternate graph before reading an unadmitted leased object store`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source)
      const originalAlternate = await boundaryModules.fixtures.seed(t, {
        original: 'Original alternate\n',
      })
      const foreign = await boundaryModules.fixtures.seed(t, {
        foreign: 'Unadmitted object\n',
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
      const primaryInfo = join(source.path, '.git', 'objects', 'info')
      const alternateInfo = join(
        originalAlternate.path,
        '.git',
        'objects',
        'info'
      )
      await FileSystem.mkdir(primaryInfo, { recursive: true })
      await FileSystem.mkdir(alternateInfo, { recursive: true })
      if (route === 'transitive') {
        await FileSystem.writeFile(
          join(primaryInfo, 'alternates'),
          `${join(originalAlternate.path, '.git', 'objects')}\n`
        )
      }
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      let lease:
        | Awaited<
            ReturnType<
              typeof boundaryModules.operations.acquireAssistedCommitGitLease
            >
          >
        | undefined
      let timer: NodeJS.Timeout | undefined
      let releasedForTimeout = false
      boundaryState.afterPush = async () => {
        boundaryState.afterPush = undefined
        lease = await boundaryModules.operations.acquireAssistedCommitGitLease(
          foreign.path
        )
        await FileSystem.writeFile(
          join(route === 'primary' ? primaryInfo : alternateInfo, 'alternates'),
          `${join(foreign.path, '.git', 'objects')}\n`
        )
        timer = setTimeout(() => {
          releasedForTimeout = true
          lease?.release()
        }, 5000)
      }
      boundaryState.capturePushes = true
      try {
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          h.request(repository)
        )
        assert.ok(outcome.kind === 'pushed')
        assert.strictEqual(releasedForTimeout, false)
        assert.strictEqual(
          await boundaryModules.fixtures.rawGit(source, [
            'for-each-ref',
            '--format=%(objectname)',
            'refs/remotes/origin/borrowed',
          ]),
          ''
        )
        assert.ok(outcome.refreshError)
        const state = h.state(repository).changesState.assistedCommit
        assert.ok(state.kind === 'error')
        assert.strictEqual(state.pushed, true)
        assert.strictEqual(await remote.tip(), outcome.result.head.sha)
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(boundaryState.pushArguments.length, 1)
        assert.strictEqual(h.propose.mock.calls.length, 1)
      } finally {
        clearTimeout(timer)
        lease?.release()
      }
      assert.strictEqual(await boundaryModules.fixtures.count(foreign), 1)
    })
  }

  for (const routing of [
    'loose',
    'packed',
    'replace-base',
    'namespace',
  ] as const) {
    it(`refuses introduced ${routing} replacement history after acknowledgement`, async t => {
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
      const gitStore = h.appStore['gitStoreCache'].get(repository)
      let installedHistory: ReadonlyArray<string> | null | undefined
      const previousBase = process.env.GIT_REPLACE_REF_BASE
      const previousNamespace = process.env.GIT_NAMESPACE
      let changed = false
      boundaryState.afterPush = async () => {
        boundaryState.afterPush = undefined
        const sha = await boundaryModules.fixtures.tip(source)
        const tree = await boundaryModules.fixtures.rawGit(source, [
          'rev-parse',
          `${sha}^{tree}`,
        ])
        const replacement = await boundaryModules.fixtures.rawGit(source, [
          'commit-tree',
          tree,
          '-m',
          'External parentless replacement',
        ])
        if (routing === 'replace-base') {
          process.env.GIT_REPLACE_REF_BASE = 'refs/external-replacements/'
        }
        if (routing === 'namespace') {
          process.env.GIT_NAMESPACE = 'external'
        }
        const prefix = process.env.GIT_REPLACE_REF_BASE ?? 'refs/replace/'
        await boundaryModules.fixtures.rawGit(source, [
          'update-ref',
          `${prefix}${sha}`,
          replacement,
        ])
        if (routing === 'packed') {
          await boundaryModules.fixtures.rawGit(source, ['pack-refs', '--all'])
        }
        changed = true
      }
      boundaryState.afterFollowUpFetch = async () => {
        boundaryState.afterFollowUpFetch = undefined
        installedHistory = await gitStore.loadCommitBatch('HEAD', 0)
      }
      boundaryState.capturePushes = true
      try {
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          h.request(repository)
        )
        assert.ok(outcome.kind === 'pushed')
        assert.strictEqual(changed, true)
        assert.ok(
          installedHistory === undefined ||
            installedHistory?.includes(remote.originalTip),
          `Replacement history installed ${JSON.stringify(installedHistory)}`
        )
        assert.ok(outcome.refreshError)
        const state = h.state(repository).changesState.assistedCommit
        assert.ok(state.kind === 'error')
        assert.strictEqual(state.pushed, true)
        assert.strictEqual(state.retry, null)
        assert.strictEqual(await remote.tip(), outcome.result.head.sha)
        assert.strictEqual(
          await boundaryModules.fixtures.tip(source),
          outcome.result.head.sha
        )
        assert.strictEqual(
          await boundaryModules.fixtures.rawGit(source, [
            '--no-replace-objects',
            'rev-list',
            '--count',
            'HEAD',
            '--',
          ]),
          '2'
        )
        assert.strictEqual(boundaryState.pushArguments.length, 1)
        assert.strictEqual(h.propose.mock.calls.length, 1)
        assert.strictEqual(
          await FileSystem.readFile(join(source.path, 'file'), 'utf8'),
          'after\n'
        )
      } finally {
        if (previousBase === undefined) {
          delete process.env.GIT_REPLACE_REF_BASE
        } else {
          process.env.GIT_REPLACE_REF_BASE = previousBase
        }
        if (previousNamespace === undefined) {
          delete process.env.GIT_NAMESPACE
        } else {
          process.env.GIT_NAMESPACE = previousNamespace
        }
      }
    })
  }

  for (const metadata of ['shallow', 'grafts'] as const) {
    for (const route of ['native', 'environment'] as const) {
      for (const replacement of ['symlink', 'hardlink', 'regular'] as const) {
        it(`certifies ${route} ${metadata} metadata before post-ACK History, replacement ${replacement}`, async t => {
          reset()
          t.onTestFinished(reset)
          nodeBackend(t)
          const source = await boundaryModules.fixtures.seed(t, {
            file: 'before\n',
          })
          const remote = await boundaryModules.remotes.addBareRemote(t, source)
          const foreign = await boundaryModules.fixtures.seed(t, {
            foreign: 'Foreign history\n',
          })
          await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
          const h =
            await boundaryModules.harness.createAssistedCommitRunHarness(t)
          const repository = await h.register(source)
          h.dispatcher.setPushAfterAssistedCommit(repository, true)
          const gitStore = h.appStore['gitStoreCache'].get(repository)
          let installedHistory: ReadonlyArray<string> | null | undefined
          const metadataPath =
            route === 'native'
              ? await boundaryModules.fixtures.rawGit(source, [
                  'rev-parse',
                  '--path-format=absolute',
                  '--git-path',
                  metadata === 'grafts' ? 'info/grafts' : metadata,
                ])
              : join(source.path, '.git', `custom-${metadata}`)
          const foreignMetadata = join(foreign.path, '.git', metadata)
          const environmentName =
            metadata === 'shallow' ? 'GIT_SHALLOW_FILE' : 'GIT_GRAFT_FILE'
          const previous = process.env[environmentName]
          if (route === 'environment') {
            if (metadata === 'shallow') {
              await FileSystem.writeFile(metadataPath, '')
            }
            process.env[environmentName] = metadataPath
          }
          let lease:
            | Awaited<
                ReturnType<
                  typeof boundaryModules.operations.acquireAssistedCommitGitLease
                >
              >
            | undefined
          let timer: NodeJS.Timeout | undefined
          let releasedForTimeout = false
          let changed = false
          boundaryState.afterPush = async () => {
            boundaryState.afterPush = undefined
            const sha = await boundaryModules.fixtures.tip(source)
            await FileSystem.writeFile(foreignMetadata, `${sha}\n`)
            lease =
              await boundaryModules.operations.acquireAssistedCommitGitLease(
                foreign.path
              )
            timer = setTimeout(() => {
              releasedForTimeout = true
              lease?.release()
            }, 60000)
            if (route === 'environment' && metadata === 'shallow') {
              await FileSystem.unlink(metadataPath)
            }
            if (replacement === 'regular') {
              const staged = `${metadataPath}-replacement`
              await FileSystem.writeFile(
                staged,
                metadata === 'shallow' ? '' : `${sha}\n`
              )
              await FileSystem.rename(staged, metadataPath)
            } else if (replacement === 'hardlink') {
              await FileSystem.link(foreignMetadata, metadataPath)
            } else {
              await FileSystem.symlink(foreignMetadata, metadataPath, 'file')
            }
            changed = true
          }
          boundaryState.afterFollowUpFetch = async () => {
            boundaryState.afterFollowUpFetch = undefined
            installedHistory = await gitStore.loadCommitBatch('HEAD', 0)
          }
          boundaryState.capturePushes = true
          try {
            const outcome = await h.dispatcher.createCopilotAssistedCommits(
              repository,
              h.request(repository)
            )
            assert.ok(outcome.kind === 'pushed')
            assert.strictEqual(changed, true)
            assert.ok(
              installedHistory === undefined ||
                installedHistory?.includes(remote.originalTip),
              `Foreign ${metadata} metadata installed History ${JSON.stringify(
                installedHistory
              )}`
            )
            const installed = gitStore.commitLookup.get(
              outcome.result.head.sha ?? ''
            )
            assert.ok(
              installed === undefined ||
                installed.parentSHAs.includes(remote.originalTip),
              `Foreign ${metadata} metadata installed parents ${JSON.stringify(
                installed?.parentSHAs
              )}`
            )
            if (replacement === 'regular' && metadata === 'shallow') {
              assert.strictEqual(outcome.refreshError, undefined)
            } else {
              assert.ok(outcome.refreshError)
              const state = h.state(repository).changesState.assistedCommit
              assert.ok(state.kind === 'error')
              assert.strictEqual(state.pushed, true)
              assert.strictEqual(state.retry, null)
            }
            assert.strictEqual(releasedForTimeout, false)
            assert.strictEqual(await remote.tip(), outcome.result.head.sha)
            assert.strictEqual(
              await boundaryModules.fixtures.tip(source),
              outcome.result.head.sha
            )
            assert.strictEqual(
              await boundaryModules.fixtures
                .rawGit(source, [
                  'cat-file',
                  '-p',
                  outcome.result.head.sha ?? '',
                ])
                .then(value =>
                  value.includes(`parent ${remote.originalTip}\n`)
                ),
              true
            )
            assert.strictEqual(boundaryState.pushArguments.length, 1)
            assert.strictEqual(h.propose.mock.calls.length, 1)
            assert.strictEqual(
              await FileSystem.readFile(join(source.path, 'file'), 'utf8'),
              'after\n'
            )
          } finally {
            clearTimeout(timer)
            lease?.release()
            if (previous === undefined) {
              delete process.env[environmentName]
            } else {
              process.env[environmentName] = previous
            }
          }
        })
      }
    }
  }

  for (const failureCode of ['ENOTDIR', 'ELOOP'] as const) {
    for (const empty of [false, true]) {
      it(`keeps valid local ${
        empty ? 'Empty' : 'selected'
      } commits when an inactive configuration path has ${failureCode}`, async t => {
        reset()
        t.onTestFinished(reset)
        const source = await boundaryModules.fixtures.seed(t, {
          file: 'before\n',
        })
        const remote = await boundaryModules.remotes.addBareRemote(t, source)
        const parent = join(
          await boundaryModules.temporary.createTempDirectory(t),
          'inactive-layout'
        )
        const target = join(parent, 'ignored.conf')
        if (failureCode === 'ENOTDIR') {
          await FileSystem.writeFile(parent, 'Regular-file ancestor\n')
        } else {
          await FileSystem.mkdir(parent)
        }
        await boundaryModules.fixtures.rawGit(source, [
          'config',
          '--local',
          '--',
          'includeIf.onbranch:another-layer5-branch.path',
          target,
        ])
        if (!empty) {
          await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
        }
        nodeBackend(t)
        const h =
          await boundaryModules.harness.createAssistedCommitRunHarness(t)
        const repository = await h.register(source)
        await h.dispatcher.setCommitMessage(repository, {
          summary: 'Preserved manual draft',
          description: 'Preserved manual description',
          timestamp: 1,
        })
        h.dispatcher.setPushAfterAssistedCommit(repository, true)
        h.dispatcher.updateCommitOptions(repository, {
          allowEmptyCommit: empty,
        })
        const failure = Object.assign(
          new Error('Synthetic inactive configuration symlink loop'),
          { code: 'ELOOP', syscall: 'lstat' }
        )
        if (failureCode === 'ELOOP') {
          boundaryState.configurationReadFailure = {
            path: target,
            error: failure,
          }
        }
        boundaryState.capturePushes = true
        const outcome = await h.dispatcher.createCopilotAssistedCommits(
          repository,
          h.request(repository)
        )
        assert.ok(
          outcome.kind === 'push-error',
          outcome.kind === 'error'
            ? boundaryModules.errors
                .assistedCommitErrorCauses(outcome.error)
                .map(cause =>
                  cause instanceof Error ? cause.stack : String(cause)
                )
                .join('\n')
            : outcome.kind
        )
        assert.strictEqual(outcome.attempted, false)
        assert.ok(
          boundaryModules.errors
            .assistedCommitErrorCauses(outcome.error)
            .some(
              cause => cause instanceof AssistedCommitFileVersionMismatchError
            )
        )
        assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
        assert.strictEqual(await remote.tip(), remote.originalTip)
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
        assert.strictEqual(
          h.state(repository).changesState.commitMessage.description,
          'Preserved manual description'
        )
      })
    }
  }

  for (const cleanupFault of [false, true]) {
    it(`expires a non-directory configuration ancestor only after owned cleanup, fault ${cleanupFault}`, async t => {
      reset()
      t.onTestFinished(reset)
      nodeBackend(t)
      const source = await boundaryModules.fixtures.seed(t, {
        file: 'before\n',
      })
      const remote = await boundaryModules.remotes.addBareRemote(t, source, {
        publish: false,
      })
      const parent = join(
        await boundaryModules.temporary.createTempDirectory(t),
        'inactive-layout'
      )
      const target = join(parent, 'ignored.conf')
      await FileSystem.mkdir(parent)
      await FileSystem.writeFile(target, '')
      await boundaryModules.fixtures.rawGit(source, [
        'config',
        '--local',
        '--',
        'includeIf.onbranch:another-layer5-branch.path',
        target,
      ])
      await FileSystem.writeFile(join(source.path, 'file'), 'after\n')
      const h = await boundaryModules.harness.createAssistedCommitRunHarness(t)
      const repository = await h.register(source)
      h.dispatcher.setPushAfterAssistedCommit(repository, true)
      const lock = join(source.path, '.git', 'config.lock')
      boundaryState.duringConfigWrite = async () => {
        boundaryState.duringConfigWrite = undefined
        await FileSystem.rename(parent, `${parent}-original`)
        await FileSystem.writeFile(parent, 'Replacement regular ancestor\n')
      }
      if (cleanupFault) {
        boundaryState.denyUnlink =
          await boundaryModules.fixtures.createPathMatcher(lock)
      }
      boundaryState.capturePushes = true
      const outcome = await h.dispatcher.createCopilotAssistedCommits(
        repository,
        h.request(repository)
      )
      assert.ok(outcome.kind === 'pushed')
      assert.ok(outcome.refreshError)
      let state = h.state(repository).changesState.assistedCommit
      assert.ok(state.kind === 'error')
      assert.strictEqual(state.retry, cleanupFault ? 'refresh' : null)
      if (cleanupFault) {
        assert.strictEqual((await FileSystem.lstat(lock)).isFile(), true)
        boundaryState.denyUnlink = undefined
        await h.dispatcher.retryCopilotAssistedCommitRecovery(
          repository,
          state.runId
        )
        state = h.state(repository).changesState.assistedCommit
        assert.ok(state.kind === 'error')
        assert.strictEqual(state.retry, null)
      }
      await assert.rejects(FileSystem.lstat(lock), { code: 'ENOENT' })
      assert.strictEqual(await remote.tip(), outcome.result.head.sha)
      assert.strictEqual(await boundaryModules.fixtures.count(source), 2)
      assert.strictEqual(boundaryState.pushArguments.length, 1)
      h.dispatcher.dismissCopilotAssistedCommitError(repository, state.runId)
      assert.strictEqual(
        h.state(repository).changesState.assistedCommit.kind,
        'idle'
      )
    })
  }
})
