// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it } from 'vitest'

/**
 * Request budget review coverage (R7): the bridge caps concurrent sessions
 * and the websocket message size so a stuck or hostile renderer cannot pin
 * the process. Both behaviors are pinned against a real server.
 */

let directory: string | undefined
let server: ChildProcess | undefined
let dom: JSDOM | undefined
const held: Socket[] = []

afterEach(async () => {
  for (const socket of held.splice(0)) socket.destroy()
  dom?.window.close()
  dom = undefined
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
  server = undefined
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

interface BridgeHandle {
  readonly wsUrl: string
  readonly host: string
  readonly port: number
  readonly token: string
}

async function startBridge(): Promise<BridgeHandle> {
  directory = await mkdtemp(path.join(tmpdir(), 'desktop-bridge-budget-'))
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  )
  Object.assign(env, {
    HOME: directory,
    USERPROFILE: directory,
    XDG_CONFIG_HOME: path.join(directory, 'config'),
  })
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
  const session = new URL(address.slice(5))
  dom = new JSDOM('', { url: address.slice(5) })
  return {
    wsUrl: `ws://${session.host}/ws`,
    host: session.hostname,
    port: Number(session.port),
    token: session.hash.replace(/^#token=/, ''),
  }
}

/** One raw upgrade, left open when it succeeds so it keeps its session
 *  permit; resolves with the handshake status. */
function holdUpgrade(bridge: BridgeHandle): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(bridge.port, bridge.host)
    let response = ''
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write(
        [
          'GET /ws HTTP/1.1',
          `Host: ${bridge.host}:${bridge.port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          `Origin: http://${bridge.host}:${bridge.port}`,
          '',
          '',
        ].join('\r\n')
      )
    })
    socket.on('data', chunk => {
      if (response.includes('\r\n')) return
      response += chunk.toString('latin1')
      const end = response.indexOf('\r\n')
      if (end === -1) return
      const status = Number(response.slice(9, end).split(' ')[0])
      if (status === 101) {
        held.push(socket)
      } else {
        socket.destroy()
      }
      resolve(status)
    })
    socket.setTimeout(8000, () => {
      socket.destroy()
      reject(new Error('upgrade timed out'))
    })
  })
}

it('caps concurrent sessions and recovers the budget as sessions end', async () => {
  const bridge = await startBridge()
  // The session permit is acquired at upgrade time: even a session that
  // never authenticates holds its slot until the connection ends.
  for (let index = 0; index < 16; index++) {
    expect(await holdUpgrade(bridge), `session ${index + 1}`).toBe(101)
  }
  expect(await holdUpgrade(bridge), 'seventeenth session').toBe(429)

  // Releasing one slot admits exactly one more session.
  held.shift()?.destroy()
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(await holdUpgrade(bridge), 'after one release').toBe(101)
  expect(await holdUpgrade(bridge), 'still saturated').toBe(429)
}, 60000)

it('drops websocket messages beyond the size cap', async () => {
  const bridge = await startBridge()
  const result = await new Promise<{ code: number; messages: string[] }>(
    (resolve, reject) => {
      const ws = new dom!.window.WebSocket(bridge.wsUrl)
      const messages: string[] = []
      const timer = setTimeout(
        () => reject(new Error('session timed out')),
        10000
      )
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ token: bridge.token }))
      })
      ws.addEventListener('message', event => {
        messages.push(String(event.data))
        if (messages.length === 1) {
          // Authenticated. A message frame above the 64 KiB cap must end the
          // session rather than be processed.
          ws.send('x'.repeat(128 * 1024))
        }
      })
      ws.addEventListener('error', () => {})
      ws.addEventListener('close', event => {
        clearTimeout(timer)
        resolve({ code: event.code, messages })
      })
    }
  )
  // The ready banner proves authentication happened, and the close followed
  // the oversized frame rather than any reply to it.
  expect(JSON.parse(result.messages[0]).ready).toBe(true)
  expect(result.messages.length).toBe(1)
  expect(result.code).not.toBe(1000)
}, 30000)
