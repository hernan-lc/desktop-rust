// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import type { Repository } from '../../src/models/repository'
import {
  bounded,
  createBackendWebSocketHarness,
  enabled,
  JSDOM,
} from '../helpers/backend-websocket-harness'

const route = vi.hoisted(() => ({
  client: undefined as BackendClient | undefined,
}))
vi.mock('../../src/lib/custom-integration', () => ({}))
vi.mock('../../src/backend/client', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/backend/client')>()),
  backend: () => {
    if (!route.client) throw new Error('No integration backend selected')
    return route.client
  },
}))
const { state } = createBackendWebSocketHarness(route)

describe.skipIf(!enabled || process.platform === 'win32')(
  'real Rust WebSocket bridge',
  () => {
    it('pushes a reviewed branch and tag over WebSocket', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-push-bridge-')
      )
      state.server = spawn(
        path.resolve('rust/target/debug/desktop-rs'),
        [
          '--config',
          path.join(state.directory, 'registry.json'),
          'serve',
          '--empty',
          '--port',
          '0',
        ],
        {
          env: {
            ...process.env,
            HOME: state.directory,
            GIT_CONFIG_NOSYSTEM: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      )
      const lines = createInterface({ input: state.server.stderr! })
      const line = await bounded(
        new Promise<string>((resolve, reject) => {
          lines.once('line', resolve)
          state.server!.once('error', reject)
          state.server!.once('exit', code =>
            reject(new Error(`bridge exited before startup: ${code}`))
          )
        })
      )
      state.dom = new JSDOM('', {
        url: line.slice(5),
      })
      vi.stubGlobal('window', state.dom.window)
      vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
      vi.stubGlobal('WebSocket', state.dom.window.WebSocket)
      vi.stubGlobal('location', state.dom.window.location)
      const client = new BackendClient()
      state.clients.push(client)
      await bounded(client.waitReady())
      route.client = client
      const repository = path.join(state.directory, 'repository')
      const remote = path.join(state.directory, 'remote.git')
      execFileSync('git', ['init', '-q', '-b', 'main', repository])
      execFileSync('git', ['init', '--bare', '-q', remote])
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repository, ...args], {
          encoding: 'utf8',
        }).trim()
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-qm',
        'base'
      )
      git('tag', 'v1')
      git('remote', 'add', 'origin', remote)
      const hook = path.join(repository, '.git/hooks/pre-push')
      await writeFile(hook, '#!/bin/sh\ncat > hook-input\n')
      await chmod(hook, 0o755)
      await client.selectBrowserRepository(repository)
      const { push } = await import('../../src/lib/git/push')
      const progress = vi.fn()
      const terminal = vi.fn()
      const hookProgress = vi.fn()
      await push(
        { path: repository } as Repository,
        { name: 'origin', url: remote },
        'main',
        null,
        ['v1'],
        {
          onHookProgress: hookProgress,
          onHookFailure: async () => 'abort',
          onTerminalOutputAvailable: subscribe => {
            subscribe(terminal)
          },
        },
        progress
      )
      const target = (...args: string[]) =>
        execFileSync('git', ['-C', remote, ...args], {
          encoding: 'utf8',
        }).trim()
      expect(target('rev-parse', 'refs/heads/main')).toBe(
        git('rev-parse', 'HEAD')
      )
      expect(target('rev-parse', 'refs/tags/v1')).toBe(git('rev-parse', 'HEAD'))
      expect(progress).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'push', remote: 'origin', value: 0 })
      )
      expect(terminal).toHaveBeenCalled()
      expect(hookProgress.mock.calls.map(([value]) => value.status)).toEqual([
        'started',
        'finished',
      ])
      expect(
        await readFile(path.join(repository, 'hook-input'), 'utf8')
      ).toContain('refs/heads/main')
    }, 90_000)
    it('fetches a reviewed local remote over WebSocket', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-fetch-bridge-')
      )
      state.server = spawn(
        path.resolve('rust/target/debug/desktop-rs'),
        [
          '--config',
          path.join(state.directory, 'registry.json'),
          'serve',
          '--empty',
          '--port',
          '0',
        ],
        {
          env: {
            ...process.env,
            HOME: state.directory,
            GIT_CONFIG_NOSYSTEM: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      )
      const lines = createInterface({ input: state.server.stderr! })
      const line = await bounded(
        new Promise<string>((resolve, reject) => {
          lines.once('line', resolve)
          state.server!.once('error', reject)
          state.server!.once('exit', code =>
            reject(new Error(`bridge exited before startup: ${code}`))
          )
        })
      )
      const sessionUrl = line.startsWith('Open ') ? line.slice(5) : ''
      expect(sessionUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/)
      state.dom = new JSDOM('', { url: sessionUrl })
      vi.stubGlobal('window', state.dom.window)
      vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
      vi.stubGlobal('WebSocket', state.dom.window.WebSocket)
      vi.stubGlobal('location', state.dom.window.location)
      const client = new BackendClient()
      state.clients.push(client)
      await bounded(client.waitReady())
      route.client = client
      const { fetch: fetchRemote, fetchRefspec } = await import(
        '../../src/lib/git/fetch'
      )
      const source = path.join(state.directory, 'source')
      const repository = path.join(state.directory, 'repository')
      execFileSync('git', ['init', '-q', '-b', 'main', source])
      execFileSync('git', [
        '-C',
        source,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '--author=Test <test@example.invalid>',
        '-qm',
        'base',
      ])
      execFileSync('git', [
        '-C',
        source,
        '-c',
        'user.name=Second',
        '-c',
        'user.email=second@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '--author=Second <second@example.invalid>',
        '-qm',
        'second',
      ])
      await client.request('init_repository', { path: repository })
      await client.selectBrowserRepository(repository)
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repository, ...args], {
          encoding: 'utf8',
        }).trim()
      git('remote', 'add', '--', '--test', source)
      await expect(
        client.fetchRepositoryRemote(repository, '--test', '/wrong/path', false)
      ).rejects.toThrow()
      const actionProgress = vi.fn()
      await fetchRemote(
        { path: repository, gitHubRepository: null } as Repository,
        { name: '--test', url: source },
        actionProgress,
        true,
        false
      )
      expect(actionProgress).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'fetch', remote: '--test', value: 0 })
      )
      expect(
        actionProgress.mock.calls.some(
          ([value]) => typeof value.description === 'string'
        )
      ).toBe(true)
      expect(git('rev-parse', 'refs/remotes/--test/main')).toBe(
        execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim()
      )
      expect(
        await readFile(path.join(repository, '.git', 'FETCH_HEAD'), 'utf8')
      ).toContain('branch')
      const repositoryModel = {
        path: repository,
        gitHubRepository: null,
      } as Repository
      const { getAuthors } = await import('../../src/lib/git/log')
      const head = git('rev-parse', 'refs/remotes/--test/main')
      const previous = git('rev-parse', `${head}^`)
      expect(
        (await getAuthors(repositoryModel, [head.toUpperCase(), previous])).map(
          author => author.name
        )
      ).toEqual(['Second', 'Test'])
      await expect(
        getAuthors(repositoryModel, [head, head.toUpperCase()])
      ).rejects.toThrow('Commit to author mismatch')
      await expect(
        getAuthors(repositoryModel, ['refs/remotes/--test/main'])
      ).rejects.toThrow()
      const { updateRemoteHEAD } = await import('../../src/lib/git/remote')
      git('symbolic-ref', '--delete', 'refs/remotes/--test/HEAD')
      await updateRemoteHEAD(
        repositoryModel,
        { name: '--test', url: source },
        true
      )
      expect(git('symbolic-ref', 'refs/remotes/--test/HEAD')).toBe(
        'refs/remotes/--test/main'
      )
      await fetchRefspec(
        repositoryModel,
        { name: '--test', url: source },
        'refs/heads/main:refs/remotes/--test/review'
      )
      expect(git('rev-parse', 'refs/remotes/--test/review')).toBe(
        git('rev-parse', 'refs/remotes/--test/main')
      )
      await expect(
        fetchRefspec(
          repositoryModel,
          { name: '--test', url: source },
          'refs/heads/missing'
        )
      ).resolves.toBeUndefined()
      const missing = path.join(state.directory, 'missing-remote')
      git('remote', 'add', 'missing', missing)
      await expect(
        fetchRemote(
          { path: repository, gitHubRepository: null } as Repository,
          { name: 'missing', url: missing }
        )
      ).rejects.toMatchObject({
        name: 'GitError',
        result: { exitCode: expect.any(Number) },
      })
    }, 90_000)
    it('fast-forwards reviewed tracking branches without touching FETCH_HEAD', async () => {
      state.directory = await mkdtemp(path.join(tmpdir(), 'desktop-ff-bridge-'))
      state.server = spawn(
        path.resolve('rust/target/debug/desktop-rs'),
        [
          '--config',
          path.join(state.directory, 'registry.json'),
          'serve',
          '--empty',
          '--port',
          '0',
        ],
        {
          env: {
            ...process.env,
            HOME: state.directory,
            GIT_CONFIG_NOSYSTEM: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      )
      const lines = createInterface({ input: state.server.stderr! })
      const line = await bounded(
        new Promise<string>((resolve, reject) => {
          lines.once('line', resolve)
          state.server!.once('error', reject)
          state.server!.once('exit', code =>
            reject(new Error(`bridge exited before startup: ${code}`))
          )
        })
      )
      const sessionUrl = line.startsWith('Open ') ? line.slice(5) : ''
      expect(sessionUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/)
      state.dom = new JSDOM('', { url: sessionUrl })
      vi.stubGlobal('window', state.dom.window)
      vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
      vi.stubGlobal('WebSocket', state.dom.window.WebSocket)
      const client = new BackendClient()
      state.clients.push(client)
      await bounded(client.waitReady())
      const repository = path.join(state.directory, 'repository')
      await client.request('init_repository', { path: repository })
      await client.selectBrowserRepository(repository)
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repository, ...args], {
          encoding: 'utf8',
        }).trim()
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'commit.gpgsign', 'false')
      await writeFile(path.join(repository, 'file'), 'base\n')
      git('add', 'file')
      git('commit', '-qm', 'base')
      const sha = git('rev-parse', 'HEAD')
      git('branch', 'tracking', sha)
      await writeFile(path.join(repository, 'file'), 'new\n')
      git('commit', '-qam', 'new')
      const upstreamSha = git('rev-parse', 'HEAD')
      git('config', 'remote.origin.url', 'https://example.invalid/repo')
      git(
        'config',
        'remote.origin.fetch',
        '+refs/heads/*:refs/remotes/origin/*'
      )
      git('config', 'branch.tracking.remote', 'origin')
      git('config', 'branch.tracking.merge', 'refs/heads/topic')
      git('update-ref', 'refs/remotes/origin/topic', upstreamSha)
      await writeFile(path.join(repository, '.git', 'FETCH_HEAD'), 'keep\n')
      const branches = [
        {
          ref: 'refs/heads/tracking',
          sha,
          upstreamRef: 'refs/remotes/origin/topic',
          upstreamSha,
        },
      ]
      await expect(
        client.fastForwardRepositoryBranches(
          repository,
          [{ ...branches[0], sha: '0'.repeat(40) }],
          false
        )
      ).rejects.toThrow()
      await client.fastForwardRepositoryBranches(repository, branches, false)
      expect(git('rev-parse', 'tracking')).toBe(upstreamSha)
      expect(
        await readFile(path.join(repository, '.git', 'FETCH_HEAD'), 'utf8')
      ).toBe('keep\n')
    }, 90_000)
    it('performs reviewed mixed reset without changing working bytes', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-reset-bridge-')
      )
      state.server = spawn(
        path.resolve('rust/target/debug/desktop-rs'),
        [
          '--config',
          path.join(state.directory, 'registry.json'),
          'serve',
          '--empty',
          '--port',
          '0',
        ],
        {
          env: {
            ...process.env,
            HOME: state.directory,
            GIT_CONFIG_NOSYSTEM: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      )
      const lines = createInterface({ input: state.server.stderr! })
      const line = await bounded(
        new Promise<string>((resolve, reject) => {
          lines.once('line', resolve)
          state.server!.once('error', reject)
          state.server!.once('exit', code =>
            reject(new Error(`bridge exited before startup: ${code}`))
          )
        })
      )
      const sessionUrl = line.startsWith('Open ') ? line.slice(5) : ''
      expect(sessionUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/)
      state.dom = new JSDOM('', { url: sessionUrl })
      vi.stubGlobal('window', state.dom.window)
      vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
      vi.stubGlobal('WebSocket', state.dom.window.WebSocket)
      const client = new BackendClient()
      state.clients.push(client)
      await bounded(client.waitReady())
      const repository = path.join(state.directory, 'repository')
      await client.request('init_repository', { path: repository })
      await client.selectBrowserRepository(repository)
      execFileSync('git', [
        '-C',
        repository,
        'config',
        'commit.gpgsign',
        'false',
      ])
      await writeFile(path.join(repository, 'file'), 'base\n')
      execFileSync('git', ['-C', repository, 'add', 'file'])
      execFileSync('git', [
        '-C',
        repository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-qm',
        'base',
      ])
      const target = execFileSync(
        'git',
        ['-C', repository, 'rev-parse', 'HEAD'],
        { encoding: 'utf8' }
      ).trim()
      await writeFile(path.join(repository, 'file'), 'commit\n')
      execFileSync('git', [
        '-C',
        repository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-qam',
        'change',
      ])
      const head = execFileSync(
        'git',
        ['-C', repository, 'rev-parse', 'HEAD'],
        { encoding: 'utf8' }
      ).trim()
      const branch = execFileSync(
        'git',
        ['-C', repository, 'symbolic-ref', 'HEAD'],
        { encoding: 'utf8' }
      ).trim()
      await writeFile(path.join(repository, 'file'), 'working\n')
      const request = { target, head, branch, undo: true }
      await expect(
        client.mixedResetRepository(repository, { ...request, target: head })
      ).rejects.toThrow()
      await client.mixedResetRepository(repository, request)
      expect(
        execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim()
      ).toBe(target)
      expect(
        execFileSync('git', ['-C', repository, 'show', ':file'], {
          encoding: 'utf8',
        })
      ).toBe('base\n')
      expect(await readFile(path.join(repository, 'file'), 'utf8')).toBe(
        'working\n'
      )
    }, 90_000)

    // This journey exercises many real Git and bridge workflows; slower hosts
    // can exceed the smaller timeout even while every operation is progressing.
  }
)
