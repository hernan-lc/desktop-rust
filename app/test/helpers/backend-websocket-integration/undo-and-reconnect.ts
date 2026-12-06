import { execFileSync, spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { BackendClient } from '../../../src/backend/client'
import { bounded, waitFor } from '../backend-websocket-harness'
import type { IBridgeStartupOutput } from './bridge-startup'
import type { IRepositoryInitializationOutput } from './repository-initialization'
import type { IStartedBackendWebSocketState } from './session'

type IUndoAndReconnectInput = Pick<
  IBridgeStartupOutput,
  'client' | 'marker' | 'sockets'
> &
  Pick<IRepositoryInitializationOutput, 'firstRepository'> & {
    readonly state: IStartedBackendWebSocketState
  }

export async function runUndoAndReconnectPhase({
  state,
  client,
  firstRepository,
  marker,
  sockets,
}: IUndoAndReconnectInput) {
  const undoRepository = path.join(state.directory, 'undo-first')
  await client.request('init_repository', { path: undoRepository })
  await writeFile(path.join(undoRepository, 'file'), 'preserve')
  execFileSync('git', ['-C', undoRepository, 'add', 'file'])
  execFileSync('git', [
    '-C',
    undoRepository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'first',
  ])
  const initialOid = execFileSync(
    'git',
    ['-C', undoRepository, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' }
  ).trim()
  await client.selectBrowserRepository(undoRepository)
  await writeFile(path.join(undoRepository, 'additional'), 'reviewed\n')
  const treeReview = await client.repositorySelectedCommitPreview(
    undoRepository,
    { paths: ['additional'] }
  )
  expect(await client.verifySelectedIndex(undoRepository, treeReview)).toBe(
    false
  )
  execFileSync('git', ['-C', undoRepository, 'add', 'additional'])
  const indexBeforeTreeCheck = await readFile(
    path.join(undoRepository, '.git', 'index')
  )
  expect(await client.verifySelectedIndex(undoRepository, treeReview)).toBe(
    true
  )
  expect(await readFile(path.join(undoRepository, '.git', 'index'))).toEqual(
    indexBeforeTreeCheck
  )
  execFileSync('git', [
    '-C',
    undoRepository,
    'reset',
    '--quiet',
    'HEAD',
    '--',
    'additional',
  ])
  await expect(
    client.repositoryDeleteInitialHead(undoRepository, '0'.repeat(40))
  ).rejects.toThrow()
  await client.repositoryDeleteInitialHead(undoRepository, initialOid)
  expect(await readFile(path.join(undoRepository, 'file'), 'utf8')).toBe(
    'preserve'
  )
  expect(
    spawnSync('git', ['-C', undoRepository, 'rev-parse', '--verify', 'HEAD'])
      .status
  ).not.toBe(0)
  await client.selectBrowserRepository(firstRepository)

  const interrupted = client.request('github', {
    request: { action: { type: 'auth_status' } },
  })
  const disconnected = expect(interrupted).rejects.toMatchObject({
    code: 'disconnected',
    retryable: false,
  })
  await waitFor(
    async () => (await readFile(marker, 'utf8')).trim().split('\n').length === 2
  )
  sockets[0].close()
  await disconnected
  await waitFor(() => !client.isReady)
  await bounded(client.waitReady())
  expect(sockets).toHaveLength(2)
  await expect(
    bounded(client.request('get_preferences', {}))
  ).resolves.toMatchObject({ theme: 'dark' })
  expect((await readFile(marker, 'utf8')).trim().split('\n')).toHaveLength(2)

  const restored = new BackendClient()
  state.clients.push(restored)
  expect(restored.transportKind).toBe('ws')
  expect((await bounded(restored.waitReady())).ready).toBe(true)
  restored.close()
  state.dom.window.sessionStorage.setItem('desktopBridgeToken', 'wrong-token')
  const invalid = new BackendClient()
  state.clients.push(invalid)
  await expect(bounded(invalid.waitReady())).rejects.toMatchObject({
    code: 'unauthorized',
    retryable: false,
  })
  expect(
    state.dom.window.sessionStorage.getItem('desktopBridgeToken')
  ).toBeNull()
}
