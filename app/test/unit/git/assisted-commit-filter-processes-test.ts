import assert from 'node:assert'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { describe, it } from 'vitest'
import { exec } from '../../helpers/host-git-exec'
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from 'fs/promises'
import { join } from 'path'
import {
  AssistedCommitError,
  finalizeAssistedCommitTransaction,
  withAssistedCommitSnapshot,
} from '../../../src/lib/git/assisted-commit'
import { getWorkingDirectoryDiff } from '../../../src/lib/git/diff'
import {
  DiffLineType,
  DiffSelection,
  DiffSelectionType,
  DiffType,
} from '../../../src/models/diff'
import { Repository } from '../../../src/models/repository'
import { setupEmptyRepository } from '../../helpers/repositories'
import { createTempDirectory } from '../../helpers/temp'
import {
  commitBytes,
  count,
  indexPath,
  rawGit,
  request,
  seed,
  single,
  tip,
} from '../../helpers/assisted-commit'
import { setupAssistedCommitIntegrationHooks } from '../../helpers/assisted-commit-test-setup'

const FilterDirectoryIdentityCheck = [
  "const assert = require('node:assert/strict')",
  "const fs = require('node:fs')",
  'const cwd = fs.statSync(process.cwd(), { bigint: true })',
  'const worktree = fs.statSync(process.env.GIT_WORK_TREE, { bigint: true })',
  'assert.equal(cwd.dev, worktree.dev)',
  'assert.equal(cwd.ino, worktree.ino)',
  "assert.ok(fs.existsSync('context-marker'))",
].join('\n')

describe('git/assisted-commit filter processes and aliases', () => {
  setupAssistedCommitIntegrationHooks()

  it('rejects a partial CRLF conversion even when native and frozen hunk shapes match', async t => {
    const repository = await setupEmptyRepository(t)
    await rawGit(repository, ['config', 'core.autocrlf', 'false'])
    await writeFile(join(repository.path, 'file'), 'old\r\n')
    await rawGit(repository, ['add', '--', 'file'])
    await rawGit(repository, ['commit', '-m', 'Original indexed CRLF'])
    const original = await tip(repository)
    await rawGit(repository, ['config', 'core.autocrlf', 'true'])
    await writeFile(join(repository.path, 'file'), 'SELECTED\r\nUNSELECTED\r\n')
    const input = await request(repository, ['file'])
    const diff = await getWorkingDirectoryDiff(repository, input.files[0])
    assert.ok(diff.kind === DiffType.Text)
    assert.strictEqual(diff.hunks.length, 1)
    assert.strictEqual(diff.hunks[0].lines[1].type, DiffLineType.Delete)
    assert.strictEqual(diff.hunks[0].lines[2].text, '+SELECTED\r')
    const selection = DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withRangeSelection(1, 2, true)
    const originalIndex = await readFile(await indexPath(repository))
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
    assert.strictEqual(await count(repository), 1)
    assert.deepStrictEqual(
      await readFile(await indexPath(repository)),
      originalIndex
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('SELECTED\r\nUNSELECTED\r\n')
    )
  })
  it('freezes inherited attribute source without remapping selected hunk indices', {
    timeout: 60_000,
  }, async t => {
    const childPath = process.env.DESKTOP_ASSISTED_ATTRIBUTE_TEST_REPOSITORY
    if (childPath !== undefined) {
      const repository = new Repository(childPath, -1, null, false)
      const input = await request(repository, ['file.txt'])
      const diff = await getWorkingDirectoryDiff(repository, input.files[0])
      assert.ok(diff.kind === DiffType.Text)
      assert.strictEqual(diff.hunks.length, 2)
      const selection = DiffSelection.fromInitialSelection(
        DiffSelectionType.None
      ).withRangeSelection(
        diff.hunks[0].unifiedDiffStart,
        diff.hunks[0].lines.length,
        true
      )
      const result = await single(repository, {
        ...input,
        files: [input.files[0].withSelection(selection)],
      })
      finalizeAssistedCommitTransaction(result)
      return
    }
    const base = Array.from({ length: 12 }, (_, index) => `line ${index + 1}\n`)
    const repository = await seed(t, {
      'file.txt': base.join(''),
      '.gitattributes': '*.txt text eol=lf\n',
    })
    const original = await tip(repository)
    await writeFile(join(repository.path, '.gitattributes'), '*.txt -text\n')
    const changed = [...base]
    changed[1] = 'SELECTED\n'
    changed[10] = 'UNSELECTED\n'
    const current = changed.join('').replace(/\n/g, '\r\n')
    await writeFile(join(repository.path, 'file.txt'), current)
    const child = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        '@oxc-node/core/register',
        'script/test.mts',
        'app/test/unit/git/assisted-commit-filter-processes-test.ts',
        '--test-name-pattern=freezes inherited attribute source without remapping',
      ],
      {
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          GIT_ATTR_SOURCE: 'HEAD',
          DESKTOP_ASSISTED_ATTRIBUTE_TEST_REPOSITORY: repository.path,
        },
        timeout: 60_000,
      }
    )
    assert.match(
      child.stdout.replace(/\[\d+m/g, ''),
      /(?:tests 1\b|Tests\s+1 passed\b)/
    )
    const expected = [...base]
    expected[1] = 'SELECTED\n'
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(
      await rawGit(repository, ['rev-parse', 'HEAD^']),
      original
    )
    assert.deepStrictEqual(
      await commitBytes(repository, await tip(repository), 'file.txt'),
      Buffer.from(expected.join(''))
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file.txt')),
      Buffer.from(current)
    )
    assert.deepStrictEqual(
      await commitBytes(repository, await tip(repository), '.gitattributes'),
      Buffer.from('*.txt text eol=lf\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, '.gitattributes')),
      Buffer.from('*.txt -text\n')
    )
  })
  it('normalizes suppressed blank context for internal full-selection diffs', async t => {
    const repository = await seed(t, { file: 'one\n\nthree\n\nfive\n' })
    await rawGit(repository, ['config', 'diff.suppressBlankEmpty', 'true'])
    await writeFile(join(repository.path, 'file'), 'one\n\nSELECTED\n\nfive\n')
    const result = await single(repository, await request(repository, ['file']))
    assert.strictEqual(await count(repository), 2)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('one\n\nSELECTED\n\nfive\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('one\n\nSELECTED\n\nfive\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('never captures transient alternate content when selected path ancestors are swapped and restored', async t => {
    const repository = await seed(t, {
      a: 'a\n',
      'dir/b': 'original b\n',
      z: 'z\n',
      '.gitattributes': 'a filter=swap\nz filter=restore\n',
    })
    await writeFile(join(repository.path, 'a'), 'SELECTED A\n')
    await writeFile(join(repository.path, 'dir/b'), 'SELECTED B\n')
    await writeFile(join(repository.path, 'z'), 'SELECTED Z\n')
    await mkdir(join(repository.path, 'alternate'))
    await writeFile(
      join(repository.path, 'alternate/b'),
      'TRANSIENT UNSELECTED B\n'
    )
    const input = await request(repository, ['a', 'dir/b', 'z'])
    const original = await tip(repository)
    const childState = await lstat(join(repository.path, 'dir/b'))
    await rawGit(repository, [
      'config',
      'filter.swap.clean',
      'cat; if test ! -d original-dir; then mv dir original-dir; mv alternate dir; fi',
    ])
    await rawGit(repository, [
      'config',
      'filter.restore.clean',
      'cat; if test -d original-dir; then mv dir alternate; mv original-dir dir; fi',
    ])
    const result = await single(repository, input)
    const current = await lstat(join(repository.path, 'dir/b'))
    assert.deepStrictEqual(
      [
        current.dev,
        current.ino,
        current.mode,
        current.mtimeMs,
        current.ctimeMs,
      ],
      [
        childState.dev,
        childState.ino,
        childState.mode,
        childState.mtimeMs,
        childState.ctimeMs,
      ]
    )
    assert.strictEqual(await count(repository), 2)
    assert.strictEqual(
      await rawGit(repository, ['rev-parse', 'HEAD^']),
      original
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'dir/b'),
      Buffer.from('SELECTED B\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'dir/b')),
      Buffer.from('SELECTED B\n')
    )
    assert.strictEqual(
      await commitBytes(repository, result.commits[0], 'alternate/b'),
      null
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('preserves relative clean-filter command cwd, worktree and quoted path arguments for frozen input conversion', async t => {
    const path = "file ' spaced.txt"
    const repository = await seed(t, {
      [path]: 'original\n',
      '.gitattributes': '*.txt filter=context\n',
      'context-marker': 'original root\n',
      'filter.sh': [
        '#!/bin/sh',
        'set -eu',
        'if ! test . -ef "$GIT_WORK_TREE"; then echo "filter cwd/worktree identity mismatch" >&2; exit 1; fi',
        'test -f context-marker',
        'test "$1" = "file \' spaced.txt"',
        'cat',
        '',
      ].join('\n'),
    })
    await writeFile(join(repository.path, path), 'SELECTED\n')
    const input = await request(repository, [path])
    await rawGit(repository, [
      'config',
      'filter.context.clean',
      'sh filter.sh %f',
    ])
    await rawGit(repository, ['config', 'filter.context.required', 'true'])
    const alias = join(await createTempDirectory(t), 'worktree-alias')
    await symlink(
      await realpath(repository.path),
      alias,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    const args = [
      '-c',
      'filter.context.clean=GIT_WORK_TREE="$DESKTOP_TEST_FILTER_ROOT" sh filter.sh %f',
      'hash-object',
      '--stdin',
      `--path=${path}`,
    ]
    const matching = await exec(args, repository.path, {
      stdin: 'SELECTED\n',
      env: { DESKTOP_TEST_FILTER_ROOT: alias },
    })
    assert.strictEqual(matching.exitCode, 0, matching.stderr)
    const wrongRoot = await exec(args, repository.path, {
      stdin: 'SELECTED\n',
      env: { DESKTOP_TEST_FILTER_ROOT: await createTempDirectory(t) },
    })
    assert.notStrictEqual(wrongRoot.exitCode, 0)
    assert.match(wrongRoot.stderr, /filter cwd\/worktree identity mismatch/)
    const result = await single(repository, input)
    assert.strictEqual(await count(repository), 2)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], path),
      Buffer.from('SELECTED\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, path)),
      Buffer.from('SELECTED\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('preserves persistent process-filter protocol and original root context for frozen input conversion', async t => {
    const script = [
      FilterDirectoryIdentityCheck,
      'function read(size) {',
      '  const bytes = Buffer.alloc(size)',
      '  let position = 0',
      '  while (position < size) {',
      '    const count = fs.readSync(0, bytes, position, size - position)',
      '    if (count === 0) return undefined',
      '    position += count',
      '  }',
      '  return bytes',
      '}',
      'function packet() {',
      '  const header = read(4)',
      '  if (header === undefined) return undefined',
      '  const size = parseInt(header.toString(), 16)',
      '  return size === 0 ? null : read(size - 4)',
      '}',
      'function list() {',
      '  const packets = []',
      '  for (;;) {',
      '    const value = packet()',
      '    if (value === undefined) return undefined',
      '    if (value === null) return Buffer.concat(packets)',
      '    packets.push(value)',
      '  }',
      '}',
      'function send(value) {',
      '  const bytes = Buffer.from(value)',
      "  fs.writeSync(1, (bytes.length + 4).toString(16).padStart(4, '0'))",
      '  fs.writeSync(1, bytes)',
      '}',
      "function flush() { fs.writeSync(1, '0000') }",
      'list()',
      "send('git-filter-server\\n'); send('version=2\\n'); flush()",
      'list()',
      "send('capability=clean\\n'); send('capability=smudge\\n'); flush()",
      'while (list() !== undefined) {',
      '  const content = list()',
      "  send('status=success\\n'); flush()",
      '  if (content.length > 0) send(content)',
      '  flush(); flush()',
      '}',
      '',
    ].join('\n')
    const repository = await seed(t, {
      file: 'original\n',
      '.gitattributes': 'file filter=context\n',
      'context-marker': 'original root\n',
      'process-filter.cjs': script,
    })
    await writeFile(join(repository.path, 'file'), 'SELECTED\n')
    const input = await request(repository, ['file'])
    await rawGit(repository, [
      'config',
      'filter.context.process',
      `${JSON.stringify(process.execPath)} process-filter.cjs`,
    ])
    await rawGit(repository, ['config', 'filter.context.required', 'true'])
    const result = await single(repository, input)
    assert.strictEqual(await count(repository), 2)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('SELECTED\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, 'file')),
      Buffer.from('SELECTED\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
  it('accepts physical directory aliases but rejects another process-filter worktree', async t => {
    const directory = await createTempDirectory(t)
    const script = join(directory, 'identity.cjs')
    await writeFile(script, FilterDirectoryIdentityCheck)
    await writeFile(join(directory, 'context-marker'), 'original root')
    const alias = join(await createTempDirectory(t), 'worktree-alias')
    await symlink(
      await realpath(directory),
      alias,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await promisify(execFile)(process.execPath, [script], {
      cwd: directory,
      env: { ...process.env, GIT_WORK_TREE: alias },
    })
    await assert.rejects(
      promisify(execFile)(process.execPath, [script], {
        cwd: directory,
        env: { ...process.env, GIT_WORK_TREE: await createTempDirectory(t) },
      }),
      /AssertionError/
    )
  })
  it('does not resolve an unselected relative orderfile from the private conversion worktree', async t => {
    const repository = await seed(t, {
      file: 'original\n',
      '.git-order': 'file\n',
    })
    await rawGit(repository, ['config', 'diff.orderFile', '.git-order'])
    await writeFile(join(repository.path, 'file'), 'SELECTED\n')
    await writeFile(join(repository.path, '.git-order'), 'unselected\nfile\n')
    const nativeDiff = await rawGit(repository, [
      'diff',
      '--no-ext-diff',
      'HEAD',
      '--',
      'file',
    ])
    assert.match(nativeDiff, /\+SELECTED/)
    const result = await single(repository, await request(repository, ['file']))
    assert.strictEqual(await count(repository), 2)
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], 'file'),
      Buffer.from('SELECTED\n')
    )
    assert.deepStrictEqual(
      await commitBytes(repository, result.commits[0], '.git-order'),
      Buffer.from('file\n')
    )
    assert.deepStrictEqual(
      await readFile(join(repository.path, '.git-order')),
      Buffer.from('unselected\nfile\n')
    )
    finalizeAssistedCommitTransaction(result)
  })
})
