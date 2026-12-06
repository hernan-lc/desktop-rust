import { execFileSync, spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IIndexAndHistoryOutput } from './index-and-history'
import type { IWorktreesBlobsAndStashOutput } from './worktrees-blobs-and-stash'

type IBranchCheckoutAndPicksInput = Pick<IBridgeStartupOutput, 'client'> &
  Pick<IRepositoryInitializationOutput, 'firstRepository'> &
  Pick<IIndexAndHistoryOutput, 'rootHead' | 'binary'> &
  Pick<IWorktreesBlobsAndStashOutput, 'branchHead'>

export async function runBranchCheckoutAndPicksPhase({
  client,
  firstRepository,
  branchHead,
  rootHead,
  binary,
}: IBranchCheckoutAndPicksInput) {
  await client.createRepositoryBranch(
    firstRepository,
    'new-from-remote',
    '--remote/base',
    true
  )
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'rev-parse', 'new-from-remote'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe(
    execFileSync('git', ['-C', firstRepository, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  )
  expect(
    execFileSync('git', ['-C', firstRepository, 'symbolic-ref', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  ).toBe(branchHead)
  const switchTip = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'carry local changes\n'
  )
  const switchReview = await client.reviewBranchCheckout(
    firstRepository,
    'refs/heads/new-from-remote',
    switchTip
  )
  expect(switchReview.dirty).toBe(true)
  await client.checkoutReviewedBranch(
    firstRepository,
    'refs/heads/new-from-remote',
    switchReview.basis,
    'MoveToNewBranch',
    false
  )
  expect(
    execFileSync('git', ['-C', firstRepository, 'symbolic-ref', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  ).toBe('refs/heads/new-from-remote')
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('carry local changes\n')
  const returnReview = await client.reviewBranchCheckout(
    firstRepository,
    branchHead,
    switchTip
  )
  await client.checkoutReviewedBranch(
    firstRepository,
    branchHead,
    returnReview.basis,
    'MoveToNewBranch',
    false
  )
  await client.checkoutDirectBranch(
    firstRepository,
    'refs/heads/new-from-remote',
    switchTip,
    false
  )
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('carry local changes\n')
  await client.checkoutDirectBranch(
    firstRepository,
    branchHead,
    switchTip,
    false
  )
  await client.checkoutDetachedCommit(firstRepository, rootHead, false)
  expect(
    spawnSync('git', ['-C', firstRepository, 'symbolic-ref', '--quiet', 'HEAD'])
      .status
  ).toBe(1)
  expect(
    execFileSync('git', ['-C', firstRepository, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  ).toBe(rootHead)
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('carry local changes\n')
  await client.checkoutDirectBranch(
    firstRepository,
    branchHead,
    switchTip,
    false
  )
  await writeFile(path.join(firstRepository, '-binary file'), binary)
  execFileSync('git', [
    '-C',
    firstRepository,
    'switch',
    '-qc',
    'checkout-conflict-test',
  ])
  await writeFile(path.join(firstRepository, '-binary file'), 'target change\n')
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
    'checkout target',
  ])
  const conflictTip = execFileSync(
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
  await writeFile(path.join(firstRepository, '-binary file'), 'local change\n')
  await expect(
    client.checkoutDirectBranch(
      firstRepository,
      'refs/heads/checkout-conflict-test',
      conflictTip,
      false
    )
  ).rejects.toThrow()
  await expect(
    client.checkoutDetachedCommit(firstRepository, conflictTip, false)
  ).rejects.toThrow()
  expect(
    execFileSync('git', ['-C', firstRepository, 'symbolic-ref', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  ).toBe(branchHead)
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('local change\n')
  expect(
    execFileSync('git', ['-C', firstRepository, 'stash', 'list'], {
      encoding: 'utf8',
    })
  ).toBe('')
  await writeFile(path.join(firstRepository, '-binary file'), binary)
  execFileSync('git', [
    '-C',
    firstRepository,
    'branch',
    '-D',
    'checkout-conflict-test',
  ])
  execFileSync('git', ['-C', firstRepository, 'switch', '-qc', 'revert-test'])
  await writeFile(path.join(firstRepository, '-binary file'), 'selected\n')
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
    'selected change',
  ])
  const revertTarget = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await client.revertReviewedCommit(firstRepository, revertTarget, {
    head: revertTarget,
    branch: 'refs/heads/revert-test',
    merge: false,
  })
  expect(await readFile(path.join(firstRepository, '-binary file'))).toEqual(
    binary
  )
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'selected again\n'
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
    'selected again',
  ])
  const conflictRevert = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await writeFile(path.join(firstRepository, '-binary file'), 'newer change\n')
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
    'newer change',
  ])
  const revertHead = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await expect(
    client.revertReviewedCommit(firstRepository, conflictRevert, {
      head: revertHead,
      branch: 'refs/heads/revert-test',
      merge: false,
    })
  ).rejects.toMatchObject({ code: 'revert_conflict' })
  expect(
    execFileSync('git', ['-C', firstRepository, 'ls-files', '--unmerged'], {
      encoding: 'utf8',
    })
  ).not.toBe('')
  expect(
    execFileSync('git', ['-C', firstRepository, 'rev-parse', 'REVERT_HEAD'], {
      encoding: 'utf8',
    }).trim()
  ).toBe(conflictRevert)
  execFileSync('git', ['-C', firstRepository, 'revert', '--abort'])
  execFileSync('git', [
    '-C',
    firstRepository,
    'switch',
    '-q',
    branchHead.replace(/^refs\/heads\//, ''),
  ])
  execFileSync('git', ['-C', firstRepository, 'branch', '-D', 'revert-test'])
  execFileSync('git', ['-C', firstRepository, 'switch', '-qc', 'pick-source'])
  await writeFile(path.join(firstRepository, '-binary file'), 'pick source\n')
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
    'pick source',
  ])
  const pickTarget = execFileSync(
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
  execFileSync('git', [
    '-C',
    firstRepository,
    'switch',
    '-qc',
    'pick-destination',
  ])
  await writeFile(
    path.join(firstRepository, '-binary file'),
    'pick destination\n'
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
    'pick destination',
  ])
  const pickDestination = execFileSync(
    'git',
    ['-C', firstRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await expect(
    client.startRepositoryCherryPick(firstRepository, [pickTarget], {
      head: '0'.repeat(40),
      branch: 'refs/heads/pick-destination',
    })
  ).rejects.toThrow()
  await expect(
    client.startRepositoryCherryPick(firstRepository, [pickTarget], {
      head: pickDestination,
      branch: 'refs/heads/pick-destination',
    })
  ).resolves.toBe('conflict')
  await expect(
    client.continueRepositoryCherryPick(firstRepository, pickTarget, false)
  ).rejects.toThrow()
  await writeFile(path.join(firstRepository, '-binary file'), 'resolved pick\n')
  execFileSync('git', ['-C', firstRepository, 'add', '--', '-binary file'])
  await expect(
    client.continueRepositoryCherryPick(firstRepository, '0'.repeat(40), false)
  ).rejects.toThrow()
  await expect(
    client.continueRepositoryCherryPick(firstRepository, pickTarget, false)
  ).resolves.toBe('complete')
  expect(
    await readFile(path.join(firstRepository, '-binary file'), 'utf8')
  ).toBe('resolved pick\n')
  expect(
    spawnSync('git', [
      '-C',
      firstRepository,
      'rev-parse',
      '--verify',
      '--quiet',
      'CHERRY_PICK_HEAD',
    ]).status
  ).toBe(1)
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
    'pick-destination',
    'pick-source',
  ])
}
