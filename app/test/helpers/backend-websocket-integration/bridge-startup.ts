import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile, chmod, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { expect, vi } from 'vitest'
import { BackendClient } from '../../../src/backend/client'
import { bounded, JSDOM } from '../backend-websocket-harness'
import type { IBackendWebSocketState } from '../backend-websocket-harness'

type IBridgeStartupInput = { readonly state: IBackendWebSocketState }

export async function runBridgeStartupPhase({ state }: IBridgeStartupInput) {
  state.directory = await mkdtemp(
    path.join(tmpdir(), 'desktop-websocket-test-')
  )
  const bin = path.join(state.directory, 'gh')
  const marker = path.join(state.directory, 'gh.pid')
  await writeFile(
    bin,
    '#!/bin/sh\nprintf "%s\\n" "$$" >> "$BRIDGE_GH_PID"\nexec sleep 60\n'
  )
  await chmod(bin, 0o700)
  await writeFile(
    path.join(state.directory, 'git config with spaces'),
    '[user]\n\tname = Bridge Test\n\temail = bridge@example.invalid\n[core]\n\tautocrlf = input\n'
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
        PATH: `${state.directory}${path.delimiter}${process.env.PATH ?? ''}`,
        BRIDGE_GH_PID: marker,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_EDITOR: 'false',
        GIT_CONFIG_GLOBAL: path.join(state.directory, 'git config with spaces'),
        GIT_AUTHOR_NAME: 'Environment Author',
        GIT_AUTHOR_EMAIL: 'environment@example.invalid',
        GIT_COMMITTER_NAME: undefined,
        GIT_COMMITTER_EMAIL: undefined,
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
  expect(/^http:\/\/127\.0\.0\.1:\d+\/#token=/.test(sessionUrl)).toBe(true)
  state.dom = new JSDOM('', { url: sessionUrl })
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
  expect((await bounded(client.waitReady())).version).toBe(3)
  const configPath = path.join(state.directory, 'git config with spaces')
  const savedConfig = await readFile(configPath)
  await unlink(configPath)
  expect(await client.globalGitConfigPath()).toBe(configPath)
  await readFile(configPath)
  await writeFile(configPath, savedConfig)
  expect(await bounded(client.gitVersion())).toBe(
    execFileSync('git', ['--version'], { encoding: 'utf8' })
      .trim()
      .replace(/^git version /, '')
  )
  expect(
    await bounded(client.request('git_settings', { scope: 'global' }))
  ).toMatchObject({
    scope: 'global',
    values: {
      'user.name': 'Bridge Test',
      'user.email': 'bridge@example.invalid',
    },
  })
  expect(
    await client.request('set_git_setting', {
      scope: 'global',
      key: 'init.defaultbranch',
      value: 'trunk',
    })
  ).toMatchObject({ values: { 'init.defaultbranch': 'trunk' } })
  await expect(
    client.request('set_git_setting', {
      scope: 'global',
      key: 'init.defaultbranch',
      value: 'bad..branch',
    })
  ).rejects.toThrow()
  expect(
    await client.request('set_git_setting', {
      scope: 'global',
      key: 'init.defaultbranch',
      value: null,
    })
  ).toMatchObject({ values: { 'init.defaultbranch': null } })
  expect(
    await bounded(
      client.request('set_git_setting', {
        scope: 'global',
        key: 'user.name',
        value: '',
      })
    )
  ).toMatchObject({
    values: { 'user.name': '', 'user.email': 'bridge@example.invalid' },
  })
  expect(
    await bounded(client.request('git_settings', { scope: 'global' }))
  ).toMatchObject({ values: { 'user.name': '' } })
  await expect(
    bounded(
      client.request('set_git_setting', {
        scope: 'global',
        key: 'credential.helper',
        value: 'unsafe',
      })
    )
  ).rejects.toThrow()
  expect(
    await bounded(
      client.request('set_git_setting', {
        scope: 'global',
        key: 'user.name',
        value: 'Bridge Test',
      })
    )
  ).toMatchObject({ values: { 'user.name': 'Bridge Test' } })
  expect(state.dom.window.location.hash).toBe('')
  return { client, marker, sockets }
}

export type IBridgeStartupOutput = Awaited<
  ReturnType<typeof runBridgeStartupPhase>
>
