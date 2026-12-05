import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BackendClient,
  FetchPreviewUnsupported,
} from '../../src/backend/client'
import { installWryBridge } from '../helpers/backend-client-session'

describe('backend client session remote-mutations', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__desktop')
  })

  it('reviews a pinned branch checkout and never retries an uncertain switch', async () => {
    const oid = 'b'.repeat(40)
    const preview = {
      basis: 'a'.repeat(64),
      dirty: true,
      target: { reference: 'refs/heads/feature', oid },
      source_branch: 'main',
      source_head: oid,
      source_stash: null,
      occupied_worktree: null,
    }
    const invoke = vi.fn(async (): Promise<unknown> => preview)
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.reviewBranchCheckout('/repo', 'refs/heads/feature', oid)
    ).resolves.toEqual({
      basis: 'a'.repeat(64),
      dirty: true,
      sourceBranch: 'main',
      sourceHead: oid,
      sourceStash: null,
    })
    invoke.mockResolvedValueOnce(preview)
    await expect(
      client.reviewBranchCheckout('/repo', 'refs/heads/feature', 'c'.repeat(40))
    ).rejects.toMatchObject({ code: 'branch_changed' })
    invoke.mockResolvedValueOnce({
      code: 0,
      checked_out: true,
      receipt_id: '12345678-1234-4234-8234-123456789abc',
    })
    await client.checkoutReviewedBranch(
      '/repo',
      'refs/heads/feature',
      'a'.repeat(64),
      'MoveToNewBranch',
      false
    )
    invoke.mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.checkoutReviewedBranch(
        '/repo',
        'refs/heads/feature',
        'a'.repeat(64),
        'MoveToNewBranch',
        false
      )
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('checkout history'),
    })
    expect(invoke).toHaveBeenCalledTimes(4)
  })

  it('uses reviewed direct checkout without silently stashing local changes', async () => {
    const oid = 'b'.repeat(40)
    const preview = {
      basis: 'a'.repeat(64),
      dirty: true,
      target: { reference: 'refs/heads/feature', oid },
      source_branch: 'main',
      source_head: oid,
      source_stash: null,
      occupied_worktree: null,
    }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        code: 0,
        checked_out: true,
        receipt_id: '12345678-1234-4234-8234-123456789abc',
      })
    installWryBridge({ invoke })
    await new BackendClient().checkoutDirectBranch(
      '/repo',
      'refs/heads/feature',
      oid,
      true
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'branch_checkout',
          repository_path: '/repo',
          operation: {
            method: 'renderer_checkout_direct',
            branch: 'refs/heads/feature',
            basis: 'a'.repeat(64),
            allow_file_protocol: true,
          },
        },
      })
    )
  })

  it('validates detached commit reviews and reports interrupted checkout', async () => {
    const oid = 'b'.repeat(40)
    const preview = { basis: 'a'.repeat(64), target: { oid, detached: true } }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        code: 0,
        checked_out: true,
        receipt_id: '12345678-1234-4234-8234-123456789abc',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.checkoutDetachedCommit('/repo', oid, true)
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'branch_checkout',
          repository_path: '/repo',
          operation: {
            method: 'renderer_detach',
            commit: oid,
            basis: 'a'.repeat(64),
            allow_file_protocol: true,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      ...preview,
      target: { oid: 'c'.repeat(40), detached: true },
    })
    await expect(
      client.checkoutDetachedCommit('/repo', oid, false)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.checkoutDetachedCommit('/repo', oid, false)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('checkout history'),
    })
  })

  it('reviews remote fetches and does not replay interrupted mutations', async () => {
    const request = {
      remote: '--Tópico',
      expected_url: 'file:///repo',
      recurse_submodules: false,
      is_background_task: false,
      report_progress: false,
    }
    const preview = {
      remote: request.remote,
      recurse_submodules: false,
      basis: 'c'.repeat(64),
    }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ code: 0, error_kind: null })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.fetchRepositoryRemote(
      '/repo',
      request.remote,
      request.expected_url,
      false
    )
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({ deadline_ms: 60_000 })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({ deadline_ms: 3_600_000 })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'fetch_remote',
          repository_path: '/repo',
          operation: {
            method: 'renderer_fetch',
            request,
            basis: preview.basis,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({ ...preview, remote: 'other' })
    await expect(
      client.fetchRepositoryRemote(
        '/repo',
        request.remote,
        request.expected_url,
        false
      )
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected secret'))
    await expect(
      client.fetchRepositoryRemote(
        '/repo',
        request.remote,
        request.expected_url,
        false
      )
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.not.stringContaining('secret'),
    })
    expect(invoke).toHaveBeenCalledTimes(5)
    invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({
      code: 128,
      error_kind: 'https_authentication_failed',
    })
    await expect(
      client.fetchRepositoryRemote(
        '/repo',
        request.remote,
        request.expected_url,
        false
      )
    ).resolves.toEqual({
      exitCode: 128,
      errorKind: 'https_authentication_failed',
    })
    invoke
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ code: 128, error_kind: 'unknown secret' })
    await expect(
      client.fetchRepositoryRemote(
        '/repo',
        request.remote,
        request.expected_url,
        false
      )
    ).rejects.toMatchObject({
      code: 'invalid_response',
      message: expect.not.stringContaining('secret'),
    })
    invoke
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ code: 0, error_kind: null })
    await client.fetchRepositoryRemote(
      '/repo',
      request.remote,
      request.expected_url,
      false,
      true
    )
    expect(invoke).toHaveBeenLastCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: expect.objectContaining({
          operation: expect.objectContaining({
            request: expect.objectContaining({ is_background_task: true }),
          }),
        }),
      })
    )
  })

  it('reviews Wry pushes, admits their long deadline, and never retries uncertain results', async () => {
    const request = {
      remote: 'origin',
      expected_url: 'file:///repo',
      local_branch: 'main',
      remote_branch: null,
      tags: ['v1'],
      force_with_lease: false,
      no_verify: false,
      report_progress: false,
      require_hook_callbacks: true,
      proxy: { http: 'http://user:proxy-synthetic-secret@proxy.invalid:8080' },
    }
    const preview = {
      request,
      destinations: ['file:///repo'],
      basis: 'c'.repeat(64),
    }
    const invoke = vi.fn().mockResolvedValue(preview)
    const invokeWithProgress = vi
      .fn()
      .mockImplementationOnce(async (_channel, progress) => {
        progress({
          event: 'commit_hook_progress',
          checkpoint_id: 'push',
          hook_name: 'pre-push',
          status: 'started',
        })
        progress({
          event: 'commit_hook_progress',
          checkpoint_id: 'push',
          hook_name: 'pre-push',
          status: 'finished',
        })
        return { code: 0, error_kind: null }
      })
    installWryBridge({ invoke, invokeWithProgress })
    const client = new BackendClient()
    const hookProgress = vi.fn()
    await client.pushRepositoryRemote(
      '/repo',
      request,
      undefined,
      undefined,
      hookProgress
    )
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({ deadline_ms: 60_000 })
    )
    expect(invokeWithProgress).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.any(Function),
      expect.objectContaining({
        deadline_ms: 3_600_000,
        operation: {
          type: 'fetch_remote',
          repository_path: '/repo',
          operation: { method: 'renderer_push', request, basis: preview.basis },
        },
      })
    )
    expect(hookProgress.mock.calls).toEqual([
      [{ hookName: 'pre-push', status: 'started' }],
      [{ hookName: 'pre-push', status: 'finished' }],
    ])
    invokeWithProgress.mockResolvedValueOnce({
      code: 1,
      error_kind: null,
      hook_failed: true,
    })
    await expect(
      client.pushRepositoryRemote('/repo', request)
    ).resolves.toMatchObject({ exitCode: 1, hookFailed: true })
    invokeWithProgress.mockRejectedValueOnce(new Error('disconnected secret'))
    await expect(
      client.pushRepositoryRemote('/repo', request)
    ).rejects.toMatchObject({
      code: 'push_outcome_uncertain',
      retryable: false,
      message: expect.not.stringContaining('secret'),
    })
    expect(invokeWithProgress).toHaveBeenCalledTimes(3)
    invoke.mockResolvedValueOnce({ kind: 'unsupported_hooks' })
    await expect(client.pushRepositoryRemote('/repo', request)).rejects.toThrow(
      'pre-push hook interaction'
    )
    expect(invoke).toHaveBeenCalledTimes(4)
  })

  it('rejects an explicit refspec review for a different refspec', async () => {
    const preview = {
      remote: 'origin',
      recurse_submodules: true,
      refspec: 'refs/heads/other',
      basis: 'c'.repeat(64),
    }
    const invoke = vi.fn().mockResolvedValue(preview)
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.fetchRepositoryRemote(
        '/repo',
        'origin',
        '/source',
        true,
        false,
        undefined,
        undefined,
        'refs/heads/main'
      )
    ).rejects.toMatchObject({ code: 'invalid_response' })
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('reports an unsupported fetch review before issuing the mutation', async () => {
    const invoke = vi.fn().mockResolvedValue({ kind: 'unsupported' })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.fetchRepositoryRemote(
        '/repo',
        'origin',
        'https://user:secret@example.invalid/repo',
        true,
        false,
        undefined,
        undefined,
        'refs/heads/main'
      )
    ).rejects.toBeInstanceOf(FetchPreviewUnsupported)
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('delivers only active native fetch progress and rejects unavailable streaming before preview', async () => {
    const preview = {
      remote: 'origin',
      recurse_submodules: false,
      basis: 'c'.repeat(64),
    }
    const invoke = vi.fn().mockResolvedValue(preview)
    let finish: (result: unknown) => void = () => {}
    let deliver: (value: unknown) => void = () => {}
    const invokeWithProgress = vi.fn(
      (_channel: string, callback: (value: unknown) => void) => {
        deliver = callback
        return new Promise(resolve => {
          finish = resolve
        })
      }
    )
    const progress = vi.fn()
    installWryBridge({ invoke, invokeWithProgress })
    const pending = new BackendClient().fetchRepositoryRemote(
      '/repo',
      'origin',
      'file:///repo',
      false,
      false,
      undefined,
      progress
    )
    await vi.waitFor(() => expect(invokeWithProgress).toHaveBeenCalledOnce())
    deliver({ stream: 'stderr', data: 'aGk=' })
    deliver({ stream: 'invalid', data: 'aGk=' })
    deliver({ stream: 'stderr', data: 'invalid!' })
    expect(progress).toHaveBeenCalledExactlyOnceWith({
      stream: 'stderr',
      data: 'aGk=',
    })
    finish({ code: 0, error_kind: null })
    await pending
    deliver({ stream: 'stderr', data: 'bGF0ZQ==' })
    expect(progress).toHaveBeenCalledOnce()
    expect(invokeWithProgress).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.any(Function),
      expect.objectContaining({
        operation: expect.objectContaining({
          operation: expect.objectContaining({
            request: expect.objectContaining({ report_progress: true }),
          }),
        }),
      })
    )

    installWryBridge({ invoke })
    invoke.mockClear()
    await expect(
      new BackendClient().fetchRepositoryRemote(
        '/repo',
        'origin',
        'file:///repo',
        false,
        false,
        undefined,
        progress
      )
    ).rejects.toMatchObject({ code: 'unsupported' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('reviews tracking branch fast-forwards and never replays an interrupted mutation', async () => {
    const branches = [
      {
        ref: 'refs/heads/feature',
        sha: 'a'.repeat(40),
        upstreamRef: 'refs/remotes/origin/feature',
        upstreamSha: 'b'.repeat(40),
      },
    ]
    const request = {
      branches: [
        {
          ref: branches[0].ref,
          sha: branches[0].sha,
          upstream_ref: branches[0].upstreamRef,
          upstream_sha: branches[0].upstreamSha,
        },
      ],
      recurse_submodules: false,
    }
    const preview = { request, basis: 'c'.repeat(64) }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ code: 1 })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.fastForwardRepositoryBranches('/repo', branches, false)
    ).resolves.toBeUndefined()
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'fast_forward_branches',
          repository_path: '/repo',
          operation: {
            method: 'renderer_fast_forward',
            request,
            basis: preview.basis,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      ...preview,
      request: { ...request, recurse_submodules: true },
    })
    await expect(
      client.fastForwardRepositoryBranches('/repo', branches, false)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.fastForwardRepositoryBranches('/repo', branches, false)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect tracking branches'),
    })
    expect(invoke).toHaveBeenCalledTimes(5)
  })

  it('reviews mixed reset and never replays an interrupted mutation', async () => {
    const request = {
      target: 'a'.repeat(40),
      head: 'b'.repeat(40),
      branch: 'refs/heads/main',
      undo: true,
    }
    const preview = { request, basis: 'c'.repeat(64) }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        target: request.target,
        code: 0,
        stdout: '',
        stderr: '',
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.mixedResetRepository('/repo', request)
    ).resolves.toBeUndefined()
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'mixed_reset',
          repository_path: '/repo',
          operation: {
            method: 'renderer_mixed_reset',
            request,
            basis: preview.basis,
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      ...preview,
      request: { ...request, head: 'd'.repeat(40) },
    })
    await expect(
      client.mixedResetRepository('/repo', request)
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(
      client.mixedResetRepository('/repo', request)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('inspect HEAD'),
    })
    expect(invoke).toHaveBeenCalledTimes(5)
  })
})
