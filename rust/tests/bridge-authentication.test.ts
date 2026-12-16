// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it } from 'vitest'

/**
 * Bridge authentication review coverage (R7): the session token plus the
 * Origin/Host checks are the only boundary between the renderer and every
 * typed operation the bridge exposes, so the rejection behavior is pinned
 * end to end against a real server.
 */

let directory: string | undefined
let server: ChildProcess | undefined
let dom: JSDOM | undefined

afterEach(async () => {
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
  directory = await mkdtemp(path.join(tmpdir(), 'desktop-bridge-auth-'))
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
  expect(address.startsWith('Open ')).toBe(true)
  const session = new URL(address.slice(5))
  const token = session.hash.replace(/^#token=/, '')
  expect(token.length).toBeGreaterThan(0)
  // The renderer realm derives its Origin from the session URL, exactly like
  // the production frontend does.
  dom = new JSDOM('', { url: address.slice(5) })
  return {
    wsUrl: `ws://${session.host}/ws`,
    host: session.hostname,
    port: Number(session.port),
    token,
  }
}

interface CloseResult {
  readonly code: number
  readonly messages: string[]
}

/** Drive one websocket session through the renderer realm's WebSocket: send
 *  `first` (unless null) and collect what arrives until the server closes.
 *  A server that keeps the session open past the first message means the
 *  authentication succeeded: the client closes instead and the messages
 *  collected so far carry the verdict. */
function converse(url: string, first: string | null): Promise<CloseResult> {
  return new Promise((resolve, reject) => {
    const ws = new dom!.window.WebSocket(url)
    const messages: string[] = []
    let done = false
    const finish = (code: number) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, messages })
    }
    const timer = setTimeout(() => {
      ws.close()
      finish(-1)
    }, 10000)
    ws.addEventListener('open', () => {
      if (first !== null) ws.send(first)
    })
    ws.addEventListener('message', event => {
      messages.push(String(event.data))
      if (messages.length === 1) {
        // Authenticated sessions stay open; the banner is the success signal.
        ws.close()
        finish(1000)
      }
    })
    ws.addEventListener('error', () => {
      // An error is always followed by close; the close carries the verdict.
    })
    ws.addEventListener('close', event => {
      finish(event.code)
    })
  })
}

/** Perform a raw HTTP websocket upgrade with full control over the headers;
 *  the status line carries the verdict since rejections happen pre-upgrade. */
function rawUpgrade(
  bridge: BridgeHandle,
  headers: Record<string, string>
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(bridge.port, bridge.host)
    let response = ''
    socket.once('error', reject)
    socket.once('connect', () => {
      const lines = [
        'GET /ws HTTP/1.1',
        `Host: ${headers.Host ?? `${bridge.host}:${bridge.port}`}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
      ]
      if (headers.Origin !== undefined) {
        lines.push(`Origin: ${headers.Origin}`)
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    })
    socket.on('data', chunk => {
      response += chunk.toString('latin1')
      const end = response.indexOf('\r\n')
      if (end !== -1) {
        socket.destroy()
        const status = Number(response.slice(9, end).split(' ')[0])
        resolve(status)
      }
    })
    socket.setTimeout(8000, () => {
      socket.destroy()
      reject(new Error('upgrade timed out'))
    })
  })
}

it('accepts the session token and rejects every other authentication shape', async () => {
  const bridge = await startBridge()

  // The legitimate session: token in the first frame, ready banner back.
  const good = await converse(
    bridge.wsUrl,
    JSON.stringify({ token: bridge.token })
  )
  expect(good.messages.length).toBeGreaterThan(0)
  const ready = JSON.parse(good.messages[0])
  expect(ready.ready).toBe(true)
  expect(ready.version).toBeGreaterThan(0)

  // A wrong token of the right shape is a policy violation, not a protocol error.
  const wrong = await converse(
    bridge.wsUrl,
    JSON.stringify({ token: '00000000-0000-0000-0000-000000000000' })
  )
  expect(wrong.code).toBe(1008)
  expect(wrong.messages).toEqual([])

  // Malformed JSON can never authenticate.
  const garbage = await converse(bridge.wsUrl, 'not json at all')
  expect(garbage.code).toBe(1008)

  // Valid JSON without the token field authenticates nothing.
  const shapeless = await converse(bridge.wsUrl, JSON.stringify({ hello: 1 }))
  expect(shapeless.code).toBe(1008)

  // Never sending the first frame closes the connection without a banner.
  const silent = await converse(bridge.wsUrl, null)
  expect(silent.messages).toEqual([])

  // A good session still works after the rejections: rejections neither
  // poison the listener nor consume the session budget permanently.
  const again = await converse(
    bridge.wsUrl,
    JSON.stringify({ token: bridge.token })
  )
  expect(JSON.parse(again.messages[0]).ready).toBe(true)
}, 60000)

it('forbids websocket upgrades whose Origin is foreign', async () => {
  const bridge = await startBridge()

  const legitimate = await rawUpgrade(bridge, {
    Origin: `http://${bridge.host}:${bridge.port}`,
  })
  expect(legitimate).toBe(101)

  // A browser cross-origin page always sends its own Origin; a present but
  // foreign Origin is rejected before the upgrade.
  const foreign = await rawUpgrade(bridge, {
    Origin: 'http://attacker.example.invalid',
  })
  expect(foreign).toBe(403)

  // Native shells are not browser origins and often cannot send an Origin
  // header, so a missing Origin upgrades successfully; the socket is then
  // authenticated by the per-session token before any operation runs (see
  // the tokenless-conversation cases above).
  const missing = await rawUpgrade(bridge, {})
  expect(missing).toBe(101)

  // DNS rebinding: the Host header must be exactly the bridge authority.
  const rebound = await rawUpgrade(bridge, {
    Host: 'attacker.example.invalid',
    Origin: `http://${bridge.host}:${bridge.port}`,
  })
  expect(rebound).toBe(403)
}, 30000)

it('serves the shell with no-store and a frame-denying content policy', async () => {
  const bridge = await startBridge()
  const response = await fetch(`http://${bridge.host}:${bridge.port}/`)
  // Responses must never be cached: the shell contract carries the session
  // token, and a shared cache must never replay it.
  expect(response.headers.get('cache-control')).toBe('no-store')
  const csp = response.headers.get('content-security-policy') ?? ''
  expect(csp).toContain("frame-ancestors 'none'")
  expect(csp).toContain("default-src 'self'")
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
}, 30000)
