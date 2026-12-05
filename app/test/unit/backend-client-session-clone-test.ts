import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import {
  rendererBackendOf,
  comparisonSessionOf,
  installWryBridge,
} from '../helpers/backend-client-session'

describe('backend client session clone', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__desktop')
  })

  it('routes typed native clone operations through Wry and validates responses', async () => {
    const id = '11111111-1111-1111-1111-111111111111'
    const input = {
      url: 'https://github.com/a/b',
      path: '/repo',
      account: { host: 'github.com', login: 'alice', id: 1 },
      default_branch: 'main',
    }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'clone_completed_unselected',
        record: { path: '/repo', ignored: true },
        retained_staging: '/stage',
      })
      .mockResolvedValueOnce([
        { id, destination: '/repo', stage: '/stage', recoverable: true },
      ])
      .mockResolvedValueOnce({ path: '/repo', retained_staging: '/stage' })
      .mockResolvedValueOnce({})
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.cloneSelectedRepository(input)).resolves.toEqual({
      kind: 'clone_completed_unselected',
      record: { path: '/repo' },
      retained_staging: '/stage',
    })
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: { type: 'clone_selected', ...input },
        deadline_ms: 3_600_000,
      })
    )
    await expect(client.listNativeCloneRecoveries()).resolves.toEqual([
      { id, destination: '/repo', stage: '/stage', recoverable: true },
    ])
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: { type: 'list_clone_recoveries' },
      })
    )
    await expect(client.recoverNativeClone(id)).resolves.toEqual({
      path: '/repo',
      retained_staging: '/stage',
    })
    expect(invoke).toHaveBeenNthCalledWith(
      3,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: { type: 'recover_clone', recovery_id: id },
        deadline_ms: 3_600_000,
      })
    )
    await expect(client.cloneSelectedRepository(input)).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('treats interrupted Wry clone and recovery mutations as non-retryable', async () => {
    const invoke = vi.fn().mockRejectedValue({
      code: 'cancelled',
      message: 'interrupted',
      retryable: true,
    })
    installWryBridge({ invoke })
    const client = new BackendClient()
    for (const operation of [
      {
        type: 'clone_selected',
        url: 'https://github.com/a/b',
        path: '/repo',
        account: { host: 'github.com', login: 'alice', id: 1 },
      },
      {
        type: 'recover_clone',
        recovery_id: '11111111-1111-1111-1111-111111111111',
      },
    ]) {
      await expect(
        client.request('git_info', { operation })
      ).rejects.toMatchObject({ code: 'cancelled', retryable: false })
      expect(invoke).toHaveBeenLastCalledWith(
        'desktop.backend.git_info',
        expect.objectContaining({ operation, deadline_ms: 3_600_000 })
      )
    }
  })

  it('waits for a cancelled Wry clone to settle before rejecting', async () => {
    let finish: (error: unknown) => void = () => {}
    const invoke = vi.fn(
      () =>
        new Promise((_, reject) => {
          finish = reject
        })
    )
    const send = vi.fn()
    installWryBridge({ invoke, send })
    const controller = new AbortController()
    const operation = {
      type: 'clone_selected',
      url: 'https://github.com/a/b',
      path: '/repo',
      account: { host: 'github.com', login: 'alice', id: 1 },
    }
    const result = new BackendClient().request(
      'git_info',
      { operation },
      { signal: controller.signal }
    )
    const settled = vi.fn()
    void result.catch(settled)
    controller.abort()
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
    finish({ code: 'cancelled', message: 'backend settled' })
    await expect(result).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('recovery history'),
    })
  })

  it('waits for a timed out Wry clone to settle before rejecting', async () => {
    let finish: (error: unknown) => void = () => {}
    const invoke = vi.fn(
      () =>
        new Promise((_, reject) => {
          finish = reject
        })
    )
    installWryBridge({ invoke })
    const operation = {
      type: 'clone_selected',
      url: 'https://github.com/a/b',
      path: '/repo',
      account: { host: 'github.com', login: 'alice', id: 1 },
    }
    const result = new BackendClient().request(
      'git_info',
      { operation },
      { deadlineMs: 1 }
    )
    const settled = vi.fn()
    void result.catch(settled)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).not.toHaveBeenCalled()
    finish({ code: 'cancelled', message: 'backend settled' })
    await expect(result).rejects.toMatchObject({
      code: 'ETIMEDOUT',
      retryable: false,
      message: expect.stringContaining('recovery history'),
    })
  })

  it('reports an unconfirmed clone if sending Wry cancellation fails', async () => {
    const invoke = vi.fn(() => new Promise(() => {}))
    const send = vi.fn(() => {
      throw new Error('IPC closed')
    })
    installWryBridge({ invoke, send })
    const controller = new AbortController()
    const result = new BackendClient().request(
      'git_info',
      { operation: { type: 'clone_selected' } },
      { signal: controller.signal }
    )
    controller.abort()
    await expect(result).rejects.toMatchObject({
      code: 'disconnected',
      retryable: false,
      message: expect.stringContaining('could not be sent'),
    })
  })

  it('reports an unconfirmed clone if Wry submission throws', async () => {
    const invoke = vi.fn(() => {
      throw new Error('submission failed')
    })
    installWryBridge({ invoke })
    await expect(
      new BackendClient().request('git_info', {
        operation: { type: 'clone_selected' },
      })
    ).rejects.toMatchObject({ code: 'disconnected', retryable: false })
  })

  it('waits after a clone deadline even when Wry cannot cancel', async () => {
    let finish: (error: unknown) => void = () => {}
    const invoke = vi.fn(
      () =>
        new Promise((_, reject) => {
          finish = reject
        })
    )
    const send = vi.fn()
    installWryBridge({ invoke, send, supportsCancellation: () => false })
    const result = new BackendClient().request(
      'git_info',
      { operation: { type: 'clone_selected' } },
      { deadlineMs: 1 }
    )
    const settled = vi.fn()
    void result.catch(settled)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    finish(new Error('IPC timeout: desktop.backend.git_info'))
    await expect(result).rejects.toMatchObject({
      code: 'internal',
      message: expect.stringContaining('IPC timeout'),
    })
  })

  it('reports a shim timeout as unconfirmed after requesting cancellation', async () => {
    let finish: (error: unknown) => void = () => {}
    const invoke = vi.fn(
      () =>
        new Promise((_, reject) => {
          finish = reject
        })
    )
    installWryBridge({ invoke })
    const controller = new AbortController()
    const result = new BackendClient().request(
      'git_info',
      { operation: { type: 'clone_selected' } },
      { signal: controller.signal }
    )
    controller.abort()
    finish(new Error('IPC timeout: desktop.backend.git_info'))
    await expect(result).rejects.toMatchObject({
      code: 'internal',
      message: expect.stringContaining('IPC timeout'),
    })
  })

  it('bounds waiting for a Wry clone that never confirms cancellation', async () => {
    vi.useFakeTimers()
    try {
      const invoke = vi.fn(() => new Promise(() => {}))
      installWryBridge({ invoke })
      const controller = new AbortController()
      const result = new BackendClient().request(
        'git_info',
        { operation: { type: 'clone_selected' } },
        { signal: controller.signal }
      )
      const settled = vi.fn()
      void result.catch(settled)
      controller.abort()
      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(result).rejects.toMatchObject({
        code: 'disconnected',
        retryable: false,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('validates host-owned working-file metadata versions', async () => {
    const client = new BackendClient()
    const request = vi
      .spyOn(rendererBackendOf(client), 'repositoryRendererRequest')
      .mockResolvedValueOnce({ versions: ['1:2:3:4:5:6', null] })
    await expect(
      client.repositoryWorkingFileMetadataVersions('/repo', [
        'file.txt',
        'missing.txt',
      ])
    ).resolves.toEqual(['1:2:3:4:5:6', null])
    expect(request).toHaveBeenCalledWith(
      '/repo',
      'renderer_working_file_metadata',
      { paths: ['file.txt', 'missing.txt'] }
    )
    for (const response of [
      { versions: ['1:2:3:4:5:6'] },
      { versions: [''] },
      { versions: ['bad\nversion', null] },
      {},
    ]) {
      request.mockResolvedValueOnce(response)
      await expect(
        client.repositoryWorkingFileMetadataVersions('/repo', [
          'file.txt',
          'missing.txt',
        ])
      ).rejects.toMatchObject({ code: 'invalid_response', retryable: false })
    }
  })

  it('rejects oversized working-file snapshots before requesting chunks', async () => {
    const client = new BackendClient()
    const id = '12345678-1234-4234-8234-123456789abc'
    const request = vi
      .spyOn(rendererBackendOf(client), 'repositoryRendererRequest')
      .mockResolvedValue({ kind: 'snapshot', id, size: 11 })
    const release = vi
      .spyOn(comparisonSessionOf(client), 'releaseComparisonSnapshot')
      .mockResolvedValue(undefined)
    await expect(
      client.repositoryReadSnapshot('/repo', 'renderer_working_file', {
        path: 'file',
        max_bytes: 10,
      })
    ).rejects.toMatchObject({ code: 'invalid_response' })
    expect(request).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledWith(id)
    request.mockResolvedValueOnce({ kind: 'too_large' })
    await expect(
      client.repositoryReadSnapshot('/repo', 'renderer_working_file', {
        path: 'file',
        max_bytes: 10,
      })
    ).rejects.toMatchObject({ code: 'file_too_large' })
    expect(release).toHaveBeenCalledTimes(1)
    await expect(
      client.repositoryReadSnapshot('/repo', 'renderer_working_file', {
        path: 'file',
        max_bytes: -1,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('requires the Rust snapshot digest to match the reviewed working file', async () => {
    const client = new BackendClient()
    const id = '12345678-1234-4234-8234-123456789abc'
    const expected = 'a'.repeat(64)
    let actual = expected
    const request = vi
      .spyOn(rendererBackendOf(client), 'repositoryRendererRequest')
      .mockImplementation(async (_path, method, _params) => {
        if (method === 'renderer_working_file')
          return { kind: 'snapshot', id, size: 5, sha256: actual }
        if (method === 'renderer_compare_diff_chunk')
          return { offset: 0, size: 5, data: 'aGVsbG8=' }
        throw new Error(`Unexpected request: ${method}`)
      })
    const release = vi
      .spyOn(comparisonSessionOf(client), 'releaseComparisonSnapshot')
      .mockResolvedValue(undefined)
    const params = { path: 'file', max_bytes: 10 }
    const result = await client.repositoryReadSnapshot(
      '/repo',
      'renderer_working_file',
      params,
      expected
    )
    expect(Array.from(result ?? [])).toEqual([104, 101, 108, 108, 111])
    expect(request).toHaveBeenCalledWith('/repo', 'renderer_working_file', {
      ...params,
      sha256: true,
    })
    actual = 'b'.repeat(64)
    await expect(
      client.repositoryReadSnapshot(
        '/repo',
        'renderer_working_file',
        params,
        expected
      )
    ).rejects.toMatchObject({ code: 'conflict_changed', retryable: false })
    expect(release).toHaveBeenCalledTimes(2)
    await expect(
      client.repositoryReadSnapshot(
        '/repo',
        'renderer_staged_diff',
        {},
        expected
      )
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('requests bounded conflict certificates from the native host', async () => {
    const detail = {
      basis: 'a'.repeat(64),
      stages: [{ stage: 1 }, { stage: 2 }, { stage: 3 }],
      working: { kind: 'regular', sha256: 'b'.repeat(64), size: 5 },
    }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({ kind: 'too_large' })
      .mockResolvedValueOnce({
        ...detail,
        stages: [{ stage: 2 }, { stage: 2 }],
      })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryCopilotConflictBasis('/repo', '[file]')
    ).resolves.toEqual({
      basis: detail.basis,
      sha256: detail.working.sha256,
      size: 5,
      ours: true,
      theirs: true,
    })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo',
          operation: {
            method: 'conflict_detail',
            path: '[file]',
            max_working_bytes: 10_485_760,
            certificate_only: true,
          },
        },
      })
    )
    await expect(
      client.repositoryCopilotConflictBasis('/repo', '[file]')
    ).rejects.toMatchObject({ code: 'file_too_large' })
    await expect(
      client.repositoryCopilotConflictBasis('/repo', '[file]')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('accepts symlink and gitlink certificates only for delete conflicts', async () => {
    const detail = {
      basis: 'a'.repeat(64),
      stages: [{ stage: 1 }, { stage: 2 }],
      working: { kind: 'symlink', sha256: 'b'.repeat(64), size: 7 },
    }
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({ ...detail, working: null })
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({ ...detail, working: null })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryCopilotConflictBasis('/repo', 'link', null, true)
    ).resolves.toMatchObject({
      ours: true,
      theirs: false,
      sha256: detail.working.sha256,
    })
    await expect(
      client.repositoryCopilotConflictBasis('/repo', 'nested', null, true)
    ).resolves.toMatchObject({
      ours: true,
      theirs: false,
      sha256: null,
      size: null,
    })
    await expect(
      client.repositoryCopilotConflictBasis('/repo', 'link')
    ).rejects.toMatchObject({ code: 'unsupported' })
    await expect(
      client.repositoryCopilotConflictBasis('/repo', 'nested')
    ).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('reads and validates a repository last-fetch timestamp through Wry', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'fetched', time: 1_700_000_000_000 })
      .mockResolvedValueOnce({ kind: 'empty' })
      .mockResolvedValueOnce({ kind: 'fetched', time: 'wrong' })
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryLastFetch('/repo')).resolves.toEqual({
      kind: 'fetched',
      time: 1_700_000_000_000,
    })
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'renderer_last_fetch',
      })
    )
    await expect(client.repositoryLastFetch('/repo')).resolves.toEqual({
      kind: 'empty',
    })
    await expect(client.repositoryLastFetch('/repo')).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('treats post-start worktree failures as uncertain and preserves preflight refusal', async () => {
    const invoke = vi.fn()
    installWryBridge({ invoke })
    const client = new BackendClient()
    const action = { kind: 'remove' as const, path: '/linked', force: false }
    invoke
      .mockResolvedValueOnce({ basis: 'a'.repeat(64) })
      .mockResolvedValueOnce({ kind: 'refused', message: 'Worktree is dirty' })
    await expect(
      client.mutateRepositoryWorktree('/repo', action)
    ).rejects.toMatchObject({ code: 'git_error', message: 'Worktree is dirty' })
    invoke
      .mockResolvedValueOnce({ basis: 'b'.repeat(64) })
      .mockResolvedValueOnce({ code: 1, stderr: 'partially removed' })
    await expect(
      client.mutateRepositoryWorktree('/repo', action)
    ).rejects.toMatchObject({
      code: 'worktree_outcome_uncertain',
      message: expect.stringContaining('inspect'),
    })
    invoke
      .mockResolvedValueOnce({ basis: 'c'.repeat(64) })
      .mockRejectedValueOnce(new Error('connection lost'))
    await expect(
      client.mutateRepositoryWorktree('/repo', action)
    ).rejects.toMatchObject({ code: 'worktree_outcome_uncertain' })
  })

  it('releases resolution uploads after a failure and permits the next request', async () => {
    const client = new BackendClient()
    const id = '12345678-1234-4234-8234-123456789abc'
    const request = vi
      .spyOn(rendererBackendOf(client), 'repositoryRendererRequest')
      .mockImplementation(async (_path, method, params) => {
        if (method === 'renderer_resolution_begin')
          return { kind: 'snapshot', id, size: 0 }
        if (method === 'renderer_resolution_append') {
          if (
            typeof params.offset !== 'number' ||
            typeof params.data !== 'string'
          )
            throw new Error('Invalid upload request')
          return { size: params.offset + atob(params.data).length }
        }
        throw new Error('preview failed')
      })
    const release = vi
      .spyOn(comparisonSessionOf(client), 'releaseComparisonSnapshot')
      .mockResolvedValue(undefined)
    const content = 'x'.repeat(50_000)
    await expect(
      client.repositoryResolutionDiff('/repo', 'file', { content }, false)
    ).rejects.toThrow('preview failed')
    expect(
      request.mock.calls.filter(
        call => call[1] === 'renderer_resolution_append'
      )
    ).toHaveLength(3)
    expect(release).toHaveBeenCalledWith(id)
    await expect(
      client.repositoryResolutionDiff('/repo', 'file', { stage: 'ours' }, false)
    ).rejects.toThrow('preview failed')
    expect(release).toHaveBeenCalledTimes(2)
  })

  it('reviews Wry remote HEAD before mutation and only reports unsupported during preview', async () => {
    const invoke = vi.fn()
    installWryBridge({ invoke })
    const client = new BackendClient()
    const request = {
      remote: 'origin',
      expected_url: '/source',
      recurse_submodules: false,
      is_background_task: true,
    }
    invoke
      .mockResolvedValueOnce({ remote: 'origin', basis: 'a'.repeat(64) })
      .mockResolvedValueOnce({ code: 0 })
    await expect(
      client.refreshRepositoryRemoteHead('/repo', 'origin', '/source', true)
    ).resolves.toBeUndefined()
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'fetch_remote',
          repository_path: '/repo',
          operation: { method: 'renderer_remote_head_preview', request },
        },
      })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        deadline_ms: 3_600_000,
        operation: {
          type: 'fetch_remote',
          repository_path: '/repo',
          operation: {
            method: 'renderer_remote_head',
            request,
            basis: 'a'.repeat(64),
          },
        },
      })
    )
    invoke.mockReset().mockResolvedValueOnce({ kind: 'unsupported' })
    await expect(
      client.refreshRepositoryRemoteHead('/repo', 'origin', '/source', true)
    ).resolves.toBe('unsupported')
    expect(invoke).toHaveBeenCalledTimes(1)
    invoke
      .mockReset()
      .mockResolvedValueOnce({ remote: 'origin', basis: 'a'.repeat(64) })
      .mockRejectedValueOnce(new Error('connection failed'))
    await expect(
      client.refreshRepositoryRemoteHead('/repo', 'origin', '/source', true)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('outcome is uncertain'),
    })
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('validates resolved author identities and their input order', async () => {
    const first = 'a'.repeat(40)
    const second = 'b'.repeat(64)
    const invoke = vi.fn()
    installWryBridge({ invoke })
    const client = new BackendClient()
    const entry = (oid: string) => ({
      oid,
      identity: 'Test <test@example.invalid> 100 +0000',
    })
    invoke.mockResolvedValueOnce({
      resolved: [first, second, first],
      authors: [entry(first), entry(second)],
    })
    await expect(
      client.repositoryAuthors('/repo', [first.toUpperCase(), second, first])
    ).resolves.toEqual([entry(first), entry(second)])
    invoke.mockResolvedValueOnce({
      resolved: [second, first],
      authors: [entry(second), entry(first)],
    })
    await expect(
      client.repositoryAuthors('/repo', [first, second])
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce({
      resolved: [first, second],
      authors: [entry(second), entry(first)],
    })
    await expect(
      client.repositoryAuthors('/repo', [first, second])
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })
})
