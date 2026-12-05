import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import { installWryBridge } from '../helpers/backend-client-session'

describe('backend client session repository-refs', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__desktop')
  })

  it('routes repository Git identity reads and rejects malformed responses', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => 'Local Author')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryGitIdentityValue('/repo-a', 'user.name', true)
    ).resolves.toBe('Local Author')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo-a',
        method: 'git_identity_value',
        key: 'user.name',
        only_local: true,
      })
    )
    invoke.mockResolvedValueOnce({ value: 'unexpected' })
    await expect(
      client.repositoryGitIdentityValue('/repo-a', 'user.email', false)
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })
  it('reads the repository description through the scoped native service', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => 'Description\n')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryGitDescription('/repo')).resolves.toBe(
      'Description\n'
    )
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'git_description',
      })
    )
    invoke.mockResolvedValueOnce({ description: 'unexpected' })
    await expect(
      client.repositoryGitDescription('/repo')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })
  it('accepts only credential-free submodule display URLs', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => 'https://github.com/owner/repo'
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositorySubmoduleDisplayUrl('/repo', 'libs/nested')
    ).resolves.toBe('https://github.com/owner/repo')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'submodule_display_url',
        submodule_path: 'libs/nested',
      })
    )
    invoke.mockResolvedValueOnce(null)
    await expect(
      client.repositorySubmoduleDisplayUrl('/repo', 'missing')
    ).resolves.toBeNull()
    for (const value of [
      'https://user:secret@github.com/a/b',
      'https://github.com/a/b?token=secret',
      'file:///tmp/a',
    ]) {
      invoke.mockResolvedValueOnce(value)
      await expect(
        client.repositorySubmoduleDisplayUrl('/repo', 'libs/nested')
      ).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })
  it('validates description writes and reports interrupted native writes as uncertain', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null)
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.setRepositoryGitDescription('/repo', 'text')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'set_description',
          repository_path: '/repo',
          description: 'text',
        },
      })
    )
    invoke.mockResolvedValueOnce({ ok: true })
    await expect(
      client.setRepositoryGitDescription('/repo', 'text')
    ).rejects.toMatchObject({ code: 'invalid_response', retryable: false })
    invoke.mockImplementationOnce(() => new Promise<unknown>(() => {}))
    const controller = new AbortController()
    const pending = client.request(
      'git_info',
      {
        operation: {
          type: 'set_description',
          repository_path: '/repo',
          description: 'text',
        },
      },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect the repository description'),
    })
  })
  it('initializes a specific repository and treats interruption as uncertain', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null)
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.initializeDesktopRepository('/new/repo', 'trunk')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'initialize_repository',
          repository_path: '/new/repo',
          default_branch: 'trunk',
        },
      })
    )
    invoke.mockImplementationOnce(() => new Promise<unknown>(() => {}))
    const controller = new AbortController()
    const pending = client.request(
      'git_info',
      {
        operation: {
          type: 'initialize_repository',
          repository_path: '/new/repo',
          default_branch: 'trunk',
        },
      },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect the destination'),
    })
  })
  it('validates initial commit results and treats interruption as uncertain', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ code: 0, stdout: '', stderr: '' })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.createInitialCommit('/new/repo', ['README.md'])
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'initial_commit',
          repository_path: '/new/repo',
          paths: ['README.md'],
        },
      })
    )
    invoke.mockResolvedValueOnce({ code: 1, stderr: 'hook failed' })
    await expect(
      client.createInitialCommit('/new/repo', ['README.md'])
    ).rejects.toMatchObject({
      code: 'initial_commit_failed',
      retryable: false,
      message: expect.stringContaining('inspect staged files'),
    })
    invoke.mockImplementationOnce(() => new Promise<unknown>(() => {}))
    const controller = new AbortController()
    const pending = client.request(
      'git_info',
      {
        operation: {
          type: 'initial_commit',
          repository_path: '/new/repo',
          paths: ['README.md'],
        },
      },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect the repository and index'),
    })
  })
  it('does not mark a native cancellation response as retryable for a write', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => {
      throw { code: 'cancelled', message: 'inspect the destination' }
    })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.initializeDesktopRepository('/repo', 'main')
    ).rejects.toMatchObject({ code: 'cancelled', retryable: false })
    await expect(
      client.repositoryGitDescription('/repo')
    ).rejects.toMatchObject({ code: 'cancelled', retryable: true })
  })
  it('validates scoped repository Git setting reads', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => 'true')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryGitReadSetting('/repo', 'commit.gpgsign', true, true)
    ).resolves.toBe('true')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'git_read_setting',
        key: 'commit.gpgsign',
        only_local: true,
        canonical_bool: true,
      })
    )
    invoke.mockResolvedValueOnce('yes')
    await expect(
      client.repositoryGitReadSetting('/repo', 'commit.gpgsign', false, true)
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates the native remote discovery response', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => [
        { name: 'origin', url: 'https://example.test/repo' },
      ]
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositorySafeFetchRemotes('/repo')).resolves.toEqual([
      { name: 'origin', url: 'https://example.test/repo' },
    ])
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'safe_fetch_remotes',
      })
    )
    invoke.mockResolvedValueOnce(null)
    await expect(client.repositorySafeFetchRemotes('/repo')).resolves.toBeNull()
    invoke.mockResolvedValueOnce([{ name: 'origin', url: 42 }])
    await expect(
      client.repositorySafeFetchRemotes('/repo')
    ).rejects.toMatchObject({ code: 'invalid_response', retryable: false })
  })

  it('validates named native remote URL responses', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({
        kind: 'resolved',
        url: 'https://example.test/repo',
      })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositorySafeRemoteUrl('/repo', 'origin')
    ).resolves.toEqual({ kind: 'resolved', url: 'https://example.test/repo' })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'safe_remote_url',
        remote_name: 'origin',
      })
    )
    invoke
      .mockResolvedValueOnce({ kind: 'missing' })
      .mockResolvedValueOnce({ kind: 'unsupported' })
      .mockResolvedValueOnce({ kind: 'resolved', url: 42 })
    await expect(
      client.repositorySafeRemoteUrl('/repo', 'none')
    ).resolves.toEqual({ kind: 'missing' })
    await expect(
      client.repositorySafeRemoteUrl('/repo', 'private')
    ).resolves.toEqual({ kind: 'unsupported' })
    await expect(
      client.repositorySafeRemoteUrl('/repo', 'broken')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates native symbolic ref responses', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => 'refs/heads/main')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositorySymbolicRef('/repo', 'HEAD')).resolves.toBe(
      'refs/heads/main'
    )
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'symbolic_ref',
        reference: 'HEAD',
      })
    )
    invoke
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ref: 'unexpected' })
    await expect(
      client.repositorySymbolicRef('/repo', 'HEAD')
    ).resolves.toBeNull()
    await expect(
      client.repositorySymbolicRef('/repo', 'HEAD')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates and does not replay native remote changes', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => ({ kind: 'updated' }))
    installWryBridge({ invoke })
    const client = new BackendClient()
    const action = {
      type: 'add' as const,
      name: 'origin',
      url: 'https://example.test/repo',
    }
    await expect(client.manageRepositoryRemote('/repo', action)).resolves.toBe(
      'updated'
    )
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: { type: 'manage_remote', repository_path: '/repo', action },
      })
    )
    invoke
      .mockResolvedValueOnce({ kind: 'unsupported' })
      .mockResolvedValueOnce({ kind: 'other' })
    await expect(client.manageRepositoryRemote('/repo', action)).resolves.toBe(
      'unsupported'
    )
    await expect(
      client.manageRepositoryRemote('/repo', action)
    ).rejects.toMatchObject({ code: 'invalid_response', retryable: false })
    invoke.mockImplementationOnce(() => new Promise<unknown>(() => {}))
    const controller = new AbortController()
    const pending = client.request(
      'git_info',
      {
        operation: { type: 'manage_remote', repository_path: '/repo', action },
      },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect Git configuration'),
    })
  })

  it('routes repository identity writes and removals through the scoped Wry operation', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ scope: 'local', values: {} })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.setRepositoryGitIdentityValue('/repo-a', 'user.name', 'Alice')
    await client.setRepositoryGitIdentityValue('/repo-a', 'user.email', null)
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'set_repository',
          repository_path: '/repo-a',
          key: 'user.name',
          value: 'Alice',
        },
      })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'unset_repository',
          repository_path: '/repo-a',
          key: 'user.email',
        },
      })
    )
  })

  it('validates revision and merge history responses', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => 'commit output')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryRevisionList('/repo-a', 'base..topic')
    ).resolves.toBe('commit output')
    invoke.mockResolvedValueOnce(false)
    await expect(
      client.repositoryRevisionList('/repo-a', 'base..topic')
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce(true)
    await expect(
      client.repositoryHasMergeCommits('/repo-a', 'HEAD')
    ).resolves.toBe(true)
    invoke.mockResolvedValueOnce('true')
    await expect(
      client.repositoryHasMergeCommits('/repo-a', 'HEAD')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('rejects unrepresentable or malformed staged paths before discard', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => [
        { status: 'A', path: { bytes: [97, 10, 98] } },
      ]
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryIndexChanges('/repo-a')).resolves.toEqual([
      { status: 'A', path: 'a\nb' },
    ])
    invoke.mockResolvedValueOnce([
      { status: 'M', path: { bytes: [0xef, 0xbb, 0xbf, 97] } },
    ])
    await expect(client.repositoryIndexChanges('/repo-a')).resolves.toEqual([
      { status: 'M', path: '\ufeffa' },
    ])
    invoke.mockResolvedValueOnce([{ status: 'A', path: { bytes: [255] } }])
    await expect(
      client.repositoryIndexChanges('/repo-a')
    ).rejects.toMatchObject({ code: 'unsupported_path' })
    invoke.mockResolvedValueOnce([{ status: 'R', path: 'old' }])
    await expect(
      client.repositoryIndexChanges('/repo-a')
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce([
      { status: 'A', path: 'same' },
      { status: 'D', path: 'same' },
    ])
    await expect(
      client.repositoryIndexChanges('/repo-a')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates blob preview lengths and responses', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => 'AA==')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryBlobPrefix('/repo', 'HEAD', 'file', 1)
    ).resolves.toBe('AA==')
    invoke.mockResolvedValueOnce('AAAA')
    await expect(
      client.repositoryBlobPrefix('/repo', 'HEAD', 'file', 1)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce('bad!')
    await expect(
      client.repositoryBlobPrefix('/repo', 'HEAD', 'file', 3)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(
      client.repositoryBlobPrefix('/repo', 'HEAD', 'file', -1)
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('validates blob chunks and pins object identity', async () => {
    const oid = 'a'.repeat(40)
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ oid, size: 2, data: 'AAE=' })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryBlobChunk('/repo', 'HEAD', 'file', 0, 2, null)
    ).resolves.toEqual({ oid, size: 2, data: 'AAE=' })
    invoke.mockResolvedValueOnce({ oid, size: 2, data: 'AA==' })
    await expect(
      client.repositoryBlobChunk('/repo', 'HEAD', 'file', 0, 2, oid)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce({ oid: 'b'.repeat(40), size: 2, data: 'AAE=' })
    await expect(
      client.repositoryBlobChunk('/repo', 'HEAD', 'file', 0, 2, oid)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce(null)
    await expect(
      client.repositoryBlobChunk('/repo', 'HEAD', 'file', 1, 1, oid)
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('reviews a ref-only branch creation and does not retry an uncertain write', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ basis: 'a'.repeat(64) })
    )
    invoke
      .mockResolvedValueOnce({ basis: 'a'.repeat(64) })
      .mockResolvedValueOnce({
        code: 0,
        created: true,
        checked_out: false,
        receipt_id: '12345678-1234-4234-8234-123456789abc',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.createRepositoryBranch('/repo', 'feature', 'origin/main', true)
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'branch_creation',
          repository_path: '/repo',
          operation: {
            method: 'create_branch_preview',
            name: 'feature',
            start_point: 'origin/main',
            no_track: true,
            checkout: false,
          },
        },
      })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'branch_creation',
          repository_path: '/repo',
          operation: {
            method: 'create_branch',
            name: 'feature',
            start_point: 'origin/main',
            no_track: true,
            checkout: false,
            basis: 'a'.repeat(64),
          },
        },
      })
    )
    invoke
      .mockResolvedValueOnce({ basis: 'a'.repeat(64) })
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.createRepositoryBranch('/repo', 'other', null, false)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect the branch'),
    })
    expect(invoke).toHaveBeenCalledTimes(4)
  })

  it('binds branch deletion to the observed tip and refuses stale or current branches', async () => {
    const oid = 'b'.repeat(40)
    const preview = {
      basis: 'a'.repeat(64),
      branch: { ref: 'refs/heads/feature', oid },
      current: false,
      checkout: null,
      in_use_worktree: null,
    }
    const id = '12345678-1234-4234-8234-123456789abc'
    const invoke = vi.fn(async (): Promise<unknown> => preview)
    invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({
      code: 0,
      receipt_id: id,
      backup_ref: `refs/desktop/deleted-branches/${id}`,
    })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.deleteRepositoryBranch('/repo', 'feature', oid)
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'branch_deletion',
          repository_path: '/repo',
          operation: {
            method: 'delete_branch',
            name: 'refs/heads/feature',
            to_checkout: null,
            upstream: null,
            basis: 'a'.repeat(64),
            ref_only: true,
            force: true,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce(preview)
    await expect(
      client.deleteRepositoryBranch('/repo', 'feature', 'c'.repeat(40))
    ).rejects.toMatchObject({ code: 'branch_changed' })
    invoke.mockResolvedValueOnce({ ...preview, current: true })
    await expect(
      client.deleteRepositoryBranch('/repo', 'feature', oid)
    ).rejects.toMatchObject({ code: 'branch_changed' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.deleteRepositoryBranch('/repo', 'feature', oid)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('deletion recovery history'),
    })
    expect(invoke).toHaveBeenCalledTimes(6)
  })

  it('pins a branch rename to its observed tip and reports uncertain outcomes', async () => {
    const oid = 'b'.repeat(40)
    const preview = {
      basis: 'a'.repeat(64),
      name: 'feature',
      new_name: 'renamed',
      oid,
    }
    const receipt = {
      id: '12345678-1234-4234-8234-123456789abc',
      name: 'feature',
      new_name: 'renamed',
      oid,
      phase: 'complete',
    }
    const invoke = vi.fn(async (): Promise<unknown> => preview)
    invoke
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ code: 0, receipt })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.renameRepositoryBranch('/repo', 'feature', 'renamed', oid)
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'branch_rename',
          repository_path: '/repo',
          operation: {
            method: 'rename_branch',
            name: 'refs/heads/feature',
            new_name: 'renamed',
            basis: 'a'.repeat(64),
          },
        },
      })
    )
    invoke.mockResolvedValueOnce(preview)
    await expect(
      client.renameRepositoryBranch(
        '/repo',
        'feature',
        'renamed',
        'c'.repeat(40)
      )
    ).rejects.toMatchObject({ code: 'branch_changed' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.renameRepositoryBranch('/repo', 'feature', 'renamed', oid)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('saved changes'),
    })
    invoke
      .mockResolvedValueOnce({ ...preview, new_name: 'feature' })
      .mockResolvedValueOnce({ code: 0, unchanged: true })
    await expect(
      client.renameRepositoryBranch('/repo', 'feature', 'feature', oid)
    ).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledTimes(7)
  })

  it('saves, restores and drops only reviewed Desktop stashes', async () => {
    const oid = 'b'.repeat(40)
    const listing = {
      basis: 'a'.repeat(64),
      has_more: false,
      entries: [{ index: 0, oid, branch: 'feature' }],
    }
    const invoke = vi.fn(async (): Promise<unknown> => listing)
    installWryBridge({ invoke })
    const client = new BackendClient()
    invoke.mockResolvedValueOnce({ code: 0, created: true, stderr: '' })
    await expect(client.saveDesktopStash('/repo', 'feature')).resolves.toBe(
      true
    )
    invoke.mockResolvedValueOnce(listing).mockResolvedValueOnce({
      code: 1,
      conflicted: true,
      retained: true,
      stderr: '',
    })
    await expect(
      client.mutateDesktopStash('/repo', oid, 'pop')
    ).resolves.toBeUndefined()
    invoke
      .mockResolvedValueOnce(listing)
      .mockResolvedValueOnce({ code: 0, retained: true, stderr: '' })
    await expect(
      client.mutateDesktopStash('/repo', oid, 'pop')
    ).rejects.toMatchObject({ code: 'stash_retained', retryable: false })
    invoke.mockResolvedValueOnce({
      ...listing,
      entries: [{ index: 0, oid, branch: null }],
    })
    await client.mutateDesktopStash('/repo', oid, 'drop')
    expect(invoke).toHaveBeenCalledTimes(6)
    invoke
      .mockResolvedValueOnce(listing)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.mutateDesktopStash('/repo', oid, 'drop')
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('saved changes'),
    })
  })

  it('validates renderer stash file listings', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => ':100644 100644\0file\0')
    installWryBridge({ invoke })
    const client = new BackendClient()
    const oid = 'a'.repeat(40)
    await expect(client.repositoryStashChanges('/repo', oid)).resolves.toBe(
      ':100644 100644\0file\0'
    )
    await expect(
      client.repositoryStashChanges('/repo', 'HEAD')
    ).rejects.toMatchObject({ code: 'invalid_request' })
    invoke.mockResolvedValueOnce({})
    await expect(
      client.repositoryStashChanges('/repo', oid)
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('routes stash file listings through the Rust renderer operation', async () => {
    vi.resetModules()
    const oid = 'a'.repeat(40)
    const invoke = vi.fn(async (): Promise<unknown> => 'raw stash output')
    installWryBridge({ invoke })
    const legacyGit = vi.fn()
    const parse = vi.fn(() => ({ files: ['parsed'] }))
    vi.doMock('../../src/lib/git/core', () => ({ git: legacyGit }))
    vi.doMock('../../src/lib/git/log', () => ({
      parseRawLogWithNumstat: parse,
    }))
    vi.doMock('../../src/lib/git/update-index', () => ({ stageFiles: vi.fn() }))
    vi.doMock('../../src/lib/git/repository-operation', () => ({
      withRepositoryGitOperation: (
        _path: string,
        _kind: string,
        run: () => unknown
      ) => run(),
    }))
    const { getStashedFiles } = await import('../../src/lib/git/stash')
    await expect(
      getStashedFiles({ path: '/repo' } as any, oid)
    ).resolves.toEqual(['parsed'])
    expect(parse).toHaveBeenCalledWith('raw stash output', oid, `${oid}^`)
    expect(legacyGit).not.toHaveBeenCalled()
  })
})
