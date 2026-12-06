import { execFileSync, spawnSync } from 'node:child_process'
import { readFile, readdir, writeFile, chmod } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { waitFor } from '../backend-websocket-harness'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IStartedBackendWebSocketState } from './session'

type IRenamesAndCommitHooksInput = Pick<IBridgeStartupOutput, 'client'> & {
  readonly state: IStartedBackendWebSocketState
}

export async function runRenamesAndCommitHooksPhase({
  state,
  client,
}: IRenamesAndCommitHooksInput) {
  const renameRepository = path.join(state.directory, 'partial-rename')
  await client.request('init_repository', { path: renameRepository })
  await writeFile(path.join(renameRepository, 'old'), 'before\n')
  execFileSync('git', ['-C', renameRepository, 'add', 'old'])
  execFileSync('git', [
    '-C',
    renameRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'initial',
  ])
  execFileSync('git', ['-C', renameRepository, 'mv', 'old', 'new'])
  await writeFile(path.join(renameRepository, 'new'), 'after\n')
  await writeFile(path.join(renameRepository, 'old'), 'replacement\nextra\n')
  await client.selectBrowserRepository(renameRepository)
  const renamePreview = await client.copilotCommitDiffForRepository(
    renameRepository,
    'new',
    {},
    'old'
  )
  execFileSync('git', [
    '-C',
    renameRepository,
    'reset',
    '--quiet',
    'HEAD',
    '--',
    '.',
  ])
  await client.repositoryStageRenamedLines(
    renameRepository,
    'new',
    'old',
    renamePreview.basis,
    renamePreview.hunks.flatMap(hunk =>
      hunk.lines.filter(line => line.kind !== 'context').map(line => line.id)
    )
  )
  expect(
    execFileSync('git', ['-C', renameRepository, 'show', ':new'], {
      encoding: 'utf8',
    })
  ).toBe('after\n')
  expect(
    spawnSync('git', ['-C', renameRepository, 'show', ':old']).status
  ).not.toBe(0)
  expect(await readFile(path.join(renameRepository, 'old'), 'utf8')).toBe(
    'replacement\nextra\n'
  )
  execFileSync('git', [
    '-C',
    renameRepository,
    'reset',
    '--quiet',
    'HEAD',
    '--',
    '.',
  ])
  execFileSync('git', ['-C', renameRepository, 'add', 'old'])
  const retainedPreview = await client.copilotCommitDiffForRepository(
    renameRepository,
    'new',
    {},
    'old'
  )
  await client.repositoryStageRenamedLines(
    renameRepository,
    'new',
    'old',
    retainedPreview.basis,
    retainedPreview.hunks.flatMap(hunk =>
      hunk.lines.filter(line => line.kind !== 'context').map(line => line.id)
    ),
    true
  )
  expect(
    execFileSync('git', ['-C', renameRepository, 'show', ':old'], {
      encoding: 'utf8',
    })
  ).toBe('replacement\nextra\n')
  execFileSync('git', [
    '-C',
    renameRepository,
    'reset',
    '--quiet',
    'HEAD',
    '--',
    '.',
  ])
  const partialRenamePreview = await client.copilotCommitDiffForRepository(
    renameRepository,
    'new',
    {},
    'old'
  )
  await client.repositoryStageRenamedLines(
    renameRepository,
    'new',
    'old',
    partialRenamePreview.basis,
    partialRenamePreview.hunks.flatMap(hunk =>
      hunk.lines.filter(line => line.kind !== 'context').map(line => line.id)
    )
  )
  const partialSourcePreview = await client.repositoryWorkingDiff(
    renameRepository,
    'old'
  )
  await client.repositoryStageSelectedLines(
    renameRepository,
    'old',
    partialSourcePreview.basis,
    [partialSourcePreview.hunks[0].lines[0].id]
  )
  expect(
    execFileSync('git', ['-C', renameRepository, 'show', ':old'], {
      encoding: 'utf8',
    })
  ).toBe('replacement\n')

  const commitRepository = path.join(state.directory, 'selected-commit')
  await client.request('init_repository', { path: commitRepository })
  execFileSync('git', ['-C', commitRepository, 'config', 'user.name', 'Test'])
  execFileSync('git', [
    '-C',
    commitRepository,
    'config',
    'user.email',
    'test@example.invalid',
  ])
  await writeFile(path.join(commitRepository, 'file'), 'initial\n')
  execFileSync('git', ['-C', commitRepository, 'add', 'file'])
  execFileSync('git', ['-C', commitRepository, 'commit', '-qm', 'initial'])
  await writeFile(path.join(commitRepository, 'file'), 'staged\n')
  execFileSync('git', ['-C', commitRepository, 'add', 'file'])
  const originalCommitIndex = await readFile(
    path.join(commitRepository, '.git', 'index')
  )
  await writeFile(path.join(commitRepository, 'file'), 'reviewed\n')
  const hookPath = path.join(commitRepository, '.git', 'hooks', 'pre-commit')
  await writeFile(hookPath, '#!/bin/sh\nexit 1\n')
  await chmod(hookPath, 0o700)
  await client.selectBrowserRepository(commitRepository)
  const selection = { paths: ['file'] }
  const review = await client.repositorySelectedCommitPreview(
    commitRepository,
    selection
  )
  const failedCheckpoint = await client.prepareSelectedCommit(
    commitRepository,
    selection,
    review.basis
  )
  const failedProgress: Array<{ hookName: string; status: string }> = []
  await expect(
    client.publishSelectedCommit(
      commitRepository,
      failedCheckpoint,
      'reviewed commit\n',
      { onHookProgress: event => failedProgress.push(event) }
    )
  ).rejects.toThrow('requires inspection')
  expect(failedProgress).toContainEqual({
    hookName: 'pre-commit',
    status: 'failed',
  })
  expect(await readFile(path.join(commitRepository, '.git', 'index'))).toEqual(
    originalCommitIndex
  )
  await client.closeUnchangedCommitCheckpoint(
    commitRepository,
    failedCheckpoint
  )
  expect(await client.listCommitCheckpoints(commitRepository)).toContainEqual(
    expect.objectContaining({ id: failedCheckpoint, state: 'closed' })
  )
  await writeFile(
    hookPath,
    '#!/bin/sh\nprintf started > .git/long-hook-started\nprintf "live-output\\n" >&2\nsleep 60\nprintf finished > .git/long-hook-finished\n'
  )
  const cancelledCheckpoint = await client.prepareSelectedCommit(
    commitRepository,
    selection,
    review.basis
  )
  const commitAbort = new AbortController()
  const hookProgress: Array<{ hookName: string; status: string }> = []
  const liveOutput: string[] = []
  const pendingCommit = client.publishSelectedCommit(
    commitRepository,
    cancelledCheckpoint,
    'reviewed commit\n',
    {
      signal: commitAbort.signal,
      onHookProgress: event => hookProgress.push(event),
      onOutput: event => liveOutput.push(new TextDecoder().decode(event.bytes)),
    }
  )
  await waitFor(
    async () =>
      (await readFile(
        path.join(commitRepository, '.git', 'long-hook-started'),
        'utf8'
      ).catch(() => '')) === 'started'
  )
  await waitFor(() =>
    hookProgress.some(
      event => event.hookName === 'pre-commit' && event.status === 'started'
    )
  )
  await waitFor(() => liveOutput.join('').includes('live-output'))
  commitAbort.abort()
  await expect(pendingCommit).rejects.toMatchObject({
    code: 'cancelled',
    retryable: false,
    message: expect.stringContaining('inspect commit checkpoints'),
  })
  expect(
    (
      await client.inspectCommitCheckpoint(
        commitRepository,
        cancelledCheckpoint
      )
    ).state
  ).toBe('publishing')
  expect(await readFile(path.join(commitRepository, '.git', 'index'))).toEqual(
    originalCommitIndex
  )
  await client.closeUnchangedCommitCheckpoint(
    commitRepository,
    cancelledCheckpoint
  )
  expect(
    (
      await readdir(
        path.join(
          commitRepository,
          '.git',
          'desktop-commit-checkpoints',
          cancelledCheckpoint
        )
      )
    ).some(name => name.startsWith('hook-trace-'))
  ).toBe(false)
  expect(
    await readFile(
      path.join(commitRepository, '.git', 'long-hook-finished'),
      'utf8'
    ).catch(() => '')
  ).toBe('')
  await writeFile(
    hookPath,
    '#!/bin/sh\nprintf invoked > .git/commit-hook-ran\nprintf "hook output\\n" >&2\n'
  )
  const commitCheckpoint = await client.prepareSelectedCommit(
    commitRepository,
    selection,
    review.basis
  )
  const completedProgress: Array<{ hookName: string; status: string }> = []
  const committed = await client.publishSelectedCommit(
    commitRepository,
    commitCheckpoint,
    'reviewed commit\n',
    { onHookProgress: event => completedProgress.push(event) }
  )
  expect(completedProgress).toContainEqual({
    hookName: 'pre-commit',
    status: 'finished',
  })
  expect(
    execFileSync('git', ['-C', commitRepository, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  ).toBe(committed.oid)
  expect(committed.stderr).toContain('hook output')
  expect(
    execFileSync('git', ['-C', commitRepository, 'show', 'HEAD:file'], {
      encoding: 'utf8',
    })
  ).toBe('reviewed\n')
  expect(
    execFileSync('git', ['-C', commitRepository, 'show', ':file'], {
      encoding: 'utf8',
    })
  ).toBe('reviewed\n')
  expect(
    await readFile(
      path.join(commitRepository, '.git', 'commit-hook-ran'),
      'utf8'
    )
  ).toBe('invoked')
  expect(
    await readFile(
      path.join(
        commitRepository,
        '.git',
        'desktop-commit-checkpoints',
        commitCheckpoint,
        'index.before'
      )
    )
  ).toEqual(originalCommitIndex)
  expect(
    (
      await readdir(
        path.join(
          commitRepository,
          '.git',
          'desktop-commit-checkpoints',
          commitCheckpoint
        )
      )
    ).some(name => name.startsWith('hook-trace-'))
  ).toBe(false)
  const configuredTrace = path.join(state.directory, 'user-trace')
  execFileSync('git', [
    '-C',
    commitRepository,
    'config',
    'trace2.eventTarget',
    configuredTrace,
  ])
  await writeFile(path.join(commitRepository, 'file'), 'next\n')
  const nextReview = await client.repositorySelectedCommitPreview(
    commitRepository,
    selection
  )
  const nextCheckpoint = await client.prepareSelectedCommit(
    commitRepository,
    selection,
    nextReview.basis
  )
  const suppressedProgress: Array<unknown> = []
  await client.publishSelectedCommit(
    commitRepository,
    nextCheckpoint,
    'next commit\n',
    { onHookProgress: event => suppressedProgress.push(event) }
  )
  expect(suppressedProgress).toEqual([])
  expect(
    execFileSync(
      'git',
      ['-C', commitRepository, 'config', '--get', 'trace2.eventTarget'],
      { encoding: 'utf8' }
    ).trim()
  ).toBe(configuredTrace)
}
