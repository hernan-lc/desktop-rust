import { describe, it, type TestContext } from 'vitest'
import assert from 'node:assert'
import * as Path from 'path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { setupEmptyRepository } from '../../../helpers/repositories'
import { pull } from '../../../helpers/pull'
import { IRemote } from '../../../../src/models/remote'
import { GitError } from '../../../../src/lib/git/core'
import { GitErrorKind } from '../../../../src/lib/git/error-kind'
import { exec } from '../../../helpers/host-git-exec'
import { Repository } from '../../../../src/models/repository'
import {
  cloneRepository,
  makeCommit,
} from '../../../helpers/repository-scaffolding'

async function setupRepositoryWithSubmodule(
  t: TestContext
): Promise<{ parent: Repository; submodule: Repository }> {
  const parent = await setupEmptyRepository(t)
  const submodule = await setupEmptyRepository(t)

  // Add commits to submodule
  await makeCommit(submodule, {
    commitMessage: 'Initial commit in submodule',
    entries: [{ path: 'submodule-file.txt', contents: 'hello from submodule' }],
  })

  await makeCommit(submodule, {
    commitMessage: 'Second commit in submodule',
    entries: [{ path: 'submodule-file.txt', contents: 'updated content' }],
  })

  // Add commits to parent
  await makeCommit(parent, {
    commitMessage: 'Initial commit in parent',
    entries: [{ path: 'README.md', contents: '# Parent repo' }],
  })

  // Add submodule to parent
  await exec(
    [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      submodule.path,
      'test-submodule',
    ],
    parent.path
  )

  await exec(['commit', '-m', 'Add submodule'], parent.path)

  return { parent, submodule }
}

describe('git/pull', () => {
  describe('with submodules', () => {
    it('updates submodule references after pulling changes', async t => {
      // Setup: Create parent with submodule, clone it
      const { parent, submodule } = await setupRepositoryWithSubmodule(t)

      const cloned = await cloneRepository(t, parent)

      // Initialize submodules in the cloned repo
      await exec(
        ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'],
        cloned.path
      )

      const submodulePath = Path.join(cloned.path, 'test-submodule')

      // Verify initial state
      const initialLog = await exec(['log', '--oneline'], submodulePath)
      const initialCommitCount = initialLog.stdout.trim().split('\n').length
      assert.equal(initialCommitCount, 2, 'Should start with 2 commits')

      // Add a new commit to the submodule
      await makeCommit(submodule, {
        commitMessage: 'Third commit in submodule',
        entries: [{ path: 'another-file.txt', contents: 'more content' }],
      })

      // Update the submodule reference in parent and commit
      await exec(
        ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--remote'],
        parent.path
      )
      await exec(['add', 'test-submodule'], parent.path)
      await exec(['commit', '-m', 'Update submodule reference'], parent.path)

      const remote: IRemote = {
        name: 'origin',
        url: parent.path,
      }

      // Pull the changes
      await pull(cloned, remote, undefined)

      // Verify submodule was updated to the new reference
      const finalLog = await exec(['log', '--oneline'], submodulePath)
      const finalCommitCount = finalLog.stdout.trim().split('\n').length

      assert.equal(
        finalCommitCount,
        3,
        'Submodule should now have 3 commits after update'
      )
    })

    it('moves an initialized submodule aside when upstream replaces it with files', async t => {
      const { parent } = await setupRepositoryWithSubmodule(t)
      const cloned = await cloneRepository(t, parent)

      await exec(
        ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'],
        cloned.path
      )
      await writeFile(
        Path.join(cloned.path, 'test-submodule', 'untracked.txt'),
        'preserve me\n'
      )

      await exec(['rm', '-q', 'test-submodule'], parent.path)
      await exec(['rm', '-q', '-f', '.gitmodules'], parent.path)
      await mkdir(Path.join(parent.path, 'test-submodule'))
      await writeFile(
        Path.join(parent.path, 'test-submodule', 'submodule-file.txt'),
        'vendored replacement\n'
      )
      await exec(['add', 'test-submodule/submodule-file.txt'], parent.path)
      await exec(
        ['commit', '-m', 'Replace submodule with vendored files'],
        parent.path
      )

      const remote: IRemote = {
        name: 'origin',
        url: parent.path,
      }

      let failure: GitError | undefined
      try {
        await pull(cloned, remote, undefined)
      } catch (error) {
        failure = error as GitError
      }
      if (!(failure instanceof GitError)) {
        assert.fail(
          `expected GitError, got ${Object.prototype.toString.call(failure)}: ${String(failure)}`
        )
      }
      assert.equal(
        failure.result.gitError,
        GitErrorKind.LocalChangesOverwritten
      )
      assert.deepEqual(failure.result.submoduleTransitions, ['test-submodule'])

      await pull(cloned, remote, { moveSubmodulesAside: true })

      assert.equal(
        await readFile(
          Path.join(cloned.path, 'test-submodule', 'submodule-file.txt'),
          'utf8'
        ),
        'vendored replacement\n'
      )
      assert.equal(
        await readFile(
          Path.join(
            cloned.path,
            'test-submodule.pre-pull-backup',
            'untracked.txt'
          ),
          'utf8'
        ),
        'preserve me\n'
      )
    })

    it('handles pull when there are no submodule changes', async t => {
      const { parent } = await setupRepositoryWithSubmodule(t)
      const cloned = await cloneRepository(t, parent)

      // Initialize submodules
      await exec(
        ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'],
        cloned.path
      )

      // Make a change that doesn't affect submodules
      await makeCommit(parent, {
        commitMessage: 'Update README again',
        entries: [{ path: 'README.md', contents: '# Another update' }],
      })

      const remote: IRemote = {
        name: 'origin',
        url: parent.path,
      }

      const submodulePath = Path.join(cloned.path, 'test-submodule')
      const beforeLog = await exec(['log', '--oneline'], submodulePath)
      const beforeCount = beforeLog.stdout.trim().split('\n').length

      // Pull should succeed without errors
      await pull(cloned, remote, undefined)

      // Submodule should remain unchanged
      const afterLog = await exec(['log', '--oneline'], submodulePath)
      const afterCount = afterLog.stdout.trim().split('\n').length

      assert.equal(
        afterCount,
        beforeCount,
        'Submodule commits should remain unchanged'
      )
    })
  })
})
