import assert from 'node:assert'
import { describe, it } from 'vitest'
import { vi } from 'vitest'
import { promises as FileSystem } from 'fs'
import { lstat, readFile, rm, unlink, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import {
  AssistedCommitError,
  finalizeAssistedCommitTransaction,
  rollbackAssistedCommitTransaction,
} from '../../../src/lib/git/assisted-commit'
import { backend } from '../../../src/backend/client'
import { AppFileStatusKind } from '../../../src/models/status'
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
} from '../../helpers/assisted-commit'
import {
  acquireOwnedFileLock,
  releaseOwnedFileLock,
} from '../../../src/lib/git/owned-file-lock'
import {
  setupAssistedCommitIntegrationHooks,
  trackHostLockPaths,
} from '../../helpers/assisted-commit-test-setup'

let originalWorkspaceRemove:
  | ReturnType<typeof backend>['repositoryAssistedCommitWorkspaceRemove']
  | undefined

describe('git/assisted-commit lock and cleanup recovery', () => {
  setupAssistedCommitIntegrationHooks()

  it('freezes global attributes before clean filters mutate their live source', async t => {
    const repository = await seed(t, {
      'a.txt': 'original\n',
      '.gitattributes': 'a.txt filter=attributes\n',
    })
    const attributes = join(await createTempDirectory(t), 'global-attributes')
    await writeFile(attributes, '*.txt -text\n')
    await rawGit(repository, ['config', 'core.attributesFile', attributes])
    await writeFile(join(repository.path, 'a.txt'), 'SELECTED\r\n')
    const input = await request(repository, ['a.txt'])
    await rawGit(repository, [
      'config',
      'filter.attributes.clean',
      `cat; printf '*.txt text eol=lf\\n' > ${JSON.stringify(attributes)}`,
    ])
    const result = await single(repository, input)
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(await tip(repository), result.commits[0])
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'a.txt'),
      Buffer.from('SELECTED\r\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'a.txt')),
      Buffer.from('SELECTED\r\n')
    )
    assert.deepStrictEqual(
      await readFile(attributes),
      Buffer.from('*.txt text eol=lf\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('resolves relative global attribute paths against the original worktree', async t => {
    const repository = await seed(t, { 'a.txt': 'original\n' })
    await writeFile(join(repository.path, 'global-attributes'), '*.txt -text\n')
    await rawGit(repository, [
      'config',
      'core.attributesFile',
      'global-attributes',
    ])
    await writeFile(join(repository.path, 'a.txt'), 'SELECTED\r\n')
    const result = await single(
      repository,
      await request(repository, ['a.txt'])
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'a.txt'),
      Buffer.from('SELECTED\r\n')
    )
    assert.strictEqual(
      await commitBytes(repository, result.commits[0], 'global-attributes'),
      null
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('captures the implicit global attribute source once into private metadata', async t => {
    const repository = await seed(t, { 'a.txt': 'original\n' })
    const attributesResult =
      await backend().repositoryAssistedCommitAttributeSource(
        repository.path,
        'GIT_ATTR_GLOBAL'
      )
    assert.strictEqual(attributesResult.exitCode, 0)
    const attributesPath = attributesResult.stdout.replace(/\r?\n$/, '')
    assert.ok(attributesPath.length > 0)
    const originalAttributes = await optionalBytes(attributesPath)
    t.onTestFinished(async () => {
      if (originalAttributes === null) {
        await FileSystem.rm(attributesPath, { force: true })
      } else {
        await FileSystem.writeFile(attributesPath, originalAttributes)
      }
    })
    await FileSystem.mkdir(dirname(attributesPath), { recursive: true })
    await FileSystem.writeFile(attributesPath, '*.txt -text\n')
    await FileSystem.writeFile(join(repository.path, 'a.txt'), 'SELECTED\r\n')
    const input = await request(repository, ['a.txt'])
    const originalInitialize =
      backend().repositoryAssistedCommitInitializePrivate.bind(backend())
    vi.spyOn(
      backend(),
      'repositoryAssistedCommitInitializePrivate'
    ).mockImplementation(async (repositoryPath, initialization) => {
      const initialized = await originalInitialize(
        repositoryPath,
        initialization
      )
      // The host captured the attribute source during initialization; mutate
      // the live file so only the private copy can produce this result.
      await FileSystem.writeFile(attributesPath, '*.txt text eol=lf\n')
      return initialized
    })
    const result = await single(repository, input)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'a.txt'),
      Buffer.from('SELECTED\r\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('captures complete interior edits independently of diff.context=0', async t => {
    const repository = await seed(t, { file: 'one\ntwo\nthree\n' })
    await rawGit(repository, ['config', 'diff.context', '0'])
    await writeFile(join(repository.path, 'file'), 'one\nSELECTED\nthree\n')
    const result = await single(repository, await request(repository))
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(await tip(repository), result.commits[0])
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('one\nSELECTED\nthree\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('one\nSELECTED\nthree\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('captures present fully selected binary bytes after an index-only deletion', async t => {
    const repository = await seed(t, {
      'asset.bin': Buffer.from([0, 1, 2]),
    })
    await rawGit(repository, ['rm', '--cached', '--', 'asset.bin'])
    const selectedBytes = Buffer.from([0, 3, 4])
    await writeFile(join(repository.path, 'asset.bin'), selectedBytes)
    const input = await request(repository, ['asset.bin'])
    const selected = input.files.find(
      file => file.status.kind === AppFileStatusKind.Untracked
    )
    assert.ok(selected)
    const result = await single(repository, { ...input, files: [selected] })
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(await tip(repository), result.commits[0])
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'asset.bin'),
      selectedBytes
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'asset.bin')),
      selectedBytes
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('excludes pre-existing staged executable mode when core.filemode=false', async t => {
    const repository = await seed(t, { file: 'original\n' })
    await rawGit(repository, ['config', 'core.filemode', 'false'])
    await rawGit(repository, ['update-index', '--chmod=+x', '--', 'file'])
    await writeFile(join(repository.path, 'file'), 'SELECTED\n')
    const result = await single(repository, await request(repository, ['file']))
    assert.strictEqual(await count(repository), 2)
    assert.match(
      await rawGit(repository, ['ls-tree', 'HEAD', '--', 'file']),
      /^100644 /
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('SELECTED\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('retries failed owned index-lock close without abandoning its handle or path', async t => {
    const repository = await seed(t, { file: 'original\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'file'), 'SELECTED\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    const realLock = `${await indexPath(repository)}.lock`
    const matchesLock = await createPathMatcher(realLock)
    const lockPaths = trackHostLockPaths()
    const originalRelease = backend().repositoryAssistedCommitLockRelease.bind(
      backend()
    )
    let releases = 0
    vi.spyOn(
      backend(),
      'repositoryAssistedCommitLockRelease'
    ).mockImplementation(async (repositoryPath, lockId, closeOnly) => {
      const lockPath = lockPaths.get(lockId)
      if (lockPath !== undefined && (await matchesLock(lockPath))) {
        releases++
        if (releases === 1) {
          throw new Error('Injected one-shot owned index-lock close EIO')
        }
      }
      return originalRelease(repositoryPath, lockId, closeOnly)
    })
    const controller = new AbortController()
    let failure: AssistedCommitError | undefined
    await assert.rejects(
      single(repository, input, {
        signal: controller.signal,
        onProgress: progress => {
          if (progress.kind === 'committed') {
            controller.abort()
          }
        },
      }),
      error => {
        assert.ok(error instanceof AssistedCommitError)
        failure = error
        return error.code === 'recovery-failed'
      }
    )
    const token = failure?.recovery?.retryToken
    assert.ok(token)
    const recovered = await rollbackAssistedCommitTransaction(token)
    assert.deepStrictEqual(recovered.errors, [])
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(await count(repository), 1)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.strictEqual(await optionalBytes(realLock), null)
    assert.ok(releases >= 2)
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('SELECTED\n')
    )
  })
  for (const fault of ['index-close', 'HEAD-close', 'index-unlink']) {
    it(`retains cleanup capability across repeated ${fault} failures`, async t => {
      const repository = await seed(t, { file: 'original\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'file'), 'SELECTED\n')
      const input = await request(repository, ['file'])
      const realIndex = await indexPath(repository)
      const originalIndex = await readFile(realIndex)
      const directory = await rawGit(repository, [
        'rev-parse',
        '--absolute-git-dir',
      ])
      const target =
        fault === 'HEAD-close'
          ? join(directory, 'HEAD.lock')
          : `${realIndex}.lock`
      const matchesLock = await createPathMatcher(target)
      let failCleanup = true
      let injected = 0
      const lockPaths = trackHostLockPaths()
      // Close and unlink are now one host release operation; every variant
      // fails the release of the matching lock file.
      const originalRelease =
        backend().repositoryAssistedCommitLockRelease.bind(backend())
      vi.spyOn(
        backend(),
        'repositoryAssistedCommitLockRelease'
      ).mockImplementation(async (repositoryPath, lockId, closeOnly) => {
        const lockPath = lockPaths.get(lockId)
        if (
          lockPath !== undefined &&
          (await matchesLock(lockPath)) &&
          failCleanup
        ) {
          injected++
          throw new Error(`Injected persistent owned-lock ${fault} EIO`)
        }
        return originalRelease(repositoryPath, lockId, closeOnly)
      })
      const controller = new AbortController()
      let failure: AssistedCommitError | undefined
      await assert.rejects(
        single(repository, input, {
          signal: controller.signal,
          onProgress: progress => {
            if (fault !== 'HEAD-close' && progress.kind === 'committed') {
              controller.abort()
            }
          },
        }),
        error => {
          assert.ok(error instanceof AssistedCommitError)
          failure = error
          return error.code === 'recovery-failed'
        }
      )
      assert.ok(injected > 0, 'Owned-lock cleanup fault must be exercised')
      const token = failure?.recovery?.retryToken
      assert.ok(token)
      assert.throws(
        () => finalizeAssistedCommitTransaction(token),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'cleanup-failed'
      )
      const beforeRetry = injected
      await assert.rejects(
        rollbackAssistedCommitTransaction(token),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'recovery-failed'
      )
      assert.ok(
        injected > beforeRetry,
        'Retry must exercise the same cleanup fault'
      )
      failCleanup = false
      const recovery = await rollbackAssistedCommitTransaction(token)
      assert.deepStrictEqual(recovery.errors, [])
      assert.strictEqual(await tip(repository), original)
      assert.strictEqual(await count(repository), 1)
      assert.deepStrictEqual(await readFile(realIndex), originalIndex)
      assert.strictEqual(await optionalBytes(target), null)
      assert.deepStrictEqual(
        await readFile(join(repository.path, 'file')),
        Buffer.from('SELECTED\n')
      )
    })
  }
  for (const target of ['index', 'HEAD']) {
    it(`retains ${target} ownership when initialization stat and cleanup both fail`, async t => {
      const repository = await seed(t, { file: 'original\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'file'), 'SELECTED\n')
      const input = await request(repository, ['file'])
      const realIndex = await indexPath(repository)
      const originalIndex = await readFile(realIndex)
      const directory = await rawGit(repository, [
        'rev-parse',
        '--absolute-git-dir',
      ])
      const path =
        target === 'index' ? `${realIndex}.lock` : join(directory, 'HEAD.lock')
      const matchesLock = await createPathMatcher(path)
      const originalUnlink = unlink
      let failCleanup = true
      let failedUnlinks = 0
      let acquiredLockId: number | undefined
      t.onTestFinished(async () => {
        if ((await optionalBytes(path)) !== null) {
          await originalUnlink(path)
        }
      })
      // Acquire returns the pinned identity atomically; a failure reported
      // after the host created the lock leaves it host-owned until an explicit
      // release — never unlinked under a replacement.
      const originalAcquire =
        backend().repositoryAssistedCommitLockAcquire.bind(backend())
      vi.spyOn(
        backend(),
        'repositoryAssistedCommitLockAcquire'
      ).mockImplementation(
        async (repositoryPath, lockPath, mode, createParent) => {
          const acquired = await originalAcquire(
            repositoryPath,
            lockPath,
            mode,
            createParent
          )
          if (await matchesLock(lockPath)) {
            acquiredLockId = acquired.lockId
            throw new Error('Injected initialization stat EIO')
          }
          return acquired
        }
      )
      const originalRelease =
        backend().repositoryAssistedCommitLockRelease.bind(backend())
      vi.spyOn(
        backend(),
        'repositoryAssistedCommitLockRelease'
      ).mockImplementation(async (repositoryPath, lockId, closeOnly) => {
        if (lockId === acquiredLockId && failCleanup) {
          failedUnlinks++
          throw new Error('Injected initialization cleanup unlink EIO')
        }
        return originalRelease(repositoryPath, lockId, closeOnly)
      })
      let failure: AssistedCommitError | undefined
      await assert.rejects(single(repository, input), error => {
        assert.ok(error instanceof AssistedCommitError)
        failure = error
        return (
          error.code === 'recovery-failed' || error.code === 'commit-failed'
        )
      })
      assert.notStrictEqual(
        acquiredLockId,
        undefined,
        'Initialization stat fault must fire'
      )
      // Ownership is still held host-side while cleanup cannot release it.
      assert.notStrictEqual(await optionalBytes(path), null)
      await assert.rejects(
        backend().repositoryAssistedCommitLockRelease(
          repository.path,
          acquiredLockId!
        ),
        /cleanup unlink EIO/
      )
      assert.ok(failedUnlinks > 0, 'Initialization cleanup fault must fire')
      failCleanup = false
      await backend().repositoryAssistedCommitLockRelease(
        repository.path,
        acquiredLockId!
      )
      const token = failure?.recovery?.retryToken
      if (token !== undefined) {
        const recovery = await rollbackAssistedCommitTransaction(token)
        assert.deepStrictEqual(recovery.errors, [])
      }
      assert.strictEqual(await optionalBytes(path), null)
      assert.strictEqual(await tip(repository), original)
      assert.strictEqual(await count(repository), 1)
      assert.deepStrictEqual(await readFile(realIndex), originalIndex)
      assert.deepStrictEqual(
        await readFile(join(repository.path, 'file')),
        Buffer.from('SELECTED\n')
      )
    })
  }
  it('preserves executor recovery capability when resource-scope disposal also fails', async t => {
    const repository = await seed(t, { file: 'original\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'file'), 'SELECTED\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    const directories = new Set<string>()
    let failCleanup = true
    t.onTestFinished(async () => {
      for (const directory of directories) {
        await rm(directory, { recursive: true, force: true })
      }
    })
    // Snapshot disposal is a host operation now; inject the persistent
    // cleanup fault at that backend boundary.
    originalWorkspaceRemove ??=
      backend().repositoryAssistedCommitWorkspaceRemove.bind(backend())
    vi.spyOn(
      backend(),
      'repositoryAssistedCommitWorkspaceRemove'
    ).mockImplementation(async (repositoryPath, path, dev, ino) => {
      if (basename(path).startsWith('desktop-assisted-commit-')) {
        directories.add(path)
        if (failCleanup) {
          throw new Error('Injected persistent snapshot disposal EIO')
        }
      }
      return originalWorkspaceRemove!(repositoryPath, path, dev, ino)
    })
    const controller = new AbortController()
    let failure: AssistedCommitError | undefined
    await assert.rejects(
      single(repository, input, {
        signal: controller.signal,
        onProgress: progress => {
          if (progress.kind === 'committed') {
            controller.abort()
          }
        },
      }),
      error => {
        assert.ok(error instanceof AssistedCommitError)
        failure = error
        return error.code === 'recovery-failed'
      }
    )
    const token = failure?.recovery?.retryToken
    assert.ok(token)
    assert.strictEqual(failure?.recovery?.createdCommits.length, 1)
    assert.ok((failure?.recovery?.errors.length ?? 0) >= 2)
    failCleanup = false
    const recovery = await rollbackAssistedCommitTransaction(token)
    assert.deepStrictEqual(recovery.errors, [])
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(await count(repository), 1)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    for (const directory of directories) {
      await assert.rejects(lstat(directory), { code: 'ENOENT' })
    }
  })
  it('refuses to release an index lock replaced under the host descriptor', async t => {
    const repository = await seed(t, { file: 'original\n' })
    const realIndex = await indexPath(repository)
    const target = `${realIndex}.lock`
    const lock = await acquireOwnedFileLock(target, repository.path)
    t.onTestFinished(async () => {
      try {
        await lock.handle.close()
      } catch {}
      await rm(target, { force: true })
    })
    // Replace the lock path with a different inode while the host pins it.
    await unlink(target)
    await writeFile(target, 'external replacement')
    await assert.rejects(
      releaseOwnedFileLock(lock),
      error =>
        error instanceof AggregateError &&
        error.errors.some(entry => /replaced/i.test(String(entry?.message)))
    )
    // The foreign inode must survive — the host never unlinks a path whose
    // identity no longer matches the pinned descriptor.
    assert.deepStrictEqual(
      await readFile(target),
      Buffer.from('external replacement')
    )
    assert.strictEqual(lock.consumed, false)
  })
})
