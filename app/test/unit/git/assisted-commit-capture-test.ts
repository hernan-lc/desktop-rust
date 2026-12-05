import assert from 'node:assert'
import { pathToFileURL } from 'url'
import { describe, it } from 'vitest'
import {
  chmod,
  lstat,
  readFile,
  realpath,
  symlink,
  unlink,
  writeFile,
} from 'fs/promises'
import { join } from 'path'
import {
  AssistedCommitError,
  captureAssistedCommitSnapshot,
  createSingleAssistedCommitPlan,
  disposeAssistedCommitSnapshot,
  executeAssistedCommitPlan,
  validateAssistedCommitPlan,
  withAssistedCommitSnapshot,
} from '../../../src/lib/git/assisted-commit'
import { getSnapshotData } from '../../../src/lib/git/assisted-commit/state'
import { getWorkingDirectoryDiff } from '../../../src/lib/git/diff'
import {
  DiffSelection,
  DiffSelectionType,
  DiffType,
} from '../../../src/models/diff'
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
  splitPlan,
  tip,
} from '../../helpers/assisted-commit'
import { setupAssistedCommitIntegrationHooks } from '../../helpers/assisted-commit-test-setup'

describe('git/assisted-commit capture and planning', () => {
  setupAssistedCommitIntegrationHooks()

  it('matches only the exact physical fault target across aliases and missing suffixes', async t => {
    const directory = await createTempDirectory(t)
    const alias = join(await createTempDirectory(t), 'directory-alias')
    const other = await createTempDirectory(t)
    await symlink(
      await realpath(directory),
      alias,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await writeFile(join(directory, 'existing'), 'owned')
    for (const name of ['existing', 'index.lock', 'missing/attributes']) {
      const target = join(directory, name)
      const matches = await createPathMatcher(target)
      assert.ok(await matches(join(alias, name)))
      assert.ok(await matches(join(alias, name).replace(/\\/g, '/')))
      assert.ok(await matches(Buffer.from(target)))
      assert.ok(await matches(pathToFileURL(target)))
      assert.ok(!(await matches(join(other, name))))
      assert.ok(!(await matches(join(directory, `${name}.unrelated`))))
      assert.ok(!(await matches({ path: target })))
      if (process.platform === 'win32' && name === 'existing') {
        assert.ok(await matches(target.toUpperCase()))
      }
    }
  })

  it('commits a cohesive frozen selection and leaves unselected bytes and HEAD content alone', async t => {
    const repository = await seed(t, { selected: 'old\n', other: 'original\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'selected'), 'selected change\n')
    await writeFile(join(repository.path, 'other'), 'unselected change\n')
    const input = await request(repository, ['selected'])
    const result = await single(repository, input)
    assert.strictEqual(result.commits.length, 1)
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(await tip(repository), result.commits[0])
    assert.strictEqual(
      await rawGit(repository, ['rev-parse', 'HEAD^']),
      original
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'selected'),
      Buffer.from('selected change\n')
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'other'),
      Buffer.from('original\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'other')),
      Buffer.from('unselected change\n')
    )
    assert.strictEqual(await rawGit(repository, ['write-tree']), result.tree)
    assert.throws(() => getSnapshotData(result.snapshot), /disposed/)
  })

  it('materializes every tree before committing separable files', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    await writeFile(join(repository.path, 'a'), 'new a\n')
    await writeFile(join(repository.path, 'b'), 'new b\n')
    const input = await request(repository)
    await withAssistedCommitSnapshot(repository, input, async snapshot => {
      const originalIndex = await readFile(await indexPath(repository))
      const checked = await validateAssistedCommitPlan(
        snapshot,
        splitPlan(snapshot)
      )
      assert.strictEqual(await count(repository), 1)
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        originalIndex
      )
      assert.strictEqual(checked.trees.length, 2)
      assert.strictEqual(checked.trees[1], snapshot.selectedTree)
      const result = await executeAssistedCommitPlan(snapshot, checked)
      assert.strictEqual(await count(repository), 3)
      for (const [index, sha] of result.commits.entries()) {
        assert.strictEqual(
          await rawGit(repository, ['rev-parse', `${sha}^{tree}`]),
          checked.trees[index]
        )
      }
      assert.deepStrictEqual(
        await commitBytes(repository, result.commits[0], 'a'),
        Buffer.from('new a\n')
      )
      assert.deepStrictEqual(
        await commitBytes(repository, result.commits[0], 'b'),
        Buffer.from('b\n')
      )
    })
  })

  for (const reverse of [false, true]) {
    it(`splits same-file hunks with insertion/deletion offsets in ${
      reverse ? 'reversed' : 'original'
    } order`, async t => {
      const base = Array.from({ length: 60 }, (_, i) => `line ${i + 1}\n`)
      const repository = await seed(t, { file: base.join('') })
      const changed = [
        'inserted at start\n',
        ...base.slice(0, 20),
        ...base.slice(23, 50),
        'replacement near end\n',
        ...base.slice(51),
      ].join('')
      await writeFile(join(repository.path, 'file'), changed)
      const input = await request(repository)
      await withAssistedCommitSnapshot(repository, input, async snapshot => {
        assert.strictEqual(snapshot.analysis.changes.length, 3)
        assert.ok(snapshot.analysis.changes.every(c => c.kind === 'text-hunk'))
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot, reverse)
        )
        const result = await executeAssistedCommitPlan(snapshot, checked)
        assert.strictEqual(await count(repository), 4)
        assert.deepStrictEqual(
          await commitBytes(repository, result.commits[2], 'file'),
          Buffer.from(changed)
        )
        assert.deepStrictEqual(
          await readFile(join(repository.path, 'file')),
          Buffer.from(changed)
        )
        const first = await commitBytes(repository, result.commits[0], 'file')
        assert.deepStrictEqual(
          first,
          Buffer.from(
            reverse
              ? [
                  ...base.slice(0, 50),
                  'replacement near end\n',
                  ...base.slice(51),
                ].join('')
              : `inserted at start\n${base.join('')}`
          )
        )
        assert.strictEqual(
          await rawGit(repository, ['write-tree']),
          snapshot.selectedTree
        )
      })
    })
  }

  it('freezes partial selected lines without exposing or committing unselected changed lines', async t => {
    const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1}\n`)
    const repository = await seed(t, {
      file: base.join(''),
      full: 'old full\n',
      other: 'other\n',
    })
    const changed = [...base]
    changed[1] = 'selected first\n'
    changed[30] = 'UNSELECTED SECRET\n'
    await writeFile(join(repository.path, 'file'), changed.join(''))
    await writeFile(join(repository.path, 'full'), 'selected full\n')
    await writeFile(join(repository.path, 'other'), 'unselected other\n')
    const input = await request(repository, ['file', 'full'])
    const file = input.files.find(f => f.path === 'file')
    assert.ok(file)
    const diff = await getWorkingDirectoryDiff(repository, file)
    assert.strictEqual(diff.kind, DiffType.Text)
    if (diff.kind !== DiffType.Text) {
      throw new Error('Expected a text diff')
    }
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withRangeSelection(
      diff.hunks[0].unifiedDiffStart,
      diff.hunks[0].lines.length,
      true
    )
    const files = input.files.map(f =>
      f.path === 'file' ? f.withSelection(selection) : f
    )
    await withAssistedCommitSnapshot(
      repository,
      { ...input, files },
      async snapshot => {
        assert.ok(
          snapshot.analysis.changes.every(
            c => !c.diff.includes('UNSELECTED SECRET')
          )
        )
        assert.strictEqual(snapshot.analysis.changes.length, 2)
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot, true)
        )
        const result = await executeAssistedCommitPlan(snapshot, checked)
        const expected = [...base]
        expected[1] = 'selected first\n'
        assert.deepStrictEqual(
          await commitBytes(repository, result.commits[1], 'file'),
          Buffer.from(expected.join(''))
        )
        assert.deepStrictEqual(
          await readFile(join(repository.path, 'file')),
          Buffer.from(changed.join(''))
        )
        assert.deepStrictEqual(
          await commitBytes(repository, result.commits[1], 'other'),
          Buffer.from('other\n')
        )
        assert.strictEqual(
          snapshot.originalSelection
            .find(f => f.path === 'file')
            ?.selection.getSelectionType(),
          DiffSelectionType.Partial
        )
      }
    )
  })

  it('captures selected additions from a new file and selected deletions from a removed file', async t => {
    const repository = await seed(t, { deleted: 'one\ntwo\nthree\n' })
    await unlink(join(repository.path, 'deleted'))
    await writeFile(join(repository.path, 'new'), 'first\nsecond\nthird\n')
    const input = await request(repository)
    const files = input.files.map(file => {
      const selection = DiffSelection.fromInitialSelection(
        DiffSelectionType.None
      ).withLineSelection(file.path === 'new' ? 1 : 2, true)
      return file.withSelection(selection)
    })
    const result = await single(repository, { ...input, files })
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'new'),
      Buffer.from('first\n')
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'deleted'),
      Buffer.from('one\nthree\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'new')),
      Buffer.from('first\nsecond\nthird\n')
    )
    assert.strictEqual(
      await optionalBytes(join(repository.path, 'deleted')),
      null
    )
  })

  it('captures binary, empty new file, full deletion and rename atomically', async t => {
    const repository = await seed(t, {
      binary: Buffer.from([0, 1, 2]),
      removed: 'remove\n',
      old: 'rename\n',
    })
    await writeFile(join(repository.path, 'binary'), Buffer.from([0, 3, 4]))
    await unlink(join(repository.path, 'removed'))
    await writeFile(join(repository.path, 'empty'), '')
    await rawGit(repository, ['mv', '--', 'old', 'renamed'])
    const input = await request(repository)
    await withAssistedCommitSnapshot(repository, input, async snapshot => {
      assert.strictEqual(snapshot.analysis.changes.length, 4)
      assert.ok(snapshot.analysis.changes.every(c => c.kind === 'atomic'))
      const checked = await validateAssistedCommitPlan(
        snapshot,
        splitPlan(snapshot)
      )
      const result = await executeAssistedCommitPlan(snapshot, checked)
      const last = result.commits[3]
      assert.strictEqual(await count(repository), 5)
      assert.deepStrictEqual(
        await commitBytes(repository, last, 'binary'),
        Buffer.from([0, 3, 4])
      )
      assert.deepStrictEqual(
        await commitBytes(repository, last, 'empty'),
        Buffer.alloc(0)
      )
      assert.strictEqual(await commitBytes(repository, last, 'removed'), null)
      assert.strictEqual(await commitBytes(repository, last, 'old'), null)
      assert.deepStrictEqual(
        await commitBytes(repository, last, 'renamed'),
        Buffer.from('rename\n')
      )
    })
  })

  it('ignores a recreated, unselected rename source, even when it changes during execution', async t => {
    const repository = await seed(t, { old: 'source\n', another: 'a\n' })
    await rawGit(repository, ['mv', '--', 'old', 'destination'])
    await writeFile(join(repository.path, 'old'), 'unselected recreation\n')
    await writeFile(join(repository.path, 'another'), 'changed another\n')
    const input = await request(repository, ['destination', 'another'])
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
            if (progress.kind === 'committed' && progress.index === 0) {
              await writeFile(
                join(repository.path, 'old'),
                'new unselected recreation\n'
              )
            }
          },
        })
      }
    )
    assert.strictEqual(await count(repository), 3)
    assert.strictEqual(
      await commitBytes(repository, result.commits[1], 'old'),
      null
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'old')),
      Buffer.from('new unselected recreation\n')
    )
  })

  it('handles supported unusual paths literally, including leading dashes', async t => {
    const names =
      process.platform === 'win32'
        ? ['-leading', 'with space', 'Unicode-\u00e9']
        : [
            '-leading',
            'with space',
            'Unicode-\u00e9',
            'quote"file',
            'tab\tfile',
            'newline\nfile',
            'glob[1]*file',
          ]
    const repository = await seed(
      t,
      Object.fromEntries(names.map(name => [name, 'old\n']))
    )
    for (const name of names) {
      await writeFile(join(repository.path, name), `selected ${name}\n`)
    }
    const result = await single(repository, await request(repository))
    for (const name of names) {
      assert.deepStrictEqual(
        await commitBytes(repository, result.commits[0], name),
        Buffer.from(`selected ${name}\n`)
      )
      assert.deepStrictEqual(
        await readFile(join(repository.path, name)),
        Buffer.from(`selected ${name}\n`)
      )
    }
  })

  it('preserves mode-only changes and symlink bytes without writing the worktree', {
    skip: process.platform === 'win32',
  }, async t => {
    const repository = await seed(t, {
      executable: 'script\n',
      target: 'target\n',
    })
    await chmod(join(repository.path, 'executable'), 0o755)
    await symlink('target', join(repository.path, 'link'))
    const input = await request(repository, ['executable', 'link'])
    const result = await single(repository, input)
    assert.match(
      await rawGit(repository, [
        'ls-tree',
        result.commits[0],
        '--',
        'executable',
      ]),
      /^100755 blob /
    )
    assert.match(
      await rawGit(repository, ['ls-tree', result.commits[0], '--', 'link']),
      /^120000 blob /
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'link'),
      Buffer.from('target')
    )
    assert.ok((await lstat(join(repository.path, 'link'))).isSymbolicLink())
  })

  it('keeps Git newline and clean-filter semantics in frozen text bytes', async t => {
    const repository = await seed(t, {
      '.gitattributes': '*.txt text eol=lf\n',
      'file.txt': 'old\n',
      noEol: 'old',
    })
    await writeFile(join(repository.path, 'file.txt'), 'one\r\ntwo\r\n')
    await writeFile(join(repository.path, 'noEol'), 'new without newline')
    const input = await request(repository)
    const before = await readFile(join(repository.path, 'file.txt'))
    const result = await single(repository, input)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file.txt'),
      Buffer.from('one\ntwo\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file.txt')),
      before
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'noEol'),
      Buffer.from('new without newline')
    )
  })

  it('rejects invalid ownership, messages, snapshot identity and arbitrary injection before commits', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    await withAssistedCommitSnapshot(repository, input, async snapshot => {
      const initialIndex = await readFile(await indexPath(repository))
      const initial = await tip(repository)
      const valid = splitPlan(snapshot)
      const ids = snapshot.analysis.changes.map(c => c.id)
      const invalid = [
        { ...valid, snapshotId: 'wrong' },
        { ...valid, path: 'injected' },
        { ...valid, commits: [] },
        { ...valid, commits: [{ title: ' ', changeIds: ids }] },
        { ...valid, commits: [{ title: 'first\nsecond', changeIds: ids }] },
        {
          ...valid,
          commits: [{ title: 'title', description: null, changeIds: ids }],
        },
        {
          ...valid,
          commits: [{ title: 'title', changeIds: [...ids, 'unknown'] }],
        },
        {
          ...valid,
          commits: [{ title: 'title', changeIds: [ids[0], ids[0]] }],
        },
        { ...valid, commits: [{ title: 'title', changeIds: [ids[0]] }] },
        { ...valid, commits: [{ title: 'title', changeIds: [] }] },
        {
          ...valid,
          commits: [{ title: 'title', changeIds: ids, patch: 'malicious' }],
        },
        {
          ...valid,
          commits: [{ title: 'title', changeIds: ids, blob: 'malicious' }],
        },
      ]
      for (const proposal of invalid) {
        await assert.rejects(
          validateAssistedCommitPlan(snapshot, proposal),
          error =>
            error instanceof AssistedCommitError &&
            error.code === 'invalid-plan'
        )
        assert.strictEqual(await tip(repository), initial)
        assert.deepStrictEqual(
          await readFile(await indexPath(repository)),
          initialIndex
        )
      }
      assert.throws(
        () =>
          createSingleAssistedCommitPlan(snapshot, {
            reason: 'empty-selection',
            title: 'wrong',
          }),
        /reason/
      )
      await assert.rejects(
        executeAssistedCommitPlan(snapshot, {
          plan: {
            snapshotId: snapshot.id,
            commits: [{ title: 'forged', changeIds: ids }],
          },
          trees: [snapshot.selectedTree],
        }),
        /Desktop-validated/
      )
    })
  })

  it('rejects selected mutation during planning without touching index or history', async t => {
    const repository = await seed(t, { file: 'old\n' })
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    const initial = await tip(repository)
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        const originalIndex = await readFile(await indexPath(repository))
        await writeFile(join(repository.path, 'file'), 'new current content\n')
        try {
          await validateAssistedCommitPlan(snapshot, splitPlan(snapshot))
        } finally {
          assert.deepStrictEqual(
            await readFile(await indexPath(repository)),
            originalIndex
          )
        }
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'selection-changed'
    )
    assert.strictEqual(await tip(repository), initial)
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('new current content\n')
    )
  })

  for (const kind of ['cancel', 'selected-mutation', 'observer-error']) {
    it(`rolls back all run commits after ${kind}, preserving original real index and current bytes`, async t => {
      const repository = await seed(t, { a: 'a\n', b: 'b\n', staged: 'base\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'a'), 'A\n')
      await writeFile(join(repository.path, 'b'), 'B\n')
      await writeFile(join(repository.path, 'staged'), 'pre-run staging\n')
      await rawGit(repository, ['add', '--', 'staged'])
      const input = await request(repository, ['a', 'b'])
      const originalIndex = await readFile(await indexPath(repository))
      const controller = new AbortController()
      let snapshotDirectory = ''
      await assert.rejects(
        withAssistedCommitSnapshot(repository, input, async snapshot => {
          snapshotDirectory = getSnapshotData(snapshot).temporaryDirectory
          const checked = await validateAssistedCommitPlan(
            snapshot,
            splitPlan(snapshot)
          )
          return executeAssistedCommitPlan(snapshot, checked, {
            signal: controller.signal,
            onProgress: async progress => {
              if (progress.kind !== 'committed' || progress.index !== 0) {
                return
              }
              if (kind === 'cancel') {
                controller.abort()
              } else if (kind === 'selected-mutation') {
                await writeFile(join(repository.path, 'b'), 'CURRENT B\n')
              } else {
                throw new Error('observer failed')
              }
            },
          })
        }),
        error => {
          assert.ok(error instanceof AssistedCommitError)
          assert.strictEqual(error.recovery?.history, 'restored')
          assert.strictEqual(error.recovery?.index, 'unchanged')
          assert.strictEqual(error.recovery?.createdCommits.length, 1)
          assert.strictEqual(
            error.recovery?.snapshot.originalSelection.length,
            2
          )
          return true
        }
      )
      assert.strictEqual(await tip(repository), original)
      assert.strictEqual(await count(repository), 1)
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        originalIndex
      )
      assert.deepStrictEqual(
        await readFile(join(repository.path, 'b')),
        Buffer.from(kind === 'selected-mutation' ? 'CURRENT B\n' : 'B\n')
      )
      await assert.rejects(lstat(snapshotDirectory), /ENOENT/)
    })
  }

  it('continues after unselected mutation between commits and preserves those bytes', async t => {
    const repository = await seed(t, {
      a: 'a\n',
      b: 'b\n',
      other: 'old other\n',
    })
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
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
              await writeFile(
                join(repository.path, 'other'),
                `unselected ${progress.index}\n`
              )
            }
          },
        })
      }
    )
    assert.strictEqual(await count(repository), 3)
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'other')),
      Buffer.from('unselected 1\n')
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[1], 'other'),
      Buffer.from('old other\n')
    )
  })

  it('cancels before capture, during planning and before the first commit with resource cleanup', async t => {
    const repository = await seed(t, { file: 'old\n' })
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      captureAssistedCommitSnapshot(repository, input, {
        signal: controller.signal,
      }),
      /cancelled/
    )
    let directory = ''
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        directory = getSnapshotData(snapshot).temporaryDirectory
        await validateAssistedCommitPlan(snapshot, splitPlan(snapshot), {
          signal: controller.signal,
        })
      }),
      /cancelled/
    )
    await assert.rejects(lstat(directory), /ENOENT/)
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        directory = getSnapshotData(snapshot).temporaryDirectory
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          signal: controller.signal,
        })
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'cancelled' &&
        error.recovery?.history === 'unchanged'
    )
    await assert.rejects(lstat(directory), /ENOENT/)
    assert.strictEqual(await count(repository), 1)
  })

  it('disposes snapshots when the planner throws and supports explicit idempotent disposal', async t => {
    const repository = await seed(t, { file: 'old\n' })
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    let directory = ''
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        directory = getSnapshotData(snapshot).temporaryDirectory
        throw new Error('planner failed')
      }),
      /planner failed/
    )
    await assert.rejects(lstat(directory), /ENOENT/)
    const snapshot = await captureAssistedCommitSnapshot(repository, input)
    directory = getSnapshotData(snapshot).temporaryDirectory
    await disposeAssistedCommitSnapshot(snapshot)
    await disposeAssistedCommitSnapshot(snapshot)
    await assert.rejects(lstat(directory), /ENOENT/)
    assert.strictEqual(await count(repository), 1)
  })

  it('creates one caller-titled empty commit on existing and unborn branches', async t => {
    for (const unborn of [false, true]) {
      const repository = unborn
        ? await setupEmptyRepository(t, '-topic')
        : await seed(t, { file: 'unchanged\n' })
      const initialCount = await count(repository)
      const result = await single(
        repository,
        await request(repository, [], { allowEmptyCommit: true })
      )
      assert.strictEqual(result.commits.length, 1)
      assert.strictEqual(await count(repository), initialCount + 1)
      assert.strictEqual(await tip(repository), result.commits[0])
      assert.strictEqual(result.snapshot.analysis.changes.length, 0)
      assert.strictEqual(
        await rawGit(repository, ['show', '-s', '--format=%s', 'HEAD', '--']),
        'Commit the entire selected change'
      )
    }
  })

  it('restores an unborn branch and absence of its index after cancellation', async t => {
    const repository = await setupEmptyRepository(t, '-topic')
    await writeFile(join(repository.path, 'a'), 'a\n')
    await writeFile(join(repository.path, 'b'), 'b\n')
    const input = await request(repository)
    const originalIndex = await optionalBytes(await indexPath(repository))
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        assert.strictEqual(snapshot.originalHead.ref, 'refs/heads/-topic')
        assert.strictEqual(snapshot.originalHead.sha, null)
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          onProgress: progress => {
            if (progress.kind === 'committed') {
              throw new Error('stop after root')
            }
          },
        })
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.recovery?.history === 'restored'
    )
    assert.strictEqual(await count(repository), 0)
    assert.strictEqual(
      await rawGit(repository, ['symbolic-ref', 'HEAD']),
      'refs/heads/-topic'
    )
    assert.deepStrictEqual(
      await optionalBytes(await indexPath(repository)),
      originalIndex
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'a')),
      Buffer.from('a\n')
    )
  })
})
