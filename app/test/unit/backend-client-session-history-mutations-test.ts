import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import { installWryBridge } from '../helpers/backend-client-session'

describe('backend client session history-mutations', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__desktop')
  })

  it('reviews merge start and never replays an interrupted mutation', async () => {
    const request = {
      source_ref: 'refs/remotes/origin/main',
      source_head: 'a'.repeat(40),
      current_ref: 'refs/heads/main',
      current_head: 'b'.repeat(40),
      squash: true,
      no_verify: false,
    }
    const preview = { request, basis: 'c'.repeat(64) }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        outcome: 'complete',
        code: 0,
        stdout: '',
        stderr: '',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.startRepositoryMerge('/repo', request)).resolves.toBe(
      'complete'
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'start_merge',
          repository_path: '/repo',
          operation: {
            method: 'renderer_merge_start',
            request,
            basis: preview.basis,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      ...preview,
      request: { ...request, squash: false },
    })
    await expect(
      client.startRepositoryMerge('/repo', request)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.startRepositoryMerge('/repo', request)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect merge state'),
    })
    expect(invoke).toHaveBeenCalledTimes(5)
  })

  it('reviews rebase start and never replays an interrupted mutation', async () => {
    const head = 'a'.repeat(40)
    const request = {
      base_ref: 'refs/remotes/origin/main',
      base_head: 'b'.repeat(40),
      target_ref: 'refs/heads/-topic',
      target_head: 'c'.repeat(40),
      current_head: head,
      current_branch: null,
    }
    const preview = { request, basis: 'd'.repeat(64) }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        outcome: 'complete',
        code: 0,
        stdout: '',
        stderr: '',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.startRepositoryRebase('/repo', request)).resolves.toBe(
      'complete'
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'start_rebase',
          repository_path: '/repo',
          operation: {
            method: 'renderer_rebase_start',
            request,
            basis: preview.basis,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      ...preview,
      request: { ...request, target_head: head },
    })
    await expect(
      client.startRepositoryRebase('/repo', request)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.startRepositoryRebase('/repo', request)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect rebase state'),
    })
    expect(invoke).toHaveBeenCalledTimes(5)
  })

  it('uses the progress transport only for a reviewed rebase mutation', async () => {
    const head = 'a'.repeat(40)
    const request = {
      base_ref: 'refs/remotes/origin/main',
      base_head: 'b'.repeat(40),
      target_ref: 'refs/heads/topic',
      target_head: 'c'.repeat(40),
      current_head: head,
      current_branch: null,
    }
    const preview = { request, basis: 'd'.repeat(64) }
    const invoke = vi.fn().mockResolvedValueOnce(preview)
    const invokeWithProgress = vi.fn((_channel, listener, _payload) => {
      listener({ stream: 'stderr', data: btoa('Rebasing (1/2)\r') })
      return Promise.resolve({
        outcome: 'complete',
        code: 0,
        stdout: '',
        stderr: '',
      })
    })
    installWryBridge({ invoke, invokeWithProgress })
    const client = new BackendClient()
    const progress = vi.fn()
    await expect(
      client.startRepositoryRebase('/repo', request, progress)
    ).resolves.toBe('complete')
    expect(invoke).toHaveBeenCalledOnce()
    expect(invokeWithProgress).toHaveBeenCalledOnce()
    const [channel, , payload] = invokeWithProgress.mock.calls[0]
    expect(channel).toBe('desktop.backend.git_info')
    expect(payload).toEqual(
      expect.objectContaining({
        operation: expect.objectContaining({
          type: 'start_rebase',
          operation: expect.objectContaining({
            method: 'renderer_rebase_start',
          }),
        }),
      })
    )
    expect(progress).toHaveBeenCalledWith({
      stream: 'stderr',
      data: btoa('Rebasing (1/2)\r'),
    })
  })

  it('reviews rebase continuation and never replays an interrupted mutation', async () => {
    const head = 'a'.repeat(40)
    const preview = { head, basis: 'b'.repeat(64) }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        outcome: 'complete',
        code: 0,
        stdout: '',
        stderr: '',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.continueRepositoryRebase('/repo', head, true, false)
    ).resolves.toBe('complete')
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'continue_rebase',
          repository_path: '/repo',
          operation: {
            method: 'renderer_rebase_continue',
            expected: head,
            basis: preview.basis,
            empty: true,
            no_verify: false,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({
      outcome: 'conflict',
      code: 1,
      stdout: '',
      stderr: '',
    })
    await expect(
      client.continueRepositoryRebase('/repo', head, false, false)
    ).resolves.toBe('conflict')
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.continueRepositoryRebase('/repo', head, false, false)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect rebase state'),
    })
    expect(invoke).toHaveBeenCalledTimes(6)
  })

  it('reviews cherry-pick start and never replays an interrupted mutation', async () => {
    const head = 'a'.repeat(40)
    const commits = ['b'.repeat(40), 'c'.repeat(40)]
    const expected = { head, branch: 'refs/heads/main' }
    const preview = { ...expected, commits, basis: 'd'.repeat(64) }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        outcome: 'complete',
        code: 0,
        stdout: '',
        stderr: '',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.startRepositoryCherryPick('/repo', commits, expected)
    ).resolves.toBe('complete')
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'start_cherry_pick',
          repository_path: '/repo',
          operation: {
            method: 'renderer_cherry_pick_start',
            commits,
            expected_head: head,
            expected_branch: expected.branch,
            basis: preview.basis,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      ...preview,
      commits: [...commits].reverse(),
    })
    await expect(
      client.startRepositoryCherryPick('/repo', commits, expected)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.startRepositoryCherryPick('/repo', commits, expected)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect cherry-pick state'),
    })
    expect(invoke).toHaveBeenCalledTimes(5)
  })

  it('uses the progress transport only for a reviewed cherry-pick mutation', async () => {
    const head = 'a'.repeat(40)
    const preview = { head, basis: 'b'.repeat(64) }
    const invoke = vi.fn().mockResolvedValueOnce(preview)
    const invokeWithProgress = vi.fn((_channel, listener, _payload) => {
      listener({ stream: 'stdout', data: btoa('[main abc] commit\n') })
      return Promise.resolve({
        outcome: 'complete',
        code: 0,
        stdout: '',
        stderr: '',
      })
    })
    installWryBridge({ invoke, invokeWithProgress })
    const client = new BackendClient()
    const progress = vi.fn()
    await expect(
      client.continueRepositoryCherryPick('/repo', head, false, progress)
    ).resolves.toBe('complete')
    expect(invoke).toHaveBeenCalledOnce()
    expect(invokeWithProgress).toHaveBeenCalledOnce()
    const [channel, , payload] = invokeWithProgress.mock.calls[0]
    expect(channel).toBe('desktop.backend.git_info')
    expect(payload).toEqual(
      expect.objectContaining({
        operation: expect.objectContaining({
          type: 'continue_cherry_pick',
          operation: expect.objectContaining({
            method: 'renderer_cherry_pick_continue',
          }),
        }),
      })
    )
    expect(progress).toHaveBeenCalledWith({
      stream: 'stdout',
      data: btoa('[main abc] commit\n'),
    })
  })

  it('reviews cherry-pick continuation and never replays an interrupted mutation', async () => {
    const head = 'a'.repeat(40)
    const preview = { head, basis: 'b'.repeat(64) }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        outcome: 'complete',
        code: 0,
        stdout: '',
        stderr: '',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.continueRepositoryCherryPick('/repo', head, false)
    ).resolves.toBe('complete')
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'continue_cherry_pick',
          repository_path: '/repo',
          operation: {
            method: 'renderer_cherry_pick_continue',
            expected: head,
            basis: preview.basis,
            empty: false,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({
      outcome: 'conflict',
      code: 1,
      stdout: '',
      stderr: '',
    })
    await expect(
      client.continueRepositoryCherryPick('/repo', head, false)
    ).resolves.toBe('conflict')
    invoke.mockResolvedValueOnce({ ...preview, head: 'c'.repeat(40) })
    await expect(
      client.continueRepositoryCherryPick('/repo', head, false)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.continueRepositoryCherryPick('/repo', head, false)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect cherry-pick state'),
    })
    expect(invoke).toHaveBeenCalledTimes(7)
  })

  it('binds revert to the reviewed branch and reports conflicts without replay', async () => {
    const commit = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const resultHead = 'c'.repeat(40)
    const preview = {
      basis: 'd'.repeat(64),
      commit,
      head,
      branch: 'refs/heads/main',
      mainline: null,
    }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        outcome: 'complete',
        code: 0,
        commit,
        head_before: head,
        head_after: resultHead,
        stdout: '',
        stderr: '',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    const expected = { head, branch: 'refs/heads/main', merge: false }
    await client.revertReviewedCommit('/repo', commit, expected)
    invoke.mockResolvedValueOnce({ ...preview, head: resultHead })
    await expect(
      client.revertReviewedCommit('/repo', commit, expected)
    ).rejects.toMatchObject({ code: 'revert_changed', retryable: false })
    invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({
      outcome: 'conflict',
      code: 1,
      commit,
      head_before: head,
      head_after: head,
      stdout: '',
      stderr: '',
    })
    await expect(
      client.revertReviewedCommit('/repo', commit, expected)
    ).rejects.toMatchObject({ code: 'revert_conflict', retryable: false })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.revertReviewedCommit('/repo', commit, expected)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('revert state'),
    })
    expect(invoke).toHaveBeenCalledTimes(7)
  })

  it('routes the direct checkout helper through Rust', async () => {
    vi.resetModules()
    const oid = 'b'.repeat(40)
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        basis: 'a'.repeat(64),
        dirty: false,
        target: { reference: 'refs/heads/feature', oid },
        source_branch: 'main',
        source_head: oid,
        source_stash: null,
        occupied_worktree: null,
      })
      .mockResolvedValueOnce({
        code: 0,
        checked_out: true,
        receipt_id: '12345678-1234-4234-8234-123456789abc',
      })
    installWryBridge({ invoke })
    const legacyGit = vi.fn()
    vi.doMock('../../src/lib/git/core', () => ({ git: legacyGit }))
    vi.doMock('../../src/lib/git/repository-operation', () => ({
      withRepositoryGitOperation: (
        _path: string,
        _kind: string,
        run: () => unknown
      ) => run(),
    }))
    vi.doMock('../../src/lib/git/environment', () => ({
      envForRemoteOperation: vi.fn(),
      getFallbackUrlForProxyResolve: vi.fn(),
    }))
    vi.doMock('../../src/lib/git/submodule', () => ({
      updateSubmodulesAfterOperation: vi.fn(),
    }))
    vi.doMock('../../src/lib/progress', () => ({
      CheckoutProgressParser: vi.fn(),
    }))
    const { checkoutBranch, checkoutCommit } = await import(
      '../../src/lib/git/checkout'
    )
    await expect(
      checkoutBranch(
        { path: '/repo' } as any,
        {
          name: 'feature',
          ref: 'refs/heads/feature',
          tip: { sha: oid },
        } as any,
        null
      )
    ).resolves.toBe(true)
    invoke
      .mockResolvedValueOnce({
        basis: 'a'.repeat(64),
        target: { oid, detached: true },
      })
      .mockResolvedValueOnce({
        code: 0,
        checked_out: true,
        receipt_id: '12345678-1234-4234-8234-123456789abc',
      })
    await expect(
      checkoutCommit({ path: '/repo' } as any, { sha: oid } as any, null)
    ).resolves.toBe(true)
    expect(legacyGit).not.toHaveBeenCalled()
    expect(invoke).toHaveBeenCalledTimes(4)
  })

  it('reads complete blobs through the Rust transport', async () => {
    vi.resetModules()
    const oid = 'a'.repeat(40)
    const contents = Buffer.alloc(1024 * 1024 + 3, 0xab)
    const invoke = vi.fn(
      async (_method: string, request: any): Promise<unknown> => {
        const operation = request.operation.operation
        if (operation.method === 'renderer_blob_snapshot')
          throw new Error('invalid Git identity request')
        expect(operation.method).toBe('renderer_blob_chunk')
        expect(operation.expected_oid).toBe(operation.offset === 0 ? null : oid)
        return {
          oid,
          size: contents.length,
          data: contents
            .subarray(operation.offset, operation.offset + operation.length)
            .toString('base64'),
        }
      }
    )
    installWryBridge({ invoke })
    vi.doMock('../../src/lib/git/core', () => ({
      git: vi.fn(),
      isMaxBufferExceededError: vi.fn(),
    }))
    vi.doMock('../../src/lib/git/repository-operation', () => ({
      withRepositoryGitOperation: (
        _path: string,
        _kind: string,
        run: () => unknown
      ) => run(),
    }))
    const { getBlobContents } = await import('../../src/lib/git/show')
    const { Repository } = await import('../../src/models/repository')
    expect(
      (
        await getBlobContents(
          new Repository('/tmp', 1, null, false),
          'HEAD',
          'file'
        )
      ).equals(contents)
    ).toBe(true)
    expect(invoke).toHaveBeenCalledTimes(3)
  }, 30_000)

  it('falls back from blob snapshots only for older hosts or oversized blobs', async () => {
    const client = new BackendClient()
    const request = vi.spyOn(client as any, 'repositoryRendererRequest')
    request
      .mockRejectedValueOnce(new Error('invalid typed repository request'))
      .mockResolvedValueOnce({ kind: 'too_large' })
      .mockResolvedValueOnce(null)
    await expect(
      client.repositoryBlobSnapshot('/repo', 'HEAD', 'file')
    ).resolves.toBe('unsupported')
    await expect(
      client.repositoryBlobSnapshot('/repo', 'HEAD', 'file')
    ).resolves.toBe('unsupported')
    await expect(
      client.repositoryBlobSnapshot('/repo', 'HEAD', 'missing')
    ).resolves.toBeNull()
    request.mockRejectedValueOnce(new Error('permission denied'))
    await expect(
      client.repositoryBlobSnapshot('/repo', 'HEAD', 'file')
    ).rejects.toThrow('permission denied')
  })
})
