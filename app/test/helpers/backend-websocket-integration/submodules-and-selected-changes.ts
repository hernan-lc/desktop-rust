import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import {
  getReviewedCopilotLines,
  getReviewedDiffLines,
} from '../../../src/lib/copilot/commit-selection'
import { DiffParser } from '../../../src/lib/diff-parser'
import {
  DiffSelection,
  DiffSelectionType,
  DiffType,
} from '../../../src/models/diff'
import {
  AppFileStatusKind,
  WorkingDirectoryFileChange,
} from '../../../src/models/status'
import { bounded } from '../backend-websocket-harness'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IRebaseResetAndBranchesOutput } from './rebase-reset-and-branches'
import type { IStartedBackendWebSocketState } from './session'

type ISubmodulesAndSelectedChangesInput = Pick<IBridgeStartupOutput, 'client'> &
  Pick<IRepositoryInitializationOutput, 'firstRepository'> &
  Pick<IRebaseResetAndBranchesOutput, 'headForMerge'> & {
    readonly state: IStartedBackendWebSocketState
  }

export async function runSubmodulesAndSelectedChangesPhase({
  state,
  client,
  firstRepository,
  headForMerge,
}: ISubmodulesAndSelectedChangesInput) {
  await expect(
    client.repositoryResetSubmodules(firstRepository, ['../outside'])
  ).rejects.toThrow()
  const moduleSource = path.join(state.directory, 'module-source')
  execFileSync('git', ['init', '-q', moduleSource])
  await writeFile(path.join(moduleSource, 'tracked'), 'original\n')
  execFileSync('git', ['-C', moduleSource, 'add', 'tracked'])
  execFileSync('git', [
    '-C',
    moduleSource,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'initial',
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    moduleSource,
    'module with space',
  ])
  const submoduleFile = path.join(
    firstRepository,
    'module with space',
    'tracked'
  )
  await writeFile(submoduleFile, 'changed\n')
  await client.repositoryResetSubmodules(firstRepository, ['module with space'])
  expect(await readFile(submoduleFile, 'utf8')).toBe('original\n')
  execFileSync('git', [
    '-C',
    firstRepository,
    'submodule',
    'deinit',
    '-f',
    '--',
    'module with space',
  ])
  await expect(readFile(submoduleFile)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await client.repositoryUpdateSubmodules(firstRepository, true)
  expect(await readFile(submoduleFile, 'utf8')).toBe('original\n')
  execFileSync('git', [
    '-C',
    firstRepository,
    'rm',
    '-f',
    '-q',
    '--',
    'module with space',
  ])
  execFileSync('git', [
    '-C',
    firstRepository,
    'rm',
    '--cached',
    '-f',
    '-q',
    '--',
    '.gitmodules',
  ])
  await unlink(path.join(firstRepository, '.gitmodules'))
  expect(
    await client.repositoryMergeBase(firstRepository, 'HEAD', headForMerge)
  ).toBe(headForMerge)
  expect(
    await client.repositoryMergeBase(firstRepository, 'missing-ref', 'HEAD')
  ).toBeNull()
  expect(
    await client.repositoryMergeTreePreview(
      firstRepository,
      headForMerge,
      headForMerge
    )
  ).toEqual({ kind: 'clean' })
  await writeFile(path.join(firstRepository, 'untracked'), 'new file')
  const indexBeforeReview = await readFile(
    path.join(firstRepository, '.git', 'index')
  )
  const selectedReview = await client.repositorySelectedCommitPreview(
    firstRepository,
    { paths: ['untracked'] }
  )
  const emptyReview = await client.repositorySelectedCommitPreview(
    firstRepository,
    { allow_empty: true }
  )
  expect(emptyReview.review).toMatchObject({ staged_count: 0, files: [] })
  expect(selectedReview.basis).toMatch(/^[a-f0-9]{64}$/)
  expect(selectedReview.review).toMatchObject({
    staged_count: 1,
    files: [{ bytes: [...Buffer.from('untracked')] }],
    large_files: [],
  })
  expect(
    await client.repositorySelectedCommitPreview(firstRepository, {
      paths: ['untracked'],
    })
  ).toEqual(selectedReview)
  const checkpoint = await client.prepareSelectedCommit(
    firstRepository,
    { paths: ['untracked'] },
    selectedReview.basis
  )
  expect(await client.listCommitCheckpoints(firstRepository)).toEqual([
    expect.objectContaining({ id: checkpoint, state: 'prepared' }),
  ])
  expect(
    await client.inspectCommitCheckpoint(firstRepository, checkpoint)
  ).toMatchObject({
    recorded_files_verified: true,
    index_coverage_verified: true,
    head_matches: true,
    branch_matches: true,
    index_matches: true,
    operation_matches: true,
  })
  expect(
    await client.revalidateCommitCheckpoint(firstRepository, checkpoint)
  ).toEqual({ basis: selectedReview.basis, matches: true })
  await expect(
    client.recoverPublishedCommitCheckpoint(firstRepository, checkpoint)
  ).rejects.toThrow('does not have a recoverable published commit')
  const savedIndex = path.join(
    firstRepository,
    '.git',
    'desktop-commit-checkpoints',
    checkpoint,
    'index.selected'
  )
  const originalSelectedIndex = await readFile(savedIndex)
  await writeFile(savedIndex, 'damaged')
  await expect(
    client.inspectCommitCheckpoint(firstRepository, checkpoint)
  ).rejects.toThrow()
  await expect(
    client.revalidateCommitCheckpoint(firstRepository, checkpoint)
  ).rejects.toThrow()
  await writeFile(savedIndex, originalSelectedIndex)
  await writeFile(path.join(firstRepository, 'untracked'), 'newer file')
  expect(
    await client.revalidateCommitCheckpoint(firstRepository, checkpoint)
  ).toEqual({ basis: selectedReview.basis, matches: false })
  await client.forgetCommitCheckpoint(firstRepository, checkpoint)
  expect(await client.listCommitCheckpoints(firstRepository)).toEqual([])
  expect(await readFile(path.join(firstRepository, '.git', 'index'))).toEqual(
    indexBeforeReview
  )
  await writeFile(path.join(firstRepository, 'untracked'), 'newer file')
  expect(
    (
      await client.repositorySelectedCommitPreview(firstRepository, {
        paths: ['untracked'],
      })
    ).basis
  ).not.toBe(selectedReview.basis)
  await expect(
    client.prepareSelectedCommit(
      firstRepository,
      { paths: ['untracked'] },
      selectedReview.basis
    )
  ).rejects.toThrow()
  await writeFile(path.join(firstRepository, 'untracked'), 'new file')
  const rendererDiff = await client.repositoryRendererWorkingDiff(
    firstRepository,
    'untracked',
    'empty',
    false,
    false
  )
  expect(Buffer.from(rendererDiff.stdout, 'base64').toString('utf8')).toContain(
    '+new file'
  )
  await expect(
    client.repositoryRendererWorkingDiff(
      firstRepository,
      '../outside',
      'empty',
      false,
      false
    )
  ).rejects.toThrow()
  const rawDiff = spawnSync(
    'git',
    ['diff', '--no-index', '--', '/dev/null', 'untracked'],
    { cwd: firstRepository, encoding: 'utf8' }
  )
  expect(rawDiff.status).toBe(1)
  const parsed = new DiffParser().parse(rawDiff.stdout)
  const displayed = {
    kind: DiffType.Text as const,
    text: parsed.contents,
    hunks: parsed.hunks,
    maxLineNumber: parsed.maxLineNumber,
    hasHiddenBidiChars: parsed.hasHiddenBidiChars,
  }
  const file = new WorkingDirectoryFileChange(
    'untracked',
    { kind: AppFileStatusKind.Untracked },
    DiffSelection.fromInitialSelection(
      DiffSelectionType.None
    ).withLineSelection(1, true)
  )
  const preview = await bounded(
    client.copilotCommitDiffForRepository(firstRepository, file.path)
  )
  expect(preview.path).toEqual({ bytes: [...Buffer.from(file.path)] })
  expect(getReviewedCopilotLines(file, displayed, preview)).toEqual([0])
  const partialReview = await client.repositorySelectedCommitPreview(
    firstRepository,
    {
      partial_selections: [
        { path: file.path, basis: preview.basis, lines: [0] },
      ],
    }
  )
  expect(partialReview.basis).not.toBe(selectedReview.basis)
  expect(await readFile(path.join(firstRepository, '.git', 'index'))).toEqual(
    indexBeforeReview
  )
  await writeFile(
    path.join(firstRepository, 'partial-stage'),
    'first\nsecond\n'
  )
  const stagePreview = await client.repositoryWorkingDiff(
    firstRepository,
    'partial-stage'
  )
  await client.repositoryStageSelectedLines(
    firstRepository,
    'partial-stage',
    stagePreview.basis,
    [stagePreview.hunks[0].lines[0].id]
  )
  expect(
    execFileSync('git', ['-C', firstRepository, 'show', ':partial-stage'], {
      encoding: 'utf8',
    })
  ).toBe('first\n')
  execFileSync('git', [
    '-C',
    firstRepository,
    'rm',
    '--cached',
    '-f',
    '-q',
    '--',
    'partial-stage',
  ])
  await unlink(path.join(firstRepository, 'partial-stage'))
  const working = await client.repositoryWorkingDiff(firstRepository, file.path)
  const selectedLines = getReviewedDiffLines(
    file.path,
    file.selection,
    displayed,
    working,
    'stale'
  )
  const undoId = await client.repositoryDiscardSelection(
    firstRepository,
    file.path,
    { basis: working.basis, lines: selectedLines }
  )
  expect(await client.repositoryDiscardHistory(firstRepository)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: undoId,
        state: 'applied',
        files: ['untracked'],
      }),
    ])
  )
  await expect(
    readFile(path.join(firstRepository, 'untracked'))
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await client.undoRepositoryDiscard(firstRepository, undoId)
  expect(await client.repositoryDiscardHistory(firstRepository)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: undoId, state: 'undone' }),
    ])
  )
  await client.forgetRepositoryDiscard(firstRepository, undoId)
  expect(await client.repositoryDiscardHistory(firstRepository)).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ id: undoId })])
  )
  expect(await readFile(path.join(firstRepository, 'untracked'), 'utf8')).toBe(
    'new file'
  )
  await writeFile(path.join(firstRepository, 'untracked'), 'newer content')
  await expect(
    client.repositoryDiscardSelection(firstRepository, file.path, {
      basis: working.basis,
      lines: selectedLines,
    })
  ).rejects.toThrow()
  expect(await readFile(path.join(firstRepository, 'untracked'), 'utf8')).toBe(
    'newer content'
  )
  await writeFile(path.join(firstRepository, 'untracked'), 'new file')
  await writeFile(
    path.join(firstRepository, 'another-untracked'),
    'another file'
  )
  const batchReview = await client.repositoryDiscardBatchPreview(
    firstRepository,
    ['untracked', 'another-untracked']
  )
  expect(batchReview.files).toEqual(['untracked', 'another-untracked'])
  const batchUndo = await client.repositoryDiscardBatch(
    firstRepository,
    ['untracked', 'another-untracked'],
    batchReview.basis
  )
  await expect(
    readFile(path.join(firstRepository, 'untracked'))
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(
    readFile(path.join(firstRepository, 'another-untracked'))
  ).rejects.toMatchObject({ code: 'ENOENT' })
  await client.undoRepositoryDiscard(firstRepository, batchUndo)
  expect(await readFile(path.join(firstRepository, 'untracked'), 'utf8')).toBe(
    'new file'
  )
  expect(
    await readFile(path.join(firstRepository, 'another-untracked'), 'utf8')
  ).toBe('another file')
  await unlink(path.join(firstRepository, 'another-untracked'))
  await writeFile(path.join(firstRepository, '.git', 'SQUASH_MSG'), 'squash')
  expect(
    await bounded(client.repositoryStatusContext(firstRepository))
  ).toMatchObject({
    mergeHeadFound: false,
    squashMsgFound: true,
    isCherryPickingHeadFound: false,
    rebaseInternalState: null,
  })
  const records = await bounded(
    client.detailedRepositoryStatus(firstRepository)
  )
  expect(records).toContainEqual(
    expect.objectContaining({ kind: 'entry', entry_kind: '?' })
  )
  const largeStatusDirectory = path.join(firstRepository, 'large-status')
  await mkdir(largeStatusDirectory)
  const padding = 'x'.repeat(228)
  for (let batch = 0; batch < 92; batch++) {
    await Promise.all(
      Array.from({ length: 100 }, (_, offset) =>
        writeFile(
          path.join(
            largeStatusDirectory,
            `${String(batch * 100 + offset).padStart(5, '0')}-${padding}`
          ),
          ''
        )
      )
    )
  }
  const largeStatus = await client.detailedRepositoryStatus(firstRepository)
  expect(
    largeStatus.filter(
      record =>
        record.kind === 'entry' &&
        Buffer.from(record.path.bytes).toString().startsWith('large-status/')
    )
  ).toHaveLength(9200)
  await rm(largeStatusDirectory, { recursive: true, force: true })
  await unlink(path.join(firstRepository, '.git', 'SQUASH_MSG'))
  expect(
    await bounded(client.repositoryBranches(firstRepository, ['refs/heads']))
  ).toHaveLength(1)
  return { undoId }
}

export type ISubmodulesAndSelectedChangesOutput = Awaited<
  ReturnType<typeof runSubmodulesAndSelectedChangesPhase>
>
