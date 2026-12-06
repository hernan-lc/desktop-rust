import { execFileSync } from 'node:child_process'
import {
  mkdir,
  readFile,
  rm,
  writeFile,
  chmod,
  unlink,
  symlink,
} from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { bounded } from '../backend-websocket-harness'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IStartedBackendWebSocketState } from './session'

type IRepositoryInitializationInput = Pick<IBridgeStartupOutput, 'client'> & {
  readonly state: IStartedBackendWebSocketState
}

export async function runRepositoryInitializationPhase({
  state,
  client,
}: IRepositoryInitializationInput) {
  await expect(bounded(client.snapshot())).resolves.toBeNull()
  const beforeSelection = path.join(state.directory, 'before selection')
  await client.initializeDesktopRepository(beforeSelection, 'main')
  expect(
    await readFile(path.join(beforeSelection, '.git', 'HEAD'), 'utf8')
  ).toBe('ref: refs/heads/main\n')
  await expect(client.snapshot()).resolves.toBeNull()
  await expect(client.directoryExists(state.directory)).resolves.toBe(true)
  await expect(client.pathExists(state.directory)).resolves.toBe(true)
  const relativeDirectory = path.relative(process.cwd(), state.directory)
  await expect(client.directoryExists(relativeDirectory)).resolves.toBe(true)
  await expect(client.pathExists(relativeDirectory)).resolves.toBe(true)
  await expect(
    client.directoryExists(path.join(state.directory, 'missing'))
  ).resolves.toBe(false)
  await expect(
    client.pathExists(path.join(state.directory, 'missing'))
  ).resolves.toBe(false)
  const dangling = path.join(state.directory, 'dangling')
  await symlink(path.join(state.directory, 'missing'), dangling)
  await expect(client.pathExists(dangling)).resolves.toBe(false)
  const bare = path.join(state.directory, 'bare.git')
  execFileSync('git', ['init', '--bare', '-q', bare])
  execFileSync('git', [
    '-C',
    bare,
    'config',
    'remote.origin.url',
    'https://example.invalid/bare',
  ])
  await expect(client.repositorySafeFetchRemotes(bare)).resolves.toEqual([
    { name: 'origin', url: 'https://example.invalid/bare' },
  ])
  await expect(
    client.repositorySafeFetchRemotes(state.directory)
  ).resolves.toEqual([])
  await expect(client.repositoryType(bare)).resolves.toEqual({
    kind: 'bare',
  })
  await expect(
    client.repositoryType(path.join(state.directory, 'missing'))
  ).resolves.toEqual({ kind: 'missing' })

  const firstRepository = path.join(state.directory, 'first')
  const secondRepository = path.join(state.directory, 'second')
  await bounded(client.request('init_repository', { path: firstRepository }))
  await client.selectBrowserRepository(null)
  expect(await client.snapshot()).toBeNull()
  await expect(
    client.repositoryStatusContext(firstRepository)
  ).resolves.toMatchObject({ mergeHeadFound: false })
  await client.selectBrowserRepository(firstRepository)
  await expect(
    client.repositoryRebaseState(firstRepository)
  ).resolves.toBeNull()
  await writeFile(
    path.join(firstRepository, '.git', 'REBASE_HEAD'),
    'b'.repeat(40) + '\n'
  )
  await expect(
    client.repositoryRebaseState(firstRepository)
  ).resolves.toBeNull()
  await mkdir(path.join(firstRepository, '.git', 'rebase-apply'))
  await expect(client.repositoryRebaseState(firstRepository)).resolves.toEqual({
    head: 'b'.repeat(40),
    backend: 'apply',
    progress: null,
  })
  await rm(path.join(firstRepository, '.git', 'rebase-apply'), {
    recursive: true,
  })
  await unlink(path.join(firstRepository, '.git', 'REBASE_HEAD'))
  await expect(
    client.repositoryCherryPickState(firstRepository)
  ).resolves.toBeNull()
  await writeFile(
    path.join(firstRepository, '.git', 'CHERRY_PICK_HEAD'),
    'a'.repeat(40) + '\n'
  )
  await expect(
    client.repositoryCherryPickState(firstRepository)
  ).resolves.toEqual({ head: 'a'.repeat(40), sequence: null })
  await unlink(path.join(firstRepository, '.git', 'CHERRY_PICK_HEAD'))
  await expect(client.repositoryRendererTagRefs(firstRepository)).resolves.toBe(
    ''
  )
  await expect(
    client.repositoryRendererHistory(
      firstRepository,
      'HEAD',
      10,
      0,
      false,
      false
    )
  ).resolves.toBeNull()
  await expect(
    client.repositoryRendererReflog(firstRepository, 'branches')
  ).resolves.toBeNull()
  await expect(
    client.repositoryRendererReflog(firstRepository, 'stash')
  ).resolves.toBeNull()
  await expect(
    client.repositorySelectedCommitPreview(firstRepository, {})
  ).rejects.toThrow()
  expect(
    (
      await client.repositorySelectedCommitPreview(firstRepository, {
        allow_empty: true,
      })
    ).review.staged_count
  ).toBe(0)
  await expect(
    client.repositoryBranchCheckouts(
      firstRepository,
      new Date('2000-01-01T00:00:00.000Z')
    )
  ).resolves.toBeNull()
  await writeFile(path.join(firstRepository, 'staged\nname'), 'staged')
  execFileSync('git', ['-C', firstRepository, 'add', '--', 'staged\nname'])
  await expect(client.repositoryIndexChanges(firstRepository)).resolves.toEqual(
    [{ path: 'staged\nname', status: 'A' }]
  )
  execFileSync('git', [
    '-C',
    firstRepository,
    'rm',
    '--cached',
    '-q',
    '--',
    'staged\nname',
  ])
  await unlink(path.join(firstRepository, 'staged\nname'))
  const invalidName = Buffer.concat([
    Buffer.from(`${firstRepository}/`),
    Buffer.from([0xff]),
  ])
  await writeFile(invalidName, 'staged')
  execFileSync('git', ['-C', firstRepository, 'add', '-A'])
  await expect(
    client.repositoryIndexChanges(firstRepository)
  ).rejects.toMatchObject({ code: 'unsupported_path' })
  execFileSync('git', [
    '-C',
    firstRepository,
    'rm',
    '--cached',
    '-r',
    '-q',
    '--',
    '.',
  ])
  await unlink(invalidName)
  const initialSelection = await client.snapshot()
  const existingFolder = path.join(state.directory, 'existing folder')
  await mkdir(existingFolder)
  await writeFile(path.join(existingFolder, 'keep.txt'), 'existing content')
  await client.initializeDesktopRepository(existingFolder, 'trunk')
  expect(
    await client.repositoryGitIgnore(existingFolder, { type: 'read' })
  ).toBeNull()
  await client.repositoryGitIgnore(existingFolder, {
    type: 'save',
    text: 'first',
  })
  await client.repositoryGitIgnore(existingFolder, {
    type: 'append',
    text: 'second',
  })
  expect(
    await client.repositoryGitIgnore(existingFolder, { type: 'read' })
  ).toBe('first\r\nsecond\r\n')
  await client.repositoryGitIgnore(existingFolder, {
    type: 'save',
    text: '',
  })
  expect(
    await client.repositoryGitIgnore(existingFolder, { type: 'read' })
  ).toBeNull()
  await symlink(
    path.join(state.directory, 'keep-outside'),
    path.join(existingFolder, '.gitignore')
  )
  await writeFile(path.join(state.directory, 'keep-outside'), 'untouched')
  await expect(
    client.repositoryGitIgnore(existingFolder, { type: 'read' })
  ).rejects.toThrow()
  await expect(
    client.repositoryGitIgnore(existingFolder, {
      type: 'save',
      text: 'bad',
    })
  ).rejects.toThrow()
  expect(
    await readFile(path.join(state.directory, 'keep-outside'), 'utf8')
  ).toBe('untouched')
  await unlink(path.join(existingFolder, '.gitignore'))
  expect(await client.snapshot()).toEqual(initialSelection)
  expect(await readFile(path.join(existingFolder, 'keep.txt'), 'utf8')).toBe(
    'existing content'
  )
  expect(
    await readFile(path.join(existingFolder, '.git', 'HEAD'), 'utf8')
  ).toBe('ref: refs/heads/trunk\n')
  expect(await client.repositorySafeFetchRemotes(existingFolder)).toEqual([])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    'url.https://example.invalid/.insteadOf',
    'work:',
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    '--add',
    'remote.origin.url',
    'work:owner/repo',
  ])
  expect(await client.repositorySafeFetchRemotes(existingFolder)).toEqual([
    { name: 'origin', url: 'https://example.invalid/owner/repo' },
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    '--unset-all',
    'remote.origin.url',
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    '--add',
    'remote.origin.url',
    'https://example.invalid/repo?token=synthetic-secret',
  ])
  expect(await client.repositorySafeFetchRemotes(existingFolder)).toEqual([
    {
      name: 'origin',
      url: 'https://example.invalid/repo?token=synthetic-secret',
    },
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    '--unset-all',
    'remote.origin.url',
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    '--add',
    'remote.origin.url',
    'https://user:synthetic-secret@example.invalid/repo',
  ])
  expect(await client.repositorySafeFetchRemotes(existingFolder)).toEqual([
    {
      name: 'origin',
      url: 'https://user:synthetic-secret@example.invalid/repo',
    },
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    '--add',
    'remote.origin.url',
    '',
  ])
  expect(await client.repositorySafeFetchRemotes(existingFolder)).toEqual([])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    '--unset-all',
    'remote.origin.url',
  ])
  await client.writeRepositoryCreationFile(
    existingFolder,
    'readme',
    '# New 🦀\n'
  )
  expect(await readFile(path.join(existingFolder, 'README.md'), 'utf8')).toBe(
    '# New 🦀\n'
  )
  const creationStatus = await client.detailedRepositoryStatus(
    existingFolder,
    true,
    {},
    true
  )
  expect(
    creationStatus.some(
      record =>
        record.kind === 'entry' &&
        Buffer.from(record.path.bytes).toString() === 'README.md'
    )
  ).toBe(true)
  expect(
    (await client.repositoryStatusContext(existingFolder, true)).mergeHeadFound
  ).toBe(false)
  await expect(
    client.detailedRepositoryStatus(existingFolder)
  ).resolves.toEqual(expect.any(Array))
  await client.writeRepositoryCreationFile(
    existingFolder,
    'gitignore',
    'node_modules/\n'
  )
  expect(await readFile(path.join(existingFolder, '.gitignore'), 'utf8')).toBe(
    'node_modules/\n'
  )
  await client.writeRepositoryCreationFile(
    existingFolder,
    'license',
    'license text\n'
  )
  expect(await readFile(path.join(existingFolder, 'LICENSE'), 'utf8')).toBe(
    'license text\n'
  )
  await client.writeRepositoryCreationFile(
    existingFolder,
    'git_attributes',
    'first\n'
  )
  await client.writeRepositoryCreationFile(
    existingFolder,
    'git_attributes',
    'second\n'
  )
  expect(
    await readFile(path.join(existingFolder, '.gitattributes'), 'utf8')
  ).toBe('first\n')
  await unlink(path.join(existingFolder, 'LICENSE'))
  await symlink(
    path.join(existingFolder, 'keep.txt'),
    path.join(existingFolder, 'LICENSE')
  )
  await expect(
    client.writeRepositoryCreationFile(existingFolder, 'license', 'unsafe')
  ).rejects.toThrow()
  expect(await readFile(path.join(existingFolder, 'keep.txt'), 'utf8')).toBe(
    'existing content'
  )
  await expect(
    client.writeRepositoryCreationFile(
      existingFolder,
      'readme',
      'x'.repeat(65536)
    )
  ).rejects.toThrow('request limit')
  const nestedCreation = path.join(existingFolder, 'nested-creation')
  await mkdir(nestedCreation)
  await expect(
    client.writeRepositoryCreationFile(nestedCreation, 'readme', 'unsafe')
  ).rejects.toThrow()
  await expect(
    client.detailedRepositoryStatus(nestedCreation, true, {}, true)
  ).rejects.toThrow()
  await expect(
    client.repositorySafeFetchRemotes(nestedCreation)
  ).resolves.toEqual([])
  await expect(
    client.initializeDesktopRepository(existingFolder, 'other')
  ).rejects.toThrow()
  expect(
    await readFile(path.join(existingFolder, '.git', 'HEAD'), 'utf8')
  ).toBe('ref: refs/heads/trunk\n')
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    'user.name',
    'Creation Test',
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    'user.email',
    'creation@example.invalid',
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    'author.name',
    'License Author',
  ])
  execFileSync('git', [
    '-C',
    existingFolder,
    'config',
    'author.email',
    'author@example.invalid',
  ])
  expect(
    await client.repositoryEffectiveGitIdentity(existingFolder, 'author')
  ).toMatch(/^Environment Author <environment@example\.invalid> \d+ /)
  expect(
    await client.repositoryEffectiveGitIdentity(existingFolder, 'committer')
  ).toMatch(/^Creation Test <creation@example\.invalid> \d+ /)
  await expect(
    client.repositoryEffectiveGitIdentity(existingFolder, 'author', {
      GIT_AUTHOR_NAME: 'Overlay Author',
      GIT_AUTHOR_EMAIL: 'overlay@example.invalid',
      GIT_CONFIG_GLOBAL: undefined,
    })
  ).resolves.toMatch(/^Overlay Author <overlay@example\.invalid> \d+ /)
  await expect(
    client.repositoryEffectiveGitIdentity(nestedCreation, 'author')
  ).rejects.toThrow()
  await expect(
    client.request('git_repository_effective_identity', {
      path: existingFolder,
      role: 'GIT_EDITOR',
    })
  ).rejects.toThrow()
  await expect(
    client.createInitialCommit(existingFolder, ['../keep.txt'])
  ).rejects.toThrow()
  await client.createInitialCommit(existingFolder, [
    'README.md',
    '.gitattributes',
  ])
  expect(
    execFileSync(
      'git',
      ['-C', existingFolder, 'show', '--format=%s', '--no-patch', 'HEAD'],
      { encoding: 'utf8' }
    )
  ).toBe('Initial commit\n')
  expect(
    execFileSync(
      'git',
      ['-C', existingFolder, 'ls-tree', '--name-only', 'HEAD'],
      { encoding: 'utf8' }
    )
      .trim()
      .split('\n')
  ).toEqual(['.gitattributes', 'README.md'])
  await expect(
    client.createInitialCommit(existingFolder, ['keep.txt'])
  ).rejects.toThrow()
  const nestedNew = path.join(state.directory, 'new parent', 'new child')
  await client.initializeDesktopRepository(nestedNew, 'feature/main')
  expect(await readFile(path.join(nestedNew, '.git', 'HEAD'), 'utf8')).toBe(
    'ref: refs/heads/feature/main\n'
  )
  await writeFile(path.join(nestedNew, 'staged'), 'preserve')
  await writeFile(path.join(nestedNew, 'unstaged'), 'not staged')
  execFileSync('git', ['-C', nestedNew, 'add', 'staged'])
  await expect(
    client.createInitialCommit(nestedNew, ['unstaged'])
  ).rejects.toThrow()
  expect(
    execFileSync('git', ['-C', nestedNew, 'diff', '--cached', '--name-only'], {
      encoding: 'utf8',
    })
  ).toBe('staged\n')
  const failedCommit = path.join(state.directory, 'failed commit')
  await client.initializeDesktopRepository(failedCommit, 'trunk')
  execFileSync('git', [
    '-C',
    failedCommit,
    'config',
    'user.name',
    'Creation Test',
  ])
  execFileSync('git', [
    '-C',
    failedCommit,
    'config',
    'user.email',
    'creation@example.invalid',
  ])
  await writeFile(path.join(failedCommit, 'file'), 'staged on failure')
  const hook = path.join(failedCommit, '.git', 'hooks', 'pre-commit')
  await writeFile(hook, '#!/bin/sh\nexit 1\n')
  await chmod(hook, 0o755)
  await expect(
    client.createInitialCommit(failedCommit, ['file'])
  ).rejects.toMatchObject({
    code: 'initial_commit_failed',
    retryable: false,
  })
  expect(
    execFileSync(
      'git',
      ['-C', failedCommit, 'diff', '--cached', '--name-only'],
      { encoding: 'utf8' }
    )
  ).toBe('file\n')
  const filteredCommit = path.join(state.directory, 'filtered commit')
  await client.initializeDesktopRepository(filteredCommit, 'trunk')
  execFileSync('git', [
    '-C',
    filteredCommit,
    'config',
    'user.name',
    'Creation Test',
  ])
  execFileSync('git', [
    '-C',
    filteredCommit,
    'config',
    'user.email',
    'creation@example.invalid',
  ])
  execFileSync('git', [
    '-C',
    filteredCommit,
    'config',
    'filter.probe.clean',
    'test -z "$GIT_LITERAL_PATHSPECS" && cat',
  ])
  execFileSync('git', [
    '-C',
    filteredCommit,
    'config',
    'filter.probe.required',
    'true',
  ])
  await writeFile(
    path.join(filteredCommit, '.gitattributes'),
    '*.txt filter=probe\n'
  )
  await writeFile(path.join(filteredCommit, 'file.txt'), 'filtered content')
  await client.createInitialCommit(filteredCommit, [
    '.gitattributes',
    'file.txt',
  ])
  expect(
    execFileSync('git', ['-C', filteredCommit, 'show', 'HEAD:file.txt'], {
      encoding: 'utf8',
    })
  ).toBe('filtered content')
  return { firstRepository, bare, initialSelection, secondRepository }
}

export type IRepositoryInitializationOutput = Awaited<
  ReturnType<typeof runRepositoryInitializationPhase>
>
