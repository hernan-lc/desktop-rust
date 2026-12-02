// @vitest-environment node
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { BackendClient } from '../../app/src/backend/client'

/**
 * Load consistency validation (R7): many operations in flight at once must
 * complete without cross-contamination, loss, or deadlock, and the bridge
 * must stay responsive afterwards.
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

it('completes concurrent operations without cross-contamination or loss', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'desktop-bridge-load-'))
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
    execFileSync('git', args, { env, encoding: 'utf8', timeout: 20000 }).trim()

  // Independent per-clone sources so no two operations share any state: the
  // only way a target can hold another operation's content is bridge-side
  // cross-contamination.
  const sources: string[] = []
  for (let index = 0; index < 8; index++) {
    const source = path.join(directory, `source-${index}`)
    await mkdir(source)
    git('init', '-q', '-b', 'main', source)
    git('-C', source, 'config', 'user.name', 'Test')
    git('-C', source, 'config', 'user.email', 'test@example.invalid')
    git('-C', source, 'config', 'commit.gpgsign', 'false')
    await writeFile(path.join(source, 'content'), `payload-${index}\n`)
    git('-C', source, 'add', 'content')
    git('-C', source, 'commit', '-qm', `commit-${index}`)
    sources.push(source)
  }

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

  // All eight clones in flight at once over one websocket: request/response
  // correlation is the only thing keeping each result with its caller.
  const targets = sources.map((_, index) =>
    path.join(directory, `target-${index}`)
  )
  const clones = sources.map((source, index) =>
    client!.cloneRepository({
      url: `file://${source}`,
      path: targets[index],
      default_branch: 'main',
    })
  )
  const outcomes = await Promise.allSettled(clones)
  for (const [index, outcome] of outcomes.entries()) {
    expect(outcome.status, `clone ${index}`).toBe('fulfilled')
  }

  // Every target holds exactly its own operation's content.
  for (let index = 0; index < sources.length; index++) {
    const content = await readFile(path.join(targets[index], 'content'), 'utf8')
    expect(content, `target ${index}`).toBe(`payload-${index}\n`)
    const head = git('-C', targets[index], 'log', '--format=%s', '-1')
    expect(head, `target ${index} commit`).toBe(`commit-${index}`)
  }

  // The bridge is still responsive after the burst: a fresh operation round
  // trips normally instead of finding a deadlocked or degraded server.
  const probe = path.join(directory, 'probe')
  await client.cloneRepository({
    url: `file://${sources[0]}`,
    path: probe,
    default_branch: 'main',
  })
  expect(await readFile(path.join(probe, 'content'), 'utf8')).toBe(
    'payload-0\n'
  )
}, 120000)
