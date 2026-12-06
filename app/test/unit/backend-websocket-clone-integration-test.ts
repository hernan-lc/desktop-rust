// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  writeFile,
  chmod,
  unlink,
  symlink,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import {
  bounded,
  waitFor,
  createBackendWebSocketHarness,
  enabled,
  canSandboxXdgOpen,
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
const { state } = createBackendWebSocketHarness(route)

describe.skipIf(!enabled || process.platform === 'win32')(
  'real Rust WebSocket bridge',
  () => {
    it('classifies clone destinations without selecting a repository', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-clone-status-')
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
      const empty = path.join(state.directory, 'empty state.directory')
      const file = path.join(state.directory, 'file')
      await mkdir(empty)
      await writeFile(file, 'original')
      await symlink(empty, path.join(state.directory, 'linked-empty'))
      await symlink(
        path.join(state.directory, 'absent'),
        path.join(state.directory, 'dangling')
      )
      expect(
        await client.cloneDestinationStatus(
          path.join(state.directory, 'absent')
        )
      ).toBe('missing')
      expect(
        await client.cloneDestinationStatus(
          path.join(state.directory, 'dangling')
        )
      ).toBe('dangling_symlink')
      expect(
        await client.cloneDestinationStatus(
          path.join(state.directory, 'dangling/child')
        )
      ).toBe('dangling_symlink')
      expect(await client.cloneDestinationStatus(empty)).toBe('empty')
      expect(
        await client.cloneDestinationStatus(
          path.join(state.directory, 'linked-empty')
        )
      ).toBe('empty')
      expect(await client.cloneDestinationStatus(file)).toBe('not_directory')
      expect(
        await client.cloneDestinationStatus(path.join(file, 'child'))
      ).toBe('not_directory')
      expect(await client.cloneDestinationStatus(state.directory)).toBe(
        'not_empty'
      )
      const unreadable = path.join(state.directory, 'unreadable')
      await mkdir(unreadable)
      await chmod(unreadable, 0)
      try {
        const denied = await readdir(unreadable).then(
          () => false,
          () => true
        )
        if (denied)
          expect(await client.cloneDestinationStatus(unreadable)).toBe(
            'unreadable'
          )
      } finally {
        await chmod(unreadable, 0o700)
      }
      await expect(client.cloneDestinationStatus('relative')).rejects.toThrow()
      expect(await readFile(file, 'utf8')).toBe('original')
    }, 60_000)

    it.skipIf(!canSandboxXdgOpen)(
      'reveals a saved repository without changing selection or trusting PATH',
      async () => {
        state.directory = await mkdtemp(
          path.join(tmpdir(), 'desktop-reveal-bridge-')
        )
        const fixture = path.join(state.directory, 'opener-fixture')
        const capture = path.join(state.directory, 'capture')
        const fail = path.join(state.directory, 'fail')
        const slow = path.join(state.directory, 'slow')
        const started = path.join(state.directory, 'started')
        const finished = path.join(state.directory, 'finished')
        const environmentCapture = path.join(
          state.directory,
          'opener-environment'
        )
        const bin = path.join(state.directory, 'untrusted-bin')
        await mkdir(bin)
        await writeFile(
          path.join(bin, 'xdg-open'),
          '#!/bin/sh\nprintf PATH > "$REVEAL_CAPTURE"\n'
        )
        await chmod(path.join(bin, 'xdg-open'), 0o700)
        await writeFile(
          fixture,
          '#!/bin/sh\n[ ! -e "$REVEAL_FAIL" ] || exit 7\nprintf "%s\\n" "$1" > "$REVEAL_CAPTURE"\nprintf "%s\\n%s\\n" "$PATH" "${BROWSER-unset}" > "$REVEAL_ENV"\nif [ -e "$REVEAL_SLOW" ]; then printf started > "$REVEAL_STARTED"; sleep 1; printf finished > "$REVEAL_FINISHED"; fi\n'
        )
        await chmod(fixture, 0o700)
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
        )
        state.server = spawn(
          'unshare',
          [
            '--user',
            '--map-root-user',
            '--mount',
            '--propagation',
            'private',
            'sh',
            '-c',
            'mount --bind "$1" "$2" || exit; exec "$3" --config "$4" serve --empty --port 0',
            'sh',
            fixture,
            '/usr/bin/xdg-open',
            path.resolve('rust/target/debug/desktop-rs'),
            path.join(state.directory, 'registry.json'),
          ],
          {
            env: {
              ...env,
              HOME: state.directory,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: path.join(state.directory, 'global-config'),
              PATH: `${bin}${path.delimiter}${process.env.PATH}`,
              BROWSER: path.join(bin, 'xdg-open'),
              REVEAL_CAPTURE: capture,
              REVEAL_ENV: environmentCapture,
              REVEAL_FAIL: fail,
              REVEAL_SLOW: slow,
              REVEAL_STARTED: started,
              REVEAL_FINISHED: finished,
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
        const selected = path.join(state.directory, 'selected')
        const other = path.join(state.directory, '-other ; $()')
        const outside = path.join(state.directory, 'outside')
        await client.initializeDesktopRepository(selected, 'main')
        await client.initializeDesktopRepository(other, 'main')
        await client.initializeDesktopRepository(outside, 'main')
        await client.selectBrowserRepository(other)
        await client.selectBrowserRepository(selected)
        const alias = path.join(state.directory, 'other-alias')
        const escaped = path.join(state.directory, 'outside-alias')
        await symlink(other, alias)
        await symlink(outside, escaped)
        await client.revealRegisteredRepository(alias)
        expect(await readFile(capture, 'utf8')).toBe(`${other}\n`)
        expect(await readFile(environmentCapture, 'utf8')).toBe(
          '/usr/bin:/bin\nunset\n'
        )
        expect(
          await client.request('repository_binding', { path: selected })
        ).toHaveProperty('root_id')
        expect(
          await client.request('repository_binding', { path: other })
        ).toBeNull()
        await expect(
          client.revealRegisteredRepository(escaped)
        ).rejects.toThrow('not saved')
        await expect(
          client.revealRegisteredRepository('relative')
        ).rejects.toThrow('absolute')
        await expect(
          client.request('reveal_repository', {
            repository_path: selected,
            program: '/bin/sh',
          })
        ).rejects.toThrow()
        await writeFile(fail, '')
        await expect(
          client.revealRegisteredRepository(selected)
        ).rejects.toThrow('file manager')
        await unlink(fail)
        await writeFile(slow, '')
        const controller = new AbortController()
        const pending = client.revealRegisteredRepository(selected, {
          signal: controller.signal,
        })
        const rejected = expect(pending).rejects.toMatchObject({
          code: 'cancelled',
          retryable: false,
          message: expect.stringContaining('may have opened'),
        })
        await waitFor(() => existsSync(started))
        controller.abort()
        await rejected
        await waitFor(() => existsSync(finished))
      },
      90_000
    )

    it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/konsole'))(
      'opens a saved contextual repository with the terminal bridge',
      async () => {
        state.directory = await mkdtemp(
          path.join(tmpdir(), 'desktop-terminal-bridge-')
        )
        const fixture = path.join(state.directory, 'konsole-fixture')
        const capture = path.join(state.directory, 'terminal-capture')
        await writeFile(
          fixture,
          '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > "$DESKTOP_TERMINAL_CAPTURE"\n'
        )
        await chmod(fixture, 0o700)
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
        )
        state.server = spawn(
          'unshare',
          [
            '--user',
            '--map-root-user',
            '--mount',
            '--propagation',
            'private',
            'sh',
            '-c',
            'mount --bind "$1" "$2" || exit; exec "$3" --config "$4" serve --empty --port 0',
            'sh',
            fixture,
            '/usr/bin/konsole',
            path.resolve('rust/target/debug/desktop-rs'),
            path.join(state.directory, 'registry.json'),
          ],
          {
            env: {
              ...env,
              HOME: state.directory,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: path.join(state.directory, 'global-config'),
              DESKTOP_TERMINAL_CAPTURE: capture,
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
        const repo = path.join(state.directory, 'repository')
        const other = path.join(state.directory, 'other')
        await client.initializeDesktopRepository(repo, 'main')
        await client.initializeDesktopRepository(other, 'main')
        const nested = path.join(other, 'nested ; dollar $()')
        await mkdir(nested)
        await client.selectBrowserRepository(other)
        await client.selectBrowserRepository(repo)
        const terminals = await client.availableRustTerminals()
        await expect(
          client.openRepositoryTerminal(repo, '/bin/sh', repo)
        ).rejects.toThrow('Unknown terminal')
        // A context-menu request for a different saved repository must not
        // silently change the selected repository.
        await expect(
          client.openRepositoryTerminal(other, '/bin/sh', other)
        ).rejects.toThrow('Unknown terminal')
        expect(
          await client.request('repository_binding', { path: repo })
        ).toHaveProperty('root_id')
        expect(
          await client.request('repository_binding', { path: other })
        ).toBeNull()
        expect(terminals).toContainEqual({
          name: 'Konsole',
          path: '/usr/bin/konsole',
        })
        await expect(
          client.openRepositoryTerminal(repo, 'Konsole', other)
        ).rejects.toThrow()
        await expect(
          client.openRepositoryTerminal(repo, 'Konsole', 'relative')
        ).rejects.toThrow()
        await client.openRepositoryTerminal(other, 'Konsole', nested)
        expect(await readFile(capture, 'utf8')).toBe(
          `${nested}\n--workdir\n${nested}\n`
        )
        expect(
          await client.request('repository_binding', { path: repo })
        ).toHaveProperty('root_id')
      },
      90_000
    )
    it('discovers and launches a named editor with a confined repository file', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-editor-bridge-')
      )
      const bin = path.join(state.directory, 'bin')
      const capture = path.join(state.directory, 'editor-args')
      await mkdir(bin)
      await writeFile(
        path.join(bin, 'code'),
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$EDITOR_CAPTURE"\n'
      )
      await chmod(path.join(bin, 'code'), 0o755)
      const globalConfig = path.join(state.directory, 'git config')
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
            GIT_CONFIG_GLOBAL: globalConfig,
            GIT_CONFIG_NOSYSTEM: '1',
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            EDITOR_CAPTURE: capture,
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
      await expect(
        client.openGlobalGitConfigEditor('/bin/sh')
      ).rejects.toThrow()
      await expect(
        client.openCustomGlobalGitConfigEditor({
          program: path.join(bin, 'missing'),
          args: ['%TARGET_PATH%'],
          macosApp: false,
        })
      ).rejects.toThrow()
      await expect(readFile(globalConfig)).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await expect(
        client.request('open_global_git_config_editor', {
          editor_name: 'Visual Studio Code',
          path: '/etc/passwd',
        })
      ).rejects.toThrow()
      await client.openGlobalGitConfigEditor('Visual Studio Code')
      expect(await readFile(capture, 'utf8')).toBe(`--\n${globalConfig}\n`)
      const repository = path.join(state.directory, 'repository')
      await client.initializeDesktopRepository(repository, 'main')
      await writeFile(path.join(repository, 'file with spaces.txt'), 'test')
      await client.selectBrowserRepository(repository)
      expect(await client.availableRustEditors()).toContainEqual({
        editor: 'Visual Studio Code',
        path: path.join(bin, 'code'),
      })
      await client.openNamedRepositoryEditor(
        repository,
        'file with spaces.txt',
        'Visual Studio Code'
      )
      expect(await readFile(capture, 'utf8')).toBe(
        `--\n${path.join(repository, 'file with spaces.txt')}\n`
      )
      await expect(
        client.openNamedRepositoryEditor(
          repository,
          '../editor-args',
          'Visual Studio Code'
        )
      ).rejects.toThrow()
      await expect(
        client.openNamedRepositoryEditor(
          repository,
          'file with spaces.txt',
          '/bin/sh'
        )
      ).rejects.toThrow()

      const custom = {
        program: path.join(bin, 'code'),
        args: ['literal {path}', '--file=%TARGET_PATH%', '$(touch injected)'],
        macosApp: false,
      }
      expect(
        await client.validateCustomIntegrationPath(custom.program)
      ).toEqual({ isValid: true, bundleID: undefined })
      await client.openCustomGlobalGitConfigEditor(custom)
      expect(await readFile(capture, 'utf8')).toBe(
        `literal {path}\n--file=${globalConfig}\n$(touch injected)\n`
      )
      await client.openCustomRepositoryEditor(
        repository,
        'file with spaces.txt',
        custom
      )
      expect(await readFile(capture, 'utf8')).toBe(
        `literal {path}\n--file=${path.join(repository, 'file with spaces.txt')}\n$(touch injected)\n`
      )
      await expect(
        client.openCustomRepositoryEditor(repository, '../editor-args', custom)
      ).rejects.toThrow()
      await expect(
        client.request('open_custom_editor', {
          path: 'file with spaces.txt',
          editor: {
            program: custom.program,
            args: custom.args,
            macos_app: false,
          },
        })
      ).rejects.toThrow('require a repository binding')
      expect(existsSync(path.join(repository, 'injected'))).toBe(false)

      const nested = path.join(repository, 'terminal state.directory')
      await mkdir(nested)
      await client.openCustomRepositoryTerminal(repository, nested, {
        program: custom.program,
        args: ['--open=%TARGET_PATH%', '$(touch terminal-injected)'],
      })
      expect(await readFile(capture, 'utf8')).toBe(
        `--open=${nested}\n$(touch terminal-injected)\n`
      )
      await expect(
        client.openCustomRepositoryTerminal(repository, state.directory, {
          program: custom.program,
          args: ['%TARGET_PATH%'],
        })
      ).rejects.toThrow()
      expect(existsSync(path.join(repository, 'terminal-injected'))).toBe(false)
    }, 90_000)
    it('initializes the requested directory even when Git environment points elsewhere', async () => {
      state.directory = await mkdtemp(path.join(tmpdir(), 'desktop-init-env-'))
      const decoy = path.join(state.directory, 'decoy')
      const destination = path.join(state.directory, 'destination')
      execFileSync('git', ['init', '-q', decoy])
      const originalHead = await readFile(
        path.join(decoy, '.git', 'HEAD'),
        'utf8'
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
            GIT_CONFIG_GLOBAL: path.join(state.directory, 'gitconfig'),
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_DIR: path.join(decoy, '.git'),
            GIT_WORK_TREE: decoy,
            GIT_COMMON_DIR: path.join(decoy, '.git'),
            GIT_INDEX_FILE: path.join(decoy, '.git', 'index'),
            GIT_OBJECT_DIRECTORY: path.join(decoy, '.git', 'objects'),
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      )
      const lines = createInterface({ input: state.server.stderr! })
      const announcement = await bounded(
        new Promise<string>((resolve, reject) => {
          lines.once('line', resolve)
          state.server!.once('error', reject)
          state.server!.once('exit', code =>
            reject(new Error(`bridge exited before startup: ${code}`))
          )
        })
      )
      const sessionUrl = announcement.startsWith('Open ')
        ? announcement.slice(5)
        : ''
      expect(/^http:\/\/127\.0\.0\.1:\d+\/#token=/.test(sessionUrl)).toBe(true)
      state.dom = new JSDOM('', { url: sessionUrl })
      vi.stubGlobal('window', state.dom.window)
      vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
      vi.stubGlobal('WebSocket', state.dom.window.WebSocket)
      const client = new BackendClient()
      state.clients.push(client)
      await bounded(client.waitReady())
      await client.initializeDesktopRepository(destination, 'trunk')
      expect(
        await readFile(path.join(destination, '.git', 'HEAD'), 'utf8')
      ).toBe('ref: refs/heads/trunk\n')
      expect(await readFile(path.join(decoy, '.git', 'HEAD'), 'utf8')).toBe(
        originalHead
      )
      await expect(client.snapshot()).resolves.toBeNull()
    }, 30_000)
  }
)
