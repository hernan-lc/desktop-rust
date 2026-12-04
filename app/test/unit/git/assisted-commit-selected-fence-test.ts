import assert from 'node:assert'
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import * as FileSystem from 'fs/promises'
import { join } from 'path'
import { backend } from '../../../src/backend/client'
import {
  installNodeHostBridge,
  uninstallNodeHostBridge,
} from '../../helpers/node-host-bridge'

let transactions: typeof import('../../../src/lib/git/assisted-commit')
let fixtures: typeof import('../../helpers/assisted-commit')

beforeAll(async () => {
  ;[transactions, fixtures] = await Promise.all([
    import('../../../src/lib/git/assisted-commit'),
    import('../../helpers/assisted-commit'),
  ])
})

describe('assisted selected-file completion fence', () => {
  beforeEach(() => installNodeHostBridge())
  afterEach(() => uninstallNodeHostBridge())

  it('retains a host fence across repeated verification and detects real drift', async t => {
    const repository = await fixtures.seed(t, { file: 'before\n' })
    const path = join(repository.path, 'file')
    const client = backend()
    const id = await client.repositoryAssistedCommitFenceCapture(
      repository.path,
      [path],
      'versions'
    )
    try {
      assert.strictEqual(
        await client.repositoryAssistedCommitFenceVerify(repository.path, id),
        null
      )
      assert.strictEqual(
        await client.repositoryAssistedCommitFenceVerify(repository.path, id),
        null
      )
      await FileSystem.writeFile(path, 'changed on disk\n')
      assert.strictEqual(
        await client.repositoryAssistedCommitFenceVerify(repository.path, id),
        path
      )
      assert.strictEqual(
        await client.repositoryAssistedCommitFenceVerify(repository.path, id),
        path
      )
    } finally {
      await client.repositoryAssistedCommitFenceRelease(repository.path, id)
    }
    await assert.rejects(
      client.repositoryAssistedCommitFenceVerify(repository.path, id),
      /released fence/
    )
  })

  it('host mutable routes allow file replacement but reject shared hardlinks', async t => {
    const repository = await fixtures.seed(t, { file: 'before\n' })
    const path = join(repository.path, 'file')
    const client = backend()
    const id = await client.repositoryAssistedCommitFenceCapture(
      repository.path,
      [path],
      'mutable_file'
    )
    try {
      await FileSystem.unlink(path)
      assert.strictEqual(
        await client.repositoryAssistedCommitFenceVerify(repository.path, id),
        null
      )
      await FileSystem.writeFile(path, 'owned replacement\n')
      assert.strictEqual(
        await client.repositoryAssistedCommitFenceVerify(repository.path, id),
        null
      )
      await FileSystem.link(path, join(repository.path, 'shared'))
      assert.strictEqual(
        await client.repositoryAssistedCommitFenceVerify(repository.path, id),
        path
      )
      await assert.rejects(
        client.repositoryAssistedCommitFenceCapture(
          repository.path,
          [path],
          'mutable_file'
        ),
        error =>
          error instanceof Error &&
          'code' in error &&
          error.code === 'assisted_commit_file_version_mismatch'
      )
    } finally {
      await client.repositoryAssistedCommitFenceRelease(repository.path, id)
    }
  })

  it('rejects an earlier selected file changed while a later file is being verified', async t => {
    const repository = await fixtures.seed(t, {
      a: 'before a\n',
      b: 'before b\n',
    })
    await FileSystem.writeFile(join(repository.path, 'a'), 'selected a\n')
    await FileSystem.writeFile(join(repository.path, 'b'), 'selected b\n')
    const index = await fixtures.optionalBytes(
      await fixtures.indexPath(repository)
    )
    const result = await fixtures.single(
      repository,
      await fixtures.request(repository, ['a', 'b'])
    )
    let recovered = false
    t.onTestFinished(async () => {
      if (!recovered) {
        await transactions.rollbackAssistedCommitTransaction(result)
      }
    })
    let changed = false
    const selectedFileState =
      backend().repositoryAssistedCommitSelectedFileState
    const selectedFileStateSpy = vi
      .spyOn(backend(), 'repositoryAssistedCommitSelectedFileState')
      .mockImplementation(async (repositoryPath, path) => {
        if (path === 'b' && !changed) {
          changed = true
          await FileSystem.writeFile(
            join(repository.path, 'a'),
            'new current a\n'
          )
        }
        return selectedFileState.call(backend(), repositoryPath, path)
      })
    t.onTestFinished(() => selectedFileStateSpy.mockRestore())
    let accepted = false
    await assert.rejects(
      transactions.acceptVerifiedAssistedCommitTransaction(result, () => {
        accepted = true
      }),
      error =>
        error instanceof transactions.AssistedCommitError &&
        error.code === 'selection-changed'
    )
    assert.strictEqual(changed, true)
    assert.strictEqual(accepted, false)
    await transactions.rollbackAssistedCommitTransaction(result)
    recovered = true
    assert.strictEqual(await fixtures.count(repository), 1)
    assert.deepStrictEqual(
      await fixtures.optionalBytes(await fixtures.indexPath(repository)),
      index
    )
    assert.strictEqual(
      await FileSystem.readFile(join(repository.path, 'a'), 'utf8'),
      'new current a\n'
    )
    assert.strictEqual(
      await FileSystem.readFile(join(repository.path, 'b'), 'utf8'),
      'selected b\n'
    )
  })

  it('keeps earlier metadata samples current through the non-yielding acceptance boundary', async t => {
    const repository = await fixtures.seed(t, {
      a: 'before a\n',
      b: 'before b\n',
    })
    await FileSystem.writeFile(join(repository.path, 'a'), 'selected a\n')
    await FileSystem.writeFile(join(repository.path, 'b'), 'selected b\n')
    const result = await fixtures.single(
      repository,
      await fixtures.request(repository, ['a', 'b'])
    )
    let recovered = false
    t.onTestFinished(async () => {
      if (!recovered) {
        await transactions.rollbackAssistedCommitTransaction(result)
      }
    })
    const a = join(result.snapshot.repositoryPath, 'a')
    let changed = false
    // Drift lands after every earlier metadata sample, inside the final
    // acceptance fence itself: only the fence can still observe it.
    const selectedFilesVerify =
      backend().repositoryAssistedCommitSelectedFilesVerify
    const selectedFilesVerifySpy = vi
      .spyOn(backend(), 'repositoryAssistedCommitSelectedFilesVerify')
      .mockImplementation(async (repositoryPath, files) => {
        if (!changed) {
          changed = true
          await FileSystem.writeFile(a, 'late current a\n')
        }
        return selectedFilesVerify.call(backend(), repositoryPath, files)
      })
    t.onTestFinished(() => selectedFilesVerifySpy.mockRestore())
    let accepted = false
    await assert.rejects(
      transactions.acceptVerifiedAssistedCommitTransaction(result, () => {
        accepted = true
      }),
      error =>
        error instanceof transactions.AssistedCommitError &&
        error.code === 'selection-changed'
    )
    assert.strictEqual(changed, true)
    assert.strictEqual(accepted, false)
    await transactions.rollbackAssistedCommitTransaction(result)
    recovered = true
    assert.strictEqual(await fixtures.count(repository), 1)
    assert.strictEqual(await FileSystem.readFile(a, 'utf8'), 'late current a\n')
  })
})
