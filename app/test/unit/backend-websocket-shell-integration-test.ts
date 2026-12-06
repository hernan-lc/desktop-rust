// @vitest-environment node
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  mkdtemp,
  mkdir,
  copyFile,
  readFile,
  writeFile,
  chmod,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createServer, type Socket } from 'node:net'
import { createSecureContext, TLSSocket } from 'node:tls'
import { describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import {
  bounded,
  waitFor,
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
const { state, connectHooksShell } = createBackendWebSocketHarness(route)

describe.skipIf(!enabled || process.platform === 'win32')(
  'real Rust WebSocket bridge',
  () => {
    it('captures the hooks shell environment through the real bridge', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-shell-env-bridge-')
      )
      const client = await connectHooksShell(state.directory, '/bin/sh')
      const result = await bounded(
        client.shellEnvironment(state.directory),
        15_000
      )
      expect(result.kind).toBe('success')
      if (result.kind === 'success') {
        const pathKey = Object.keys(result.env).find(
          key => key.toLowerCase() === 'path'
        )
        expect(pathKey).toBeTruthy()
      }
    }, 20_000)
    it('rejects valid shell output when the hooks shell exits unsuccessfully', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-shell-env-bridge-')
      )
      const shell = path.join(state.directory, 'hooks-shell')
      await writeFile(
        shell,
        '#!/bin/sh\nprintf "%s\\n" "--printenvz--begin"\nprintf "PATH=/example\\0\\n"\nprintf "%s\\n" "--printenvz--end"\nexec 1>&-\nsleep 0.1\nexit 7\n',
        { mode: 0o700 }
      )
      const client = await connectHooksShell(state.directory, shell)
      await expect(
        bounded(client.shellEnvironment(state.directory))
      ).rejects.toThrow('hooks shell exited unsuccessfully')
    }, 20_000)
    it('captures the hooks environment despite verbose shell diagnostics', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-shell-env-bridge-')
      )
      const shell = path.join(state.directory, 'hooks-shell')
      await writeFile(
        shell,
        '#!/bin/sh\ni=0\nwhile [ "$i" -lt 4096 ]; do printf "%064d" "$i" >&2; i=$((i + 1)); done\nDESKTOP_HOOK_FIXTURE=ready\nexport DESKTOP_HOOK_FIXTURE\nexec /bin/sh -c "$2"\n',
        { mode: 0o700 }
      )
      const client = await connectHooksShell(state.directory, shell)
      const result = await bounded(client.shellEnvironment(state.directory))
      expect(result.kind).toBe('success')
      if (result.kind === 'success') {
        expect(result.env.DESKTOP_HOOK_FIXTURE).toBe('ready')
      }
    }, 20_000)

    const fishAvailable =
      enabled &&
      spawnSync('fish', ['--version'], { stdio: 'ignore' }).status === 0
    it.skipIf(!fishAvailable)(
      'captures the hooks shell environment from a Fish-quoted executable path',
      async () => {
        state.directory = await mkdtemp(
          path.join(tmpdir(), 'desktop-shell-env-bridge-')
        )
        const executableDirectory = path.join(
          state.directory,
          String.raw`fish\\' desktop`
        )
        await mkdir(executableDirectory)
        const binary = path.join(executableDirectory, 'desktop-rs')
        await copyFile(path.resolve('rust/target/debug/desktop-rs'), binary)
        const shell = path.join(state.directory, 'hooks-shell')
        await writeFile(
          shell,
          '#!/bin/sh\nexport DESKTOP_HOOK_FIXTURE=fish\nexec fish --no-config "$@"\n',
          { mode: 0o700 }
        )
        const client = await connectHooksShell(state.directory, shell, binary)
        const result = await bounded(client.shellEnvironment(state.directory))
        expect(result.kind).toBe('success')
        if (result.kind === 'success') {
          expect(result.env.DESKTOP_HOOK_FIXTURE).toBe('fish')
        }
      },
      20_000
    )

    it.skipIf(process.platform !== 'linux')(
      'uses system CA roots through a TLS proxy and rejects untrusted or mismatched certificates',
      async () => {
        state.directory = await mkdtemp(
          path.join(tmpdir(), 'desktop-release-tls-')
        )
        const root = state.directory
        const openssl = (args: string[]) =>
          execFileSync('openssl', args, { cwd: root, stdio: 'ignore' })
        openssl([
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:P-256',
          '-nodes',
          '-keyout',
          'ca.key',
          '-out',
          'ca.pem',
          '-days',
          '1',
          '-subj',
          '/CN=Desktop Test CA',
          '-addext',
          'basicConstraints=critical,CA:TRUE',
        ])
        openssl([
          'req',
          '-new',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:P-256',
          '-nodes',
          '-keyout',
          'leaf.key',
          '-out',
          'leaf.csr',
          '-subj',
          '/CN=central.github.com',
        ])
        await writeFile(
          path.join(root, 'extensions'),
          'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:central.github.com\n'
        )
        openssl([
          'x509',
          '-req',
          '-in',
          'leaf.csr',
          '-CA',
          'ca.pem',
          '-CAkey',
          'ca.key',
          '-CAcreateserial',
          '-out',
          'leaf.pem',
          '-days',
          '1',
          '-extfile',
          'extensions',
        ])
        openssl([
          'req',
          '-new',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:P-256',
          '-nodes',
          '-keyout',
          'wrong.key',
          '-out',
          'wrong.csr',
          '-subj',
          '/CN=wrong.example',
        ])
        await writeFile(
          path.join(root, 'wrong-extensions'),
          'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:wrong.example\n'
        )
        openssl([
          'x509',
          '-req',
          '-in',
          'wrong.csr',
          '-CA',
          'ca.pem',
          '-CAkey',
          'ca.key',
          '-CAserial',
          'ca.srl',
          '-out',
          'wrong.pem',
          '-days',
          '1',
          '-extfile',
          'wrong-extensions',
        ])
        await writeFile(path.join(root, 'empty.pem'), '')
        const contexts = {
          valid: createSecureContext({
            key: await readFile(path.join(root, 'leaf.key')),
            cert: await readFile(path.join(root, 'leaf.pem')),
          }),
          wrong: createSecureContext({
            key: await readFile(path.join(root, 'wrong.key')),
            cert: await readFile(path.join(root, 'wrong.pem')),
          }),
        }
        let current: 'valid' | 'wrong' = 'valid'
        const sockets = new Set<Socket>()
        const requests: string[] = []
        const routes: string[] = []
        let releaseResponse: (() => void) | undefined
        let activeTls: TLSSocket | undefined
        const proxy = createServer(socket => {
          sockets.add(socket)
          socket.on('close', () => sockets.delete(socket))
          socket.on('error', () => {})
          let header = ''
          const readConnect = (chunk: Buffer) => {
            header += chunk.toString('latin1')
            if (!header.includes('\r\n\r\n')) return
            socket.removeListener('data', readConnect)
            requests.push(header.split('\r\n')[0])
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
            const tls = new TLSSocket(socket, {
              isServer: true,
              secureContext: contexts[current],
            })
            tls.on('error', () => {})
            let innerRequest = ''
            tls.on('data', chunk => {
              innerRequest += chunk.toString('utf8')
              if (!innerRequest.includes('\r\n\r\n')) return
              routes.push(innerRequest.split('\r\n')[0])
              activeTls = tls
              const body = JSON.stringify([
                {
                  name: 'Fixture',
                  notes: ['[Fixed] Example'],
                  pub_date: '2025-01-01',
                  version: '3.0.0',
                },
              ])
              releaseResponse = () =>
                tls.end(
                  `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
                )
            })
          }
          socket.on('data', readConnect)
        })
        await new Promise<void>(resolve =>
          proxy.listen(0, '127.0.0.1', resolve)
        )
        const address = proxy.address()
        if (!address || typeof address === 'string')
          throw new Error('Missing proxy address')
        try {
          for (const mode of [
            'trusted',
            'untrusted',
            'wrong-host',
            'cancel',
            'concurrent',
          ] as const) {
            releaseResponse = undefined
            activeTls = undefined
            current = mode === 'wrong-host' ? 'wrong' : 'valid'
            const env = Object.fromEntries(
              Object.entries(process.env).filter(
                ([key]) =>
                  !key.startsWith('GIT_') &&
                  !/^(https?_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(
                    key
                  )
              )
            )
            state.server = spawn(
              path.resolve('rust/target/debug/desktop-rs'),
              [
                '--config',
                path.join(root, `${mode}.json`),
                'serve',
                '--empty',
                '--port',
                '0',
              ],
              {
                env: {
                  ...env,
                  HOME: root,
                  HTTPS_PROXY: `http://127.0.0.1:${address.port}`,
                  SSL_CERT_FILE: path.join(
                    root,
                    mode === 'untrusted' ? 'empty.pem' : 'ca.pem'
                  ),
                  GIT_CONFIG_NOSYSTEM: '1',
                },
                stdio: ['ignore', 'ignore', 'pipe'],
              }
            )
            const child = state.server
            const lines = createInterface({ input: child.stderr! })
            const line = await bounded(
              new Promise<string>((resolve, reject) => {
                lines.once('line', resolve)
                child.once('error', reject)
                child.once('exit', code =>
                  reject(new Error(`bridge exited before startup: ${code}`))
                )
              })
            )
            state.dom = new JSDOM('', {
              url: line.slice(5),
            })
            const bridgeSockets: WebSocket[] = []
            const NativeSocket = state.dom.window.WebSocket
            class TrackedSocket extends NativeSocket {
              constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols)
                bridgeSockets.push(this as unknown as WebSocket)
              }
            }
            vi.stubGlobal('window', state.dom.window)
            vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
            vi.stubGlobal('WebSocket', TrackedSocket)
            vi.stubGlobal('location', state.dom.window.location)
            const client = new BackendClient()
            state.clients.push(client)
            await bounded(client.waitReady())
            if (
              mode === 'trusted' ||
              mode === 'cancel' ||
              mode === 'concurrent'
            ) {
              const changelog = client.releaseChangelog(null, 1)
              const second =
                mode === 'concurrent'
                  ? client.releaseChangelog(null, 1)
                  : undefined
              const cancelled =
                mode === 'cancel'
                  ? expect(changelog).rejects.toMatchObject({
                      code: 'disconnected',
                    })
                  : undefined
              await waitFor(() => releaseResponse !== undefined)
              // The network request remains held at the proxy while the main
              // connection processes an unrelated RPC.
              await expect(
                bounded(client.request('get_preferences', {}), 2_000)
              ).resolves.toBeDefined()
              if (mode !== 'cancel') {
                const finishFirst = releaseResponse!
                releaseResponse = undefined
                finishFirst()
                expect(await bounded(changelog)).toEqual([
                  expect.objectContaining({ version: '3.0.0' }),
                ])
                if (second) {
                  await waitFor(() => releaseResponse !== undefined)
                  expect(bridgeSockets[1].readyState).toBe(WebSocket.OPEN)
                  releaseResponse!()
                  expect(await bounded(second)).toEqual([
                    expect.objectContaining({ version: '3.0.0' }),
                  ])
                }
              } else {
                client.close()
                await bounded(cancelled!)
                await waitFor(() => activeTls?.destroyed === true)
              }
            } else
              await expect(
                bounded(client.releaseChangelog(null, 1))
              ).rejects.toThrow('Unable to download release notes')
            if (mode !== 'cancel') {
              await waitFor(
                () => bridgeSockets[1]?.readyState === WebSocket.CLOSED
              )
              expect(bridgeSockets[0].readyState).toBe(WebSocket.OPEN)
            }
            client.close()
            expect(bridgeSockets).toHaveLength(2)
            await waitFor(() =>
              bridgeSockets.every(
                socket => socket.readyState === WebSocket.CLOSED
              )
            )
            state.dom.window.close()
            state.dom = undefined
            const exited = new Promise<void>(resolve =>
              child.once('exit', () => resolve())
            )
            child.kill('SIGINT')
            await bounded(exited)
            state.server = undefined
          }
          expect(requests).toEqual(
            Array(6).fill('CONNECT central.github.com:443 HTTP/1.1')
          )
          expect(routes).toEqual(
            Array(4).fill(
              'GET /deployments/desktop/desktop/changelog.json?limit=1 HTTP/1.1'
            )
          )
        } finally {
          for (const socket of sockets) socket.destroy()
          await new Promise<void>(resolve => proxy.close(() => resolve()))
        }
      },
      60_000
    )

    it.skipIf(process.env.DESKTOP_TEST_CHANGELOG_ONLINE !== '1')(
      'retrieves the public release changelog through the real bridge',
      async () => {
        state.directory = await mkdtemp(
          path.join(tmpdir(), 'desktop-release-notes-')
        )
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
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
              ...env,
              HOME: state.directory,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: path.join(state.directory, 'global-config'),
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        )
        const lines = createInterface({ input: state.server.stderr! })
        const line = await bounded(
          new Promise<string>((resolve, reject) => {
            const onLine = (candidate: string) => {
              if (candidate.startsWith('Open ')) {
                lines.off('line', onLine)
                resolve(candidate)
              }
            }
            lines.on('line', onLine)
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
        const releases = await bounded(client.releaseChangelog(null, 1), 45_000)
        expect(releases).toHaveLength(1)
        expect(releases[0].version).toBeTruthy()
        expect(Array.isArray(releases[0].notes)).toBe(true)
        // Untrusted callers cannot supply a different URL to this operation.
        await expect(
          client.request('release_changelog', {
            channel: null,
            limit: 1,
            url: 'http://127.0.0.1:1/',
          })
        ).rejects.toThrow()
      },
      60_000
    )

    it.each(['cancel', 'disconnect'])(
      'stops a real clone child after %s',
      async action => {
        state.directory = await mkdtemp(
          path.join(tmpdir(), 'desktop-clone-stop-')
        )
        const marker = path.join(state.directory, 'started')
        const late = path.join(state.directory, 'late')
        await writeFile(
          path.join(state.directory, 'git'),
          '#!/bin/sh\ntrap "" INT\nprintf started > "$CLONE_STARTED"\nsleep 5\nprintf late > "$CLONE_LATE"\n'
        )
        await chmod(path.join(state.directory, 'git'), 0o700)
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
              PATH: `${state.directory}${path.delimiter}${process.env.PATH}`,
              CLONE_STARTED: marker,
              CLONE_LATE: late,
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        )
        const lines = createInterface({ input: state.server.stderr! })
        const line = await bounded(
          new Promise<string>((resolve, reject) => {
            const onLine = (candidate: string) => {
              if (candidate.startsWith('Open ')) {
                lines.off('line', onLine)
                resolve(candidate)
              }
            }
            lines.on('line', onLine)
            state.server!.once('error', reject)
            state.server!.once('exit', code =>
              reject(new Error(`bridge exited: ${code}`))
            )
          })
        )
        state.dom = new JSDOM('', {
          url: line.slice(5),
        })
        const sockets: WebSocket[] = []
        const NativeSocket = state.dom.window.WebSocket
        class TrackedSocket extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols)
            sockets.push(this as unknown as WebSocket)
          }
        }
        vi.stubGlobal('window', state.dom.window)
        vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
        vi.stubGlobal('WebSocket', TrackedSocket)
        const client = new BackendClient()
        state.clients.push(client)
        await bounded(client.waitReady())
        const controller = new AbortController()
        const pending = client.request(
          'clone_repository',
          {
            url: 'https://example.invalid/repo',
            path: path.join(state.directory, 'repo'),
          },
          { signal: controller.signal }
        )
        const settled = vi.fn()
        void pending.catch(settled)
        const result = expect(pending).rejects.toMatchObject({
          code: action === 'cancel' ? 'cancelled' : 'disconnected',
          retryable: false,
        })
        await waitFor(() => existsSync(marker))
        if (action === 'cancel') {
          controller.abort()
          await new Promise(resolve => setTimeout(resolve, 100))
          expect(settled).not.toHaveBeenCalled()
        } else sockets[0].close()
        await bounded(result)
        await new Promise(resolve => setTimeout(resolve, 5_500))
        expect(existsSync(late)).toBe(false)
      },
      30_000
    )
  }
)
