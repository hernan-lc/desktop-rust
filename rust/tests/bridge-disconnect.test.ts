// @vitest-environment node
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { BackendClient } from '../../app/src/backend/client'

/**
 * State consistency under transport death (R7): an operation in flight when
 * the bridge dies must reject promptly with the uncertain-side-effect
 * contract, never hang. The bridge socket cannot be dropped selectively from
 * outside, so the server process itself is killed mid-operation.
 */

let directory: string | undefined
let server: ChildProcess | undefined
let dom: JSDOM | undefined
let client: BackendClient | undefined

afterEach(async () => {
  client?.close()
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill('SIGKILL')
  }
  dom?.window.close()
  vi.unstubAllGlobals()
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
  server = undefined
  client = undefined
})

it('rejects an in-flight operation promptly when the bridge dies', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'desktop-bridge-disconnect-'))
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
    execFileSync('git', args, { env, encoding: 'utf8', timeout: 30000 }).trim()

  // Random bytes do not compress: packing them keeps the clone in flight for
  // seconds on constrained hardware, so the kill always lands mid-operation.
  const source = path.join(directory, 'source')
  await mkdir(source)
  git('init', '-q', '-b', 'main', source)
  git('-C', source, 'config', 'user.name', 'Test')
  git('-C', source, 'config', 'user.email', 'test@example.invalid')
  git('-C', source, 'config', 'commit.gpgsign', 'false')
  await writeFile(path.join(source, 'payload'), randomBytes(12 * 1024 * 1024))
  git('-C', source, 'add', 'payload')
  git('-C', source, 'commit', '-qm', 'payload')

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
      20000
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

  const target = path.join(directory, 'target')
  const operation = client.cloneRepository({
    url: `file://${source}`,
    path: target,
    default_branch: 'main',
  })
  // The rejection must win the race against the clone finishing; attach
  // expectations before killing so an early failure is still observed.
  const verdict = operation.then(
    () => ({ kind: 'completed' as const }),
    error => ({ kind: 'rejected' as const, error })
  )

  // Let the operation reach the server, then kill the process outright: the
  // socket dies with it, which is exactly a power-loss-shaped disconnect.
  await new Promise(resolve => setTimeout(resolve, 250))
  server.kill('SIGKILL')

  const started = Date.now()
  const outcome = await verdict
  const elapsed = Date.now() - started
  expect(outcome.kind).toBe('rejected')
  if (outcome.kind === 'rejected') {
    expect(outcome.error).toMatchObject({
      code: 'disconnected',
      // In-flight side effects are unconfirmed: the operation may have
      // completed, so the error must not invite a blind retry.
      retryable: false,
    })
    expect(String(outcome.error.message)).toContain('may have completed')
  }
  // The close event reaches the client without server cooperation; rejection
  // must be prompt, not a timeout-shaped hang.
  expect(elapsed).toBeLessThan(10000)
}, 60000)
