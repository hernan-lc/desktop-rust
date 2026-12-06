import { execFileSync, spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { bounded } from '../backend-websocket-harness'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IIndexAndHistoryOutput } from './index-and-history'
import type { IWorktreesBlobsAndStashOutput } from './worktrees-blobs-and-stash'

type IRebaseResetAndBranchesInput = Pick<IBridgeStartupOutput, 'client'> &
  Pick<IRepositoryInitializationOutput, 'firstRepository'> &
  Pick<IIndexAndHistoryOutput, 'binary'> &
  Pick<IWorktreesBlobsAndStashOutput, 'branchHead'>

export async function runRebaseResetAndBranchesPhase({
  firstRepository,
  branchHead,
  client,
  binary,
}: IRebaseResetAndBranchesInput) {
  execFileSync('git', ['-C', firstRepository, 'switch', '-qc', 'rebase-source'])
  await writeFile(path.join(firstRepository, '-binary file'), 'source rebase\n')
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
    'rebase source',
  ])
  const rebaseTarget = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  execFileSync('git', [
    '-C',
    firstRepository,
    'switch',
    '-q',
    branchHead.replace(/^refs\/heads\//, ''),
  ])
  execFileSync('git', ['-C', firstRepository, 'switch', '-qc', 'rebase-base'])
  await writeFile(path.join(firstRepository, '-binary file'), 'base rebase\n')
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
    'rebase base',
  ])
  const rebaseBase = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  execFileSync('git', ['-C', firstRepository, 'switch', '-q', 'rebase-source'])
  const rebaseRequest = {
    base_ref: 'refs/heads/rebase-base',
    base_head: rebaseBase,
    target_ref: 'refs/heads/rebase-source',
    target_head: rebaseTarget,
    current_head: rebaseTarget,
    current_branch: 'refs/heads/rebase-source',
  }
  await expect(
    client.startRepositoryRebase(firstRepository, {
      ...rebaseRequest,
      target_head: '0'.repeat(40),
    })
  ).rejects.toThrow()
  await expect(
    client.startRepositoryRebase(firstRepository, rebaseRequest)
  ).resolves.toBe('conflict')
  await expect(
    client.continueRepositoryRebase(firstRepository, rebaseTarget, false, false)
  ).rejects.toThrow()
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'resolved rebase\n'
  )
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  await expect(
    client.continueRepositoryRebase(
      firstRepository,
      '0'.repeat(40),
      false,
      false
    )
  ).rejects.toThrow()
  await expect(
    client.continueRepositoryRebase(firstRepository, rebaseTarget, false, false)
  ).resolves.toBe('complete')
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('resolved rebase\n')
  expect(await client.repositoryRebaseState(firstRepository)).toBeNull()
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
    'rebase-source',
    'rebase-base',
  ])
  execFileSync('git', ['-C', firstRepository, 'switch', '-qc', 'reset-test'])
  const resetTarget = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await writeFile(path.join(firstRepository, '-binary file'), 'reset commit\n')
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
    'reset commit',
  ])
  const resetHead = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'local reset content\n'
  )
  const resetRequest = {
    target: resetTarget,
    head: resetHead,
    branch: 'refs/heads/reset-test',
    undo: true,
  }
  await expect(
    client.mixedResetRepository(firstRepository, {
      ...resetRequest,
      target: resetHead,
    })
  ).rejects.toThrow()
  await client.mixedResetRepository(firstRepository, resetRequest)
  expect(
    execFileSync('git', ['-C', firstRepository, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  ).toBe(resetTarget)
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('local reset content\n')
  await writeFile(path.join(firstRepository, '-binary file'), binary)
  execFileSync('git', [
    '-C',
    firstRepository,
    'switch',
    '-q',
    branchHead.replace(/^refs\/heads\//, ''),
  ])
  execFileSync('git', ['-C', firstRepository, 'branch', '-D', 'reset-test'])
  expect(
    spawnSync('git', [
      '-C',
      firstRepository,
      'config',
      '--get',
      'branch.new-from-remote.remote',
    ]).status
  ).toBe(1)
  execFileSync('git', [
    '-C',
    firstRepository,
    'remote',
    'add',
    'typed-test',
    'https://example.invalid/repo',
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    'update-ref',
    'refs/remotes/typed-test/main',
    'HEAD',
  ])
  await client.createRepositoryBranch(
    firstRepository,
    'new-tracking',
    'typed-test/main',
    false
  )
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'config', '--get', 'branch.new-tracking.remote'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe('typed-test')
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'config', '--get', 'branch.new-tracking.merge'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe('refs/heads/main')
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'saved branch changes'
  )
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'stash',
    'push',
    '-m',
    '!!GitHub_Desktop<new-tracking>',
    '--',
    '-binary file',
  ])
  const savedTree = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'stash@{0}^{tree}'],
    { encoding: 'utf8' }
  ).trim()
  const trackingTip = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'new-tracking'],
    { encoding: 'utf8' }
  ).trim()
  await expect(
    client.renameRepositoryBranch(
      firstRepository,
      'new-tracking',
      'renamed-tracking',
      '0'.repeat(40)
    )
  ).rejects.toMatchObject({ code: 'branch_changed' })
  await client.renameRepositoryBranch(
    firstRepository,
    'new-tracking',
    'renamed-tracking',
    trackingTip
  )
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'rev-parse', 'stash@{0}^{tree}'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe(savedTree)
  expect(
    execFileSync('git', ['-C', firstRepository, 'stash', 'list'], {
      encoding: 'utf8',
    })
  ).toContain('!!GitHub_Desktop<renamed-tracking>')
  expect(
    execFileSync(
      'git',
      [
        '-C',
        firstRepository,
        'config',
        '--get',
        'branch.renamed-tracking.remote',
      ],
      { encoding: 'utf8' }
    ).trim()
  ).toBe('typed-test')
  execFileSync('git', ['-C', firstRepository, 'stash', 'drop', 'stash@{0}'])
  const branchTip = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'new-from-remote'],
    { encoding: 'utf8' }
  ).trim()
  await expect(
    client.deleteRepositoryBranch(
      firstRepository,
      'new-from-remote',
      '0'.repeat(40)
    )
  ).rejects.toMatchObject({ code: 'branch_changed' })
  await client.deleteRepositoryBranch(
    firstRepository,
    'new-from-remote',
    branchTip
  )
  expect(
    spawnSync('git', [
      '-C',
      firstRepository,
      'show-ref',
      '--verify',
      '--quiet',
      'refs/heads/new-from-remote',
    ]).status
  ).toBe(1)
  expect(
    execFileSync(
      'git',
      [
        '-C',
        firstRepository,
        'for-each-ref',
        '--format=%(objectname)',
        'refs/desktop/deleted-branches/',
      ],
      { encoding: 'utf8' }
    )
  ).toContain(branchTip)
  execFileSync('git', [
    '-C',
    firstRepository,
    'branch',
    '-D',
    'renamed-tracking',
  ])
  execFileSync('git', ['-C', firstRepository, 'remote', 'remove', 'typed-test'])
  expect(
    Buffer.from(
      (await client.repositoryBlobPrefix(
        firstRepository,
        '--remote/base',
        '-binary file',
        4
      ))!,
      'base64'
    )
  ).toEqual(binary.subarray(0, 4))
  expect(
    Buffer.from(
      (await client.repositoryBlobPrefix(
        firstRepository,
        ':0',
        '-binary file',
        4
      ))!,
      'base64'
    )
  ).toEqual(binary.subarray(0, 4))
  await expect(
    client.repositoryBlobPrefix(firstRepository, 'missing', '-binary file', 4)
  ).rejects.toThrow()
  await expect(
    client.repositoryBlobPrefix(firstRepository, 'HEAD', '../outside', 4)
  ).rejects.toThrow()
  const firstSnapshot = (await bounded(client.snapshot())) as {
    root_id: string
  }
  const headForMerge = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  expect(await client.repositorySubmoduleStatus(firstRepository)).toBe(
    execFileSync('git', ['-C', firstRepository, 'submodule', 'status', '--'], {
      encoding: 'utf8',
    })
  )
  return { headForMerge, firstSnapshot }
}

export type IRebaseResetAndBranchesOutput = Awaited<
  ReturnType<typeof runRebaseResetAndBranchesPhase>
>
