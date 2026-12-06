// Shared harness for integration tests that exercise the real Rust WebSocket bridge.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'

export const enabled = process.env.DESKTOP_TEST_BRIDGE === '1'
export const canSandboxXdgOpen =
  process.platform === 'linux' &&
  existsSync('/usr/bin/xdg-open') &&
  spawnSync(
    'unshare',
    [
      '--user',
      '--map-root-user',
      '--mount',
      '--propagation',
      'private',
      'sh',
      '-c',
      'mount --bind /usr/bin/xdg-open /usr/bin/xdg-open',
    ],
    { stdio: 'ignore' }
  ).status === 0

export interface IDom {
  readonly window: Window & typeof globalThis & { close(): void }
}

export const JSDOM = createRequire(import.meta.url)('jsdom').JSDOM as new (
  html: string,
  options: { url: string }
) => IDom

export interface IBackendWebSocketState {
  server: ChildProcess | undefined
  directory: string | undefined
  dom: IDom | undefined
  clients: BackendClient[]
}

export async function bounded<T>(
  promise: Promise<T>,
  milliseconds = 10_000
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('integration operation timed out')),
          milliseconds
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>
): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await predicate())) {
    if (Date.now() >= deadline)
      throw new Error('integration condition timed out')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

export function createBackendWebSocketHarness(route?: {
  client: BackendClient | undefined
}) {
  const state: IBackendWebSocketState = {
    server: undefined,
    directory: undefined,
    dom: undefined,
    clients: [],
  }
  const setupLocalStorage = globalThis.localStorage

  async function connectHooksShell(
    cwd: string,
    shell: string,
    binary = path.resolve('rust/target/debug/desktop-rs')
  ): Promise<BackendClient> {
    state.server = spawn(
      binary,
      [
        '--config',
        path.join(cwd, 'registry.json'),
        'serve',
        '--empty',
        '--port',
        '0',
      ],
      {
        env: {
          ...process.env,
          HOME: cwd,
          SHELL: shell,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: path.join(cwd, 'global-config'),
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
    return client
  }

  afterEach(async () => {
    if (route) route.client = undefined
    for (const value of state.clients.splice(0)) value.close()
    state.dom?.window.close()
    state.dom = undefined
    if (
      state.server &&
      state.server.exitCode === null &&
      state.server.signalCode === null
    ) {
      const child = state.server
      const exited = new Promise<void>(resolve =>
        child.once('exit', () => resolve())
      )
      child.kill('SIGINT')
      try {
        await bounded(exited)
      } catch {
        child.kill('SIGKILL')
        await bounded(exited)
      }
    }
    state.server = undefined
    vi.unstubAllGlobals()
    Object.defineProperty(globalThis, 'localStorage', {
      value: setupLocalStorage,
      configurable: true,
      writable: true,
    })
    if (state.directory)
      await rm(state.directory, { recursive: true, force: true })
    state.directory = undefined
  })

  return { state, connectHooksShell }
}
