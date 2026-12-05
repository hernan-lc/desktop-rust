import assert from 'node:assert'
import { describe, it } from 'vitest'
import { vi } from 'vitest'
import { chmod, lstat, readFile, symlink, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import {
  AssistedCommitError,
  createSingleAssistedCommitPlan,
  executeAssistedCommitPlan,
  finalizeAssistedCommitTransaction,
  rollbackAssistedCommitTransaction,
  validateAssistedCommitPlan,
  withAssistedCommitSnapshot,
} from '../../../src/lib/git/assisted-commit'
import { backend } from '../../../src/backend/client'
import { getSnapshotData } from '../../../src/lib/git/assisted-commit/state'
import { getWorkingDirectoryDiff } from '../../../src/lib/git/diff'
import {
  DiffSelection,
  DiffSelectionType,
  DiffType,
} from '../../../src/models/diff'
import { AppFileStatusKind } from '../../../src/models/status'
import { setupEmptyRepository } from '../../helpers/repositories'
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
import { withRefLock } from '../../../src/lib/git/update-ref'
import { setupAssistedCommitIntegrationHooks } from '../../helpers/assisted-commit-test-setup'

describe('git/assisted-commit attributes and conversion policy', () => {
  setupAssistedCommitIntegrationHooks()

  it('retains a retry capability when cancelled execution cannot restore its installed index', async t => {
    const repository = await seed(t, { file: 'old\n', other: 'base\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'other'), 'pre-run staging\n')
    await rawGit(repository, ['add', '--', 'other'])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository, ['file'])
    const originalIndex = await readFile(await indexPath(repository))
    const realIndex = await indexPath(repository)
    const matchesIndex = await createPathMatcher(realIndex)
    const externalLock = `${realIndex}.lock`
    const controller = new AbortController()
    const originalInstall = backend().repositoryAssistedCommitInstallFile.bind(
      backend()
    )
    let interrupted = false
    vi.spyOn(
      backend(),
      'repositoryAssistedCommitInstallFile'
    ).mockImplementation(
      async (repositoryPath, lockId, targetPath, expectedPreState) => {
        const result = await originalInstall(
          repositoryPath,
          lockId,
          targetPath,
          expectedPreState
        )
        if ((await matchesIndex(targetPath)) && !interrupted) {
          interrupted = true
          controller.abort()
          await writeFile(externalLock, 'external staging lock')
        }
        return result
      }
    )
    let failure: AssistedCommitError | undefined
    await assert.rejects(
      single(repository, input, { signal: controller.signal }),
      error => {
        assert.ok(error instanceof AssistedCommitError)
        failure = error
        assert.strictEqual(error.recovery?.history, 'restored')
        assert.strictEqual(error.recovery?.index, 'interfered')
        assert.ok(error.recovery?.retryToken)
        return true
      }
    )
    assert.ok(
      interrupted,
      'Cancellation must occur after installing the real index'
    )
    assert.strictEqual(await tip(repository), original)
    await unlink(externalLock)
    const token = failure?.recovery?.retryToken
    assert.ok(token)
    await rollbackAssistedCommitTransaction(token)
    assert.deepStrictEqual(await readFile(realIndex), originalIndex)
    const snapshot = failure?.recovery?.snapshot
    assert.ok(snapshot)
    assert.throws(() => getSnapshotData(snapshot), /disposed/)
  })

  for (const selection of [
    'new-untracked-mode',
    'group-only-full',
    'group-only-partial',
  ]) {
    it(`matches native Git executable modes for ${selection}`, {
      skip: process.platform === 'win32',
    }, async t => {
      const repository = await seed(t, { file: 'old\n' })
      const path = selection === 'new-untracked-mode' ? 'new-file' : 'file'
      if (selection === 'new-untracked-mode') {
        await rawGit(repository, ['config', 'core.filemode', 'false'])
      }
      await writeFile(join(repository.path, path), 'selected\n')
      await chmod(
        join(repository.path, path),
        selection === 'new-untracked-mode' ? 0o755 : 0o654
      )
      const input = await request(repository, [path])
      const files =
        selection === 'group-only-partial'
          ? input.files.map(file =>
              file.withSelection(
                DiffSelection.fromInitialSelection(
                  DiffSelectionType.None
                ).withLineSelection(2, true)
              )
            )
          : input.files
      const result = await single(repository, { ...input, files })
      assert.match(
        await rawGit(repository, ['ls-tree', result.commits[0], '--', path]),
        /^100644 blob /
      )
      finalizeAssistedCommitTransaction(result)
    })
  }
  it('preserves indexed attributes fallback when an unselected .gitattributes deletion is missing on disk', async t => {
    const base = Array.from({ length: 12 }, (_, index) => `line ${index + 1}\n`)
    const repository = await seed(t, {
      '.gitattributes': '*.txt text eol=lf\n',
      'file.txt': base.join(''),
    })
    await unlink(join(repository.path, '.gitattributes'))
    const changed = [...base]
    changed[1] = 'SELECTED\n'
    changed[10] = 'UNSELECTED\n'
    await writeFile(
      join(repository.path, 'file.txt'),
      changed.join('').replace(/\n/g, '\r\n')
    )
    const input = await request(repository, ['file.txt'])
    const file = input.files[0]
    const diff = await getWorkingDirectoryDiff(repository, file)
    assert.ok(diff.kind === DiffType.Text)
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withRangeSelection(
      diff.hunks[0].unifiedDiffStart,
      diff.hunks[0].lines.length,
      true
    )
    const result = await single(repository, {
      ...input,
      files: [file.withSelection(selection)],
    })
    const expected = [...base]
    expected[1] = 'SELECTED\n'
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file.txt'),
      Buffer.from(expected.join(''))
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], '.gitattributes'),
      Buffer.from('*.txt text eol=lf\n')
    )
    assert.strictEqual(
      await optionalBytes(join(repository.path, '.gitattributes')),
      null
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file.txt')),
      Buffer.from(changed.join('').replace(/\n/g, '\r\n'))
    )
    finalizeAssistedCommitTransaction(result)
  })

  it('rejects a late parent header that Git interprets as a disconnected root', async t => {
    const repository = await seed(t, { file: 'old\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'post-commit',
      [
        'good=$(git rev-parse HEAD)',
        'tree=$(git rev-parse "$good^{tree}")',
        'parent=$(git rev-parse "$good^")',
        'author=$(git var GIT_AUTHOR_IDENT)',
        'committer=$(git var GIT_COMMITTER_IDENT)',
        'bad=$(printf "tree %s\\nauthor %s\\ncommitter %s\\nparent %s\\n\\nLate parent\\n" "$tree" "$author" "$committer" "$parent" | git hash-object -w -t commit --stdin)',
        'git update-ref HEAD "$bad" "$good"',
      ].join('\n')
    )
    await assert.rejects(
      single(repository, input),
      error =>
        error instanceof AssistedCommitError && error.code === 'commit-failed'
    )
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(await count(repository), 1)
  })

  it('rejects partial selection indices from default textconv', async t => {
    const repository = await seed(t, { anchor: 'anchor\n' })
    await rawGit(repository, ['config', 'diff.default.textconv', 'sed 1d'])
    await writeFile(
      join(repository.path, 'new'),
      'UNSELECTED HEADER\nSELECTED\nUNSELECTED TAIL\n'
    )
    const input = await request(repository, ['new'])
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withLineSelection(1, true)
    await assert.rejects(
      withAssistedCommitSnapshot(
        repository,
        {
          ...input,
          files: input.files.map(file => file.withSelection(selection)),
        },
        async () => {}
      ),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'unsafe-selection'
    )
    assert.strictEqual(await count(repository), 1)
  })

  it('formats captured trailers with frozen configuration rather than live repository policy', async t => {
    const repository = await seed(t, { file: 'old\n' })
    await rawGit(repository, ['config', 'trailer.ifMissing', 'add'])
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository, ['file'], {
      trailers: [{ token: 'Co-authored-by', value: 'Peer <peer@example.com>' }],
    })
    await withAssistedCommitSnapshot(repository, input, async snapshot => {
      await rawGit(repository, ['config', 'trailer.ifMissing', 'doNothing'])
      const proposal = createSingleAssistedCommitPlan(snapshot, {
        reason: 'uncertain-boundaries',
        title: 'Selected',
      })
      const checked = await validateAssistedCommitPlan(snapshot, proposal)
      const result = await executeAssistedCommitPlan(snapshot, checked)
      assert.match(
        await rawGit(repository, [
          'show',
          '-s',
          '--format=%B',
          result.commits[0],
        ]),
        /Co-authored-by: Peer <peer@example.com>/
      )
      finalizeAssistedCommitTransaction(result)
    })
  })
  it('rejects a missing named diff driver that falls back to default textconv', async t => {
    const repository = await seed(t, {
      anchor: 'anchor\n',
      '.gitattributes': 'new diff=missing-driver\n',
    })
    await rawGit(repository, ['config', 'diff.default.textconv', 'sed 1d'])
    await writeFile(
      join(repository.path, 'new'),
      'UNSELECTED HEADER\nSELECTED\nUNSELECTED TAIL\n'
    )
    const input = await request(repository, ['new'])
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withLineSelection(1, true)
    await assert.rejects(
      withAssistedCommitSnapshot(
        repository,
        {
          ...input,
          files: input.files.map(file => file.withSelection(selection)),
        },
        async () => {}
      ),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'unsafe-selection'
    )
    assert.strictEqual(await count(repository), 1)
  })
  for (const target of ['index', 'HEAD', 'branch']) {
    it(`unwinds an exclusive ${target} lock after a one-shot initialization stat failure`, async t => {
      const repository = await seed(t, { file: 'old\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'file'), 'selected\n')
      const input = await request(repository)
      const path =
        target === 'index'
          ? `${await indexPath(repository)}.lock`
          : `${await rawGit(repository, [
              'rev-parse',
              '--path-format=absolute',
              '--git-path',
              target === 'HEAD' ? 'HEAD' : 'refs/heads/master',
            ])}.lock`
      const matchesLock = await createPathMatcher(path)
      const originalAcquire =
        backend().repositoryAssistedCommitLockAcquire.bind(backend())
      let failed = false
      vi.spyOn(
        backend(),
        'repositoryAssistedCommitLockAcquire'
      ).mockImplementation(
        async (repositoryPath, lockPath, mode, createParent) => {
          if ((await matchesLock(lockPath)) && !failed) {
            failed = true
            throw new Error('Injected one-shot lock stat EIO')
          }
          return originalAcquire(repositoryPath, lockPath, mode, createParent)
        }
      )
      if (target === 'index') {
        await assert.rejects(
          single(repository, input),
          /Injected one-shot|initialization/
        )
      } else {
        await assert.rejects(
          withRefLock(
            repository,
            'refs/heads/master',
            original,
            async () => {}
          ),
          /Injected one-shot|initialization/
        )
      }
      assert.ok(failed)
      assert.strictEqual(await optionalBytes(path), null)
      assert.strictEqual(await tip(repository), original)
      assert.strictEqual(
        await optionalBytes(
          `${await rawGit(repository, [
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'HEAD',
          ])}.lock`
        ),
        null
      )
    })
  }
  it('rejects partial capture when index-aware CRLF conversion has a different diff identity', async t => {
    const repository = await setupEmptyRepository(t)
    await rawGit(repository, ['config', 'core.autocrlf', 'false'])
    const base = Array.from(
      { length: 65 },
      (_, index) => `line ${index + 1}\r\n`
    )
    await writeFile(join(repository.path, 'file.txt'), base.join(''))
    await rawGit(repository, ['add', '--', 'file.txt'])
    await rawGit(repository, ['commit', '-m', 'Original CRLF'])
    const original = await tip(repository)
    await rawGit(repository, ['config', 'core.autocrlf', 'true'])
    const changed = [...base]
    changed[1] = 'SELECTED\r\n'
    changed[10] = 'UNSELECTED\r\n'
    await writeFile(join(repository.path, 'file.txt'), changed.join(''))
    const input = await request(repository, ['file.txt'])
    const diff = await getWorkingDirectoryDiff(repository, input.files[0])
    assert.ok(diff.kind === DiffType.Text)
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withRangeSelection(
      diff.hunks[0].unifiedDiffStart,
      diff.hunks[0].lines.length,
      true
    )
    await assert.rejects(
      withAssistedCommitSnapshot(
        repository,
        {
          ...input,
          files: [input.files[0].withSelection(selection)],
        },
        async () => {}
      ),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'unsafe-selection'
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file.txt')),
      Buffer.from(changed.join(''))
    )
  })
  for (const driver of ['set', 'unset', 'unspecified']) {
    it(`rejects literal sentinel-named textconv driver ${driver}`, async t => {
      const repository = await seed(t, {
        '.gitattributes': `new diff=${driver}\n`,
        anchor: 'anchor\n',
      })
      await rawGit(repository, ['config', `diff.${driver}.textconv`, 'sed 1d'])
      await writeFile(
        join(repository.path, 'new'),
        'UNSELECTED HEADER\nSELECTED\nTAIL\n'
      )
      const input = await request(repository, ['new'])
      const selection = DiffSelection.fromInitialSelection(
        DiffSelectionType.None
      ).withLineSelection(1, true)
      await assert.rejects(
        withAssistedCommitSnapshot(
          repository,
          {
            ...input,
            files: [input.files[0].withSelection(selection)],
          },
          async () => {}
        ),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'unsafe-selection'
      )
    })
  }
  it('rejects unconfigured literal diff=unset when default textconv applies', async t => {
    const repository = await seed(t, {
      '.gitattributes': 'new diff=unset\n',
      anchor: 'anchor\n',
    })
    await rawGit(repository, ['config', 'diff.default.textconv', 'sed 1d'])
    await writeFile(
      join(repository.path, 'new'),
      'UNSELECTED HEADER\nSELECTED\nTAIL\n'
    )
    const input = await request(repository, ['new'])
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withLineSelection(1, true)
    await assert.rejects(
      withAssistedCommitSnapshot(
        repository,
        {
          ...input,
          files: [input.files[0].withSelection(selection)],
        },
        async () => {}
      ),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'unsafe-selection'
    )
  })
  it('rejects stale addition-only partial indices when an index-only deletion was restored before capture', async t => {
    const repository = await seed(t, { file: 'one\ntwo\nthree\n' })
    await rawGit(repository, ['rm', '--cached', '--', 'file'])
    await writeFile(join(repository.path, 'file'), 'one\nSELECTED\nthree\n')
    const input = await request(repository, ['file'])
    const selected = input.files.find(
      file =>
        file.status.kind === AppFileStatusKind.Untracked ||
        file.status.kind === AppFileStatusKind.New
    )
    assert.ok(selected)
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withLineSelection(2, true)
    await rawGit(repository, ['reset', 'HEAD', '--', 'file'])
    await assert.rejects(
      withAssistedCommitSnapshot(
        repository,
        {
          ...input,
          files: [selected.withSelection(selection)],
        },
        async () => {}
      ),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'unsafe-selection'
    )
    assert.strictEqual(await count(repository), 1)
  })
  it('preserves native indexed CRLF conversion for complete file selection', async t => {
    const repository = await setupEmptyRepository(t)
    await rawGit(repository, ['config', 'core.autocrlf', 'false'])
    await writeFile(join(repository.path, 'file'), 'one\r\ntwo\r\nthree\r\n')
    await rawGit(repository, ['add', '--', 'file'])
    await rawGit(repository, ['commit', '-m', 'Original CRLF'])
    await rawGit(repository, ['config', 'core.autocrlf', 'true'])
    await writeFile(
      join(repository.path, 'file'),
      'one\r\nSELECTED\r\nthree\r\n'
    )
    const result = await single(repository, await request(repository, ['file']))
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('one\r\nSELECTED\r\nthree\r\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('one\r\nSELECTED\r\nthree\r\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('rejects selected content mutated and restored between full capture filters', async t => {
    const repository = await seed(t, {
      a: 'a\n',
      b: 'b\n',
      c: 'c\n',
      '.gitattributes': 'a filter=change\nc filter=restore\n',
    })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'a'), 'SELECTED A\n')
    await writeFile(join(repository.path, 'b'), 'SELECTED B\n')
    await writeFile(join(repository.path, 'c'), 'SELECTED C\n')
    const input = await request(repository, ['a', 'b', 'c'])
    const captureIndex = await readFile(await indexPath(repository))
    await rawGit(repository, [
      'config',
      'filter.change.clean',
      'cat; sleep 0.02; printf "TRANSIENT UNSELECTED B\\n" > b',
    ])
    await rawGit(repository, [
      'config',
      'filter.restore.clean',
      'cat; sleep 0.02; printf "SELECTED B\\n" > b',
    ])
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async () => {
        assert.fail('An inconsistent snapshot must not reach the planner')
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'selection-changed'
    )
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(await count(repository), 1)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      captureIndex
    )
    assert.strictEqual(
      await rawGit(repository, ['write-tree']),
      await rawGit(repository, ['rev-parse', 'HEAD^{tree}'])
    )
    for (const path of ['a', 'b', 'c']) {
      assert.deepStrictEqual(
        await readFile(join(repository.path, path)),
        Buffer.from(`SELECTED ${path.toUpperCase()}\n`)
      )
    }
  })
  it('freezes native full-file conversion configuration before filters change live policy', async t => {
    const repository = await seed(t, {
      a: 'original\n',
      '.gitattributes': 'a filter=policy\n',
    })
    await rawGit(repository, ['config', 'core.autocrlf', 'false'])
    await writeFile(join(repository.path, 'a'), 'SELECTED A\r\n')
    const input = await request(repository, ['a'])
    const configPath = await rawGit(repository, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'config',
    ])
    await rawGit(repository, [
      'config',
      'filter.policy.clean',
      `cat; printf '\\n[core]\\n\\tautocrlf = true\\n' >> ${JSON.stringify(
        configPath
      )}`,
    ])
    const result = await single(repository, input)
    assert.strictEqual(result.commits.length, 1)
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(await tip(repository), result.commits[0])
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'a'),
      Buffer.from('SELECTED A\r\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'a')),
      Buffer.from('SELECTED A\r\n')
    )
    assert.strictEqual(
      await rawGit(repository, ['config', '--get', 'core.autocrlf']),
      'true'
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('uses stable internal patch prefixes despite diff.noprefix=true', async t => {
    const repository = await seed(t, { 'dir/file': 'old\n' })
    await rawGit(repository, ['config', 'diff.noprefix', 'true'])
    await writeFile(join(repository.path, 'dir/file'), 'selected\n')
    const result = await single(repository, await request(repository))
    assert.strictEqual(result.commits.length, 1)
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(await tip(repository), result.commits[0])
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'dir/file'),
      Buffer.from('selected\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'dir/file')),
      Buffer.from('selected\n')
    )
    assert.strictEqual(await rawGit(repository, ['write-tree']), result.tree)
    finalizeAssistedCommitTransaction(result)
  })
  it('rejects symlink HEAD before any transaction can publish history', {
    skip: process.platform === 'win32',
  }, async t => {
    const repository = await seed(t, { file: 'old\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    const originalIndex = await readFile(await indexPath(repository))
    const headPath = await rawGit(repository, [
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'HEAD',
    ])
    const ref = await rawGit(repository, ['symbolic-ref', 'HEAD'])
    await unlink(headPath)
    await symlink(ref, headPath)
    await assert.rejects(
      single(repository, input),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'unsafe-selection'
    )
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(await count(repository), 1)
    assert.ok((await lstat(headPath)).isSymbolicLink())
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('selected\n')
    )
  })
})
