// @vitest-environment node
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import {
  BackendClient,
  FetchPreviewUnsupported,
} from '../../app/src/backend/client'

let directory: string | undefined
let server: ChildProcess | undefined
let dom: JSDOM | undefined
let client: BackendClient | undefined

afterEach(async () => {
  client?.close()
  if (server && server.exitCode === null && server.signalCode === null) {
    const child = server
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill('SIGTERM')
    })
  }
  dom?.window.close()
  vi.unstubAllGlobals()
  if (directory) await rm(directory, { recursive: true, force: true })
})

// Typed transport operations must independently reject unsafe or
// credential-bearing destinations before any network or worktree mutation,
// even though remote discovery preserves configured URLs exactly.
it('rejects unsafe transport destinations without mutating the repository', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'desktop-transport-guard-'))
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('GIT_') && key !== 'GH_TOKEN' && key !== 'GITHUB_TOKEN'
    )
  )
  Object.assign(env, {
    HOME: directory,
    USERPROFILE: directory,
    XDG_CONFIG_HOME: path.join(directory, 'config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(directory, 'gitconfig'),
    GIT_TEMPLATE_DIR: path.join(directory, 'templates'),
    GIT_TERMINAL_PROMPT: '0',
  })
  await mkdir(env.GIT_TEMPLATE_DIR!, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', args, { env, encoding: 'utf8', timeout: 20_000 }).trim()
  const source = path.join(directory, 'source')
  const target = path.join(directory, 'target')
  await mkdir(source)
  git('init', '-q', '-b', 'main', source)
  git('-C', source, 'config', 'user.name', 'Test')
  git('-C', source, 'config', 'user.email', 'test@example.invalid')
  git('-C', source, 'config', 'commit.gpgsign', 'false')
  await writeFile(path.join(source, 'base'), 'base\n')
  git('-C', source, 'add', 'base')
  git('-C', source, 'commit', '-qm', 'base')
  git('clone', '-q', '--no-local', source, target)
  git('-C', target, 'config', 'user.name', 'Test')
  git('-C', target, 'config', 'user.email', 'test@example.invalid')
  git('-C', target, 'config', 'commit.gpgsign', 'false')
  server = spawn(
    path.resolve('rust/target/debug/desktop-rs'),
    [
      '--config',
      path.join(directory, 'registry.json'),
      'serve',
      '--empty',
      '--port',
      '0',
    ],
    { env, stdio: ['ignore', 'ignore', 'pipe'] }
  )
  const lines = createInterface({ input: server.stderr! })
  const address = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('bridge startup timed out')),
      20_000
    )
    lines.once('line', line => {
      clearTimeout(timer)
      resolve(line)
    })
    server!.once('error', reject)
    server!.once('exit', code => reject(new Error(`bridge exited: ${code}`)))
  })
  expect(address.startsWith('Open ')).toBe(true)
  dom = new JSDOM('', { url: address.slice(5) })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('sessionStorage', dom.window.sessionStorage)
  vi.stubGlobal('WebSocket', dom.window.WebSocket)
  vi.stubGlobal('location', dom.window.location)
  client = new BackendClient()
  await client.waitReady()
  await client.selectBrowserRepository(target)

  const hostile = [
    [
      'password in userinfo',
      'https://user:synthetic-secret@example.invalid/repo',
    ],
    ['username in userinfo', 'https://user@example.invalid/repo'],
    ['query component', 'https://example.invalid/repo?token=abc'],
    ['fragment component', 'https://example.invalid/repo#fragment'],
    ['remote helper syntax', 'ext::sh -c "touch exploited"%'],
    ['unknown scheme', 'foo://example.invalid/repo'],
    ['control character', 'https://example.invalid/re\x07po'],
    ['scp syntax with username', 'someone@example.invalid:repo'],
  ] as const

  for (const [label, url] of hostile) {
    const fetchRefsBefore = git(
      '-C',
      target,
      'for-each-ref',
      '--format=%(refname)'
    )
    await expect(
      client.fetchRepositoryRemote(target, 'origin', url, false),
      `fetch must reject ${label}`
    ).rejects.toBeInstanceOf(FetchPreviewUnsupported)
    await expect(
      client.pullRepositoryRemote(target, {
        remote: 'origin',
        expected_url: url,
        no_verify: false,
        report_progress: false,
        require_hook_callbacks: false,
      }),
      `pull must reject ${label}`
    ).rejects.toBeInstanceOf(FetchPreviewUnsupported)
    await expect(
      client.pushRepositoryRemote(target, {
        remote: 'origin',
        expected_url: url,
        local_branch: 'main',
        remote_branch: 'main',
        tags: [],
        force_with_lease: false,
        no_verify: false,
        report_progress: false,
        require_hook_callbacks: false,
      }),
      `push must reject ${label}`
    ).rejects.toBeInstanceOf(FetchPreviewUnsupported)
    // Rejection happens before mutation: no FETCH_HEAD, no ref changes.
    expect(() =>
      git('-C', target, 'rev-parse', '--verify', '-q', 'FETCH_HEAD')
    ).toThrow()
    expect(git('-C', target, 'for-each-ref', '--format=%(refname)')).toBe(
      fetchRefsBefore
    )
  }

  // Positive control: the configured safe file path still transports.
  const expected = git('-C', target, 'remote', 'get-url', 'origin')
  await expect(
    client.fetchRepositoryRemote(target, 'origin', expected, false)
  ).resolves.toBeUndefined()
}, 120_000)
