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
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IStartedBackendWebSocketState } from './session'

type IRepositoryConfigurationInput = Pick<IBridgeStartupOutput, 'client'> &
  Pick<
    IRepositoryInitializationOutput,
    'firstRepository' | 'bare' | 'initialSelection'
  > & { readonly state: IStartedBackendWebSocketState }

export async function runRepositoryConfigurationPhase({
  state,
  firstRepository,
  client,
  bare,
  initialSelection,
}: IRepositoryConfigurationInput) {
  const insideRepository = path.join(firstRepository, 'nested project')
  await client.initializeDesktopRepository(insideRepository, 'nested')
  expect(
    await readFile(path.join(insideRepository, '.git', 'HEAD'), 'utf8')
  ).toBe('ref: refs/heads/nested\n')
  await rm(insideRepository, { recursive: true, force: true })
  const blockedFolder = path.join(state.directory, 'blocked')
  const protectedFolder = path.join(state.directory, 'protected')
  await mkdir(blockedFolder)
  await mkdir(protectedFolder)
  await writeFile(path.join(protectedFolder, 'keep'), 'protected')
  await symlink(protectedFolder, path.join(blockedFolder, '.git'))
  await expect(
    client.initializeDesktopRepository(blockedFolder, 'trunk')
  ).rejects.toThrow()
  expect(await readFile(path.join(protectedFolder, 'keep'), 'utf8')).toBe(
    'protected'
  )
  const invalidNew = path.join(state.directory, 'invalid branch')
  await expect(
    client.initializeDesktopRepository(invalidNew, 'bad..branch')
  ).rejects.toThrow()
  expect(await client.directoryExists(invalidNew)).toBe(false)
  await expect(
    client.initializeDesktopRepository(bare, 'trunk')
  ).rejects.toThrow()
  await expect(
    client.initializeDesktopRepository(
      path.parse(state.directory).root,
      'trunk'
    )
  ).rejects.toThrow()
  expect(await client.snapshot()).toEqual(initialSelection)
  execFileSync('git', [
    '-C',
    firstRepository,
    'config',
    '--local',
    'submodule.libs/nested.url',
    'https://user:synthetic-secret@github.com/Owner/Repo.git?token=synthetic-secret',
  ])
  await expect(
    client.repositorySubmoduleDisplayUrl(firstRepository, 'libs/nested')
  ).resolves.toBe('https://github.com/owner/repo')
  await expect(
    client.repositorySubmoduleDisplayUrl(firstRepository, 'missing')
  ).resolves.toBeNull()
  await expect(
    client.repositorySubmoduleDisplayUrl(firstRepository, '../outside')
  ).rejects.toThrow()
  await expect(client.repositoryGitDescription(firstRepository)).resolves.toBe(
    ''
  )
  await writeFile(
    path.join(firstRepository, '.git', 'description'),
    '  Publish this repository\n'
  )
  await expect(client.repositoryGitDescription(firstRepository)).resolves.toBe(
    '  Publish this repository\n'
  )
  await writeFile(
    path.join(state.directory, 'private-description'),
    'private synthetic text'
  )
  await unlink(path.join(firstRepository, '.git', 'description'))
  await symlink(
    path.join(state.directory, 'private-description'),
    path.join(firstRepository, '.git', 'description')
  )
  await expect(client.repositoryGitDescription(firstRepository)).resolves.toBe(
    ''
  )
  await expect(
    client.setRepositoryGitDescription(firstRepository, 'unsafe')
  ).rejects.toThrow()
  expect(
    await readFile(path.join(state.directory, 'private-description'), 'utf8')
  ).toBe('private synthetic text')
  await unlink(path.join(firstRepository, '.git', 'description'))
  await writeFile(
    path.join(firstRepository, '.git', 'description'),
    '  Publish this repository\n'
  )
  const unselected = path.join(state.directory, 'unselected')
  execFileSync('git', ['init', '-q', unselected])
  await mkdir(path.join(unselected, 'nested'))
  await writeFile(path.join(unselected, '.gitattributes'), '*.bin filter=lfs\n')
  execFileSync('git', [
    '-C',
    unselected,
    'config',
    '--local',
    'core.safecrlf',
    'warn',
  ])
  execFileSync('git', [
    '-C',
    unselected,
    'config',
    '--local',
    'commit.gpgsign',
    'yes',
  ])
  await expect(
    client.repositoryGitReadSetting(unselected, 'core.safecrlf', true, false)
  ).resolves.toBe('warn')
  await expect(
    client.repositoryGitReadSetting(unselected, 'core.autocrlf', false, false)
  ).resolves.toBe('input')
  await expect(
    client.repositoryGitReadSetting(unselected, 'core.autocrlf', true, false)
  ).resolves.toBeNull()
  await expect(
    client.repositoryGitReadSetting(unselected, 'commit.gpgsign', false, true)
  ).resolves.toBe('true')
  await expect(
    client.repositoryGitReadSetting(unselected, 'pull.ff', true, false)
  ).resolves.toBeNull()
  await expect(
    client.request('git_read_repository_setting', {
      path: unselected,
      key: 'credential.helper',
    })
  ).rejects.toThrow()
  await expect(
    client.request('git_read_repository_setting', {
      path: unselected,
      key: 'core.safecrlf',
      canonical_bool: true,
    })
  ).rejects.toThrow()
  const selectedBefore = await client.snapshot()
  await expect(
    client.repositoryWorktrees(path.join(unselected, 'nested'))
  ).resolves.toEqual([
    expect.objectContaining({ path: unselected, type: 'main' }),
  ])
  const worktreesBare = path.join(state.directory, 'worktrees-bare.git')
  execFileSync('git', ['init', '--bare', '-q', worktreesBare])
  await expect(client.repositoryWorktrees(worktreesBare)).resolves.toEqual([
    expect.objectContaining({ path: worktreesBare, type: 'main' }),
  ])
  await expect(client.repositoryWorktrees('relative')).rejects.toThrow()
  await client.setRepositoryGitDescription(
    unselected,
    'unselected description 🦀\n'
  )
  expect(
    await readFile(path.join(unselected, '.git', 'description'), 'utf8')
  ).toBe('unselected description 🦀\n')
  await expect(
    client.setRepositoryGitDescription(path.join(unselected, 'nested'), 'bad')
  ).rejects.toThrow()
  await expect(
    client.repositoryLfsFileTracking(unselected, ['file.bin', 'plain'])
  ).resolves.toEqual([true, false])
  expect(await client.repositoryUsesLfs(unselected)).toBe(
    await client.lfsAvailable()
  )
  await expect(
    client.repositoryLfsFileTracking(path.join(unselected, 'nested'), [
      'file.bin',
    ])
  ).rejects.toThrow()
  await expect(
    client.repositoryLfsFileTracking('relative', ['file.bin'])
  ).rejects.toThrow()
  await expect(
    client.request('lfs_repository', {
      path: unselected,
      action: { type: 'install_hooks', force: true, extra: true },
    })
  ).rejects.toThrow()
  if (await client.lfsAvailable()) {
    const hook = path.join(unselected, '.git', 'hooks', 'pre-push')
    await mkdir(path.dirname(hook), { recursive: true })
    await writeFile(hook, '#!/bin/sh\necho unselected-custom-hook\n')
    await chmod(hook, 0o700)
    await expect(
      client.installRepositoryLfsHooks(unselected, false)
    ).rejects.toMatchObject({ code: 'lfs_install_failed' })
    expect(await readFile(hook, 'utf8')).toContain('unselected-custom-hook')
    await client.installRepositoryLfsHooks(unselected, true)
    expect(await readFile(hook, 'utf8')).toContain('git lfs pre-push')
  }
  expect(await client.snapshot()).toEqual(selectedBefore)
  await writeFile(
    path.join(firstRepository, '.gitattributes'),
    '*.bin filter=lfs\n'
  )
  expect(await client.repositoryUsesLfs(firstRepository)).toBe(
    await client.lfsAvailable()
  )
  await expect(
    client.repositoryLfsFileTracking(firstRepository, [
      'a.bin',
      '-odd.txt',
      'a.bin',
    ])
  ).resolves.toEqual([true, false, true])
  await expect(
    client.repositoryLfsFileTracking(firstRepository, ['../outside'])
  ).rejects.toThrow()
  await unlink(path.join(firstRepository, '.gitattributes'))
  if (await client.lfsAvailable()) {
    const hook = path.join(firstRepository, '.git', 'hooks', 'pre-push')
    await mkdir(path.dirname(hook), { recursive: true })
    await writeFile(hook, '#!/bin/sh\necho custom-test-hook\n')
    await chmod(hook, 0o700)
    await expect(
      client.installRepositoryLfsHooks(firstRepository, false)
    ).rejects.toMatchObject({ code: 'lfs_install_failed' })
    expect(await readFile(hook, 'utf8')).toContain('custom-test-hook')
    await client.installRepositoryLfsHooks(firstRepository, true)
    expect(await readFile(hook, 'utf8')).toContain('git lfs pre-push')
    await unlink(hook)
  }
  expect(
    await client.repositoryGitIdentityValue(firstRepository, 'user.name', true)
  ).toBeNull()
  expect(
    await client.repositoryGitIdentityValue(firstRepository, 'user.name', false)
  ).toBe('Bridge Test')
  await client.setRepositoryGitIdentityValue(
    firstRepository,
    'user.name',
    'Local Author'
  )
  expect(
    await client.repositoryGitIdentityValue(firstRepository, 'user.name', true)
  ).toBe('Local Author')
  await client.setRepositoryGitIdentityValue(firstRepository, 'user.name', null)
  await client.setRepositoryGitIdentityValue(firstRepository, 'user.name', null)
  expect(
    await client.repositoryGitIdentityValue(firstRepository, 'user.name', true)
  ).toBeNull()
  expect(
    await client.repositoryGitIdentityValue(firstRepository, 'user.name', false)
  ).toBe('Bridge Test')
}
