// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, writeFile, unlink, symlink, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import type { Repository } from '../../src/models/repository'
import {
  DiffSelection,
  DiffSelectionType,
  DiffType,
} from '../../src/models/diff'
import {
  AppFileStatusKind,
  FileChange,
  GitStatusEntry,
  WorkingDirectoryFileChange,
} from '../../src/models/status'
import { ManualConflictResolution } from '../../src/models/manual-conflict-resolution'
import { MultiCommitOperationStepKind } from '../../src/models/multi-commit-operation'
import {
  bounded,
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
const { state } = createBackendWebSocketHarness(route)

describe.skipIf(!enabled || process.platform === 'win32')(
  'real Rust WebSocket bridge',
  () => {
    it('reads bounded working images through the Rust bridge', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-image-bridge-')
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
            GIT_CONFIG_NOSYSTEM: '1',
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
      state.dom = new JSDOM('', { url: sessionUrl })
      vi.stubGlobal('window', state.dom.window)
      vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
      vi.stubGlobal('WebSocket', state.dom.window.WebSocket)
      vi.stubGlobal('location', state.dom.window.location)
      const client = new BackendClient()
      state.clients.push(client)
      await bounded(client.waitReady())
      route.client = client
      const repository = path.join(state.directory, 'repository')
      await client.request('init_repository', { path: repository })
      await client.selectBrowserRepository(repository)
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          ['-C', repository, '--literal-pathspecs', ...args],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              HOME: state.directory,
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: path.join(
                state.directory!,
                'empty-global-config'
              ),
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        ).trim()
      const conflictPath = '[conflict].txt'
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'commit.gpgsign', 'false')
      git('commit', '--allow-empty', '-qm', 'seed')
      const seed = git('rev-parse', 'HEAD')
      await writeFile(path.join(repository, conflictPath), 'base\n')
      await writeFile(path.join(repository, 'large-delete.txt'), 'base\n')
      await symlink('old-target', path.join(repository, 'conflict-link'))
      git('add', '--', conflictPath, 'large-delete.txt', 'conflict-link')
      git(
        'update-index',
        '--add',
        '--cacheinfo',
        '160000',
        seed,
        'conflict-submodule'
      )
      git('commit', '-qm', 'base')
      git('switch', '-qc', 'topic')
      await writeFile(path.join(repository, conflictPath), 'theirs\n')
      git('rm', '-q', '--', 'large-delete.txt', 'conflict-link')
      git('update-index', '--force-remove', '--', 'conflict-submodule')
      git('commit', '-qam', 'topic')
      git('switch', '-q', '-')
      await writeFile(path.join(repository, conflictPath), 'ours\n')
      await writeFile(path.join(repository, 'large-delete.txt'), 'ours\n')
      await unlink(path.join(repository, 'conflict-link'))
      await symlink('new-target', path.join(repository, 'conflict-link'))
      git('add', '--', conflictPath, 'large-delete.txt', 'conflict-link')
      git(
        'update-index',
        '--cacheinfo',
        '160000',
        git('rev-parse', 'HEAD'),
        'conflict-submodule'
      )
      git('commit', '-qm', 'ours')
      expect(() => git('merge', 'topic')).toThrow()
      const imagePath = path.join(repository, '[a].PNG')
      const bytes = Buffer.alloc(2 * 1024 * 1024 + 23, 0xab)
      bytes[0] = 0
      bytes[1] = 255
      await writeFile(imagePath, bytes)
      await writeFile(
        path.join(repository, 'large-highlight.txt'),
        'first line\n' + 'x'.repeat(1024 * 1024)
      )
      const { getFileContents } = await import(
        '../../src/ui/diff/syntax-highlighting'
      )
      const highlightFile = new WorkingDirectoryFileChange(
        'large-highlight.txt',
        { kind: AppFileStatusKind.Untracked },
        DiffSelection.fromInitialSelection(DiffSelectionType.All)
      )
      const highlighted = await getFileContents(
        { path: repository } as Repository,
        highlightFile
      )
      expect(highlighted.newContents[0]).toBe('first line')
      expect(highlighted.newContents[1]).toHaveLength(
        1024 * 1024 - 'first line\n'.length
      )
      expect(highlighted.canBeExpanded).toBe(false)
      await symlink(
        'large-highlight.txt',
        path.join(repository, 'highlight-link.txt')
      )
      const linkedHighlight = await getFileContents(
        { path: repository } as Repository,
        new WorkingDirectoryFileChange(
          'highlight-link.txt',
          { kind: AppFileStatusKind.Untracked },
          DiffSelection.fromInitialSelection(DiffSelectionType.All)
        )
      )
      expect(linkedHighlight.newContents).toEqual(highlighted.newContents)
      await symlink(
        '/etc/passwd',
        path.join(repository, 'highlight-outside.txt')
      )
      await expect(
        client.repositoryReadSnapshot(repository, 'renderer_working_file', {
          path: 'highlight-outside.txt',
          max_bytes: 1024 * 1024,
          prefix: true,
        })
      ).rejects.toThrow()
      const binding = (await client.request('repository_binding', {
        path: repository,
      })) as { root_id: string }
      const full = (await client.request(
        'conflict_detail',
        { path: conflictPath },
        { repositoryId: binding.root_id }
      )) as { basis: string }
      const certificate = (await client.request(
        'conflict_detail',
        {
          path: conflictPath,
          max_working_bytes: 10_485_760,
          certificate_only: true,
        },
        { repositoryId: binding.root_id }
      )) as { basis: string; stages: Array<Record<string, unknown>> }
      expect(certificate.basis).toBe(full.basis)
      expect(
        certificate.stages.every(
          stage => Object.keys(stage).join(',') === 'stage'
        )
      ).toBe(true)
      const { buildConflictContext } = await import(
        '../../src/lib/copilot-conflict-context'
      )
      const context = await buildConflictContext('ours', 'theirs', repository, [
        { path: conflictPath },
        { path: '[a].PNG' },
      ])
      expect(context.files[0].hunks[0].oursContent).toBe('ours')
      expect(context.files[0].conflictBasis).toMatch(/^[a-f0-9]{64}$/)
      expect(context.files[1].skippedReason).toBe(
        'Conflict changed or could not be read'
      )
      await expect(
        client.repositoryReadSnapshot(repository, 'renderer_working_file', {
          path: conflictPath,
          max_bytes: 5,
        })
      ).rejects.toThrow()
      const { getWorkingDirectoryImage } = await import(
        '../../src/lib/git/diff'
      )
      const model = { path: repository } as Repository
      const image = await getWorkingDirectoryImage(
        model,
        new FileChange('[a].PNG', { kind: AppFileStatusKind.Modified })
      )
      expect(Buffer.from(image.rawContents)).toEqual(bytes)
      expect(image.contents).toBe(bytes.toString('base64'))
      expect(image.mediaType).toBe('image/png')
      await expect(
        getWorkingDirectoryImage(
          model,
          new FileChange('missing.png', { kind: AppFileStatusKind.Modified })
        )
      ).rejects.toThrow()
      await symlink('[a].PNG', path.join(repository, 'link.png'))
      const linked = await getWorkingDirectoryImage(
        model,
        new FileChange('link.png', { kind: AppFileStatusKind.Modified })
      )
      expect(Buffer.from(linked.rawContents)).toEqual(bytes)
      await symlink('/etc/passwd', path.join(repository, 'outside.png'))
      await expect(
        getWorkingDirectoryImage(
          model,
          new FileChange('outside.png', { kind: AppFileStatusKind.Modified })
        )
      ).rejects.toThrow()
      const huge = await open(path.join(repository, 'huge.png'), 'w')
      await huge.truncate(70_000_001)
      await huge.close()
      await expect(
        getWorkingDirectoryImage(
          model,
          new FileChange('huge.png', { kind: AppFileStatusKind.Modified })
        )
      ).rejects.toThrow()
      const largeConflict = await open(path.join(repository, conflictPath), 'a')
      await largeConflict.truncate(10_485_761)
      await largeConflict.close()
      await expect(
        client.request(
          'conflict_detail',
          {
            path: conflictPath,
            max_working_bytes: 10_485_760,
            certificate_only: true,
          },
          { repositoryId: binding.root_id }
        )
      ).resolves.toEqual({ kind: 'too_large' })
      const hugeContext = await buildConflictContext(
        'ours',
        'theirs',
        repository,
        [{ path: conflictPath }]
      )
      expect(hugeContext.files[0].skippedReason).toBe(
        'File too large to resolve automatically'
      )
      const largeDelete = await open(
        path.join(repository, 'large-delete.txt'),
        'a'
      )
      await largeDelete.truncate(10_485_761)
      await largeDelete.close()
      const deletions = await buildConflictContext(
        'ours',
        'theirs',
        repository,
        [
          { path: 'large-delete.txt', deletedSide: 'theirs' },
          { path: 'conflict-link', deletedSide: 'theirs' },
          { path: 'conflict-submodule', deletedSide: 'theirs' },
        ]
      )
      for (const file of deletions.files) {
        expect(file.deleteConflict).toEqual({ deletedSide: 'theirs' })
        expect(file.conflictBasis).toMatch(/^[a-f0-9]{64}$/)
        expect(file.rawContent).toBeUndefined()
      }
      const { reassembleResolutions } = await import(
        '../../src/lib/copilot-conflict-resolution'
      )
      const suggestions = reassembleResolutions(
        deletions.files.map(file => ({
          path: file.path,
          hunks: [],
          reasoning: 'reviewed',
          action:
            file.path === 'conflict-submodule'
              ? ('delete' as const)
              : ('keep' as const),
        })),
        deletions.files
      )
      const manual = new Map<string, ManualConflictResolution>()
      const files = deletions.files.map(
        file =>
          ({
            path: file.path,
            status: {
              kind: AppFileStatusKind.Conflicted,
              entry: {
                us: GitStatusEntry.UpdatedButUnmerged,
                them: GitStatusEntry.Deleted,
              },
            },
          }) as WorkingDirectoryFileChange
      )
      const { AppStore } = await import('../../src/lib/stores/app-store')
      const store = Object.create(AppStore.prototype)
      store.repositoryStateCache = {
        get: () => ({
          multiCommitOperationState: {
            copilotResolutions: suggestions,
            step: {
              kind: MultiCommitOperationStepKind.ShowCopilotConflicts,
              conflictState: { manualResolutions: manual },
            },
          },
          changesState: { workingDirectory: { files } },
        }),
      }
      store.statsStore = { increment: vi.fn() }
      store._updateManualConflictResolution = (
        _repository: Repository,
        path: string,
        choice: ManualConflictResolution
      ) => manual.set(path, choice)
      await store.applyCopilotConflictResolutionsCore(model)
      expect([...manual.entries()]).toEqual([
        ['large-delete.txt', ManualConflictResolution.ours],
        ['conflict-link', ManualConflictResolution.ours],
        ['conflict-submodule', ManualConflictResolution.theirs],
      ])
      const { stageManualConflictResolution } = await import(
        '../../src/lib/git/stage'
      )
      for (const file of files) {
        const choice = manual.get(file.path)
        if (choice === undefined)
          throw new Error('Missing manual conflict choice')
        await stageManualConflictResolution(model, file, choice)
        expect(git('ls-files', '--unmerged', '--', file.path)).toBe('')
      }
      expect(git('ls-files', '--stage', '--', 'conflict-link')).toMatch(
        /^120000 [a-f0-9]+ 0\t/
      )
      expect(git('ls-files', '--stage', '--', 'conflict-submodule')).toBe('')
    }, 90_000)
    it('renders comparison diffs through the Rust bridge', async () => {
      state.directory = await mkdtemp(
        path.join(tmpdir(), 'desktop-compare-bridge-')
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
            GIT_CONFIG_NOSYSTEM: '1',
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
      expect(sessionUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/)
      state.dom = new JSDOM('', { url: sessionUrl })
      vi.stubGlobal('window', state.dom.window)
      vi.stubGlobal('sessionStorage', state.dom.window.sessionStorage)
      vi.stubGlobal('WebSocket', state.dom.window.WebSocket)
      vi.stubGlobal('location', state.dom.window.location)
      const client = new BackendClient()
      state.clients.push(client)
      await bounded(client.waitReady())
      route.client = client
      const repository = path.join(state.directory, 'repository')
      await client.request('init_repository', { path: repository })
      await client.selectBrowserRepository(repository)
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repository, ...args], {
          maxBuffer: 8 * 1024 * 1024,
        })
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'commit.gpgsign', 'false')
      await writeFile(path.join(repository, '[a].txt'), 'first\n')
      await writeFile(path.join(repository, 'a.txt'), 'unrelated\n')
      await writeFile(
        path.join(repository, 'old name.txt'),
        'renamed content\n'
      )
      const binaryBlob = Buffer.alloc(1024 * 1024 + 3, Buffer.from([0, 255, 1]))
      await writeFile(path.join(repository, 'binary.dat'), binaryBlob)
      git('add', '--', '.')
      git('commit', '-qm', 'first')
      const first = git('rev-parse', 'HEAD').toString().trim()
      await writeFile(
        path.join(repository, '[a].txt'),
        `${'a'.repeat(120)}\n`.repeat(1200)
      )
      await writeFile(path.join(repository, 'a.txt'), 'must not appear\n')
      git('mv', 'old name.txt', 'new name.txt')
      await writeFile(
        path.join(repository, 'binary.dat'),
        Buffer.from([0, 9, 8])
      )
      git('add', '--', '.')
      git('commit', '-qm', 'second')
      const last = git('rev-parse', 'HEAD').toString().trim()
      const raw = await client.repositoryRendererCompareDiff(
        repository,
        first,
        last,
        true,
        '[a].txt',
        undefined,
        false
      )
      expect(raw).not.toBeNull()
      const expected = git(
        'diff',
        '--merge-base',
        '--patch-with-raw',
        '-z',
        '--no-color',
        '--end-of-options',
        first,
        last,
        '--',
        ':(literal)[a].txt'
      )
      expect(expected.length).toBeGreaterThan(65_536)
      expect(Buffer.from(raw as Uint8Array)).toEqual(expected)
      const changes = await client.repositoryRendererCompareChanges(
        repository,
        first,
        last,
        true
      )
      expect(Buffer.from(changes as Uint8Array)).toEqual(
        git(
          'diff',
          '--merge-base',
          '-C',
          '-M',
          '-z',
          '--raw',
          '--numstat',
          '--end-of-options',
          first,
          last,
          '--'
        )
      )
      const rangeChanges = await client.repositoryRendererCompareChanges(
        repository,
        first,
        last,
        false
      )
      expect(Buffer.from(rangeChanges as Uint8Array)).toEqual(
        git(
          'diff',
          '-C',
          '-M',
          '-z',
          '--raw',
          '--numstat',
          '--end-of-options',
          first,
          last,
          '--'
        )
      )
      await expect(
        client.repositoryRendererCompareChanges(
          repository,
          `${first}^`,
          first,
          false
        )
      ).resolves.toBeNull()
      const {
        getCommitRangeDiff,
        getBranchMergeBaseChangedFiles,
        getCommitRangeChangedFiles,
      } = await import('../../src/lib/git/diff')
      const model = { path: repository, gitHubRepository: null } as Repository
      const { getBlobContents } = await import('../../src/lib/git/show')
      expect(await getBlobContents(model, first, 'binary.dat')).toEqual(
        binaryBlob
      )
      expect(
        await client.repositoryBlobSnapshot(repository, first, 'missing')
      ).toBeNull()
      const listed = await getBranchMergeBaseChangedFiles(
        model,
        first,
        last,
        last
      )
      expect(
        listed?.files.find(file => file.path === 'new name.txt')?.status
      ).toMatchObject({
        kind: AppFileStatusKind.Renamed,
        oldPath: 'old name.txt',
      })
      expect(listed?.files.map(file => file.path)).toContain('binary.dat')
      const firstCommit = await getCommitRangeChangedFiles(model, [first])
      expect(firstCommit.files.map(file => file.path)).toContain('[a].txt')
      const diff = await getCommitRangeDiff(
        { path: repository, gitHubRepository: null } as Repository,
        new FileChange('[a].txt', { kind: AppFileStatusKind.Modified }),
        [first]
      )
      expect(diff.kind).toBe(DiffType.Text)
      if (diff.kind === DiffType.Text) expect(diff.text).toContain('+first')
      await expect(
        client.repositoryRendererCompareDiff(
          repository,
          'missing-branch',
          last,
          true,
          '[a].txt',
          undefined,
          false
        )
      ).rejects.toThrow()
      await writeFile(
        path.join(repository, '[a].txt'),
        `${'x'.repeat(120)}\n`.repeat(20_000)
      )
      git('add', '--', '.')
      git('commit', '-qm', 'large diff')
      const large = git('rev-parse', 'HEAD').toString().trim()
      const largeRaw = await client.repositoryRendererCompareDiff(
        repository,
        last,
        large,
        false,
        '[a].txt',
        undefined,
        false
      )
      const largeExpected = git(
        'diff',
        '--patch-with-raw',
        '-z',
        '--no-color',
        '--format=',
        '--end-of-options',
        last,
        large,
        '--',
        ':(literal)[a].txt'
      )
      expect(largeExpected.length).toBeGreaterThan(2 * 1024 * 1024)
      expect(Buffer.from(largeRaw as Uint8Array)).toEqual(largeExpected)
      const commitRaw = await client.repositoryRendererCommitDiff(
        repository,
        large,
        '[a].txt',
        undefined,
        false
      )
      const commitExpected = git(
        '--literal-pathspecs',
        'log',
        '-m',
        '-1',
        '--first-parent',
        '--patch-with-raw',
        '--format=',
        '-z',
        '--no-color',
        '--end-of-options',
        large,
        '--',
        '[a].txt'
      )
      expect(commitExpected.length).toBeGreaterThan(2 * 1024 * 1024)
      expect(Buffer.from(commitRaw as Uint8Array)).toEqual(commitExpected)
      const rootRaw = await client.repositoryRendererCommitDiff(
        repository,
        first,
        'binary.dat',
        undefined,
        false
      )
      expect(Buffer.from(rootRaw as Uint8Array)).toEqual(
        git(
          '--literal-pathspecs',
          'log',
          '-m',
          '-1',
          '--first-parent',
          '--patch-with-raw',
          '--format=',
          '-z',
          '--no-color',
          '--end-of-options',
          first,
          '--',
          'binary.dat'
        )
      )
      const renameRaw = await client.repositoryRendererCommitDiff(
        repository,
        last,
        'new name.txt',
        'old name.txt',
        true
      )
      expect(Buffer.from(renameRaw as Uint8Array)).toEqual(
        git(
          '--literal-pathspecs',
          'log',
          '-w',
          '-m',
          '-1',
          '--first-parent',
          '--patch-with-raw',
          '--format=',
          '-z',
          '--no-color',
          '--end-of-options',
          last,
          '--',
          'new name.txt',
          'old name.txt'
        )
      )
      const { getCommitDiff } = await import('../../src/lib/git/diff')
      const commitDiff = await getCommitDiff(
        model,
        new FileChange('[a].txt', { kind: AppFileStatusKind.Modified }),
        last
      )
      expect(commitDiff.kind).toBe(DiffType.Text)
      const mainBranch = git('symbolic-ref', '--short', 'HEAD')
        .toString()
        .trim()
      git('checkout', '-qb', 'resolution-side')
      await writeFile(path.join(repository, '[a].txt'), 'side version\n')
      git('add', '--', '.')
      git('commit', '-qm', 'side')
      git('checkout', '-q', mainBranch)
      await writeFile(path.join(repository, '[a].txt'), 'main version\n')
      git('add', '--', '.')
      git('commit', '-qm', 'main')
      expect(() => git('merge', 'resolution-side')).toThrow()
      await writeFile(
        path.join(repository, '[a].txt'),
        Buffer.from([0xef, 0xbb, 0xbf, 0x78, 0xff, 0x0a])
      )
      const { getResolutionDiff } = await import('../../src/lib/git/diff')
      const stage = await getResolutionDiff(model, '[a].txt', {
        stage: 'theirs',
      })
      expect(stage.oldContents).toBe('\ufeffx�\n')
      expect(stage.newContents).toBe('side version\n')
      const replacement = `${'new content\n'.repeat(8_000)}✓\n`
      const resolution = await getResolutionDiff(model, '[a].txt', {
        content: replacement,
      })
      expect(resolution.oldContents).toBe('\ufeffx�\n')
      expect(resolution.newContents).toBe(replacement)
      expect(resolution.diff.kind).toBe(DiffType.Text)
      const binding = await client.request<{ root_id: string }>(
        'repository_binding',
        { path: repository }
      )
      const snapshot = await client.request<{ id: string }>(
        'renderer_compare_diff',
        {
          before: last,
          after: large,
          merge_base: false,
          path: '[a].txt',
          old_path: null,
          hide_whitespace: false,
          snapshot: true,
        },
        { repositoryId: binding.root_id }
      )
      await client.selectBrowserRepository(null)
      await expect(
        client.request('release_comparison_snapshot', {
          snapshot_id: snapshot.id,
        })
      ).resolves.toEqual({ released: true })
    }, 90_000)
  }
)
