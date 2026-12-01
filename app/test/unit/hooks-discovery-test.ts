// @vitest-environment node
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { discoverRepoHooks } from '../../src/lib/hooks/get-repo-hooks'
import { quoteGitConfigParameter } from '../../src/lib/hooks/git-config-parameters'

describe.skipIf(process.platform === 'win32')('Git hook discovery', () => {
  let root: string | undefined
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
    root = undefined
  })

  it('resolves configured relative hook paths and honors the last value', async () => {
    root = mkdtempSync(join(tmpdir(), 'desktop-hooks-config-'))
    execFileSync('git', ['init', '-q', root])
    const hooks = join(root, 'custom-hooks')
    mkdirSync(hooks)
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(hooks, 'pre-commit'), 0o755)
    execFileSync('git', ['config', '--add', 'core.hooksPath', 'missing'], {
      cwd: root,
    })
    execFileSync('git', ['config', '--add', 'core.hooksPath', 'custom-hooks'], {
      cwd: root,
    })
    await expect(discoverRepoHooks(root)).resolves.toEqual({
      path: hooks,
      hooks: ['pre-commit'],
    })
  })

  it('preserves an empty configured hooks path as the repository root', async () => {
    root = mkdtempSync(join(tmpdir(), 'desktop-hooks-empty-'))
    execFileSync('git', ['init', '-q', root])
    execFileSync('git', ['config', 'core.hooksPath', ''], { cwd: root })
    await expect(discoverRepoHooks(root)).resolves.toEqual({
      path: root,
      hooks: [],
    })
  })

  it('uses hook path configuration supplied through the operation environment', async () => {
    root = mkdtempSync(join(tmpdir(), 'desktop-hooks-env-'))
    execFileSync('git', ['init', '-q', root])
    const hooks = join(root, 'environment-hooks')
    mkdirSync(hooks)
    writeFileSync(join(hooks, 'commit-msg'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(hooks, 'commit-msg'), 0o755)
    const env = {
      GIT_CONFIG_PARAMETERS: quoteGitConfigParameter(`core.hooksPath=${hooks}`),
    }
    await expect(discoverRepoHooks(root, undefined, env)).resolves.toEqual({
      path: hooks,
      hooks: ['commit-msg'],
    })
  })

  it('expands tilde in configured hook paths using the operation home', async () => {
    root = mkdtempSync(join(tmpdir(), 'desktop-hooks-home-'))
    execFileSync('git', ['init', '-q', root])
    const home = join(root, 'home')
    const hooks = join(home, 'configured-hooks')
    mkdirSync(hooks, { recursive: true })
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    })
    execFileSync('git', ['config', 'core.hooksPath', '~/configured-hooks'], {
      cwd: root,
    })
    const env = { HOME: home }
    await expect(discoverRepoHooks(root, undefined, env)).resolves.toEqual({
      path: hooks,
      hooks: ['pre-commit'],
    })
  })

  it('preserves symlinked parent components in configured hook paths', async () => {
    root = mkdtempSync(join(tmpdir(), 'desktop-hooks-symlink-path-'))
    execFileSync('git', ['init', '-q', root])
    const hooks = join(root, 'nested', 'hooks')
    mkdirSync(hooks, { recursive: true })
    mkdirSync(join(root, 'nested', 'child'))
    symlinkSync(join('nested', 'child'), join(root, 'alias'))
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    })
    execFileSync('git', ['config', 'core.hooksPath', 'alias/../hooks'], {
      cwd: root,
    })
    const result = await discoverRepoHooks(root)
    expect(result.hooks).toEqual(['pre-commit'])
    expect(result.path).toBe(`${root}/alias/../hooks`)
    expect(
      execFileSync('git', ['-C', result.path, 'rev-parse', '--show-prefix'], {
        encoding: 'utf8',
      })
    ).toBe('nested/hooks/\n')
  })

  it('skips non-executable files, unknown names, and empty filters', async () => {
    root = mkdtempSync(join(tmpdir(), 'desktop-hooks-filter-'))
    execFileSync('git', ['init', '-q', root])
    const hooks = join(root, '.git', 'hooks')
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(hooks, 'pre-commit'), 0o644)
    writeFileSync(join(hooks, 'not-a-hook'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(hooks, 'not-a-hook'), 0o755)
    writeFileSync(join(hooks, 'post-merge.exe'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(hooks, 'post-merge.exe'), 0o755)
    expect((await discoverRepoHooks(root, [])).hooks).toEqual([])
    expect((await discoverRepoHooks(root)).hooks).toEqual([])
    writeFileSync(join(hooks, 'post-merge'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    })
    expect((await discoverRepoHooks(root)).hooks).toEqual(['post-merge'])
  })

  it('finds executable symlinked hooks but skips missing and directory targets', async () => {
    root = mkdtempSync(join(tmpdir(), 'desktop-hooks-discovery-'))
    execFileSync('git', ['init', '-q', root])
    const hooks = join(root, '.git', 'hooks')
    const target = join(root, 'hook-target')
    writeFileSync(target, '#!/bin/sh\nexit 0\n')
    chmodSync(target, 0o755)
    symlinkSync(target, join(hooks, 'pre-commit'))
    symlinkSync(join(root, 'missing'), join(hooks, 'commit-msg'))
    mkdirSync(join(root, 'hook-directory'))
    symlinkSync(join(root, 'hook-directory'), join(hooks, 'post-commit'))
    expect(
      (
        await discoverRepoHooks(root, [
          'pre-commit',
          'commit-msg',
          'post-commit',
        ])
      ).hooks
    ).toEqual(['pre-commit'])
    expect((await discoverRepoHooks(root, ['*'])).hooks).toEqual(['pre-commit'])
  })
})
