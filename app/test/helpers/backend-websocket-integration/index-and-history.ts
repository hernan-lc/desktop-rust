import { execFileSync } from 'node:child_process'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'

type IIndexAndHistoryInput = Pick<IBridgeStartupOutput, 'client'> &
  Pick<IRepositoryInitializationOutput, 'firstRepository'>

export async function runIndexAndHistoryPhase({
  firstRepository,
  client,
}: IIndexAndHistoryInput) {
  const binary = Buffer.alloc(
    2 * 1024 * 1024 + 9,
    Buffer.from([0, 255, 128, 10])
  )
  await writeFile(path.join(firstRepository, '-binary file'), binary)
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'initial',
  ])
  await writeFile(path.join(firstRepository, '-binary file'), 'changed')
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  await client.repositoryResetIndex(firstRepository, ['-binary file'])
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('changed')
  await client.repositoryUpdateIndex(firstRepository, ['-binary file'], false)
  expect(
    execFileSync('git', ['-C', firstRepository, 'show', ':-binary file'], {
      encoding: 'utf8',
    })
  ).toBe('changed')
  await client.repositoryUnstageAll(firstRepository)
  await client.repositoryCheckoutIndex(firstRepository, [
    '-binary file',
    'missing',
  ])
  expect(await readFile(path.join(firstRepository, '-binary file'))).toEqual(
    binary
  )
  await unlink(path.join(firstRepository, '-binary file'))
  await client.repositoryCheckoutHeadPaths(firstRepository, ['-binary file'])
  expect(await readFile(path.join(firstRepository, '-binary file'))).toEqual(
    binary
  )
  await client.repositoryCheckoutHeadPaths(firstRepository, [])
  await client.repositoryRemoveIndexAll(firstRepository)
  expect(
    execFileSync('git', ['-C', firstRepository, 'ls-files'], {
      encoding: 'utf8',
    })
  ).toBe('')
  expect(await readFile(path.join(firstRepository, '-binary file'))).toEqual(
    binary
  )
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  await expect(
    client.repositoryCheckoutIndex(firstRepository, ['../outside'])
  ).rejects.toThrow()
  const encodedCommit = await client.repositoryRendererCommit(
    firstRepository,
    'HEAD'
  )
  const trailerMessage = 'Summary\n\nReviewed-by: Old\n'
  execFileSync('git', [
    '-C',
    firstRepository,
    'config',
    'trailer.ifexists',
    'replace',
  ])
  const trailerArgs = [
    'interpret-trailers',
    '--no-divider',
    '--trailer',
    'Reviewed-by=New',
  ]
  expect(
    await client.repositoryInterpretTrailers(
      firstRepository,
      trailerMessage,
      [{ token: 'Reviewed-by', value: 'New' }],
      false,
      false
    )
  ).toBe(
    execFileSync('git', ['-C', firstRepository, ...trailerArgs], {
      encoding: 'utf8',
      input: trailerMessage,
    })
  )
  expect(
    await client.repositoryInterpretTrailers(
      firstRepository,
      trailerMessage,
      [],
      true,
      false
    )
  ).toBe(
    execFileSync(
      'git',
      ['-C', firstRepository, 'interpret-trailers', '--parse'],
      { encoding: 'utf8', input: trailerMessage }
    )
  )
  await expect(
    client.repositoryInterpretTrailers(firstRepository, '\0', [], false, false)
  ).rejects.toThrow()
  const rootHead = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  expect(await client.repositoryRendererTagRefs(firstRepository)).toBe('')
  await client.mutateRepositoryTag(firstRepository, {
    method: 'tag_create_annotated',
    name: 'typed-tag',
    target: 'HEAD',
  })
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'cat-file', '-t', 'refs/tags/typed-tag'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe('tag')
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'rev-parse', 'refs/tags/typed-tag^{}'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe(rootHead)
  await expect(
    client.mutateRepositoryTag(firstRepository, {
      method: 'tag_create_annotated',
      name: 'typed-tag',
      target: 'HEAD',
    })
  ).rejects.toThrow(/already exists/i)
  const rootTree = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD^{tree}'],
    { encoding: 'utf8' }
  ).trim()
  const otherCommit = execFileSync(
    'git',
    [
      '-C',
      firstRepository,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit-tree',
      rootTree,
      '-m',
      'other',
    ],
    { encoding: 'utf8' }
  ).trim()
  await client.mutateRepositoryTag(firstRepository, {
    method: 'tag_create_annotated',
    name: 'release,comma',
    target: otherCommit,
  })
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'rev-parse', 'refs/tags/release,comma^{}'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe(otherCommit)
  await client.mutateRepositoryTag(firstRepository, {
    method: 'tag_create_annotated',
    name: 'typed-tag-two',
    target: 'HEAD',
  })
  const rootWithTags = Buffer.from(
    (await client.repositoryRendererCommit(firstRepository, 'HEAD'))!,
    'base64'
  ).toString('utf8')
  expect(rootWithTags).toContain('tag: typed-tag')
  expect(rootWithTags).toContain('tag: typed-tag-two')
  expect(
    Buffer.from(
      (await client.repositoryRendererCommit(firstRepository, otherCommit))!,
      'base64'
    ).toString('utf8')
  ).toContain('tag: release,comma')
  expect(await client.repositoryRendererTagRefs(firstRepository)).toContain(
    'refs/tags/release,comma^{}'
  )
  await client.mutateRepositoryTag(firstRepository, {
    method: 'tag_delete',
    name: 'release,comma',
  })
  await client.mutateRepositoryTag(firstRepository, {
    method: 'tag_delete',
    name: 'typed-tag-two',
  })
  await client.mutateRepositoryTag(firstRepository, {
    method: 'tag_delete',
    name: 'typed-tag',
  })
  await expect(
    client.mutateRepositoryTag(firstRepository, {
      method: 'tag_delete',
      name: 'typed-tag',
    })
  ).rejects.toThrow()
  expect(await client.repositoryRendererTagRefs(firstRepository)).toBe('')
  const rootIndex = await readFile(path.join(firstRepository, '.git', 'index'))
  const rootAmend = await client.repositorySelectedCommitPreview(
    firstRepository,
    { amend_head: rootHead }
  )
  expect(rootAmend.review).toMatchObject({
    staged_count: 1,
    files: [{ bytes: [...Buffer.from('-binary file')] }],
  })
  expect(await readFile(path.join(firstRepository, '.git', 'index'))).toEqual(
    rootIndex
  )
  execFileSync('git', ['-C', firstRepository, 'tag', 'lightweight'])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'tag',
    '-a',
    'annotated',
    '-m',
    'tag message',
  ])
  expect(await client.repositoryRendererTagRefs(firstRepository)).toBe(
    execFileSync('git', ['-C', firstRepository, 'show-ref', '--tags', '-d'], {
      encoding: 'utf8',
    })
  )
  const changedArgs = [
    'log',
    'HEAD',
    '-C',
    '-M',
    '-m',
    '-1',
    '--no-show-signature',
    '--first-parent',
    '--raw',
    '--format=format:',
    '--numstat',
    '-z',
    '--',
  ]
  expect(
    await client.repositoryRendererCommitChanges(firstRepository, 'HEAD')
  ).toBe(
    execFileSync('git', ['-C', firstRepository, ...changedArgs], {
      encoding: 'utf8',
    })
  )
  await expect(
    client.repositoryRendererCommitChanges(firstRepository, 'missing')
  ).rejects.toThrow()
  const commitDiffArgs = [
    'log',
    'HEAD',
    '-m',
    '-1',
    '--first-parent',
    '--patch-with-raw',
    '--format=',
    '-z',
    '--no-color',
    '--',
    ':(literal)-binary file',
  ]
  expect(
    Buffer.from(
      (await client.repositoryRendererCommitDiff(
        firstRepository,
        'HEAD',
        '-binary file',
        undefined,
        false
      )) as Uint8Array
    )
  ).toEqual(execFileSync('git', ['-C', firstRepository, ...commitDiffArgs]))
  await expect(
    client.repositoryRendererCommitDiff(
      firstRepository,
      'HEAD',
      '../outside',
      undefined,
      false
    )
  ).rejects.toThrow()
  execFileSync('git', [
    '-C',
    firstRepository,
    'tag',
    '-d',
    'lightweight',
    'annotated',
  ])
  const initialBranch = execFileSync(
    'git',
    ['-C', firstRepository, 'symbolic-ref', '--short', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  execFileSync('git', ['-C', firstRepository, 'checkout', '-qb', 'recent-old'])
  execFileSync('git', ['-C', firstRepository, 'branch', '-m', 'recent-new'])
  const branchLog = execFileSync(
    'git',
    [
      '-C',
      firstRepository,
      'log',
      '-g',
      '--no-abbrev-commit',
      '--pretty=oneline',
      'HEAD',
      '-n',
      '2500',
      '--',
    ],
    { encoding: 'utf8' }
  )
  expect(
    await client.repositoryRendererReflog(firstRepository, 'branches')
  ).toBe(branchLog)
  const cutoff = new Date('2000-01-01T00:00:00.000Z')
  const checkoutArgs = [
    'reflog',
    '--date=iso',
    `--after="${cutoff.toISOString()}"`,
    '--pretty=%H %gd %gs',
    '--grep-reflog=checkout: moving from .* to .*$',
    '--',
  ]
  expect(await client.repositoryBranchCheckouts(firstRepository, cutoff)).toBe(
    execFileSync('git', ['-C', firstRepository, ...checkoutArgs], {
      encoding: 'utf8',
    })
  )
  expect(
    await client.repositoryBranchCheckouts(
      firstRepository,
      new Date('2035-01-01T00:00:00.000Z')
    )
  ).toBe('')
  await expect(
    client.repositoryBranchCheckouts(
      firstRepository,
      new Date('2999-01-01T00:00:00.000Z')
    )
  ).rejects.toThrow()
  await writeFile(
    path.join(firstRepository, 'stash-fixture'),
    'stash content\n'
  )
  execFileSync('git', ['-C', firstRepository, 'add', '--', 'stash-fixture'])
  execFileSync('git', [
    '-C',
    firstRepository,
    'stash',
    'push',
    '-qm',
    '!!GitHub_Desktop<recent-new>',
  ])
  const stashLog = execFileSync(
    'git',
    [
      '-C',
      firstRepository,
      'log',
      '-g',
      '-z',
      '--format=%gD%x00%H%x00%gs%x00%T%x00%P',
      'refs/stash',
      '--',
    ],
    { encoding: 'utf8' }
  )
  expect(await client.repositoryRendererReflog(firstRepository, 'stash')).toBe(
    stashLog
  )
  execFileSync('git', ['-C', firstRepository, 'stash', 'drop', '-q'])
  execFileSync('git', [
    '-C',
    firstRepository,
    'update-ref',
    'refs/remotes/origin/main',
    initialBranch,
  ])
  await writeFile(
    path.join(firstRepository, 'history-fixture'),
    'second commit\n'
  )
  execFileSync('git', ['-C', firstRepository, 'add', '--', 'history-fixture'])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'second',
  ])
  const historyArgs = [
    'log',
    '--date=raw',
    '--max-count=1',
    '--skip=0',
    '-z',
    '--format=%H%x00%h%x00%s%x00%b%x00%an <%ae> %ad%x00%cn <%ce> %cd%x00%P%x00%(trailers:unfold,only)%x00%D',
    '--no-show-signature',
    '--no-color',
    '--not',
    '--remotes',
    '--not',
    '--end-of-options',
    'HEAD',
    '--',
  ]
  const expectedHistory = execFileSync('git', [
    '-C',
    firstRepository,
    ...historyArgs,
  ])
  const history = await client.repositoryRendererHistory(
    firstRepository,
    'HEAD',
    1,
    0,
    false,
    true
  )
  expect(Buffer.from(history!, 'base64')).toEqual(expectedHistory)
  const parentArgs = [
    'log',
    '--date=raw',
    '--max-count=2',
    '-z',
    '--format=%H%x00%h%x00%s%x00%b%x00%an <%ae> %ad%x00%cn <%ce> %cd%x00%P%x00%(trailers:unfold,only)%x00%D',
    '--no-show-signature',
    '--no-color',
    '--first-parent',
    '--end-of-options',
    'HEAD',
    '--',
  ]
  expect(
    Buffer.from(
      (await client.repositoryRendererHistory(
        firstRepository,
        'HEAD',
        2,
        undefined,
        true,
        false
      ))!,
      'base64'
    )
  ).toEqual(execFileSync('git', ['-C', firstRepository, ...parentArgs]))
  const rangeArgs = [...parentArgs]
  rangeArgs[rangeArgs.length - 2] = 'HEAD~1..HEAD'
  expect(
    Buffer.from(
      (await client.repositoryRendererHistory(
        firstRepository,
        'HEAD~1..HEAD',
        2,
        undefined,
        true,
        false
      ))!,
      'base64'
    )
  ).toEqual(execFileSync('git', ['-C', firstRepository, ...rangeArgs]))
  await expect(
    client.repositoryRendererHistory(
      firstRepository,
      'missing',
      1,
      0,
      false,
      false
    )
  ).resolves.toBeNull()
  execFileSync('git', [
    '-C',
    firstRepository,
    'update-ref',
    '-d',
    'refs/remotes/origin/main',
  ])
  execFileSync('git', ['-C', firstRepository, 'checkout', '-q', initialBranch])
  execFileSync('git', ['-C', firstRepository, 'branch', '-D', 'recent-new'])
  return { encodedCommit, binary, rootHead }
}

export type IIndexAndHistoryOutput = Awaited<
  ReturnType<typeof runIndexAndHistoryPhase>
>
