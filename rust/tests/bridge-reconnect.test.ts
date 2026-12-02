// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { BackendClient } from '../../app/src/backend/client'

/**
 * Reconnect-after-restart behavior (R7): the bridge mints a fresh session
 * token at every start, so a client holding the old token can never rejoin a
 * restarted server. Pinning what the client does instead: the reconnect loop
 * ends in a terminal unauthorized state and later operations fail fast
 * instead of queueing forever.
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

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  if (address === null || typeof address === 'string') {
    throw new Error('probe did not bind a port')
  }
  const port = address.port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}

async function startBridge(
  root: string,
  env: NodeJS.ProcessEnv,
  port: number
): Promise<string> {
  server = spawn(
    path.resolve('rust/target/debug/desktop-rs'),
    [
      '--config',
      path.join(root, 'registry.json'),
      'serve',
      '--empty',
      '--port',
      String(port),
    ],
    { env, stdio: ['ignore', 'ignore', 'pipe'] }
  )
  const lines = createInterface({ input: server.stderr! })
  return await new Promise<string>((resolve, reject) => {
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
}

it('goes terminally unauthorized when the restarted bridge mints a new token', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'desktop-bridge-reconnect-'))
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  )
  Object.assign(env, {
    HOME: directory,
    USERPROFILE: directory,
    XDG_CONFIG_HOME: path.join(directory, 'config'),
  })
  await mkdir(env.XDG_CONFIG_HOME!, { recursive: true })
  const port = await freePort()

  const first = await startBridge(directory, env, port)
  expect(first.startsWith('Open ')).toBe(true)
  dom = new JSDOM('', { url: first.slice(5) })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('sessionStorage', dom.window.sessionStorage)
  vi.stubGlobal('WebSocket', dom.window.WebSocket)
  vi.stubGlobal('location', dom.window.location)
  client = new BackendClient()
  await client.waitReady()

  // Stop the first server gently so the port is free, then bring the
  // replacement up on the same address before the client's one-second
  // reconnect timer fires.
  await new Promise<void>(resolve => {
    server!.once('exit', () => resolve())
    server!.kill('SIGTERM')
  })
  server = undefined
  const second = await startBridge(directory, env, port)
  expect(second.startsWith('Open ')).toBe(true)
  // A restarted server must mint a fresh token: reusing one would let any
  // leaked session URL keep working against the new process.
  expect(second.slice(5)).not.toBe(first.slice(5))

  // The reconnect loop fires within about a second; the replacement server
  // rejects the stale token with 1008 and the client goes terminal. After
  // that, operations must fail fast with the unauthorized verdict instead of
  // queueing behind a reconnect that can never succeed.
  const deadline = Date.now() + 15000
  let verdict: unknown
  for (;;) {
    try {
      await client.waitReady()
      await new Promise(resolve => setTimeout(resolve, 250))
      if (Date.now() > deadline) {
        throw new Error('client never went terminal')
      }
    } catch (error) {
      verdict = error
      break
    }
  }
  expect(verdict).toMatchObject({ code: 'unauthorized', retryable: false })

  await expect(client.repositoryType(directory)).rejects.toMatchObject({
    code: 'unauthorized',
  })
}, 60000)
