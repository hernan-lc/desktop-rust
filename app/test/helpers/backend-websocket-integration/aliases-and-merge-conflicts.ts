import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { bounded } from '../backend-websocket-harness'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IStartedBackendWebSocketState } from './session'

type IAliasesAndMergeConflictsInput = Pick<IBridgeStartupOutput, 'client'> &
  Pick<
    IRepositoryInitializationOutput,
    'firstRepository' | 'secondRepository'
  > & { readonly state: IStartedBackendWebSocketState }

export async function runAliasesAndMergeConflictsPhase({
  state,
  firstRepository,
  client,
  secondRepository,
}: IAliasesAndMergeConflictsInput) {
  const alias = path.join(state.directory, 'repository alias')
  await symlink(firstRepository, alias, 'dir')
  await expect(client.directoryExists(alias)).resolves.toBe(true)
  await expect(
    client.directoryExists(path.join(firstRepository, '.git', 'HEAD'))
  ).resolves.toBe(false)
  await expect(
    client.pathExists(path.join(firstRepository, '.git', 'HEAD'))
  ).resolves.toBe(true)
  await mkdir(path.join(firstRepository, 'nested'))
  await expect(
    client.canonicalMutationPath(path.join(alias, 'nested', 'new', 'deep'))
  ).resolves.toBe(path.join(firstRepository, 'nested', 'new', 'deep'))
  const nestedAlias = path.join(state.directory, 'nested alias')
  await symlink(path.join(firstRepository, 'nested'), nestedAlias, 'dir')
  await expect(
    client.canonicalMutationPath(`${nestedAlias}/../.git/HEAD`)
  ).resolves.toBe(path.join(firstRepository, '.git', 'HEAD'))
  await expect(
    client.canonicalMutationPath(`${state.directory}/absent/.`)
  ).resolves.toBe(state.directory)
  await expect(
    client.canonicalMutationPath(
      path.join(firstRepository, '.git', 'HEAD', 'child')
    )
  ).rejects.toBeDefined()
  await expect(
    client.repositoryType(path.join(alias, 'nested'))
  ).resolves.toEqual({
    kind: 'regular',
    topLevelWorkingDirectory: alias,
    gitDir: path.join(firstRepository, '.git'),
  })
  expect(await client.repositoryBranches(alias, ['refs/heads'])).toHaveLength(1)
  await expect(
    client.repositoryBranches(path.join(firstRepository, '.git'), [
      'refs/heads',
    ])
  ).rejects.toThrow()
  await expect(
    client.repositoryBranches('relative', ['refs/heads'])
  ).rejects.toThrow()
  execFileSync('git', ['-C', firstRepository, 'branch', 'topic'])
  const pointed = await bounded(
    client.branchesPointingAt(firstRepository, 'HEAD')
  )
  expect(pointed).toContain('topic')
  expect(pointed).toHaveLength(2)
  await expect(
    client.branchesPointingAt(firstRepository, 'missing')
  ).resolves.toBeNull()
  expect(
    await bounded(client.mergedRepositoryBranches(firstRepository, 'HEAD'))
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ref: 'refs/heads/topic' }),
    ])
  )
  await expect(
    client.repositoryAheadBehind(firstRepository, 'HEAD...HEAD')
  ).resolves.toEqual({ ahead: 0, behind: 0 })
  await expect(
    client.repositoryAheadBehind(firstRepository, 'missing...HEAD')
  ).resolves.toBeNull()
  await expect(
    client.repositoryRevisionList(firstRepository, 'HEAD')
  ).resolves.toContain('initial')
  await expect(
    client.repositoryRevisionList(firstRepository, 'missing..HEAD')
  ).resolves.toBeNull()
  await expect(
    client.repositoryHasMergeCommits(firstRepository, 'HEAD')
  ).resolves.toBe(false)
  execFileSync('git', ['-C', firstRepository, 'switch', '-q', 'topic'])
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
    'topic commit',
  ])
  execFileSync('git', ['-C', firstRepository, 'switch', '-q', '-'])
  await expect(
    client.repositoryAheadBehind(firstRepository, 'HEAD...topic')
  ).resolves.toEqual({ ahead: 0, behind: 1 })
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'merge',
    '--no-ff',
    '-m',
    'merge topic',
    'topic',
  ])
  await expect(
    client.repositoryHasMergeCommits(firstRepository, 'HEAD')
  ).resolves.toBe(true)
  await writeFile(path.join(firstRepository, 'conflict.txt'), 'base\n')
  await writeFile(path.join(firstRepository, 'binary.dat'), Buffer.from([0, 1]))
  await writeFile(
    path.join(firstRepository, '.gitattributes'),
    'binary.dat merge=binary\n'
  )
  execFileSync('git', [
    '-C',
    firstRepository,
    'add',
    '--',
    'conflict.txt',
    'binary.dat',
    '.gitattributes',
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'base',
  ])
  execFileSync('git', ['-C', firstRepository, 'switch', '-qc', 'conflicting'])
  await writeFile(path.join(firstRepository, 'conflict.txt'), 'side\n')
  await writeFile(path.join(firstRepository, 'binary.dat'), Buffer.from([0, 2]))
  execFileSync('git', [
    '-C',
    firstRepository,
    'add',
    '--',
    'conflict.txt',
    'binary.dat',
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'side',
  ])
  execFileSync('git', ['-C', firstRepository, 'switch', '-q', '-'])
  await writeFile(path.join(firstRepository, 'conflict.txt'), 'main\n')
  await writeFile(path.join(firstRepository, 'binary.dat'), Buffer.from([0, 3]))
  execFileSync('git', [
    '-C',
    firstRepository,
    'add',
    '--',
    'conflict.txt',
    'binary.dat',
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'main',
  ])
  const mergeRequest = {
    source_ref: 'refs/heads/conflicting',
    source_head: execFileSync(
      'git',
      ['-C', firstRepository, 'rev-parse', 'refs/heads/conflicting'],
      { encoding: 'utf8' }
    ).trim(),
    current_ref: execFileSync(
      'git',
      ['-C', firstRepository, 'symbolic-ref', 'HEAD'],
      { encoding: 'utf8' }
    ).trim(),
    current_head: execFileSync(
      'git',
      ['-C', firstRepository, 'rev-parse', 'HEAD'],
      { encoding: 'utf8' }
    ).trim(),
    squash: false,
    no_verify: false,
  }
  await expect(
    client.startRepositoryMerge(firstRepository, {
      ...mergeRequest,
      source_head: '0'.repeat(40),
    })
  ).rejects.toThrow()
  await expect(
    client.startRepositoryMerge(firstRepository, mergeRequest)
  ).resolves.toBe('conflict')
  const conflict = await client.repositoryConflictDetails(
    firstRepository,
    'merge'
  )
  expect(conflict.check).toContain('conflict.txt:')
  expect(conflict.check).toContain('leftover conflict marker')
  expect(conflict.attributes).toContain('conflict.txt\0merge\0')
  expect(conflict.attributes).toContain('binary.dat\0merge\0binary\0')
  await expect(
    client.repositoryResolveManualConflict(
      firstRepository,
      'conflict.txt',
      'ours',
      { ours: true, theirs: false }
    )
  ).rejects.toMatchObject({ code: 'conflict_changed' })
  await client.repositoryResolveManualConflict(
    firstRepository,
    'conflict.txt',
    'ours',
    { ours: true, theirs: true }
  )
  expect(
    await readFile(path.join(firstRepository, 'conflict.txt'), 'utf8')
  ).toBe('main\n')
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'ls-files', '--unmerged', '--', 'conflict.txt'],
      { encoding: 'utf8' }
    )
  ).toBe('')
  await expect(
    client.abortRepositoryGitOperation(firstRepository, 'rebase')
  ).rejects.toMatchObject({ retryable: false })
  await client.abortRepositoryGitOperation(firstRepository, 'merge')
  expect(
    await readFile(
      path.join(firstRepository, '.git', 'MERGE_HEAD'),
      'utf8'
    ).catch(() => null)
  ).toBeNull()
  expect(
    await readFile(path.join(firstRepository, 'conflict.txt'), 'utf8')
  ).toBe('main\n')
  expect(() =>
    execFileSync(
      'git',
      [
        '-C',
        firstRepository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'merge',
        'conflicting',
      ],
      { stdio: 'pipe' }
    )
  ).toThrow()
  await writeFile(path.join(firstRepository, 'conflict.txt'), 'resolved\n')
  execFileSync('git', [
    '-C',
    firstRepository,
    'add',
    '--',
    'conflict.txt',
    'binary.dat',
  ])
  const mergeOutput = await client.finishRepositoryMergeCommit(firstRepository)
  expect(mergeOutput).toContain(']')
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'rev-list', '--parents', '-n', '1', 'HEAD'],
      { encoding: 'utf8' }
    )
      .trim()
      .split(' ')
  ).toHaveLength(3)
  const squashHead = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  const squashBranch = execFileSync(
    'git',
    ['-C', firstRepository, 'symbolic-ref', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await writeFile(path.join(firstRepository, '.git', 'SQUASH_MSG'), 'squash\n')
  await writeFile(path.join(firstRepository, 'conflict.txt'), 'changed\n')
  await expect(
    client.abortRepositorySquashMerge(
      firstRepository,
      squashHead,
      'refs/heads/wrong'
    )
  ).rejects.toMatchObject({ retryable: false })
  expect(
    await readFile(path.join(firstRepository, 'conflict.txt'), 'utf8')
  ).toBe('changed\n')
  await client.abortRepositorySquashMerge(
    firstRepository,
    squashHead,
    squashBranch
  )
  expect(
    await readFile(path.join(firstRepository, 'conflict.txt'), 'utf8')
  ).toBe('resolved\n')
  expect(
    await readFile(
      path.join(firstRepository, '.git', 'SQUASH_MSG'),
      'utf8'
    ).catch(() => null)
  ).toBeNull()
  await bounded(client.request('init_repository', { path: secondRepository }))
  return { alias }
}

export type IAliasesAndMergeConflictsOutput = Awaited<
  ReturnType<typeof runAliasesAndMergeConflictsPhase>
>
