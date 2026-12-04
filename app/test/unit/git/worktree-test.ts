import assert from 'node:assert'
import * as Path from 'path'
import { realpath, rm } from 'fs/promises'
import { describe, it, type TestContext } from 'vitest'
import { exec } from '../../helpers/host-git-exec'
import { setupEmptyRepository } from '../../helpers/repositories'
import { makeCommit } from '../../helpers/repository-scaffolding'
import {
  listWorktrees,
  listWorktreesFromGitDir,
  resolveMainWorktreePath,
} from '../../../src/lib/git'
import { Repository } from '../../../src/models/repository'

describe('git/worktree', () => {
  describe('listWorktrees', () => {
    /** Helper to extract checked-out branch refs from worktree entries */
    function checkedOutBranches(
      worktrees: ReadonlyArray<{ readonly branch: string | null }>
    ): ReadonlySet<string> {
      return new Set(worktrees.map(wt => wt.branch).filter(b => b !== null))
    }

    it('returns only main worktree branch when there are no linked worktrees', async t => {
      const repo = await setupEmptyRepository(t, 'main')
      await makeCommit(repo, {
        entries: [{ path: 'README', contents: 'hello' }],
      })

      const branches = checkedOutBranches(await listWorktrees(repo))
      assert.strictEqual(branches.size, 1)
      assert(branches.has('refs/heads/main'))
    })

    it('returns branches checked out in linked worktrees', async t => {
      const repo = await setupEmptyRepository(t, 'main')
      await makeCommit(repo, {
        entries: [{ path: 'README', contents: 'hello' }],
      })
      await exec(['branch', 'feature-a'], repo.path)
      await exec(
        ['worktree', 'add', repo.path + '-wt-a', 'feature-a'],
        repo.path
      )

      const branches = checkedOutBranches(await listWorktrees(repo))
      assert(branches.has('refs/heads/feature-a'))
      assert(branches.has('refs/heads/main'))
      assert.strictEqual(branches.size, 2)
    })

    it('handles multiple linked worktrees', async t => {
      const repo = await setupEmptyRepository(t, 'main')
      await makeCommit(repo, {
        entries: [{ path: 'README', contents: 'hello' }],
      })
      await exec(['branch', 'feature-a'], repo.path)
      await exec(['branch', 'feature-b'], repo.path)
      await exec(
        ['worktree', 'add', repo.path + '-wt-a', 'feature-a'],
        repo.path
      )
      await exec(
        ['worktree', 'add', repo.path + '-wt-b', 'feature-b'],
        repo.path
      )

      const branches = checkedOutBranches(await listWorktrees(repo))
      assert(branches.has('refs/heads/feature-a'))
      assert(branches.has('refs/heads/feature-b'))
      assert(branches.has('refs/heads/main'))
      assert.strictEqual(branches.size, 3)
    })

    it('handles detached HEAD worktrees', async t => {
      const repo = await setupEmptyRepository(t, 'main')
      await makeCommit(repo, {
        entries: [{ path: 'README', contents: 'hello' }],
      })

      const { stdout } = await exec(['rev-parse', 'HEAD'], repo.path)
      const sha = stdout.trim()
      await exec(
        ['worktree', 'add', '--detach', repo.path + '-wt-detached', sha],
        repo.path
      )

      const branches = checkedOutBranches(await listWorktrees(repo))
      assert.strictEqual(branches.size, 1)
      assert(branches.has('refs/heads/main'))
    })

    it('lists worktrees from a git dir after a linked worktree directory is removed', async t => {
      const repo = await setupEmptyRepository(t, 'main')
      await makeCommit(repo, {
        entries: [{ path: 'README', contents: 'hello' }],
      })
      await exec(['branch', 'feature-a'], repo.path)

      const worktreePath = repo.path + '-wt-a'
      await exec(['worktree', 'add', worktreePath, 'feature-a'], repo.path)

      const { stdout } = await exec(['rev-parse', '--git-dir'], worktreePath)
      const gitDir = Path.resolve(worktreePath, stdout.trim())

      await rm(worktreePath, { recursive: true, force: true })

      const worktrees = await listWorktreesFromGitDir(gitDir)
      const mainWorktree = worktrees.find(wt => wt.type === 'main')
      const repoPath = await realpath(repo.path)
      const resolvedWorktreePath = repoPath + '-wt-a'

      assert.strictEqual(mainWorktree?.path, repoPath)
      assert(
        worktrees.some(wt => wt.path === resolvedWorktreePath && wt.isPrunable)
      )
    })
  })

  describe('resolveMainWorktreePath', () => {
    /**
     * Sets up a repository with a single linked worktree and returns the
     * realpath'd main worktree path, the linked worktree path and the linked
     * worktree's admin git dir.
     */
    async function setupWorktree(t: TestContext) {
      const repo = await setupEmptyRepository(t, 'main')
      await makeCommit(repo, {
        entries: [{ path: 'README', contents: 'hello' }],
      })
      await exec(['branch', 'feature-a'], repo.path)

      const worktreePath = repo.path + '-wt-a'
      await exec(['worktree', 'add', worktreePath, 'feature-a'], repo.path)

      const { stdout } = await exec(['rev-parse', '--git-dir'], worktreePath)

      return {
        repo,
        mainPath: await realpath(repo.path),
        worktreePath,
        gitDir: Path.resolve(worktreePath, stdout.trim()),
      }
    }

    it('resolves from the persisted path once the worktree metadata is gone', async t => {
      const { repo, mainPath, worktreePath, gitDir } = await setupWorktree(t)

      // Desktop switched onto the worktree, recording the main worktree it
      // came from.
      const selected = new Repository(
        worktreePath,
        1,
        null,
        false,
        null,
        {},
        false,
        gitDir,
        mainPath
      )

      // `git worktree remove` deletes the working directory *and* the admin
      // metadata under <main>/.git/worktrees/<name>.
      await exec(['worktree', 'remove', '--force', worktreePath], repo.path)

      assert.strictEqual(await resolveMainWorktreePath(selected), mainPath)
    })

    it('falls back to the git dir when no path was persisted', async t => {
      const { mainPath, worktreePath, gitDir } = await setupWorktree(t)

      // A repository record written before the main worktree path was
      // persisted has a git dir but no main worktree path.
      const selected = new Repository(
        worktreePath,
        1,
        null,
        false,
        null,
        {},
        false,
        gitDir
      )

      // A plain delete leaves the admin metadata intact, so the worktree set
      // is still discoverable through it.
      await rm(worktreePath, { recursive: true, force: true })

      assert.strictEqual(await resolveMainWorktreePath(selected), mainPath)
    })

    it('returns null when the repository is already the main worktree', async t => {
      const { repo, mainPath } = await setupWorktree(t)

      const selected = new Repository(
        mainPath,
        1,
        null,
        false,
        null,
        {},
        false,
        Path.join(repo.path, '.git'),
        mainPath
      )

      assert.strictEqual(await resolveMainWorktreePath(selected), null)
    })

    it('falls back to the git dir when the persisted path is stale', async t => {
      const { mainPath, worktreePath, gitDir } = await setupWorktree(t)

      // A persisted path can outlive the location it names — a repository moved
      // outside Desktop, say. It shouldn't stop us resolving the main worktree
      // by the means that still work.
      const selected = new Repository(
        worktreePath,
        1,
        null,
        false,
        null,
        {},
        false,
        gitDir,
        Path.join(mainPath, 'no', 'longer', 'here')
      )

      assert.strictEqual(await resolveMainWorktreePath(selected), mainPath)
    })

    it('returns null when neither a persisted path nor a git dir is available', async t => {
      const { worktreePath } = await setupWorktree(t)

      const selected = new Repository(worktreePath, 1, null, false)

      assert.strictEqual(await resolveMainWorktreePath(selected), null)
    })
  })
})
