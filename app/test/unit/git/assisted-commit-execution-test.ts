import assert from 'node:assert'
import { describe, it } from 'vitest'
import { exec } from '../../helpers/host-git-exec'
import { chmod, cp, mkdir, readFile, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import {
  AssistedCommitError,
  captureAssistedCommitSnapshot,
  createSingleAssistedCommitPlan,
  executeAssistedCommitPlan,
  validateAssistedCommitPlan,
  withAssistedCommitSnapshot,
} from '../../../src/lib/git/assisted-commit'
import { getWorkingDirectoryDiff } from '../../../src/lib/git/diff'
import { setHooksEnvEnabled } from '../../../src/lib/hooks/config'
import {
  DiffLineType,
  DiffSelection,
  DiffSelectionType,
  DiffType,
} from '../../../src/models/diff'
import { Repository } from '../../../src/models/repository'
import {
  AppFileStatusKind,
  WorkingDirectoryFileChange,
} from '../../../src/models/status'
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
import { setupAssistedCommitIntegrationHooks } from '../../helpers/assisted-commit-test-setup'

describe('git/assisted-commit execution and rollback', () => {
  setupAssistedCommitIntegrationHooks()

  it('supports detached HEAD and restores its exact original commit on interruption', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    const original = await tip(repository)
    await rawGit(repository, ['checkout', '--detach', original])
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        assert.strictEqual(snapshot.originalHead.ref, null)
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          onProgress: progress => {
            if (progress.kind === 'committed') {
              throw new Error('stop')
            }
          },
        })
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.recovery?.history === 'restored'
    )
    assert.strictEqual(await tip(repository), original)
    assert.strictEqual(
      (await exec(['symbolic-ref', '--quiet', 'HEAD'], repository.path))
        .exitCode,
      1
    )
  })

  it('rejects an unsafe directory/file split before history and accepts an explicit whole-selection fallback', async t => {
    const repository = await seed(t, { replaced: 'old file\n' })
    const original = await tip(repository)
    await unlink(join(repository.path, 'replaced'))
    await mkdir(join(repository.path, 'replaced'))
    await writeFile(join(repository.path, 'replaced', 'child'), 'new child\n')
    const input = await request(repository)
    await withAssistedCommitSnapshot(repository, input, async snapshot => {
      const originalIndex = await readFile(await indexPath(repository))
      const addition = snapshot.analysis.changes.find(
        c => c.path === 'replaced/child'
      )
      const deletion = snapshot.analysis.changes.find(
        c => c.path === 'replaced'
      )
      assert.ok(addition && deletion)
      await assert.rejects(
        validateAssistedCommitPlan(snapshot, {
          snapshotId: snapshot.id,
          commits: [
            { title: 'Add a child', changeIds: [addition.id] },
            { title: 'Delete old file', changeIds: [deletion.id] },
          ],
        }),
        error =>
          error instanceof AssistedCommitError && error.code === 'unsafe-plan'
      )
      assert.strictEqual(await tip(repository), original)
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        originalIndex
      )
      const fallback = createSingleAssistedCommitPlan(snapshot, {
        reason: 'unsafe-split',
        title: 'Replace the old file with a directory containing the new child',
      })
      const checked = await validateAssistedCommitPlan(snapshot, fallback)
      const result = await executeAssistedCommitPlan(snapshot, checked)
      assert.strictEqual(await count(repository), 2)
      assert.strictEqual(
        await rawGit(repository, ['show', '-s', '--format=%s', 'HEAD']),
        fallback.commits[0].title
      )
      assert.deepStrictEqual(
        await commitBytes(repository, result.commits[0], 'replaced/child'),
        Buffer.from('new child\n')
      )
    })
  })

  it('supports a single selected deletion without broadening adjacent unselected additions', async t => {
    const repository = await seed(t, { file: 'one\ntwo\nthree\n' })
    await writeFile(
      join(repository.path, 'file'),
      'one\nUNSELECTED ADDITION\nthree\n'
    )
    const input = await request(repository)
    const file = input.files[0]
    const diff = await getWorkingDirectoryDiff(repository, file)
    assert.strictEqual(diff.kind, DiffType.Text)
    if (diff.kind !== DiffType.Text) {
      throw new Error('Expected a text diff')
    }
    const hunk = diff.hunks[0]
    const index = hunk.lines.findIndex(
      line => line.type === DiffLineType.Delete
    )
    assert.ok(index >= 0)
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withLineSelection(hunk.unifiedDiffStart + index, true)
    const result = await single(repository, {
      ...input,
      files: [file.withSelection(selection)],
    })
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('one\nthree\n')
    )
    assert.ok(
      !result.snapshot.analysis.changes[0].diff.includes('UNSELECTED ADDITION')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('one\nUNSELECTED ADDITION\nthree\n')
    )
  })

  it('captures a copy atomically and ignores later unselected source changes', async t => {
    const repository = await seed(t, { source: 'original source\n' })
    await writeFile(join(repository.path, 'copy'), 'selected copy\n')
    await writeFile(join(repository.path, 'source'), 'unselected source\n')
    const file = new WorkingDirectoryFileChange(
      'copy',
      {
        kind: AppFileStatusKind.Copied,
        oldPath: 'source',
        renameIncludesModifications: true,
      },
      DiffSelection.fromInitialSelection(DiffSelectionType.All)
    )
    const result = await single(
      repository,
      await request(repository, [], { files: [file] }),
      {
        onProgress: async progress => {
          if (progress.kind === 'committing') {
            await writeFile(join(repository.path, 'source'), 'current source\n')
          }
        },
      }
    )
    assert.strictEqual(result.snapshot.analysis.changes[0].kind, 'atomic')
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'copy'),
      Buffer.from('selected copy\n')
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'source'),
      Buffer.from('original source\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'source')),
      Buffer.from('current source\n')
    )
  })

  it('rejects binary, rename, mode-change and empty partial selections explicitly', async t => {
    const repository = await seed(t, {
      binary: Buffer.from([0, 1]),
      old: 'old\n',
      text: 'old text\n',
    })
    await writeFile(join(repository.path, 'binary'), Buffer.from([0, 2]))
    await rawGit(repository, ['mv', '--', 'old', 'renamed'])
    await writeFile(join(repository.path, 'text'), 'new text\n')
    const input = await request(repository)
    const partial = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withLineSelection(1, true)
    for (const path of ['binary', 'renamed']) {
      const file = input.files.find(f => f.path === path)
      assert.ok(file)
      await assert.rejects(
        captureAssistedCommitSnapshot(repository, {
          ...input,
          files: [file.withSelection(partial)],
        }),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'unsafe-selection'
      )
    }
    const text = input.files.find(f => f.path === 'text')
    assert.ok(text)
    await assert.rejects(
      captureAssistedCommitSnapshot(repository, {
        ...input,
        files: [
          text.withSelection(
            DiffSelection.fromInitialSelection(
              DiffSelectionType.None
            ).withLineSelection(1000, true)
          ),
        ],
      }),
      /no changed lines/
    )
    if (process.platform !== 'win32') {
      await chmod(join(repository.path, 'text'), 0o755)
      await assert.rejects(
        captureAssistedCommitSnapshot(repository, {
          ...input,
          files: [text.withSelection(partial)],
        }),
        /mode-changing/
      )
    }
    assert.strictEqual(await count(repository), 1)
  })

  it('rejects dirty or pointer-changing submodules rather than silently dropping them', async t => {
    const repository = await seed(t, { file: 'main\n' })
    const child = await seed(t, { file: 'submodule\n' })
    await rawGit(repository, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--',
      child.path,
      'module',
    ])
    await rawGit(repository, ['commit', '-m', 'Add submodule'])
    const module = new Repository(
      join(repository.path, 'module'),
      -2,
      null,
      false
    )
    await rawGit(module, [
      'commit',
      '--allow-empty',
      '-m',
      'Submodule pointer change',
    ])
    const original = await tip(repository)
    const input = await request(repository, ['module'])
    assert.strictEqual(input.files.length, 1)
    await assert.rejects(
      captureAssistedCommitSnapshot(repository, input),
      /submodules/
    )
    assert.strictEqual(await tip(repository), original)
  })

  it('applies snapshotted trailers, sign-off and skip-hook options to every commit', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const trailers = [
      { token: 'Co-authored-by', value: 'Peer <peer@example.com>' },
    ]
    const input = await request(repository, undefined, {
      trailers,
      skipCommitHooks: true,
      signOffCommits: true,
    })
    await writeHook(
      repository,
      'pre-commit',
      'echo should-never-run >&2\nexit 42'
    )
    await withAssistedCommitSnapshot(repository, input, async snapshot => {
      trailers[0].value = 'Changed after capture <changed@example.com>'
      const checked = await validateAssistedCommitPlan(
        snapshot,
        splitPlan(snapshot)
      )
      const result = await executeAssistedCommitPlan(snapshot, checked)
      assert.strictEqual(result.commits.length, 2)
      for (const sha of result.commits) {
        const message = await rawGit(repository, [
          'show',
          '-s',
          '--format=%B',
          sha,
        ])
        assert.match(message, /Co-authored-by: Peer <peer@example.com>/)
        assert.match(message, /Signed-off-by: /)
        assert.ok(!message.includes('changed@example.com'))
      }
    })
  })

  it('keeps original branch identity, effective include config, and literal metadata paths for hooks', async t => {
    const originalRepository = await seed(t, { file: 'old\n' })
    const parent = await createTempDirectory(t)
    const root = join(
      parent,
      process.platform === 'win32'
        ? 'root with spaces'
        : 'root "quoted"\nwith spaces'
    )
    await cp(originalRepository.path, root, { recursive: true })
    const repository = new Repository(root, -1, null, false)
    const configFile = join(parent, 'included config')
    await writeFile(
      configFile,
      '[assistedtest]\n value = "escaped \\"quote\\"\\nsecond line"\n'
    )
    await rawGit(repository, ['config', 'include.path', configFile])
    await writeFile(join(root, 'file'), 'selected\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'pre-commit',
      [
        'test "$(git symbolic-ref --short HEAD)" = master',
        'test "$(git config --get assistedtest.value)" = \'escaped "quote"',
        "second line'",
        'printf checked > hook-checked',
      ].join('\n')
    )
    setHooksEnvEnabled(true)
    const result = await single(repository, input)
    assert.strictEqual(result.commits.length, 1)
    assert.strictEqual(
      await readFile(join(root, 'hook-checked'), 'utf8'),
      'checked'
    )
    assert.deepStrictEqual(
      await readFile(join(root, 'file')),
      Buffer.from('selected\n')
    )
  })

  for (const hook of ['pre-commit', 'post-commit']) {
    it(`recovers selected-file mutation during the second ${hook} without undoing current bytes`, async t => {
      const repository = await seed(t, { a: 'a\n', b: 'b\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'a'), 'A\n')
      await writeFile(join(repository.path, 'b'), 'B\n')
      const input = await request(repository)
      const originalIndex = await readFile(await indexPath(repository))
      await writeHook(
        repository,
        hook,
        [
          'n=0; if test -f hook-count; then n=$(cat hook-count); fi',
          'n=$((n + 1)); printf "%s" "$n" > hook-count',
          'if test "$n" = 2; then printf "HOOK CURRENT B\\n" > b; fi',
        ].join('\n')
      )
      await assert.rejects(
        withAssistedCommitSnapshot(repository, input, async snapshot => {
          const checked = await validateAssistedCommitPlan(
            snapshot,
            splitPlan(snapshot)
          )
          return executeAssistedCommitPlan(snapshot, checked)
        }),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'selection-changed' &&
          error.recovery?.history === 'restored'
      )
      assert.strictEqual(await tip(repository), original)
      assert.strictEqual(await count(repository), 1)
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        originalIndex
      )
      assert.deepStrictEqual(
        await readFile(join(repository.path, 'b')),
        Buffer.from('HOOK CURRENT B\n')
      )
    })
  }

  for (const hook of ['pre-commit', 'post-commit']) {
    it(`detects unintended index additions in the second ${hook} and removes only run commits`, async t => {
      const repository = await seed(t, { a: 'a\n', b: 'b\n', other: 'base\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'a'), 'A\n')
      await writeFile(join(repository.path, 'b'), 'B\n')
      await writeFile(join(repository.path, 'other'), 'unselected\n')
      const input = await request(repository, ['a', 'b'])
      const originalIndex = await readFile(await indexPath(repository))
      await writeHook(
        repository,
        hook,
        [
          'n=0; if test -f hook-count; then n=$(cat hook-count); fi',
          'n=$((n + 1)); printf "%s" "$n" > hook-count',
          'if test "$n" = 2; then git add -- other; fi',
        ].join('\n')
      )
      await assert.rejects(
        withAssistedCommitSnapshot(repository, input, async snapshot => {
          const checked = await validateAssistedCommitPlan(
            snapshot,
            splitPlan(snapshot)
          )
          return executeAssistedCommitPlan(snapshot, checked)
        }),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'commit-failed' &&
          error.recovery?.history === 'restored'
      )
      assert.strictEqual(await tip(repository), original)
      assert.strictEqual(await count(repository), 1)
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        originalIndex
      )
      assert.deepStrictEqual(
        await readFile(join(repository.path, 'other')),
        Buffer.from('unselected\n')
      )
    })
  }

  it('continues when a hook changes only unselected working-tree content', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n', other: 'base\n' })
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'pre-commit',
      'printf "hook current other\\n" > other'
    )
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
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[1], 'other'),
      Buffer.from('base\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'other')),
      Buffer.from('hook current other\n')
    )
  })

  it('does not invoke index hooks during capture or plan materialization', async t => {
    const repository = await seed(t, { a: 'a\n', other: 'base\n' })
    await writeFile(join(repository.path, 'a'), 'A\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'post-index-change',
      'printf fired > index-hook-fired'
    )
    await withAssistedCommitSnapshot(repository, input, async snapshot => {
      assert.strictEqual(
        await optionalBytes(join(repository.path, 'index-hook-fired')),
        null
      )
      await validateAssistedCommitPlan(snapshot, splitPlan(snapshot))
      assert.strictEqual(
        await optionalBytes(join(repository.path, 'index-hook-fired')),
        null
      )
      assert.strictEqual(await count(repository), 1)
    })
  })

  it('recovers a non-ignorable signing failure after an earlier successful commit', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    const originalIndex = await readFile(await indexPath(repository))
    await writeHook(
      repository,
      'post-commit',
      [
        'git config gpg.program /desktop-test-does-not-exist',
        'git config commit.gpgsign true',
      ].join('\n')
    )
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked)
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'commit-failed' &&
        error.recovery?.history === 'restored'
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
  })

  it('waits for in-flight Git on cancellation, including a hook that commits before returning', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    const originalIndex = await readFile(await indexPath(repository))
    await writeHook(
      repository,
      'post-commit',
      'sleep 0.2\nprintf settled > hook-settled'
    )
    const controller = new AbortController()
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
            timer = setTimeout(() => controller.abort(), 50)
          },
        })
      }),
      error =>
        error instanceof AssistedCommitError &&
        error.code === 'cancelled' &&
        error.recovery?.createdCommits.length === 1 &&
        error.recovery?.history === 'unchanged'
    )
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    assert.strictEqual(
      await readFile(join(repository.path, 'hook-settled'), 'utf8'),
      'settled'
    )
    assert.strictEqual(await tip(repository), original)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
  })

  it.skipIf(process.platform === 'win32')(
    'settles a native hook before recovering an abort requested from progress',
    async t => {
      const repository = await seed(t, { file: 'old\n' })
      const original = await tip(repository)
      await writeFile(join(repository.path, 'file'), 'selected\n')
      const input = await request(repository)
      const originalIndex = await readFile(await indexPath(repository))
      await writeHook(
        repository,
        'post-commit',
        'sleep 0.05\nprintf settled > hook-settled'
      )
      const statuses: string[] = []
      await assert.rejects(
        single(repository, input, {
          onHookProgress: progress => {
            statuses.push(progress.status)
            if (
              progress.status === 'started' &&
              progress.hookName === 'post-commit'
            ) {
              progress.abort()
            }
          },
        }),
        error =>
          error instanceof AssistedCommitError &&
          error.code === 'cancelled' &&
          error.recovery?.createdCommits.length === 1 &&
          error.recovery?.history === 'unchanged'
      )
      assert.deepStrictEqual(statuses, ['started', 'finished'])
      assert.strictEqual(
        await readFile(join(repository.path, 'hook-settled'), 'utf8'),
        'settled'
      )
      assert.strictEqual(await tip(repository), original)
      assert.deepStrictEqual(
        await readFile(await indexPath(repository)),
        originalIndex
      )
    }
  )

  it('does not abandon in-flight Git when a terminal observer throws', async t => {
    const repository = await seed(t, { file: 'old\n' })
    const original = await tip(repository)
    await writeFile(join(repository.path, 'file'), 'selected\n')
    const input = await request(repository)
    await writeHook(
      repository,
      'post-commit',
      'sleep 0.05\nprintf settled > hook-settled'
    )
    await assert.rejects(
      single(repository, input, {
        onTerminalOutputAvailable: () => {
          throw new Error('terminal observer failed')
        },
      }),
      error =>
        error instanceof AssistedCommitError && error.code === 'commit-failed'
    )
    assert.strictEqual(
      await readFile(join(repository.path, 'hook-settled'), 'utf8'),
      'settled'
    )
    assert.strictEqual(await tip(repository), original)
  })

  it('refuses destructive rollback when an external commit advances the original ref', async t => {
    const repository = await seed(t, { a: 'a\n', b: 'b\n' })
    await writeFile(join(repository.path, 'a'), 'A\n')
    await writeFile(join(repository.path, 'b'), 'B\n')
    const input = await request(repository)
    let external = ''
    let runTip = ''
    await assert.rejects(
      withAssistedCommitSnapshot(repository, input, async snapshot => {
        const checked = await validateAssistedCommitPlan(
          snapshot,
          splitPlan(snapshot)
        )
        return executeAssistedCommitPlan(snapshot, checked, {
          onProgress: async progress => {
            if (progress.kind === 'committed' && progress.index === 0) {
              runTip = progress.sha
              const tree = await rawGit(repository, [
                'rev-parse',
                'HEAD^{tree}',
              ])
              external = await rawGit(repository, [
                'commit-tree',
                tree,
                '-p',
                runTip,
                '-m',
                'External commit',
              ])
              await rawGit(repository, ['update-ref', 'HEAD', external, runTip])
            }
          },
        })
      }),
      error => {
        assert.ok(error instanceof AssistedCommitError)
        assert.strictEqual(error.code, 'recovery-failed')
        assert.strictEqual(error.recovery?.history, 'interfered')
        assert.strictEqual(error.recovery?.observedHead?.sha, external)
        assert.strictEqual(error.recovery?.expectedTip, runTip)
        assert.strictEqual(
          error.recovery?.snapshot.originalHead.ref,
          'refs/heads/master'
        )
        return true
      }
    )
    assert.strictEqual(await tip(repository), external)
    assert.strictEqual(await count(repository), 3)
    assert.strictEqual(
      await rawGit(repository, ['rev-parse', `${external}^`]),
      runTip
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'b')),
      Buffer.from('B\n')
    )
  })
})
