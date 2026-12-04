import assert from 'node:assert'
import { afterAll, beforeAll, describe, it } from 'vitest'
import {
  link,
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'fs/promises'
import { join } from 'path'
import {
  AssistedCommitFileVersionMismatchError,
  captureFileVersionFence,
  captureMutableFileRoutingFence,
  captureMutableTreeRoutingFence,
  captureObjectDirectoryRoutingFence,
} from '../../../src/lib/git/file-version-fence'
import { setupEmptyRepository } from '../../helpers/repositories'
import { createTempDirectory } from '../../helpers/temp'
import {
  installNodeHostBridge,
  uninstallNodeHostBridge,
} from '../../helpers/node-host-bridge'

beforeAll(() => installNodeHostBridge())
afterAll(() => uninstallNodeHostBridge())

describe('push backing file version fence', () => {
  for (const nested of [false, true]) {
    it(`accepts exactly 4096 object entries and rejects growth to 4097, nested=${nested}`, async t => {
      const root = await createTempDirectory(t)
      const repo = await setupEmptyRepository(t)
      const objects = join(root, 'objects')
      const directory = nested ? join(objects, 'ab', 'nested') : objects
      await mkdir(directory, { recursive: true })
      const files = 4096 - (nested ? 3 : 1)
      for (let offset = 0; offset < files; offset += 256) {
        await Promise.all(
          Array.from({ length: Math.min(256, files - offset) }, (_, index) =>
            writeFile(
              join(directory, `${offset + index}`),
              'Immutable object\n'
            )
          )
        )
      }
      const verify = await captureObjectDirectoryRoutingFence(repo.path, [
        objects,
        objects,
      ])
      await verify()
      await verify()
      const extra = join(directory, 'extra')
      await writeFile(extra, 'One entry beyond the budget\n')
      await assert.rejects(
        verify,
        error => error instanceof AssistedCommitFileVersionMismatchError
      )
      await assert.rejects(
        captureObjectDirectoryRoutingFence(repo.path, [objects]),
        error => error instanceof AssistedCommitFileVersionMismatchError
      )
      await unlink(extra)
      await verify()
      await verify()
    })
  }

  it('shares the 4096-entry object budget across distinct deduplicated roots', async t => {
    const root = await createTempDirectory(t)
    const repo = await setupEmptyRepository(t)
    const objects = [join(root, 'primary'), join(root, 'alternate')]
    for (const path of objects) {
      await mkdir(path)
      for (let offset = 0; offset < 2047; offset += 256) {
        await Promise.all(
          Array.from({ length: Math.min(256, 2047 - offset) }, (_, index) =>
            writeFile(join(path, `${offset + index}`), 'Immutable object\n')
          )
        )
      }
    }
    const roots = [objects[0], objects[1], objects[0], objects[1]]
    const verify = await captureObjectDirectoryRoutingFence(repo.path, roots)
    await verify()
    await verify()
    const extra = join(objects[0], 'extra')
    await writeFile(extra, 'Shared budget exceeded\n')
    await assert.rejects(
      verify,
      error => error instanceof AssistedCommitFileVersionMismatchError
    )
    await assert.rejects(
      captureObjectDirectoryRoutingFence(repo.path, roots),
      error => error instanceof AssistedCommitFileVersionMismatchError
    )
    await unlink(extra)
    await verify()
  })

  it('refuses object routing beyond 4096 entries instead of synchronously scanning an unbounded store', async t => {
    const root = await createTempDirectory(t)
    const repo = await setupEmptyRepository(t)
    const objects = join(root, 'objects')
    await mkdir(objects)
    for (let offset = 0; offset < 4096; offset += 256) {
      await Promise.all(
        Array.from({ length: 256 }, (_, index) =>
          writeFile(join(objects, `${offset + index}`), 'Immutable object\n')
        )
      )
    }
    await assert.rejects(
      captureObjectDirectoryRoutingFence(repo.path, [objects]),
      error => error instanceof AssistedCommitFileVersionMismatchError
    )
  })
  it('allows immutable object hard links and native object creation and replacement', async t => {
    const root = await createTempDirectory(t)
    const repo = await setupEmptyRepository(t)
    const objects = join(root, 'objects')
    await mkdir(join(objects, 'ab'), { recursive: true })
    const foreign = join(await createTempDirectory(t), 'shared-object')
    await writeFile(foreign, 'Immutable object bytes\n')
    await link(foreign, join(objects, 'ab', 'shared'))
    const verify = await captureObjectDirectoryRoutingFence(repo.path, [
      objects,
    ])
    await verify()
    await mkdir(join(objects, 'pack'))
    const packed = join(objects, 'pack', 'pack-example.pack')
    await writeFile(packed, 'Native pack bytes\n')
    await verify()
    const replacement = join(objects, 'pack', 'temporary')
    await writeFile(replacement, 'Native replacement bytes\n')
    await rename(replacement, packed)
    await verify()
    assert.strictEqual(
      await readFile(foreign, 'utf8'),
      'Immutable object bytes\n'
    )
  })

  for (const directory of ['pack', 'ab', 'info'] as const) {
    it(`refuses substituted object ${directory} directory routing`, async t => {
      const root = await createTempDirectory(t)
      const repo = await setupEmptyRepository(t)
      const objects = join(root, 'objects')
      const foreign = await createTempDirectory(t)
      await mkdir(objects)
      const sentinel = join(foreign, 'foreign')
      await writeFile(sentinel, 'Foreign object bytes\n')
      const verify = await captureObjectDirectoryRoutingFence(repo.path, [
        objects,
      ])
      await symlink(foreign, join(objects, directory), 'junction')
      await assert.rejects(verify, /metadata changed/)
      assert.strictEqual(
        await readFile(sentinel, 'utf8'),
        'Foreign object bytes\n'
      )
    })
  }

  it('allows native ref and reflog creation, updates, replacement and directory recreation', async t => {
    const root = await createTempDirectory(t)
    const repo = await setupEmptyRepository(t)
    const paths = [join(root, 'refs'), join(root, 'logs')]
    const verify = await captureMutableTreeRoutingFence(repo.path, paths)
    await verify()
    for (const path of paths) {
      await mkdir(join(path, 'heads'), { recursive: true })
      const branch = join(path, 'heads', 'main')
      await writeFile(branch, 'Original native metadata\n')
      await verify()
      await writeFile(branch, 'Updated native metadata\n')
      await verify()
      const replacement = join(path, 'heads', 'main.lock')
      await writeFile(replacement, 'Atomic native replacement\n')
      await rename(replacement, branch)
      await verify()
      await rename(path, `${path}-old`)
      await verify()
      await mkdir(path)
      await verify()
    }
  })

  for (const tree of ['refs', 'logs'] as const) {
    it(`refuses nested ${tree} directory routing into another checkout`, async t => {
      const root = await createTempDirectory(t)
      const repo = await setupEmptyRepository(t)
      const path = join(root, tree)
      const foreign = await createTempDirectory(t)
      const sentinel = join(foreign, 'main')
      await mkdir(path)
      await writeFile(sentinel, 'Foreign native metadata\n')
      const verify = await captureMutableTreeRoutingFence(repo.path, [path])
      await symlink(foreign, join(path, 'heads'), 'junction')
      await assert.rejects(verify, /metadata changed/)
      assert.strictEqual(
        await readFile(sentinel, 'utf8'),
        'Foreign native metadata\n'
      )
    })

    for (const kind of ['symlink', 'hardlink'] as const) {
      it(`refuses ${tree} leaf ${kind} routing into another owned file`, async t => {
        const root = await createTempDirectory(t)
        const repo = await setupEmptyRepository(t)
        const path = join(root, tree)
        const foreign = join(await createTempDirectory(t), 'foreign')
        await mkdir(join(path, 'heads'), { recursive: true })
        await writeFile(foreign, 'Foreign native metadata\n')
        const verify = await captureMutableTreeRoutingFence(repo.path, [path])
        const branch = join(path, 'heads', 'main')
        if (kind === 'symlink') {
          await symlink(foreign, branch, 'file')
        } else {
          await link(foreign, branch)
        }
        await assert.rejects(verify, /metadata changed/)
        assert.strictEqual(
          await readFile(foreign, 'utf8'),
          'Foreign native metadata\n'
        )
      })
    }
  }

  it('allows native mutable metadata creation, content changes and owned inode replacement', async t => {
    const root = await createTempDirectory(t)
    const repo = await setupEmptyRepository(t)
    const path = join(root, 'FETCH_HEAD')
    const verify = await captureMutableFileRoutingFence(repo.path, [path])
    await writeFile(path, 'First fetch\n')
    await verify()
    await writeFile(path, 'Later fetch\n')
    await verify()
    const replacement = join(root, 'owned-replacement')
    await writeFile(replacement, 'Atomic native replacement\n')
    await rename(replacement, path)
    await verify()
  })

  for (const kind of ['symlink', 'hardlink'] as const) {
    it(`refuses mutable metadata ${kind} routing into another owned file`, async t => {
      const root = await createTempDirectory(t)
      const repo = await setupEmptyRepository(t)
      const path = join(root, 'index')
      const foreign = join(await createTempDirectory(t), 'foreign-index')
      await writeFile(path, 'Original index\n')
      await writeFile(foreign, 'Foreign index\n')
      const verify = await captureMutableFileRoutingFence(repo.path, [path])
      await rename(path, join(root, 'original-index'))
      if (kind === 'symlink') {
        await symlink(foreign, path, 'file')
      } else {
        await link(foreign, path)
      }
      await assert.rejects(verify, /metadata changed/)
    })
  }

  for (const change of ['edit-target', 'replace-target'] as const) {
    it(`rejects ${change} behind an unchanged configuration symlink`, async t => {
      const root = await createTempDirectory(t)
      const repo = await setupEmptyRepository(t)
      const target = join(root, 'actual-config')
      const link = join(root, 'config-link')
      await writeFile(target, '[remote "origin"]\nurl = before\n')
      await symlink(target, link, 'file')
      const verify = await captureFileVersionFence(repo.path, [link])
      if (change === 'replace-target') {
        await rename(target, join(root, 'old-config'))
      }
      await writeFile(target, '[url "after"]\ninsteadOf = before\n')
      await assert.rejects(verify, /metadata changed/)
    })
  }
})
