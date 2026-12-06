import { execFileSync } from 'node:child_process'
import { readFile, writeFile, unlink, rename } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IIndexAndHistoryOutput } from './index-and-history'
import type { IStartedBackendWebSocketState } from './session'

type IWorktreesBlobsAndStashInput = Pick<IBridgeStartupOutput, 'client'> &
  Pick<IRepositoryInitializationOutput, 'firstRepository'> &
  Pick<IIndexAndHistoryOutput, 'encodedCommit' | 'binary'> & {
    readonly state: IStartedBackendWebSocketState
  }

export async function runWorktreesBlobsAndStashPhase({
  state,
  firstRepository,
  client,
  encodedCommit,
  binary,
}: IWorktreesBlobsAndStashInput) {
  const linked = path.join(state.directory, 'linked\nworktree')
  execFileSync('git', [
    '-C',
    firstRepository,
    'worktree',
    'add',
    '--detach',
    '-q',
    linked,
    'HEAD',
  ])
  const linkedGitDir = execFileSync(
    'git',
    ['-C', linked, 'rev-parse', '--absolute-git-dir'],
    { encoding: 'utf8' }
  ).trim()
  const protectedLinked = await client.repositoryProtectedResources(linked)
  expect(protectedLinked.paths).toEqual(
    expect.arrayContaining([
      linked,
      linkedGitDir,
      path.join(firstRepository, '.git'),
    ])
  )
  const shared = path.join(state.directory, 'shared-clone')
  execFileSync('git', ['clone', '-q', '--shared', firstRepository, shared])
  const protectedShared = await client.repositoryProtectedResources(shared)
  expect(protectedShared.objectDirectories).toContain(
    path.join(firstRepository, '.git', 'objects')
  )
  await expect(
    client.repositoryProtectedResources('relative')
  ).rejects.toThrow()
  execFileSync('git', [
    '-C',
    firstRepository,
    'worktree',
    'lock',
    '--reason',
    'test reason',
    linked,
  ])
  const worktrees = await client.repositoryWorktrees(firstRepository)
  expect(worktrees).toEqual([
    expect.objectContaining({
      path: firstRepository,
      type: 'main',
      isDetached: false,
    }),
    expect.objectContaining({
      path: linked,
      type: 'linked',
      isDetached: true,
      isLocked: true,
      isPrunable: false,
    }),
  ])
  execFileSync('git', ['-C', firstRepository, 'worktree', 'unlock', linked])
  const temporarilyMoved = path.join(state.directory, 'temporarily-moved')
  await rename(linked, temporarilyMoved)
  expect(await client.repositoryWorktrees(firstRepository)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: linked, isPrunable: true }),
    ])
  )
  expect(await client.repositoryWorktrees(linkedGitDir, true)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: firstRepository, type: 'main' }),
      expect.objectContaining({ path: linked, isPrunable: true }),
    ])
  )
  await expect(client.repositoryWorktrees('relative', true)).rejects.toThrow()
  await rename(temporarilyMoved, linked)
  execFileSync('git', ['-C', firstRepository, 'worktree', 'remove', linked])
  await expect(client.repositoryWorktrees(linkedGitDir, true)).rejects.toThrow()
  expect(Buffer.from(encodedCommit!, 'base64').toString('utf8')).toContain(
    'initial'
  )
  await expect(
    client.repositoryRendererCommit(firstRepository, 'missing')
  ).resolves.toBeNull()
  const blob = await client.repositoryBlobPrefix(
    firstRepository,
    'HEAD',
    '-binary file',
    1024
  )
  expect(Buffer.from(blob!, 'base64')).toEqual(binary.subarray(0, 1024))
  const chunks: Buffer[] = []
  let blobOid: string | null = null
  for (let offset = 0; offset < binary.length; offset += 1024 * 1024) {
    const chunk = await client.repositoryBlobChunk(
      firstRepository,
      'HEAD',
      '-binary file',
      offset,
      1024 * 1024,
      blobOid
    )
    expect(chunk).not.toBeNull()
    expect(chunk!.size).toBe(binary.length)
    blobOid = chunk!.oid
    chunks.push(Buffer.from(chunk!.data, 'base64'))
  }
  expect(Buffer.concat(chunks)).toEqual(binary)
  await expect(
    client.repositoryBlobChunk(
      firstRepository,
      'HEAD',
      '-binary file',
      0,
      1024,
      '0'.repeat(40)
    )
  ).rejects.toThrow()
  expect(
    await client.repositoryBlobChunk(
      firstRepository,
      'HEAD',
      'missing',
      0,
      1024,
      null
    )
  ).toBeNull()
  const indexBlob = await client.repositoryBlobChunk(
    firstRepository,
    ':0',
    '-binary file',
    0,
    1024,
    null
  )
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'new index content'
  )
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  await expect(
    client.repositoryBlobChunk(
      firstRepository,
      ':0',
      '-binary file',
      1024,
      1024,
      indexBlob!.oid
    )
  ).rejects.toThrow()
  await writeFile(path.join(firstRepository, '-binary file'), binary)
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  expect(
    await client.repositoryBlobPrefix(
      firstRepository,
      'HEAD',
      '-binary file',
      0
    )
  ).toBe('')
  expect(
    await client.repositoryBlobPrefix(firstRepository, 'HEAD', 'missing', 1024)
  ).toBeNull()
  expect(
    Buffer.from(
      (await client.repositoryBlobPrefix(
        firstRepository,
        '',
        '-binary file',
        4
      ))!,
      'base64'
    )
  ).toEqual(binary.subarray(0, 4))
  execFileSync('git', [
    '-C',
    firstRepository,
    'update-ref',
    'refs/remotes/--remote/base',
    'HEAD',
  ])
  const branchHead = execFileSync(
    'git',
    ['-C', firstRepository, 'symbolic-ref', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  const stashFile = path.join(firstRepository, 'saved-untracked.txt')
  await writeFile(stashFile, 'saved untracked content\n')
  execFileSync('git', [
    '-C',
    firstRepository,
    'add',
    '--',
    'saved-untracked.txt',
  ])
  expect(await client.saveDesktopStash(firstRepository, '--remote/base')).toBe(
    true
  )
  const savedStash = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'stash@{0}'],
    { encoding: 'utf8' }
  ).trim()
  expect(
    execFileSync('git', ['-C', firstRepository, 'stash', 'list'], {
      encoding: 'utf8',
    })
  ).toContain('!!GitHub_Desktop<--remote/base>')
  expect(await client.repositoryStashChanges(firstRepository, savedStash)).toBe(
    execFileSync(
      'git',
      [
        '-C',
        firstRepository,
        'stash',
        'show',
        savedStash,
        '--raw',
        '--numstat',
        '-z',
        '--format=format:',
        '--no-show-signature',
        '--',
      ],
      { encoding: 'utf8' }
    )
  )
  await expect(
    client.repositoryStashChanges(firstRepository, 'HEAD')
  ).rejects.toMatchObject({ code: 'invalid_request' })
  await client.mutateDesktopStash(firstRepository, savedStash, 'pop')
  expect(await readFile(stashFile, 'utf8')).toBe('saved untracked content\n')
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'diff', '--cached', '--name-only'],
      { encoding: 'utf8' }
    )
  ).toContain('saved-untracked.txt')
  execFileSync('git', [
    '-C',
    firstRepository,
    'reset',
    '-q',
    'HEAD',
    '--',
    'saved-untracked.txt',
  ])
  await unlink(stashFile)
  const beforeConflict = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  execFileSync('git', [
    '-C',
    firstRepository,
    'switch',
    '-qc',
    'stash-conflict-test',
  ])
  await writeFile(path.join(firstRepository, '-binary file'), 'saved side\n')
  expect(
    await client.saveDesktopStash(firstRepository, 'stash-conflict-test')
  ).toBe(true)
  const conflictStash = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'stash@{0}'],
    { encoding: 'utf8' }
  ).trim()
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'committed side\n'
  )
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'stash conflict',
  ])
  await client.mutateDesktopStash(firstRepository, conflictStash, 'pop')
  expect(
    execFileSync('git', ['-C', firstRepository, 'ls-files', '--unmerged'], {
      encoding: 'utf8',
    })
  ).not.toBe('')
  expect(
    execFileSync('git', ['-C', firstRepository, 'rev-parse', 'stash@{0}'], {
      encoding: 'utf8',
    }).trim()
  ).toBe(conflictStash)
  execFileSync('git', [
    '-C',
    firstRepository,
    'reset',
    '--hard',
    '-q',
    beforeConflict,
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    'switch',
    '-q',
    branchHead.replace(/^refs\/heads\//, ''),
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    'branch',
    '-D',
    'stash-conflict-test',
  ])
  execFileSync('git', ['-C', firstRepository, 'stash', 'drop', '-q'])
  return { branchHead }
}

export type IWorktreesBlobsAndStashOutput = Awaited<
  ReturnType<typeof runWorktreesBlobsAndStashPhase>
>
