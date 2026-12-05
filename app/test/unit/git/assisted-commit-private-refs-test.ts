import assert from 'node:assert'
import { describe, it } from 'vitest'
import { vi } from 'vitest'
import { exec, IGitResult } from '../../helpers/host-git-exec'
import {
  lstat,
  readFile,
  realpath,
  symlink,
  unlink,
  writeFile,
} from 'fs/promises'
import { dirname, join } from 'path'
import {
  AssistedCommitError,
  finalizeAssistedCommitTransaction,
  rollbackAssistedCommitTransaction,
  withAssistedCommitSnapshot,
} from '../../../src/lib/git/assisted-commit'
import { backend } from '../../../src/backend/client'
import { Repository } from '../../../src/models/repository'
import { setupEmptyRepository } from '../../helpers/repositories'
import { createTempDirectory } from '../../helpers/temp'
import {
  commitBytes,
  count,
  createPathMatcher,
  indexPath,
  optionalBytes,
  rawGit,
  request,
  seed,
  single,
  tip,
  writeHook,
} from '../../helpers/assisted-commit'
import {
  updateRefWithVerification,
  withRefLock,
} from '../../../src/lib/git/update-ref'
import {
  setupAssistedCommitIntegrationHooks,
  trackHostLockPaths,
} from '../../helpers/assisted-commit-test-setup'

describe('git/assisted-commit private refs and guarded actions', () => {
  setupAssistedCommitIntegrationHooks()

  it('preserves symbolic remote refs in the private hook context', async t => {
    const repository = await seed(t, { file: 'old\n' })
    await rawGit(repository, [
      'update-ref',
      'refs/remotes/origin/master',
      await tip(repository),
    ])
    await rawGit(repository, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/master',
    ])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'pre-commit',
      'test "$(git symbolic-ref refs/remotes/origin/HEAD)" = refs/remotes/origin/master'
    )
    const result = await single(repository, input)
    assert.strictEqual(await count(repository), 2)
    finalizeAssistedCommitTransaction(result)
  })

  it('preserves shallow boundaries for private commit hooks', async t => {
    const source = await seed(t, { file: 'one\n' })
    await writeFile(join(source.path, 'file'), 'two\n')
    await rawGit(source, ['add', '--', 'file'])
    await rawGit(source, ['commit', '-m', 'Second original commit'])
    const root = await createTempDirectory(t)
    await rawGit(source, [
      'clone',
      '--depth=1',
      '--no-local',
      '--',
      source.path,
      root,
    ])
    const repository = new Repository(root, -2, null, false)
    assert.strictEqual(
      await rawGit(repository, ['rev-parse', '--is-shallow-repository']),
      'true'
    )
    await writeFile(join(root, 'file'), 'selected\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'pre-commit',
      'test "$(git rev-parse --is-shallow-repository)" = true'
    )
    const result = await single(repository, input)
    assert.strictEqual(await count(repository), 2)
    finalizeAssistedCommitTransaction(result)
  })

  it('rejects replacement history that could introduce an unselected raw HEAD delta', async t => {
    const repository = await seed(t, {
      file: 'old\n',
      other: 'original other\n',
    })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'other'), 'replacement other\n')
    const replacementIndex = join(await createTempDirectory(t), 'index')
    const env = { GIT_INDEX_FILE: replacementIndex }
    await rawGit(repository, ['read-tree', original], { env })
    await rawGit(repository, ['add', '--', 'other'], { env })
    const tree = await rawGit(repository, ['write-tree'], { env })
    const replacement = await rawGit(repository, [
      'commit-tree',
      tree,
      '-m',
      'Replacement root',
    ])
    await rawGit(repository, ['replace', original, replacement])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async () => {}),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'unsafe-selection'
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
  })

  for (const interference of ['advance', 'switch']) {
    it(`refuses index-only rollback retry after external HEAD ${interference}`, async t => {
      const repository = await seed(t, { file: 'old\n', other: 'base\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'other'), 'original staging\n')
      await rawGit(repository, ['add', '--', 'other'])
      await writeFile(join(repository.path, 'file'), 'selected\n')
      const input = await request(repository, ['file'])
      const result = await single(repository, input)
      const installed = await readFile(await indexPath(repository))
      const lock = `${await indexPath(repository)}.lock`
      await writeFile(lock, 'external lock')
      await assert.rejects(
        rollbackAssistedCommitTransaction(result),
        error =>
          error instanceof AssistedCommitError &&
          error.recovery?.history === 'restored' &&
          error.recovery.index === 'interfered'
      )
      await unlink(lock)
      let expected = original
      if (interference === 'advance') {
        const tree = await rawGit(repository, [
          'rev-parse',
          `${original}^{tree}`,
        ])
        expected = await rawGit(repository, [
          'commit-tree',
          tree,
          '-p',
          original,
          '-m',
          'External commit',
        ])
        await rawGit(repository, ['update-ref', 'HEAD', expected, original])
      } else {
        await rawGit(repository, [
          'update-ref',
          'refs/heads/external',
          original,
        ])
        await rawGit(repository, [
          'symbolic-ref',
          'HEAD',
          'refs/heads/external',
        ])
      }
      await assert.rejects(
        rollbackAssistedCommitTransaction(result),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'recovery-failed' &&
          error.recovery?.history === 'interfered' &&
          error.recovery.index === 'interfered'
      )
      assert.strictEqual(await tip(repository), expected)
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        installed
      )
      finalizeAssistedCommitTransaction(result)
    })
  }

  it('recognizes rollback ref restoration when Git fails afterwards and safely permits retry', {
    skip: process.platform === 'win32',
  }, async t => {
    const repository = await seed(t, { file: 'old\n', other: 'base\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'other'), 'original staging\n')
    await rawGit(repository, ['add', '--', 'other'])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    const result = await single(repository, input)
    await writeHook(
      repository,
      'reference-transaction',
      [
        'if test "$1" != committed || test -f rollback-failed-once; then exit 0; fi',
        'printf failed > rollback-failed-once',
        'kill -TERM "$PPID"',
      ].join('\n')
    )
    await assert.rejects(
      rollbackAssistedCommitTransaction(result),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'recovery-failed' &&
        error.recovery?.history === 'restored'
    )
    assert.strictEqual(await tip(repository), original)
    await rollbackAssistedCommitTransaction(result)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.strictEqual(await count(repository), 1)
  })

  it('preserves tracked symlink placeholder mode and literal target bytes with core.symlinks=false', async t => {
    const repository = await seed(t, { first: 'one\n', second: 'two\n' })
    await rawGit(repository, ['config', 'core.symlinks', 'false'])
    const target = await rawGit(repository, ['hash-object', '-w', '--stdin'], {
      stdin: 'first',
    })
    await writeFile(join(repository.path, 'link'), 'first')
    await rawGit(repository, [
      'update-index',
      '--add',
      '--cacheinfo',
      '120000',
      target,
      'link',
    ])
    await rawGit(repository, ['commit', '-m', 'Add recorded symlink'])
    await writeFile(join(repository.path, 'link'), 'second')
    const result = await single(repository, await request(repository, ['link']))
    assert.match(
      await rawGit(repository, ['ls-tree', result.commits[0], '--', 'link']),
      /^120000 blob /
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'link'),
      Buffer.from('second')
    )
    assert.ok((await lstat(join(repository.path, 'link'))).isFile())
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'link')),
      Buffer.from('second')
    )
  })

  it('does not start commit hooks when cancellation arrives during private preparation', async t => {
    const repository = await seed(t, { file: 'old\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'pre-commit',
      'printf "unexpected hook edit\\n" > file\nprintf started > cancelled-hook-started'
    )
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    await assert.rejects(
      single(repository, input, {
        signal: controller.signal,
        onProgress: progress => {
          if (progress.kind === 'committing') {
            timer = setTimeout(() => controller.abort(), 1)
          }
        },
      }),
      error =>
        error instanceof AssistedCommitError && error.code === 'cancelled'
    )
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    assert.strictEqual(
      await optionalBytes(join(repository.path, 'cancelled-hook-started')),
      null
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('selected\n')
    )
    assert.strictEqual(await tip(repository), original)
  })

  for (const state of ['attached', 'unborn', 'detached']) {
    it(`holds HEAD identity without ref/reflog writes during guarded index work (${state})`, async t => {
      const repository =
        state === 'unborn'
          ? await setupEmptyRepository(t)
          : await seed(t, { file: 'old\n' })
      const original = state === 'unborn' ? null : await tip(repository)
      if (state === 'detached' && original !== null) {
        await rawGit(repository, ['checkout', '--detach', original])
      }
      const directory = await rawGit(repository, [
        'rev-parse',
        '--absolute-git-dir',
      ])
      const head = await readFile(join(directory, 'HEAD'))
      const reflog = await optionalBytes(join(directory, 'logs', 'HEAD'))
      await withRefLock(
        repository,
        state === 'detached' ? 'HEAD' : 'refs/heads/master',
        original ?? '0'.repeat(40),
        async () => {
          const attempt = await exec(
            ['symbolic-ref', 'HEAD', 'refs/heads/external'],
            repository.path
          )
          assert.notStrictEqual(attempt.exitCode, 0)
          assert.match(attempt.stderr, /HEAD\.lock/)
          assert.deepStrictEqual(await readFile(join(directory, 'HEAD')), head)
        }
      )
      assert.deepStrictEqual(await readFile(join(directory, 'HEAD')), head)
      assert.deepStrictEqual(
        await optionalBytes(join(directory, 'logs', 'HEAD')),
        reflog
      )
      assert.strictEqual(await count(repository), state === 'unborn' ? 0 : 1)
    })
  }

  it('restores the index without creating a child-owned abort transaction', {
    skip: process.platform === 'win32',
  }, async t => {
    const repository = await seed(t, { file: 'old\n', other: 'base\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'other'), 'original staging\n')
    await rawGit(repository, ['add', '--', 'other'])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    const result = await single(repository, input)
    await writeHook(
      repository,
      'reference-transaction',
      [
        'if test "$1" != aborted || test -f index-guard-failed-once; then exit 0; fi',
        'printf failed > index-guard-failed-once',
        'kill -TERM "$PPID"',
      ].join('\n')
    )
    const recovery = await rollbackAssistedCommitTransaction(result)
    assert.strictEqual(recovery.history, 'restored')
    assert.strictEqual(recovery.index, 'restored')
    assert.strictEqual(
      await optionalBytes(join(repository.path, 'index-guard-failed-once')),
      null
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
  })

  for (const spelling of ['git-output', 'directory-alias']) {
    it(`holds the final owned HEAD across index synchronization (${spelling})`, async t => {
      const repository = await seed(t, { file: 'old\n', other: 'base\n' })
      await writeFile(join(repository.path, 'other'), 'pre-run staging\n')
      await rawGit(repository, ['add', '--', 'other'])
      await writeFile(join(repository.path, 'file'), 'selected\n')
      const input = await request(repository, ['file'])
      const actualIndex = await indexPath(repository)
      const alias = join(await createTempDirectory(t), 'metadata-alias')
      await symlink(
        await realpath(dirname(actualIndex)),
        alias,
        process.platform === 'win32' ? 'junction' : 'dir'
      )
      const realIndex =
        spelling === 'directory-alias' ? join(alias, 'index') : actualIndex
      const matchesIndex = await createPathMatcher(realIndex)
      const originalInstall =
        backend().repositoryAssistedCommitInstallFile.bind(backend())
      let attemptCode: number | undefined
      vi.spyOn(
        backend(),
        'repositoryAssistedCommitInstallFile'
      ).mockImplementation(
        async (repositoryPath, lockId, targetPath, expectedPreState) => {
          if (await matchesIndex(targetPath)) {
            let terminated = false
            let childExited = false
            let childFailed = false
            let result: IGitResult | undefined
            let executionError: unknown
            try {
              result = await exec(['update-ref', '--stdin'], repository.path, {
                processCallback: child => {
                  child.once('exit', (code, signal) => {
                    childExited = true
                    childFailed =
                      signal === 'SIGTERM' || (code !== null && code !== 0)
                  })
                  child.stdin?.write('start\n')
                  const timeout = setTimeout(() => {
                    if (
                      child.pid !== undefined &&
                      child.exitCode === null &&
                      child.signalCode === null
                    ) {
                      terminated = globalThis.process.kill(child.pid, 'SIGTERM')
                    }
                  }, 10)
                  child.once('close', () => clearTimeout(timeout))
                },
              })
            } catch (error) {
              executionError = error
            }
            assert.ok(
              terminated,
              'The helper Git process must actually be terminated'
            )
            assert.ok(
              childExited && childFailed,
              'The helper must exit unsuccessfully before checking the parent-owned guard'
            )
            // Dugite rejects POSIX signals but resolves Windows numeric exits.
            if (result === undefined) {
              assert.ok(executionError instanceof Error)
            } else {
              assert.notStrictEqual(result.exitCode, 0)
            }
            const current = await tip(repository)
            await rawGit(repository, [
              'update-ref',
              'refs/heads/external',
              current,
            ])
            const attempt = await exec(
              ['symbolic-ref', 'HEAD', 'refs/heads/external'],
              repository.path
            )
            attemptCode = attempt.exitCode
          }
          return originalInstall(
            repositoryPath,
            lockId,
            targetPath,
            expectedPreState
          )
        }
      )
      const result = await single(repository, input)
      assert.notStrictEqual(attemptCode, undefined)
      assert.notStrictEqual(attemptCode, 0)
      assert.strictEqual(
        await rawGit(repository, ['symbolic-ref', 'HEAD']),
        'refs/heads/master'
      )
      assert.strictEqual(await tip(repository), result.commits[0])
      finalizeAssistedCommitTransaction(result)
    })
  }

  it('joins a guarded action when its Git process fails during asynchronous work', {
    skip: process.platform === 'win32',
  }, async t => {
    const repository = await seed(t, { file: 'old\n' })
    const original = await tip(repository)
    await writeHook(
      repository,
      'reference-transaction',
      'if test "$1" = prepared; then printf "%s" "$PPID" > guarding-process; fi'
    )
    let resume: () => void = () => {}
    let started: () => void = () => {}
    const paused = new Promise<void>(resolve => {
      resume = resolve
    })
    const actionStarted = new Promise<void>(resolve => {
      started = resolve
    })
    let actionSettled = false
    let returned = false
    const operation = updateRefWithVerification(
      repository,
      'refs/heads/master',
      original,
      original,
      'test joined verification',
      async () => {
        started()
        await paused
        actionSettled = true
      }
    ).then(
      () => {
        returned = true
        return null
      },
      error => {
        returned = true
        return error
      }
    )
    await actionStarted
    const pid = Number(
      await readFile(join(repository.path, 'guarding-process'), 'utf8')
    )
    process.kill(pid, 'SIGTERM')
    await new Promise(resolve => setTimeout(resolve, 100))
    const abandoned = returned
    resume()
    const error = await operation
    assert.ok(error instanceof Error)
    assert.ok(actionSettled)
    assert.strictEqual(abandoned, false)
  })

  it('retains parent-owned HEAD protection throughout delayed recovery I/O', {
    skip: process.platform === 'win32',
  }, async t => {
    const repository = await seed(t, { file: 'old\n', other: 'base\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'other'), 'pre-run staging\n')
    await rawGit(repository, ['add', '--', 'other'])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    const result = await single(repository, input)
    const realLock = `${await indexPath(repository)}.lock`
    const matchesLock = await createPathMatcher(realLock)
    await writeHook(
      repository,
      'reference-transaction',
      'if test "$1" = prepared; then printf "%s" "$PPID" > guarding-process; fi'
    )
    const lockPaths = trackHostLockPaths()
    const originalWrite = backend().repositoryAssistedCommitLockWrite.bind(
      backend()
    )
    let checked = false
    let ioSettled = false
    vi.spyOn(backend(), 'repositoryAssistedCommitLockWrite').mockImplementation(
      async (repositoryPath, lockId, write) => {
        const result = await originalWrite(repositoryPath, lockId, write)
        const lockPath = lockPaths.get(lockId)
        if (
          write.sync === true &&
          lockPath !== undefined &&
          (await matchesLock(lockPath))
        ) {
          if (!checked) {
            checked = true
            await rawGit(repository, ['rev-parse', 'HEAD'])
            const attempt = await exec(
              ['symbolic-ref', 'HEAD', 'refs/heads/external'],
              repository.path
            )
            assert.notStrictEqual(attempt.exitCode, 0)
            assert.match(attempt.stderr, /HEAD\.lock/)
            await new Promise(resolve => setTimeout(resolve, 100))
            ioSettled = true
          }
        }
        return result
      }
    )
    const recovery = await rollbackAssistedCommitTransaction(result)
    assert.ok(checked)
    assert.ok(ioSettled)
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.strictEqual(await optionalBytes(realLock), null)
    assert.strictEqual(recovery.index, 'restored')
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
  })

  it('rejects a hook replacement that conceals an unselected raw commit tree', async t => {
    const repository = await seed(t, { file: 'old\n', other: 'base\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'file'), 'selected\n')
    await writeFile(join(repository.path, 'other'), 'UNSELECTED CONTENT\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    await writeHook(
      repository,
      'post-commit',
      [
        'good=$(git rev-parse HEAD)',
        'parent=$(git rev-parse "$good^")',
        'git add -- other',
        'tree=$(git write-tree)',
        'bad=$(printf "Incorrect raw tree\\n" | git commit-tree "$tree" -p "$parent")',
        'git update-ref HEAD "$bad" "$good"',
        'git replace "$bad" "$good"',
        'git read-tree "$good"',
      ].join('\n')
    )
    await assert.rejects(
      single(repository, input),
      error =>
        error instanceof AssistedCommitError && error.code === 'commit-failed'
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'other')),
      Buffer.from('UNSELECTED CONTENT\n')
    )
  })
})
