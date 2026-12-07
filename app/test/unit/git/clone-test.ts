import { createAssistedCommitRunHarness } from '../../helpers/assisted-commit-run'
import { afterEach, beforeEach, describe, it, TestContext } from 'vitest'
import assert from 'node:assert'
import * as path from 'path'
import { existsSync } from 'fs'
import { pathToFileURL } from 'url'

import {
  clone,
  cloneHostParentDirectory,
  getLocalCloneSourcePath,
} from '../../../src/lib/git/clone'
import { backend } from '../../../src/backend/client'
import { setupEmptyRepository } from '../../helpers/repositories'
import { makeCommit } from '../../helpers/repository-scaffolding'
import {
  createTempDirectory,
  type TestCleanupContext,
} from '../../helpers/temp'
import { exec } from '../../helpers/host-git-exec'
import { git } from '../../helpers/legacy-git'
import { isGitError } from '../../../src/lib/git/core'
import { mkdir, realpath, symlink, writeFile, unlink } from 'fs/promises'
import {
  acquireAssistedCommitGitLease,
  getAssistedCommitProtectedPaths,
  hasRepositoryGitOperationAccess,
  IAssistedCommitGitLease,
  protectAssistedCommitResources,
  withoutRepositoryGitAccess,
  withRepositoryGitOperation,
} from '../../../src/lib/git/repository-operation'
import {
  AssistedCommitError,
  rollbackAssistedCommitTransaction,
} from '../../../src/lib/git/assisted-commit'
import { Repository } from '../../../src/models/repository'
import {
  rawGit,
  request,
  single,
  tip,
  seed,
  optionalBytes,
  count,
} from '../../helpers/assisted-commit'
import {
  deferred,
  wholeSelectionResponse,
} from '../../helpers/copilot-assisted-commit'
import {
  installNodeHostBridge,
  uninstallNodeHostBridge,
} from '../../helpers/node-host-bridge'

async function createEmptyBareRepository(
  t: TestCleanupContext
): Promise<string> {
  const bareParentPath = await createTempDirectory(t)
  const barePath = path.join(bareParentPath, 'remote.git')
  await git(['init', '--bare', barePath], bareParentPath, 'initBareRepository')
  return barePath
}

function assertCloneTransportFailure(
  error: unknown,
  protocol: string
): boolean {
  if (isGitError(error)) {
    assert.ok(
      error.result.stderr.includes(`transport '${protocol}' not allowed`),
      error.result.stderr.toString()
    )
  } else {
    assert.ok(
      error instanceof Error && error.message.includes('Clone failed'),
      String(error)
    )
  }
  return true
}

beforeEach(() => installNodeHostBridge())
afterEach(() => uninstallNodeHostBridge())

describe('git/clone', () => {
  describe('clone command parent paths', () => {
    for (const [value, expected] of [
      ['C:\\Projects\\copy\\.', 'C:\\Projects'],
      ['C:\\Projects\\.\\copy', 'C:\\Projects'],
      ['\\\\.\\C:\\Projects\\copy', '\\\\.\\C:\\Projects'],
      ['\\\\?\\C:\\Projects\\copy\\.', '\\\\?\\C:\\Projects'],
      ['\\\\?\\UNC\\server\\share\\copy\\.', '\\\\?\\UNC\\server\\share'],
    ] as const) {
      it(`preserves the Windows root while removing current components for ${value}`, () => {
        assert.strictEqual(cloneHostParentDirectory(value, 'win32'), expected)
      })
    }

    it('removes POSIX current components without folding parent components', () => {
      assert.strictEqual(
        cloneHostParentDirectory('/work/copy/.', 'posix'),
        '/work'
      )
      assert.strictEqual(
        cloneHostParentDirectory('/work/link/../copy', 'posix'),
        '/work/link/..'
      )
    })
  })

  describe('local source path mapping', () => {
    const cwd = 'C:\\desktop\\app\\src\\lib\\git'
    for (const [url, expected] of [
      ['file://clone-local/share/project', '\\\\clone-local\\share\\project'],
      [
        'file://clone-local/C:/Users/demo/project',
        '\\\\clone-local\\C:\\Users\\demo\\project',
      ],
      ['file://localhost/share/project', '\\\\localhost\\share\\project'],
      [
        'file://localhost/C:/Users/demo/project',
        '\\\\localhost\\C:\\Users\\demo\\project',
      ],
      ['file:////clone-local/share/project', '\\\\clone-local\\share\\project'],
      ['file://C:/Users/demo/project', 'C:\\Users\\demo\\project'],
      ['file://D:/Users/demo/project', 'D:\\Users\\demo\\project'],
      ['file://D:\\Users\\demo\\project', 'D:\\Users\\demo\\project'],
      ['file:///C:/Users/demo/project', 'C:\\Users\\demo\\project'],
      ['file:///Users/demo/project', 'C:\\Users\\demo\\project'],
      ['file://C:relative', 'C:\\desktop\\app\\src\\lib\\git\\relative'],
      ['file://C%3A%2FUsers%2Fdemo%2Fproject', 'C:\\Users\\demo\\project'],
      [
        'file://clone%2Dlocal/share/space%20%23question%3Fpercent%25+plus',
        '\\\\clone-local\\share\\space #question?percent%+plus',
      ],
      ['file://clone-local\\share\\project', '\\\\clone-local\\share\\project'],
      ['file://C:/Users/space #raw%+plus', 'C:\\Users\\space #raw%+plus'],
      ['file://clone-local', null],
      ['file://', null],
    ] as const) {
      it(`matches Git for Windows filesystem mapping for ${url}`, () => {
        assert.strictEqual(getLocalCloneSourcePath(url, 'win32', cwd), expected)
      })
    }

    for (const [url, expected] of [
      ['file://clone-local/repositories/project', '/repositories/project'],
      ['file://localhost/repositories/project', '/repositories/project'],
      ['file:///repositories/project', '/repositories/project'],
      ['file://C:/repositories/project', '/repositories/project'],
      ['file:////repositories/project', '/repositories/project'],
      [
        'file://clone-local/space%20%23question%3Fpercent%25+plus',
        '/space #question?percent%+plus',
      ],
      ['file://clone-local/space #raw%+plus', '/space #raw%+plus'],
      ['file://clone-local/euro%E2%82%AC', '/euro€'],
      ['file://clone-local/invalid%FFbyte', '/invalid�byte'],
      ['file://clone-local/malformed%ZZpercent%', '/malformed%ZZpercent%'],
      ['file://clone-local', null],
      ['file://', null],
    ] as const) {
      it(`preserves POSIX Git filesystem mapping for ${url}`, () => {
        assert.strictEqual(
          getLocalCloneSourcePath(url, 'posix', '/desktop/app/src/lib/git'),
          expected
        )
      })
    }

    for (const platform of ['posix', 'win32'] as const) {
      for (const url of [
        'https://example.com/owner/project.git',
        'ssh://git@example.com/owner/project.git',
        'git@example.com:owner/project.git',
        'git://example.com/owner/project.git',
        'desktop-test-helper::project',
      ]) {
        it(`does not classify ${url} as local on ${platform}`, () => {
          assert.strictEqual(getLocalCloneSourcePath(url, platform), null)
        })
      }
    }

    for (const [url, platform, sourceCwd, expected] of [
      [
        '../project%20#raw',
        'posix',
        '/desktop/app',
        '/desktop/app/../project%20#raw',
      ],
      [
        '..\\project%20#raw',
        'win32',
        'C:\\desktop\\app',
        'C:\\desktop\\app\\..\\project%20#raw',
      ],
      ['D:\\project%20#raw', 'win32', cwd, 'D:\\project%20#raw'],
      [
        '\\\\clone-local\\share\\project',
        'win32',
        cwd,
        '\\\\clone-local\\share\\project',
      ],
    ] as const) {
      it(`preserves native non-URL path bytes and parent segments for ${url} on ${platform}`, () => {
        assert.strictEqual(
          getLocalCloneSourcePath(url, platform, sourceCwd),
          expected
        )
      })
    }

    it('decodes the native file source before admitting a read', async t => {
      const expected = path.join(
        await createTempDirectory(t),
        'source space#percent%~'
      )
      await mkdir(expected)
      const lease = await acquireAssistedCommitGitLease(expected)
      t.onTestFinished(() => lease.release())
      const source = getLocalCloneSourcePath(
        `file://${encodeURIComponent(
          decodeURIComponent(
            pathToFileURL(expected).href.slice('file://'.length)
          )
        )}`
      )
      assert.ok(source !== null)
      // Propagation-free realms fail fast rather than waiting for the
      // decoded source — the rejection still proves the admission targeted
      // the decoded path, since an undecoded alias would not be leased.
      await assert.rejects(
        withRepositoryGitOperation(source, 'read', async () => {}),
        (error: unknown) =>
          error instanceof AssistedCommitError && error.code === 'busy'
      )
      lease.release()
      let entered = false
      await withRepositoryGitOperation(source, 'read', async () => {
        entered = true
      })
      assert.strictEqual(entered, true)
    })
  })

  describe('transport policy', () => {
    const savedEnvironment: NodeJS.ProcessEnv = {}

    beforeEach(() => {
      for (const key of ['GIT_ALLOW_PROTOCOL', 'GIT_CONFIG_PARAMETERS']) {
        savedEnvironment[key] = process.env[key]
        delete process.env[key]
      }
    })

    afterEach(() => {
      for (const [key, value] of Object.entries(savedEnvironment)) {
        if (value === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = value
        }
      }
    })

    for (const protocol of ['ext', 'ext.exe']) {
      it(`rejects ${protocol} URLs before creating the destination`, async t => {
        const destination = path.join(await createTempDirectory(t), 'cloned')

        await assert.rejects(clone(`${protocol}::`, destination, {}), {
          message: `The "${protocol}" transport is not supported for cloning in ${__APP_NAME__}.`,
        })
        assert.strictEqual(existsSync(destination), false)
      })

      for (const allowProtocol of [
        undefined,
        'ext:ext.exe:file',
        'ext:ext.exe',
      ]) {
        it(`rejects rewrites to ${protocol} with GIT_ALLOW_PROTOCOL=${allowProtocol}`, async t => {
          const destination = path.join(await createTempDirectory(t), 'cloned')
          process.env.GIT_CONFIG_PARAMETERS =
            `'protocol.${protocol}.allow=always' ` +
            `'url.${protocol}::.insteadOf=desktop-clone-test:'`
          if (allowProtocol !== undefined) {
            process.env.GIT_ALLOW_PROTOCOL = allowProtocol
          }

          await assert.rejects(
            clone('desktop-clone-test:', destination, {}),
            error => assertCloneTransportFailure(error, protocol)
          )
        })
      }
    }

    for (const [url, protocol] of [
      ['https://example.com/owner/repo.git', 'https'],
      ['https://[::1]/owner/repo.git', 'https'],
      ['ssh://git@[::1]/owner/repo.git', 'ssh'],
      ['git@example.com:owner/repo.git', 'ssh'],
      ['git://example.com/owner/repo.git', 'git'],
      ['desktop-test-helper::', 'desktop-test-helper'],
    ]) {
      it(`leaves ${url} transport selection to Git`, async t => {
        const destination = path.join(await createTempDirectory(t), 'cloned')
        // Stop at Git's transport check without connecting or starting a helper.
        process.env.GIT_ALLOW_PROTOCOL = ''

        await assert.rejects(clone(url, destination, {}), error =>
          assertCloneTransportFailure(error, protocol)
        )
      })
    }

    for (const allowProtocol of [undefined, 'ext:file:ext.exe']) {
      it(`preserves file clones with GIT_ALLOW_PROTOCOL=${allowProtocol}`, async t => {
        const source = await createEmptyBareRepository(t)
        const destination = path.join(await createTempDirectory(t), 'cloned')
        if (allowProtocol !== undefined) {
          process.env.GIT_ALLOW_PROTOCOL = allowProtocol
        }

        await clone(pathToFileURL(source).href, destination, {})

        assert.strictEqual(existsSync(path.join(destination, '.git')), true)
        assert.strictEqual(process.env.GIT_ALLOW_PROTOCOL, allowProtocol)
      })
    }

    for (const allowProtocol of ['', 'https', 'ext:ext.exe']) {
      it(`preserves file restrictions with GIT_ALLOW_PROTOCOL=${allowProtocol}`, async t => {
        const source = await createEmptyBareRepository(t)
        const destination = path.join(await createTempDirectory(t), 'cloned')
        process.env.GIT_ALLOW_PROTOCOL = allowProtocol

        await assert.rejects(
          clone(pathToFileURL(source).href, destination, {}),
          error => assertCloneTransportFailure(error, 'file')
        )
        assert.strictEqual(process.env.GIT_ALLOW_PROTOCOL, allowProtocol)
      })
    }

    for (const [protocol, allowProtocol] of [
      ['file', undefined],
      ['file', 'file:ext:ext.exe'],
      ['ext', 'file:ext:ext.exe'],
      ['ext.exe', 'file:ext:ext.exe'],
    ] as const) {
      it(`preserves recursive ${protocol} policy with GIT_ALLOW_PROTOCOL=${allowProtocol}`, async t => {
        const submodule = await setupEmptyRepository(t)
        await makeCommit(submodule, {
          entries: [{ path: 'README.md', contents: 'submodule' }],
        })
        const submoduleURL = pathToFileURL(submodule.path).href
        const source = await setupEmptyRepository(t)
        await git(
          [
            '-c',
            'protocol.file.allow=always',
            'submodule',
            'add',
            '--',
            submoduleURL,
            'module',
          ],
          source.path,
          'addSubmodule'
        )
        await makeCommit(source, { entries: [] })

        if (allowProtocol !== undefined) {
          process.env.GIT_ALLOW_PROTOCOL = allowProtocol
        }
        if (protocol !== 'file') {
          process.env.GIT_CONFIG_PARAMETERS =
            `'protocol.${protocol}.allow=always' ` +
            `'url.${protocol}::.insteadOf=${submoduleURL}'`
        }
        const destination = path.join(await createTempDirectory(t), 'cloned')

        if (protocol === 'file' && allowProtocol !== undefined) {
          await clone(source.path, destination, {})
          assert.strictEqual(
            existsSync(path.join(destination, 'module', 'README.md')),
            true
          )
        } else {
          await assert.rejects(clone(source.path, destination, {}), error =>
            assertCloneTransportFailure(error, protocol)
          )
        }
      })
    }
  })

  it('clones a local repository', async t => {
    // Create a source repo with a commit
    const source = await setupEmptyRepository(t)
    await makeCommit(source, {
      entries: [{ path: 'README.md', contents: 'hello' }],
      commitMessage: 'initial commit',
    })

    const destPath = await createTempDirectory(t)
    const clonePath = path.join(destPath, 'cloned')

    await clone(source.path, clonePath, {})

    assert.equal(existsSync(path.join(clonePath, '.git')), true)
    assert.equal(existsSync(path.join(clonePath, 'README.md')), true)
  })

  it('allows an independent clone while the application execution directory is protected', async t => {
    const source = await setupEmptyRepository(t)
    await makeCommit(source, {
      entries: [{ path: 'README.md', contents: 'Synthetic clone contents' }],
    })
    const destination = path.join(await createTempDirectory(t), 'independent')
    const applicationDirectory = path.resolve(__dirname, '../../../src/lib/git')
    const protection = protectAssistedCommitResources(applicationDirectory, [
      applicationDirectory,
      await realpath(applicationDirectory),
    ])
    t.onTestFinished(() => protection.release())
    const lease = await acquireAssistedCommitGitLease(applicationDirectory)
    t.onTestFinished(() => lease.release())
    await clone(source.path, destination, {})
    assert.strictEqual(existsSync(path.join(destination, 'README.md')), true)
    assert.strictEqual(existsSync(path.join(destination, '.git')), true)
  })

  describe('local source coordination', () => {
    async function sourceFixture(t: TestContext, sharedPeer = false) {
      const source = await setupEmptyRepository(t)
      await makeCommit(source, {
        entries: [{ path: 'file.txt', contents: 'before\n' }],
      })
      const original = await tip(source)
      const parent = await createTempDirectory(t)
      const destination = path.join(parent, 'clone')
      let active = source
      if (sharedPeer) {
        const peer = path.join(parent, 'active-peer')
        await rawGit(source, [
          'worktree',
          'add',
          '-b',
          'active-peer',
          '--',
          peer,
        ])
        active = new Repository(peer, -1, null, false)
      }
      return { source, active, original, parent, destination }
    }

    for (const kind of [
      'path',
      'relative-path',
      'symlink-path',
      'git-directory',
      'git-suffix',
      'colon-path',
      'file-url',
      __WIN32__ ? 'file-url-drive' : 'file-url-authority',
      'file-url-encoded-path',
      'file-url-literal',
      'shared-peer-path',
      'shared-peer-file-url',
    ] as const) {
      it(`waits for local source recovery rather than copying transient commits (${kind})`, async t => {
        const sharedPeer = kind.startsWith('shared-peer')
        const { source, active, original, parent, destination } =
          await sourceFixture(t, sharedPeer)
        let url = source.path
        if (
          kind === 'symlink-path' ||
          kind.startsWith('file-url') ||
          kind === 'colon-path'
        ) {
          const alias = path.join(
            parent,
            kind === 'colon-path' && !__WIN32__
              ? 'source:local'
              : 'source space#percent%'
          )
          await symlink(source.path, alias, __WIN32__ ? 'junction' : 'dir')
          url = alias
        }
        if (kind === 'relative-path') {
          // The host runs clone from the destination parent.
          url = path.relative(parent, source.path)
        } else if (kind === 'git-directory') {
          url = path.join(source.path, '.git')
        } else if (kind === 'git-suffix') {
          url = path.join(parent, 'source-with-suffix')
          await symlink(
            source.path,
            `${url}.git`,
            __WIN32__ ? 'junction' : 'dir'
          )
        } else if (kind.includes('file-url')) {
          url = pathToFileURL(url).href
          if (kind === 'file-url-authority') {
            url = url.replace('file:///', 'file://clone-local/')
          } else if (kind === 'file-url-drive') {
            // Windows retains authorities as UNC; use Git's supported file://C:/ form.
            url = url.replace('file:///', 'file://')
          } else if (kind === 'file-url-encoded-path') {
            url = `file://${encodeURIComponent(
              decodeURIComponent(url.slice('file://'.length))
            )}`
          } else if (kind === 'file-url-literal') {
            url = url
              .replaceAll('%20', ' ')
              .replaceAll('%23', '#')
              .replaceAll('%25', '%')
          }
        }
        await writeFile(
          path.join(active.path, 'file.txt'),
          'transient selected content\n'
        )
        const lease = await acquireAssistedCommitGitLease(
          active.path,
          await getAssistedCommitProtectedPaths(active.path)
        )
        t.onTestFinished(() => lease.release())
        const result = await lease.run(async scope =>
          single(active, await request(active, undefined, {}, scope), {
            scope,
          })
        )
        assert.notStrictEqual(await tip(active), original)
        if (sharedPeer) {
          // The shared peer's own paths are not lease-owned, so the clone
          // proceeds through them while the protected metadata drains.
          const entered = deferred<void>()
          const cloning = clone(url, destination, {}, () => entered.resolve())
          let timeout: ReturnType<typeof setTimeout> | undefined
          const beganBeforeRecovery = await Promise.race([
            entered.promise.then(() => true),
            new Promise<false>(resolve => {
              timeout = setTimeout(() => resolve(false), 200)
            }),
          ])
          if (timeout !== undefined) {
            clearTimeout(timeout)
          }
          try {
            await lease.run(() => rollbackAssistedCommitTransaction(result))
          } finally {
            lease.release()
            await cloning
          }
          assert.strictEqual(
            beganBeforeRecovery,
            false,
            'Clone must not begin reading an active assisted source'
          )
          assert.strictEqual(await tip(active), original)
          const cloned = new Repository(destination, -1, null, false)
          assert.strictEqual(await tip(cloned), original)
          assert.strictEqual(
            await rawGit(cloned, [
              'rev-parse',
              'refs/remotes/origin/active-peer',
            ]),
            original
          )
        } else {
          // Propagation-free realms cannot queue the independent clone
          // behind the lease: it fails fast with busy — the production
          // webview behavior — which itself guarantees no transient state
          // is copied.
          const cloning = clone(url, destination, {}, () => {})
          await assert.rejects(
            cloning,
            error =>
              error instanceof AssistedCommitError && error.code === 'busy'
          )
          try {
            await lease.run(() => rollbackAssistedCommitTransaction(result))
          } finally {
            lease.release()
          }
          assert.strictEqual(await tip(active), original)
          // After release a fresh clone succeeds and contains only the
          // recovered state, never the transient assisted commit.
          const verification = path.join(parent, 'destination-verify')
          await clone(url, verification, {}, () => {})
          const cloned = new Repository(verification, -1, null, false)
          assert.strictEqual(await tip(cloned), original)
        }
      })
    }

    for (const sharedPeer of [false, true]) {
      it(`retains its source read through native clone completion (shared peer=${sharedPeer})`, async t => {
        const { source, active, destination } = await sourceFixture(
          t,
          sharedPeer
        )
        const protectedPaths = await getAssistedCommitProtectedPaths(
          active.path
        )
        let acquiring: Promise<IAssistedCommitGitLease> | undefined
        let acquired = false
        const observations: boolean[] = []
        await clone(pathToFileURL(source.path).href, destination, {}, () => {
          if (acquiring === undefined) {
            acquiring = withoutRepositoryGitAccess(() =>
              acquireAssistedCommitGitLease(active.path, protectedPaths)
            ).then(lease => {
              acquired = true
              return lease
            })
          }
          observations.push(acquired)
        })
        assert.ok(acquiring)
        const lease = await acquiring
        lease.release()
        assert.ok(
          observations.length > 1,
          'Real file transport must report native progress'
        )
        assert.ok(
          observations.every(value => value === false),
          'A later lease must drain the complete clone, not just source metadata probes'
        )
        assert.strictEqual(existsSync(path.join(destination, 'file.txt')), true)
      })
    }

    it('does not lend the source read to progress observers', async t => {
      const { source, destination } = await sourceFixture(t)
      const access: boolean[] = []
      await clone(source.path, destination, {}, () => {
        access.push(hasRepositoryGitOperationAccess(source.path))
      })
      assert.ok(access.length > 0)
      assert.ok(access.every(value => value === false))
    })

    it('fails fast while the source is active and clones after release', async t => {
      // Propagation-free realms cannot queue the clone behind the source
      // lease, so it rejects busy instead of reserving the destination —
      // the production webview behavior.
      const { source, destination } = await sourceFixture(t)
      const lease = await acquireAssistedCommitGitLease(source.path)
      t.onTestFinished(() => lease.release())
      await assert.rejects(
        clone(source.path, destination, {}),
        (error: unknown) =>
          error instanceof AssistedCommitError && error.code === 'busy'
      )
      lease.release()
      await clone(source.path, destination, {})
      assert.strictEqual(existsSync(path.join(destination, '.git')), true)
      const destinationLease = await acquireAssistedCommitGitLease(destination)
      destinationLease.release()
    })

    it('preserves symlinked parent segments in local clone sources', async t => {
      const root = await createTempDirectory(t)
      const physicalGit = path.join(root, 'mnt', 'git')
      const team = path.join(physicalGit, 'team')
      const sourcePath = path.join(physicalGit, 'repo')
      await mkdir(team, { recursive: true })
      await mkdir(sourcePath, { recursive: true })
      await backend().initializeDesktopRepository(sourcePath, 'master')
      const sourceRepository = new Repository(sourcePath, -1, null, false)
      await makeCommit(sourceRepository, {
        entries: [{ path: 'file.txt', contents: 'symlink parent\n' }],
      })

      const linkHome = path.join(root, 'home', 'ana')
      await mkdir(linkHome, { recursive: true })
      await symlink(
        team,
        path.join(linkHome, 'link'),
        __WIN32__ ? 'junction' : 'dir'
      )
      const url = `${linkHome}${path.sep}link${path.sep}..${path.sep}repo`
      const destination = path.join(root, 'destination')

      await clone(url, destination, {})
      assert.strictEqual(
        existsSync(path.join(destination, 'file.txt')),
        true,
        'clone must preserve the host resolution of link/../repo'
      )
    })

    it('coordinates relative sources from a symlinked destination parent', async t => {
      const root = await createTempDirectory(t)
      const work = path.join(root, 'work')
      const sourcePath = path.join(work, 'source')
      await mkdir(sourcePath, { recursive: true })
      await backend().initializeDesktopRepository(sourcePath, 'master')
      const sourceRepository = new Repository(sourcePath, -1, null, false)
      await makeCommit(sourceRepository, {
        entries: [{ path: 'file.txt', contents: 'destination parent\n' }],
      })

      const linkedTarget = path.join(root, 'mnt', 'targets', 'copy')
      await mkdir(linkedTarget, { recursive: true })
      const destinationLink = path.join(work, 'copy')
      await symlink(
        linkedTarget,
        destinationLink,
        __WIN32__ ? 'junction' : 'dir'
      )

      const lease = await acquireAssistedCommitGitLease(sourcePath)
      t.onTestFinished(() => lease.release())
      await assert.rejects(
        clone('./source', destinationLink, {}),
        (error: unknown) =>
          error instanceof AssistedCommitError && error.code === 'busy'
      )
      lease.release()

      await clone('./source', destinationLink, {})
      assert.strictEqual(
        existsSync(path.join(destinationLink, 'file.txt')),
        true,
        'after recovery the relative source must clone through the link parent'
      )
    })

    it('coordinates relative sources when the destination ends in a dot', async t => {
      const root = await createTempDirectory(t)
      const work = path.join(root, 'work')
      const sourcePath = path.join(work, 'source')
      await mkdir(sourcePath, { recursive: true })
      await backend().initializeDesktopRepository(sourcePath, 'master')
      const sourceRepository = new Repository(sourcePath, -1, null, false)
      await makeCommit(sourceRepository, {
        entries: [{ path: 'file.txt', contents: 'dot destination\n' }],
      })

      const destination = path.join(work, 'copy')
      await mkdir(destination, { recursive: true })
      const lease = await acquireAssistedCommitGitLease(sourcePath)
      t.onTestFinished(() => lease.release())
      await assert.rejects(
        clone('./source', `${destination}${path.sep}.`, {}),
        (error: unknown) =>
          error instanceof AssistedCommitError && error.code === 'busy'
      )
      lease.release()

      await clone('./source', `${destination}${path.sep}.`, {})
      assert.strictEqual(
        existsSync(path.join(destination, 'file.txt')),
        true,
        'after recovery the relative source must clone through the dot parent'
      )
    })
  })

  it('clones with a specific branch', async t => {
    const source = await setupEmptyRepository(t)
    await makeCommit(source, {
      entries: [{ path: 'README.md', contents: 'hello' }],
      commitMessage: 'initial commit',
    })

    // Create a feature branch on the source
    await exec(['branch', 'feature'], source.path)
    await exec(['checkout', 'feature'], source.path)
    await makeCommit(source, {
      entries: [{ path: 'feature.txt', contents: 'feature' }],
      commitMessage: 'feature commit',
    })
    await exec(['checkout', 'master'], source.path)

    const destPath = await createTempDirectory(t)
    const clonePath = path.join(destPath, 'cloned')

    await clone(source.path, clonePath, { branch: 'feature' })

    // Verify the feature branch was checked out
    const result = await exec(['rev-parse', '--abbrev-ref', 'HEAD'], clonePath)
    assert.equal(result.stdout.trim(), 'feature')
    assert.equal(existsSync(path.join(clonePath, 'feature.txt')), true)
  })

  it('reports progress when callback is provided', async t => {
    const source = await setupEmptyRepository(t)
    await makeCommit(source, {
      entries: [{ path: 'README.md', contents: 'hello' }],
      commitMessage: 'initial commit',
    })

    const destPath = await createTempDirectory(t)
    const clonePath = path.join(destPath, 'cloned')

    const progressEvents: Array<{ kind: string }> = []
    await clone(source.path, clonePath, {}, progress => {
      progressEvents.push({ kind: progress.kind })
    })

    assert.ok(progressEvents.length > 0, 'Expected at least one progress event')
    assert.equal(progressEvents[0].kind, 'clone')
  })

  it('clones with a custom default branch name', async t => {
    // init.defaultBranch only takes effect when the remote's unborn HEAD
    // branch name is not advertised (protocol v0/v1). Force protocol v0
    // so we can verify the option actually drives the result, rather than
    // having the remote's initial-branch setting do the work.
    const savedGitConfigParams = process.env['GIT_CONFIG_PARAMETERS']
    process.env['GIT_CONFIG_PARAMETERS'] = "'protocol.version=0'"
    t.onTestFinished(() => {
      if (savedGitConfigParams === undefined) {
        delete process.env['GIT_CONFIG_PARAMETERS']
      } else {
        process.env['GIT_CONFIG_PARAMETERS'] = savedGitConfigParams
      }
    })

    // Bare repo defaults to 'master' — clone must use defaultBranch to get 'trunk'
    const source = await createEmptyBareRepository(t)

    const destPath = await createTempDirectory(t)
    const clonePath = path.join(destPath, 'cloned')

    await clone(source, clonePath, { defaultBranch: 'trunk' })

    assert.equal(existsSync(path.join(clonePath, '.git')), true)

    const result = await exec(['symbolic-ref', 'HEAD'], clonePath)
    assert.equal(result.stdout.trim(), 'refs/heads/trunk')
  })
})

describe('clone destination admission during assisted runs', () => {
  it('rejects native clone checkout into protected selected working files', async t => {
    const source = await seed(t, { file: 'Clone replacement\n' })
    const target = await seed(t, { 'nested/file': 'Selected deletion\n' })
    await unlink(path.join(target.path, 'nested/file'))
    const h = await createAssistedCommitRunHarness(t)
    const repository = await h.register(target)
    const entered = deferred<void>()
    const finish = deferred<void>()
    h.propose.mockImplementation(async (_account, analysis) => {
      entered.resolve()
      await finish.promise
      return wholeSelectionResponse(analysis)
    })
    const operation = h.dispatcher.createCopilotAssistedCommits(
      repository,
      h.request(repository)
    )
    await entered.promise
    try {
      await assert.rejects(
        clone(source.path, path.join(repository.path, 'nested'), {
          defaultBranch: 'main',
        }),
        /assisted commit run/
      )
    } finally {
      h.cancel(repository)
      finish.resolve()
      await operation
    }
    assert.strictEqual(
      await optionalBytes(path.join(repository.path, 'nested/file')),
      null
    )
    assert.strictEqual(await count(repository), 1)
  })

  it('reserves clone destinations before native checkout for reciprocal assisted admission', async t => {
    const source = await seed(t, { file: 'Clone replacement\n' })
    const target = await seed(t, { 'nested/file': 'Selected deletion\n' })
    await unlink(path.join(target.path, 'nested/file'))
    const h = await createAssistedCommitRunHarness(t)
    const repository = await h.register(target)
    let attempted:
      | ReturnType<typeof h.dispatcher.createCopilotAssistedCommits>
      | undefined
    await clone(
      source.path,
      path.join(repository.path, 'nested'),
      { defaultBranch: 'main' },
      progress => {
        if (progress.value === 0 && attempted === undefined) {
          attempted = h.dispatcher.createCopilotAssistedCommits(
            repository,
            h.request(repository)
          )
        }
      }
    )
    assert.ok(attempted !== undefined)
    assert.strictEqual((await attempted).kind, 'busy')
    assert.strictEqual(h.propose.mock.calls.length, 0)
    assert.strictEqual(await count(repository), 1)
  })
})
