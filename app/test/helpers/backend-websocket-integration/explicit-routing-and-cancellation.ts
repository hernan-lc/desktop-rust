import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { expect } from 'vitest'
import { bounded, waitFor } from '../backend-websocket-harness'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IRebaseResetAndBranchesOutput } from './rebase-reset-and-branches'
import type { ISubmodulesAndSelectedChangesOutput } from './submodules-and-selected-changes'
import type { IAliasesAndMergeConflictsOutput } from './aliases-and-merge-conflicts'

type IExplicitRoutingAndCancellationInput = Pick<
  IBridgeStartupOutput,
  'client' | 'marker'
> &
  Pick<IRepositoryInitializationOutput, 'firstRepository'> &
  Pick<IRebaseResetAndBranchesOutput, 'firstSnapshot'> &
  Pick<ISubmodulesAndSelectedChangesOutput, 'undoId'> &
  Pick<IAliasesAndMergeConflictsOutput, 'alias'>

export async function runExplicitRoutingAndCancellationPhase({
  client,
  firstRepository,
  undoId,
  alias,
  firstSnapshot,
  marker,
}: IExplicitRoutingAndCancellationInput) {
  // Explicit-path operations name the intended repository in each request;
  // initializing another repository must not change their routing.
  expect(await client.repositoryDiscardHistory(firstRepository)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ purpose: 'conflict_choice' }),
    ])
  )
  const undoError = await client
    .undoRepositoryDiscard(firstRepository, undoId)
    .then(
      () => null,
      error => error
    )
  expect(undoError).toBeDefined()
  expect(undoError).not.toMatchObject({ code: 'repository_changed' })
  const forgetError = await client
    .forgetRepositoryDiscard(firstRepository, undoId)
    .then(
      () => null,
      error => error
    )
  expect(forgetError).toBeDefined()
  expect(forgetError).not.toMatchObject({ code: 'repository_changed' })
  expect(
    await client.repositoryGitIdentityValue(firstRepository, 'user.name', true)
  ).toBeNull()
  await client.setRepositoryGitIdentityValue(
    firstRepository,
    'user.name',
    'Explicit Repository'
  )
  expect(
    await client.repositoryGitIdentityValue(firstRepository, 'user.name', true)
  ).toBe('Explicit Repository')
  expect(
    execFileSync(
      'git',
      ['-C', firstRepository, 'config', '--local', '--get', 'user.name'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe('Explicit Repository')
  await client.setRepositoryGitIdentityValue(firstRepository, 'user.name', null)
  expect(
    spawnSync('git', [
      '-C',
      firstRepository,
      'config',
      '--local',
      '--get',
      'user.name',
    ]).status
  ).toBe(1)
  const explicitBranches = await client.repositoryBranches(firstRepository, [
    'refs/heads',
  ])
  expect(explicitBranches.length).toBeGreaterThan(0)
  expect(explicitBranches.some(branch => branch.current)).toBe(true)
  expect(await client.repositoryBranches(alias, ['refs/heads'])).toEqual(
    explicitBranches
  )
  expect(await client.repositoryStatusContext(firstRepository)).toMatchObject({
    mergeHeadFound: false,
    squashMsgFound: false,
    isCherryPickingHeadFound: false,
  })
  expect(await client.detailedRepositoryStatus(firstRepository)).toEqual(
    expect.any(Array)
  )
  const mergeConflictError = await client
    .repositoryConflictDetails(firstRepository, 'merge')
    .then(
      () => null,
      error => error
    )
  expect(mergeConflictError).toBeDefined()
  expect(mergeConflictError).not.toMatchObject({
    code: 'repository_changed',
  })
  expect(String(mergeConflictError?.message)).toContain('MERGE_HEAD')
  expect(await client.branchesPointingAt(firstRepository, 'HEAD')).toEqual(
    expect.any(Array)
  )
  expect(
    await client.mergedRepositoryBranches(firstRepository, 'HEAD')
  ).toEqual(expect.any(Array))
  expect(
    await client.repositoryAheadBehind(firstRepository, 'HEAD...HEAD')
  ).toEqual({ ahead: 0, behind: 0 })
  expect(await client.repositoryRevisionList(firstRepository, 'HEAD')).toEqual(
    expect.any(String)
  )
  expect(
    await client.repositoryHasMergeCommits(firstRepository, 'HEAD')
  ).toEqual(expect.any(Boolean))

  // The raw repositoryId form intentionally retains the old hidden-selection
  // contract; callers must use explicit-path repository methods instead.
  await expect(
    client.request(
      'branch_enumeration',
      { prefixes: ['refs/heads'] },
      { repositoryId: firstSnapshot.root_id }
    )
  ).rejects.toThrow(/Repository selection changed/)

  const event = bounded(
    new Promise<unknown>(resolve => {
      const unsubscribe = client.subscribe('preferences_changed', value => {
        unsubscribe()
        resolve(value)
      })
    })
  )
  await bounded(
    client.request('update_preferences', { preferences: { theme: 'dark' } })
  )
  expect(await event).toMatchObject({ theme: 'dark' })

  const abort = new AbortController()
  const active = client.request(
    'github',
    { request: { action: { type: 'auth_status' } } },
    { signal: abort.signal }
  )
  const cancelled = expect(active).rejects.toMatchObject({
    code: 'cancelled',
    retryable: false,
  })
  await waitFor(
    async () => (await readFile(marker, 'utf8').catch(() => '')).length > 0
  )
  abort.abort()
  await cancelled
  // This request shares the session queue and can complete only after the
  // cancelled gh operation has finished its cleanup.
  await expect(
    bounded(client.request('get_preferences', {}))
  ).resolves.toMatchObject({ theme: 'dark' })
}
