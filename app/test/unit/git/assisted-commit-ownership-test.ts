import assert from 'node:assert'
import { createHash } from 'crypto'
import { describe, it } from 'vitest'
import { exec } from '../../helpers/host-git-exec'
import { chmod, lstat, readFile, symlink, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import {
  AssistedCommitError,
  captureAssistedCommitSnapshot,
  executeAssistedCommitPlan,
  finalizeAssistedCommitTransaction,
  rollbackAssistedCommitTransaction,
  validateAssistedCommitPlan,
  withAssistedCommitSnapshot,
} from '../../../src/lib/git/assisted-commit'
import { getWorkingDirectoryDiff } from '../../../src/lib/git/diff'
import {
  DiffSelection,
  DiffSelectionType,
  DiffType,
} from '../../../src/models/diff'
import { Repository } from '../../../src/models/repository'
import {
  AppFileStatusKind,
  WorkingDirectoryFileChange,
} from '../../../src/models/status'
import { setupEmptyRepository } from '../../helpers/repositories'
import { createTempDirectory } from '../../helpers/temp'
import {
  commitBytes,
  count,
  indexPath,
  optionalBytes,
  rawGit,
  request,
  seed,
  single,
  splitPlan,
  tip,
  writeHook,
} from '../../helpers/assisted-commit'
import { updateRefWithVerification } from '../../../src/lib/git/update-ref'
import { setupAssistedCommitIntegrationHooks } from '../../helpers/assisted-commit-test-setup'

describe('git/assisted-commit ownership and concurrency', () => {
  setupAssistedCommitIntegrationHooks()

  it('detects a same-SHA branch switch and never overwrites the external HEAD', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    let first = ''
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          onProgress: async progress => {
            if (progress.kind === 'committed' && progress.index === 0) {
              first = progress.sha
              await rawGit(repository, [
                'update-ref',
                'refs/heads/other',
                first,
              ])
              await rawGit(repository, [
                'symbolic-ref',
                'HEAD',
                'refs/heads/other',
              ])
            }
          },
        })
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'recovery-failed' &&
        error.recovery?.observedHead?.ref === 'refs/heads/other'
    )
    assert.strictEqual(
      await rawGit(repository, ['symbolic-ref', 'HEAD']),
      'refs/heads/other'
    )
    assert.strictEqual(await tip(repository), first)
    assert.strictEqual(
      await rawGit(repository, ['rev-parse', 'refs/heads/master']),
      first
    )
  })

  it('checks HEAD identity while Git ref locks are held, rejecting external symbolic updates', async t => {
    const repository = await seed(t, { file: 'old\n' })
    const original = await tip(repository)
    const tree = await rawGit(repository, ['rev-parse', 'HEAD^{tree}'])
    const next = await rawGit(repository, [
      'commit-tree',
      tree,
      '-p',
      original,
      '-m',
      'Next',
    ])
    await rawGit(repository, ['update-ref', 'refs/heads/other', original])
    await updateRefWithVerification(
      repository,
      'refs/heads/master',
      original,
      next,
      'test guarded ref',
      async () => {
        const attempted = await exec(
          ['symbolic-ref', 'HEAD', 'refs/heads/other'],
          repository.path
        )
        assert.notStrictEqual(attempted.exitCode, 0)
        assert.match(attempted.stderr, /HEAD\.lock/)
        assert.strictEqual(
          await rawGit(repository, ['symbolic-ref', 'HEAD']),
          'refs/heads/master'
        )
      }
    )
    assert.strictEqual(await tip(repository), next)
    assert.strictEqual(
      await rawGit(repository, ['rev-parse', 'refs/heads/other']),
      original
    )
  })

  it('preserves a concurrent external index replacement and reports incomplete index recovery', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n', other: 'base\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    await writeFile(join(repository.path, 'other'), 'external staging\n')
    const input = await request(repository, ['a', 'b'])
    const externalIndexPath = join(await createTempDirectory(t), 'index')
    const env = { GIT_INDEX_FILE: externalIndexPath }
    await rawGit(repository, ['read-tree', original], { env })
    await rawGit(repository, ['add', '--', 'other'], { env })
    const externalIndex = await readFile(externalIndexPath)
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          onProgress: async progress => {
            if (progress.kind === 'committed' && progress.index === 0) {
              await writeFile(await indexPath(repository), externalIndex)
            }
          },
        })
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'recovery-failed' &&
        error.recovery?.history === 'restored' &&
        error.recovery?.index === 'interfered'
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      externalIndex
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'other')),
      Buffer.from('external staging\n')
    )
  })

  it('protects the real index with an exclusive lock throughout execution', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n', other: 'base\n' })
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    await writeFile(
      join(repository.path, 'other'),
      'external staging attempt\n'
    )
    const input = await request(repository, ['a', 'b'])
    const result = await withAssistedCommitSnapshot(
      repository,
      input,
      async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          onProgress: async progress => {
            if (progress.kind === 'committed') {
              const attempt = await exec(
                ['add', '--', 'other'],
                repository.path
              )
              assert.strictEqual(attempt.exitCode, 128)
              assert.match(attempt.stderr, /index\.lock/)
            }
          },
        })
      }
    )
    assert.strictEqual(await count(repository), 3)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[1], 'other'),
      Buffer.from('base\n')
    )
    assert.strictEqual(
      await optionalBytes(`${await indexPath(repository)}.lock`),
      null
    )
  })

  it('uses Desktop index semantics on success, without staging unselected current content', async t => {
    const repository = await seed(t, { selected: 'old\n', other: 'base\n' })
    await writeFile(join(repository.path, 'other'), 'pre-run staging\n')
    await rawGit(repository, ['add', '--', 'other'])
    await writeFile(join(repository.path, 'other'), 'current unselected\n')
    await writeFile(join(repository.path, 'selected'), 'selected\n')
    const input = await request(repository, ['selected'])
    const result = await single(repository, input)
    assert.strictEqual(
      await rawGit(repository, ['diff', '--cached', '--name-only']),
      ''
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'other'),
      Buffer.from('base\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'other')),
      Buffer.from('current unselected\n')
    )
  })

  it('rolls back after the final local commit before a future push and restores the original index exactly', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n', other: 'base\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'other'), 'pre-run staging\n')
    await rawGit(repository, ['add', '--', 'other'])
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository, ['a', 'b'])
    const originalIndex = await readFile(await indexPath(repository))
    const result = await withAssistedCommitSnapshot(
      repository,
      input,
      async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked)
      }
    )
    assert.strictEqual(await count(repository), 3)
    const recovery = await rollbackAssistedCommitTransaction(result)
    assert.strictEqual(recovery.history, 'restored')
    assert.strictEqual(recovery.index, 'restored')
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(await count(repository), 1)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'a')),
      Buffer.from('A\n')
    )
    await assert.rejects(rollbackAssistedCommitTransaction(result), /finalized/)
  })

  it('removes an empty root commit after completion and restores absence of the index', async t => {
    const repository = await setupEmptyRepository(t)
    const input = await request(repository, [], { allowEmptyCommit: true })
    const originalIndex = await optionalBytes(await indexPath(repository))
    const result = await single(repository, input)
    assert.strictEqual(await count(repository), 1)
    const recovery = await rollbackAssistedCommitTransaction(result)
    assert.strictEqual(recovery.history, 'restored')
    assert.strictEqual(await count(repository), 0)
    assert.deepStrictEqual(
      await optionalBytes(await indexPath(repository)),
      originalIndex
    )
  })

  it('finalizes the rollback capability explicitly without changing local history', async t => {
    const repository = await seed(t, { file: 'old\n' })
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const result = await single(repository, await request(repository))
    finalizeAssistedCommitTransaction(result)
    finalizeAssistedCommitTransaction(result)
    await assert.rejects(rollbackAssistedCommitTransaction(result), /finalized/)
    assert.strictEqual(await tip(repository), result.commits[0])
  })

  it('uses linked-worktree metadata paths and leaves the original worktree index and branch untouched', async t => {
    const originalRepository = await seed(t, { a: 'a\n', b: 'b\n' })
    const originalTip = await tip(originalRepository)
    const path = await createTempDirectory(t)
    await rawGit(originalRepository, [
      'worktree',
      'add',
      '-b',
      'linked',
      '--',
      path,
      'HEAD',
    ])
    const repository = new Repository(path, -2, null, false)
    assert.ok((await lstat(join(path, '.git'))).isFile())
    const mainIndex = await readFile(await indexPath(originalRepository))
    await writeFile(join(path, 'a'), 'A\n')
    await writeFile(join(path, 'b'), 'B\n')
    const input = await request(repository)
    const originalIndex = await readFile(await indexPath(repository))
    const result = await withAssistedCommitSnapshot(
      repository,
      input,
      async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked)
      }
    )
    assert.strictEqual(await tip(originalRepository), originalTip)
    assert.deepStrictEqual(
      await readFile(await indexPath(originalRepository)),
      mainIndex
    )
    assert.strictEqual(await count(repository), 3)
    await rollbackAssistedCommitTransaction(result)
    assert.strictEqual(await tip(repository), originalTip)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.deepStrictEqual(
      await readFile(await indexPath(originalRepository)),
      mainIndex
    )
  })

  it('uses full SHA-256 object IDs for ownership, trees and unborn rollback', async t => {
    const repository = await setupEmptyRepository(t)
    await rawGit(repository, ['config', 'core.repositoryFormatVersion', '1'])
    await rawGit(repository, ['config', 'extensions.objectFormat', 'sha256'])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    const result = await single(repository, input)
    assert.match(result.commits[0], /^[0-9a-f]{64}$/)
    assert.match(result.tree, /^[0-9a-f]{64}$/)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('selected\n')
    )
    await rollbackAssistedCommitTransaction(result)
    assert.strictEqual(await count(repository), 0)
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('selected\n')
    )
  })

  it('honors All-based partial selection when the first hunk is excluded', async t => {
    const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1}\n`)
    const repository = await seed(t, { file: base.join('') })
    const changed = [...base]
    changed[1] = 'UNSELECTED FIRST\n'
    changed[30] = 'selected second\n'
    await writeFile(join(repository.path, 'file'), changed.join(''))
    const input = await request(repository)
    const file = input.files[0]
    const diff = await getWorkingDirectoryDiff(repository, file)
    assert.ok(diff.kind === DiffType.Text)
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.All
    ).withRangeSelection(
      diff.hunks[0].unifiedDiffStart,
      diff.hunks[0].lines.length,
      false
    )
    const result = await single(repository, {
      ...input,
      files: [file.withSelection(selection)],
    })
    const expected = [...base]
    expected[30] = 'selected second\n'
    assert.strictEqual(result.snapshot.analysis.changes.length, 1)
    assert.ok(
      !result.snapshot.analysis.changes[0].diff.includes('UNSELECTED FIRST')
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from(expected.join(''))
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from(changed.join(''))
    )
  })

  it('checks capture consistency when a clean filter changes selected content during hashing', async t => {
    const repository = await seed(t, {
      a: 'a\n',
      b: 'b\n',
      '.gitattributes': '',
    })
    const original = await tip(repository)
    await rawGit(repository, [
      'config',
      'filter.mutate.clean',
      'cat; printf "FILTER CURRENT B\\n" > b',
    ])
    await writeFile(
      join(repository.path, '.gitattributes'),
      'a filter=mutate\n'
    )
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const files = ['a', 'b'].map(
      path =>
        new WorkingDirectoryFileChange(
          path,
          { kind: AppFileStatusKind.Modified },
          DiffSelection.fromInitialSelection(DiffSelectionType.All)
        )
    )
    const input = {
      files,
      trailers: [],
      skipCommitHooks: false,
      signOffCommits: false,
      allowEmptyCommit: false,
    }
    const originalIndex = await readFile(await indexPath(repository))
    await assert.rejects(
      captureAssistedCommitSnapshot(repository, input),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'selection-changed'
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'b')),
      Buffer.from('FILTER CURRENT B\n')
    )
  })

  for (const mutation of ['mode', 'type']) {
    it(`recovers selected ${mutation} identity mutation between commits without restoring old filesystem state`, {
      skip: process.platform === 'win32',
    }, async t => {
      const repository = await seed(t, {
        a: 'a\n',
        b: 'b\n',
        other: 'other\n',
      })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'a'), 'A\n')
      await writeFile(join(repository.path, 'b'), 'B\n')
      const input = await request(repository)
      await assert.rejects(
        withAssistedCommitSnapshot(repository, input, async snapshot => {
          const checked = await validateAssistedCommitPlan(
            snapshot,
            splitPlan(snapshot)
          )
          return executeAssistedCommitPlan(snapshot, checked, {
            onProgress: async progress => {
              if (progress.kind !== 'committed' || progress.index !== 0) {
                return
              }
              if (mutation === 'mode') {
                await chmod(join(repository.path, 'b'), 0o755)
              } else {
                await unlink(join(repository.path, 'b'))
                await symlink('other', join(repository.path, 'b'))
              }
            },
          })
        }),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'selection-changed' &&
          error.recovery?.history === 'restored'
      )
      assert.strictEqual(await tip(repository), original)
      const state = await lstat(join(repository.path, 'b'))
      assert.ok(
        mutation === 'mode'
          ? (state.mode & 0o111) !== 0
          : state.isSymbolicLink()
      )
    })
  }

  for (const target of ['private', 'published']) {
    it(`observes Git failing after advancing its ${target} ref and recovers only run history`, {
      skip: process.platform === 'win32',
    }, async t => {
      const repository = await seed(t, { file: 'old\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'file'), 'selected\n')
      const input = await request(repository)
      const originalIndex = await readFile(await indexPath(repository))
      await writeHook(
        repository,
        'reference-transaction',
        [
          'if test "$1" != committed || test -f ref-failed-once; then exit 0; fi',
          target === 'private'
            ? 'case "${GIT_DIR-}" in *desktop-assisted-commit-*) ;; *) exit 0 ;; esac'
            : 'case "${GIT_DIR-}" in *desktop-assisted-commit-*) exit 0 ;; esac',
          'printf failed > ref-failed-once',
          'kill -TERM "$PPID"',
        ].join('\n')
      )
      let created = ''
      await assert.rejects(single(repository, input), error => {
        assert.ok(error instanceof AssistedCommitError)
        assert.strictEqual(error.code, 'commit-failed')
        assert.strictEqual(error.recovery?.createdCommits.length, 1)
        assert.strictEqual(
          error.recovery?.history,
          target === 'private' ? 'unchanged' : 'restored'
        )
        created = error.recovery?.createdCommits[0] ?? ''
        return true
      })
      assert.match(created, /^[0-9a-f]{40}$/)
      assert.strictEqual(await tip(repository), original)
      assert.strictEqual(await count(repository), 1)
      assert.strictEqual(
        await rawGit(repository, ['rev-parse', `${created}^`]),
        original
      )
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        originalIndex
      )
      assert.deepStrictEqual(
        await readFile(join(repository.path, 'file')),
        Buffer.from('selected\n')
      )
    })
  }

  it('waits for the second in-flight commit on cancellation and removes the earlier published commit', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'post-commit',
      'sleep 0.2\nprintf settled > hook-settled'
    )
    const controller = new AbortController()
    let calls = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          signal: controller.signal,
          onTerminalOutputAvailable: () => {
            if (++calls === 2) {
              timer = setTimeout(() => controller.abort(), 50)
            }
          },
        })
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'cancelled' &&
        error.recovery?.createdCommits.length === 2 &&
        error.recovery.history === 'restored'
    )
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    assert.strictEqual(
      await readFile(join(repository.path, 'hook-settled'), 'utf8'),
      'settled'
    )
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(await count(repository), 1)
  })

  for (const overLimit of [false, true]) {
    it(`uses the exact combined 4 MiB text-splitting boundary (${
      overLimit ? 'above' : 'at'
    } limit)`, async t => {
      const repository = await seed(t, { anchor: 'anchor\n' })
      await writeFile(
        join(repository.path, 'large'),
        Buffer.alloc(4 * 1024 * 1024 + (overLimit ? 1 : 0), 120)
      )
      const input = await request(repository)
      await withAssistedCommitSnapshot(repository, input, async snapshot => {
        assert.strictEqual(snapshot.analysis.changes.length, 1)
        assert.strictEqual(
          snapshot.analysis.changes[0].kind,
          overLimit ? 'atomic' : 'text-hunk'
        )
      })
      if (overLimit) {
        const partial = DiffSelection.fromInitialSelection(
          DiffSelectionType.None
        ).withLineSelection(1, true)
        await assert.rejects(
          captureAssistedCommitSnapshot(repository, {
            ...input,
            files: input.files.map(file => file.withSelection(partial)),
          }),
          error =>
            error instanceof AssistedCommitError &&
            error.code === 'unsafe-selection'
        )
      }
      assert.strictEqual(await count(repository), 1)
    })
  }

  it('never runs automatic object maintenance against a private ref view of the shared object database', async t => {
    const repository = await seed(t, { file: 'old\n' })
    // Git's gc.auto heuristic samples loose objects in the 17 shard.
    let found = 0
    for (let i = 0; found < 2; i++) {
      const bytes = Buffer.from(`unreferenced object ${i}\n`)
      const sha = createHash('sha1')
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest('hex')
      if (sha.startsWith('17')) {
        assert.strictEqual(
          await rawGit(repository, ['hash-object', '-w', '--stdin'], {
            stdin: bytes,
          }),
          sha
        )
        found++
      }
    }
    await rawGit(repository, ['config', 'gc.auto', '1'])
    await rawGit(repository, ['config', 'gc.autoDetach', 'false'])
    await rawGit(repository, ['config', 'maintenance.auto', 'true'])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'pre-auto-gc',
      'printf attempted > auto-gc-ran\nexit 1'
    )
    const result = await single(repository, input)
    assert.strictEqual(
      await optionalBytes(join(repository.path, 'auto-gc-ran')),
      null
    )
    assert.strictEqual(await count(repository), 2)
    finalizeAssistedCommitTransaction(result)
  })
})
