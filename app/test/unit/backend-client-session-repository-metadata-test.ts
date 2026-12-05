import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import {
  rendererBackendOf,
  installWryBridge,
} from '../helpers/backend-client-session'

describe('backend client session repository-metadata', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__desktop')
  })

  it('falls back to the bounded inline comparison on an older host', async () => {
    const invoke = vi
      .fn<
        (
          _channel: string,
          payload: { operation: { operation: { snapshot?: boolean } } }
        ) => Promise<unknown>
      >()
      .mockRejectedValueOnce(new Error('invalid Git identity request'))
      .mockResolvedValueOnce({ kind: 'diff', data: btoa('hello\0world') })
    installWryBridge({ invoke })
    const client = new BackendClient()
    const result = await client.repositoryRendererCompareDiff(
      '/repo',
      'a',
      'b',
      true,
      'file',
      undefined,
      false
    )
    expect(Array.from(result as Uint8Array)).toEqual(
      Array.from(new TextEncoder().encode('hello\0world'))
    )
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(invoke.mock.calls[0][1].operation.operation.snapshot).toBe(true)
    expect(invoke.mock.calls[1][1].operation.operation.snapshot).toBeUndefined()
  })

  it('falls back to an older host for commit diffs without retrying Git errors', async () => {
    const client = new BackendClient()
    const request = vi
      .spyOn(rendererBackendOf(client), 'repositoryRendererRequest')
      .mockRejectedValueOnce(new Error('invalid typed repository request'))
      .mockResolvedValueOnce(btoa('legacy\0diff'))
    const result = await client.repositoryRendererCommitDiff(
      '/repo',
      'HEAD',
      'file',
      undefined,
      false
    )
    expect(Array.from(result as Uint8Array)).toEqual(
      Array.from(new TextEncoder().encode('legacy\0diff'))
    )
    expect(request.mock.calls[0][2].snapshot).toBe(true)
    expect(request.mock.calls[1][2].snapshot).toBeUndefined()
    request.mockReset().mockRejectedValueOnce(new Error('git exited'))
    await expect(
      client.repositoryRendererCommitDiff(
        '/repo',
        'HEAD',
        'file',
        undefined,
        false
      )
    ).rejects.toThrow('git exited')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('uses the inline comparison when an older WS host rejects the typed request', async () => {
    const client = new BackendClient()
    const request = vi
      .spyOn(rendererBackendOf(client), 'repositoryRendererRequest')
      .mockRejectedValueOnce(new Error('invalid typed repository request'))
      .mockResolvedValueOnce({ kind: 'diff', data: btoa('legacy') })
    const result = await client.repositoryRendererCompareDiff(
      '/repo',
      'a',
      'b',
      false,
      'file',
      undefined,
      false
    )
    expect(Array.from(result as Uint8Array)).toEqual(
      Array.from(new TextEncoder().encode('legacy'))
    )
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0][2].snapshot).toBe(true)
    expect(request.mock.calls[1][2].snapshot).toBeUndefined()
    request
      .mockReset()
      .mockRejectedValueOnce(new Error('git exited with an error'))
    await expect(
      client.repositoryRendererCompareDiff(
        '/repo',
        'a',
        'b',
        false,
        'file',
        undefined,
        false
      )
    ).rejects.toThrow('git exited')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('cancels a Rust commit without treating its outcome as retryable', async () => {
    const invoke = vi.fn(
      (_channel: string, ..._args: unknown[]) => new Promise<unknown>(() => {})
    )
    const invokeWithProgress = vi.fn((channel, _callback, ...args) =>
      invoke(channel, ...args)
    )
    const send = vi.fn()
    installWryBridge({
      invoke,
      invokeWithProgress,
      supportsCommitRequestProgress: true,
      send,
    })
    const client = new BackendClient()
    const controller = new AbortController()
    const id = '12345678-1234-4234-8234-123456789abc'
    const pending = client.publishSelectedCommit('/repo', id, 'message', {
      signal: controller.signal,
    })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: expect.objectContaining({
          type: 'commit_checkpoint',
          operation: expect.objectContaining({
            method: 'publish_selected_commit',
            checkpoint_id: id,
          }),
        }),
        request_id: expect.any(String),
      })
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect commit checkpoints'),
    })
    expect(send).toHaveBeenCalledWith('desktop.backend.cancel', {
      request_id: expect.any(String),
    })
  })

  it('refuses a commit on an older Wry bridge before mutation', async () => {
    const invoke = vi.fn()
    installWryBridge({ invoke })
    await expect(
      new BackendClient().publishSelectedCommit(
        '/repo',
        '12345678-1234-4234-8234-123456789abc',
        'message'
      )
    ).rejects.toMatchObject({ code: 'unsupported', retryable: false })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('cancels checkpoint preparation and directs the caller to inspect history', async () => {
    const invoke = vi.fn(() => new Promise<unknown>(() => {}))
    const send = vi.fn()
    installWryBridge({ invoke, send })
    const controller = new AbortController()
    const pending = new BackendClient().prepareSelectedCommit(
      '/repo',
      { paths: ['file'] },
      'a'.repeat(64),
      { signal: controller.signal, deadlineMs: 20_000 }
    )
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({ deadline_ms: 20_000 })
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect commit checkpoints'),
    })
    expect(send).toHaveBeenCalledWith('desktop.backend.cancel', {
      request_id: expect.any(String),
    })
  })

  it('delivers only request-owned matching commit hook progress', async () => {
    let finish: (value: unknown) => void = () => {}
    let listener: (value: unknown) => void = () => {}
    const invokeWithProgress = vi.fn((_channel, callback) => {
      listener = callback
      return new Promise<unknown>(resolve => {
        finish = resolve
      })
    })
    const invoke = vi.fn()
    const on = vi.fn()
    const off = vi.fn()
    installWryBridge({
      invoke,
      invokeWithProgress,
      supportsCommitRequestProgress: true,
      on,
      off,
    })
    const id = '12345678-1234-4234-8234-123456789abc'
    const progress = vi.fn()
    const output = vi.fn()
    const pending = new BackendClient().publishSelectedCommit(
      '/repo',
      id,
      'message',
      { onHookProgress: progress, onOutput: output }
    )
    listener({
      event: 'commit_hook_progress',
      checkpoint_id: 'other',
      hook_name: 'pre-commit',
      status: 'started',
    })
    listener({
      event: 'commit_hook_progress',
      checkpoint_id: id,
      hook_name: 'unknown',
      status: 'started',
    })
    listener({
      event: 'commit_hook_progress',
      checkpoint_id: id,
      hook_name: 'pre-commit',
      status: 'started',
    })
    expect(progress).toHaveBeenCalledOnce()
    expect(progress).toHaveBeenCalledWith({
      hookName: 'pre-commit',
      status: 'started',
    })
    listener({
      event: 'commit_output',
      checkpoint_id: 'other',
      stream: 'stderr',
      data: 'aGk=',
    })
    listener({
      event: 'commit_output',
      checkpoint_id: id,
      stream: 'stderr',
      data: 'invalid!',
    })
    listener({
      event: 'commit_output',
      checkpoint_id: id,
      stream: 'stderr',
      data: 'aGk=',
    })
    expect(output).toHaveBeenCalledOnce()
    expect(output).toHaveBeenCalledWith({
      stream: 'stderr',
      bytes: new Uint8Array([104, 105]),
    })
    finish({
      id,
      state: 'complete',
      oid: 'b'.repeat(40),
      stdout: '',
      stderr: '',
      output_truncated: false,
    })
    await pending
    listener({
      event: 'commit_hook_progress',
      checkpoint_id: id,
      hook_name: 'pre-commit',
      status: 'failed',
    })
    expect(progress).toHaveBeenCalledOnce()
    expect(on).not.toHaveBeenCalled()
    expect(off).not.toHaveBeenCalled()
  })

  it.each([
    { type: 'set', key: 'user.name', value: 'Alice' },
    { type: 'set', key: 'init.defaultbranch', value: 'trunk' },
    {
      type: 'set_repository',
      repository_path: '/repo',
      key: 'user.name',
      value: 'Alice',
    },
    { type: 'unset_repository', repository_path: '/repo', key: 'user.name' },
  ])(
    'treats interrupted $type identity writes as uncertain',
    async operation => {
      const invoke = vi.fn(() => new Promise<unknown>(() => {}))
      const send = vi.fn()
      installWryBridge({ invoke, send })
      const client = new BackendClient()
      const controller = new AbortController()
      const pending = client.request(
        'git_info',
        { operation },
        { signal: controller.signal }
      )
      expect(invoke).toHaveBeenCalledWith(
        'desktop.backend.git_info',
        expect.objectContaining({
          operation,
          request_id: expect.any(String),
          deadline_ms: 60000,
        })
      )
      controller.abort()
      await expect(pending).rejects.toMatchObject({
        code: 'cancelled',
        retryable: false,
        message: expect.stringContaining('inspect Git settings'),
      })
      expect(send).toHaveBeenCalledWith('desktop.backend.cancel', {
        request_id: expect.any(String),
      })
    }
  )

  it('validates repository status context responses', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({
        mergeHeadFound: false,
        squashMsgFound: true,
        isCherryPickingHeadFound: false,
        rebaseInternalState: {
          originalBranchTip: 'a',
          targetBranch: 'topic',
          baseBranchTip: 'b',
        },
      })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryStatusContext('/repo-a')
    ).resolves.toMatchObject({
      squashMsgFound: true,
      rebaseInternalState: { targetBranch: 'topic' },
    })
    invoke.mockResolvedValueOnce({
      mergeHeadFound: false,
      squashMsgFound: false,
      isCherryPickingHeadFound: false,
      rebaseInternalState: { targetBranch: 'topic' },
    })
    await expect(
      client.repositoryStatusContext('/repo-a')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('finishes an existing merge through the native host without retrying interruptions', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({
        code: 0,
        stdout: '[main abc1234] Merge\n',
        stderr: '',
      })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.finishRepositoryMergeCommit('/repo')
    ).resolves.toContain('abc1234')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'finish_merge_commit',
          repository_path: '/repo',
          operation: { method: 'renderer_finish_merge_commit' },
        },
      })
    )
    invoke.mockRejectedValueOnce({
      code: 'cancelled',
      message: 'interrupted',
      retryable: true,
    })
    await expect(
      client.finishRepositoryMergeCommit('/repo')
    ).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect HEAD'),
    })
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('binds squash abort to the reviewed branch and tip', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ code: 0, stdout: '', stderr: '' })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    const head = 'a'.repeat(40)
    await client.abortRepositorySquashMerge('/repo', head, 'refs/heads/main')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'abort_git_operation',
          repository_path: '/repo',
          operation: {
            method: 'renderer_abort_squash',
            expected_head: head,
            expected_branch: 'refs/heads/main',
          },
        },
      })
    )
    await expect(
      client.abortRepositorySquashMerge('/repo', 'bad', 'refs/heads/main')
    ).rejects.toMatchObject({ code: 'invalid_request', retryable: false })
    invoke.mockRejectedValueOnce({
      code: 'cancelled',
      message: 'interrupted',
      retryable: true,
    })
    await expect(
      client.abortRepositorySquashMerge('/repo', head, 'refs/heads/main')
    ).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('working files'),
    })
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('uses a restricted native abort and does not retry uncertain results', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ code: 0, stdout: '', stderr: '' })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.abortRepositoryGitOperation('/repo', 'merge')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'abort_git_operation',
          repository_path: '/repo',
          operation: { method: 'recover', kind: 'merge', action: 'abort' },
        },
      })
    )
    invoke.mockRejectedValueOnce({
      code: 'cancelled',
      message: 'interrupted',
      retryable: true,
    })
    await expect(
      client.abortRepositoryGitOperation('/repo', 'rebase')
    ).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect the repository'),
    })
    invoke.mockResolvedValueOnce({
      code: 1,
      stdout: '',
      stderr: 'abort failed',
    })
    await expect(
      client.abortRepositoryGitOperation('/repo', 'cherry_pick')
    ).rejects.toMatchObject({
      code: 'git_error',
      retryable: false,
      message: expect.stringContaining('abort failed'),
    })
    expect(invoke).toHaveBeenCalledTimes(3)
  })

  it('reads and validates a scoped native rebase snapshot', async () => {
    const head = 'a'.repeat(40)
    const invoke = vi.fn(
      async (): Promise<unknown> => ({
        head,
        backend: 'merge',
        progress: {
          original: head,
          branch: 'refs/heads/main',
          onto: head,
          current: '1',
          total: '2',
        },
      })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryRebaseState('/repo')).resolves.toMatchObject({
      head,
      progress: { current: '1', total: '2' },
    })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'renderer_rebase_state',
      })
    )
    invoke.mockResolvedValueOnce({
      head,
      backend: 'merge',
      progress: { current: 2 },
    })
    await expect(client.repositoryRebaseState('/repo')).rejects.toMatchObject({
      code: 'invalid_response',
    })
    for (const backend of [undefined, 'other']) {
      invoke.mockResolvedValueOnce({ head, backend, progress: null })
      await expect(client.repositoryRebaseState('/repo')).rejects.toMatchObject(
        { code: 'invalid_response' }
      )
    }
  })

  it('reads and validates a scoped native cherry-pick snapshot', async () => {
    const head = 'a'.repeat(40)
    const invoke = vi.fn(
      async (): Promise<unknown> => ({
        head,
        sequence: { head, abort_safety: head, todo: 'pick abc1234 subject\n' },
      })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryCherryPickState('/repo')).resolves.toEqual({
      head,
      sequence: { head, abortSafety: head, todo: 'pick abc1234 subject\n' },
    })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'renderer_cherry_pick_state',
      })
    )
    invoke.mockResolvedValueOnce({ head: 'invalid', sequence: null })
    await expect(
      client.repositoryCherryPickState('/repo')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('reads Git version through the native scoped service and validates the response', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => '2.44.0')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.gitVersion()).resolves.toBe('2.44.0')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({ operation: { type: 'version' } })
    )
    invoke.mockResolvedValueOnce({ version: '2.44.0' })
    await expect(client.gitVersion()).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })
  it('validates the native global configuration path', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => '/home/test/config with spaces'
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.globalGitConfigPath()).resolves.toBe(
      '/home/test/config with spaces'
    )
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({ operation: { type: 'global_config_path' } })
    )
    for (const value of ['', '/bad\0path', { path: '/tmp/config' }]) {
      invoke.mockResolvedValueOnce(value)
      await expect(client.globalGitConfigPath()).rejects.toMatchObject({
        code: 'invalid_response',
      })
    }
  })
  it('treats interrupted global configuration preparation as uncertain', async () => {
    const invoke = vi.fn(() => new Promise<unknown>(() => {}))
    installWryBridge({ invoke })
    const controller = new AbortController()
    const pending = new BackendClient().request(
      'git_info',
      { operation: { type: 'global_config_path' } },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('check the configuration file'),
    })
  })

  it('validates scoped Git LFS status and file tracking responses', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ available: true, using_lfs: true })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryUsesLfs('/repo')).resolves.toBe(true)
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'lfs_status',
      })
    )
    invoke.mockResolvedValueOnce({ available: false, using_lfs: null })
    await expect(client.repositoryUsesLfs('/repo')).resolves.toBe(false)
    invoke.mockResolvedValueOnce({ available: true, using_lfs: null })
    await expect(client.repositoryUsesLfs('/repo')).rejects.toMatchObject({
      code: 'invalid_response',
    })
    invoke.mockResolvedValueOnce([true, false, true])
    await expect(
      client.repositoryLfsFileTracking('/repo', ['a', 'b', 'a'])
    ).resolves.toEqual([true, false, true])
    expect(invoke).toHaveBeenLastCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'lfs_file_tracking',
        paths: ['a', 'b', 'a'],
      })
    )
    for (const response of [[true], [true, false, 'true']]) {
      invoke.mockResolvedValueOnce(response)
      await expect(
        client.repositoryLfsFileTracking('/repo', ['a', 'b', 'a'])
      ).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('routes LFS hook installation to the requested Wry repository and reports failure', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({
        code: 0,
        stdout: 'Git LFS initialized',
        stderr: '',
      })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.installRepositoryLfsHooks('/repo', false)
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'lfs_install_repository',
          repository_path: '/repo',
          force: false,
        },
      })
    )
    invoke.mockResolvedValueOnce({
      code: 2,
      stdout: '',
      stderr: 'configuration error',
      error_kind: 'configuration',
    })
    await expect(
      client.installRepositoryLfsHooks('/repo', false)
    ).rejects.toMatchObject({ code: 'lfs_install_failed', retryable: false })
    invoke.mockResolvedValueOnce('Git LFS initialized')
    await expect(client.installGlobalLfsFilters(false)).rejects.toMatchObject({
      code: 'invalid_response',
      retryable: false,
    })
    await expect(client.installGlobalLfsFilters(false)).resolves.toBeUndefined()
  })

  it('reports interrupted Wry LFS setup as uncertain', async () => {
    const invoke = vi.fn(() => new Promise<unknown>(() => {}))
    const send = vi.fn()
    installWryBridge({ invoke, send })
    const client = new BackendClient()
    const controller = new AbortController()
    const pending = client.request(
      'git_info',
      {
        operation: {
          type: 'lfs_install_repository',
          repository_path: '/repo',
          force: true,
        },
      },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect Git settings and hooks'),
    })
    expect(send).toHaveBeenCalledWith('desktop.backend.cancel', {
      request_id: expect.any(String),
    })
  })
})
