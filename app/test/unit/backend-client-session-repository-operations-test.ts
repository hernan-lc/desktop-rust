import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'
import { installWryBridge } from '../helpers/backend-client-session'

describe('backend client session repository-operations', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, '__desktop')
  })

  it('validates tag mutation outcomes without retrying uncertain requests', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ code: 0, stdout: '', stderr: '' })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    const operation = {
      method: 'tag_create_annotated' as const,
      name: 'release',
      target: 'a'.repeat(40),
    }
    await expect(
      client.mutateRepositoryTag('/repo', operation)
    ).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'tag_mutation',
          repository_path: '/repo',
          operation,
        },
      })
    )
    invoke.mockResolvedValueOnce({
      code: 1,
      stdout: '',
      stderr: 'tag already exists',
    })
    await expect(
      client.mutateRepositoryTag('/repo', operation)
    ).rejects.toThrow('tag already exists')
    invoke.mockResolvedValueOnce({ code: '0' })
    await expect(
      client.mutateRepositoryTag('/repo', operation)
    ).rejects.toThrow('uncertain')
    await expect(
      client.mutateRepositoryTag('/repo', { ...operation, target: '\0' })
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('validates typed history pagination and responses', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => 'YQ==')
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryRendererHistory('/repo', 'HEAD', 10, 2, false, true)
    ).resolves.toBe('YQ==')
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo',
        method: 'renderer_history',
        commitish: 'HEAD',
        limit: 10,
        skip: 2,
        first_parent: false,
        exclude_remotes: true,
      })
    )
    await expect(
      client.repositoryRendererHistory('/repo', 'HEAD', -1, 0, false, false)
    ).rejects.toMatchObject({ code: 'invalid_request' })
    invoke.mockResolvedValueOnce('bad!')
    await expect(
      client.repositoryRendererHistory('/repo', 'HEAD', 1, 0, false, false)
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates native worktree paths and state', async () => {
    const entry = {
      path: { bytes: [...Buffer.from('/repo')] },
      head: 'abc',
      branch: 'refs/heads/main',
      detached: false,
      locked: null,
      prunable: null,
      main: true,
      bare: false,
    }
    const invoke = vi.fn(async (): Promise<unknown> => [entry])
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryWorktrees('/repo')).resolves.toEqual([
      {
        path: '/repo',
        head: 'abc',
        branch: 'refs/heads/main',
        isDetached: false,
        type: 'main',
        isLocked: false,
        isPrunable: false,
      },
    ])
    await expect(
      client.repositoryWorktrees('/repo/.git/worktrees/missing', true)
    ).resolves.toEqual([
      {
        path: '/repo',
        head: 'abc',
        branch: 'refs/heads/main',
        isDetached: false,
        type: 'main',
        isLocked: false,
        isPrunable: false,
      },
    ])
    expect(invoke).toHaveBeenLastCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        method: 'worktrees_from_git_dir',
        repository_path: '/repo/.git/worktrees/missing',
      })
    )
    invoke.mockResolvedValueOnce([{ ...entry, path: { bytes: [255] } }])
    await expect(client.repositoryWorktrees('/repo')).rejects.toMatchObject({
      code: 'unsupported_path',
    })
    invoke.mockResolvedValueOnce([{ ...entry, main: false }])
    await expect(client.repositoryWorktrees('/repo')).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })

  it('reviews conflict sides and uses the reviewed native resolution', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null)
    installWryBridge({ invoke })
    const client = new BackendClient()
    const basis = 'a'.repeat(64)
    invoke
      .mockResolvedValueOnce({
        basis,
        stages: [{ stage: 1 }, { stage: 2 }, { stage: 3 }],
      })
      .mockResolvedValueOnce({
        code: 0,
        undo_id: '12345678-1234-1234-1234-123456789abc',
      })
    await client.repositoryResolveManualConflict('/repo', 'file', 'theirs', {
      ours: true,
      theirs: true,
    })
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo',
          operation: { method: 'conflict_detail', path: 'file' },
        },
      })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo',
          operation: {
            method: 'resolve_conflict',
            path: 'file',
            basis,
            choice: 'theirs',
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      basis,
      stages: [{ stage: 1 }, { stage: 2 }],
    })
    await expect(
      client.repositoryResolveManualConflict('/repo', 'file', 'theirs', {
        ours: true,
        theirs: true,
      })
    ).rejects.toMatchObject({ code: 'conflict_changed', retryable: false })
    expect(invoke).toHaveBeenCalledTimes(3)
  })

  it('stages reviewed edited conflicts and never retries uncertain outcomes', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null)
    installWryBridge({ invoke })
    const client = new BackendClient()
    const basis = 'b'.repeat(64)
    invoke
      .mockResolvedValueOnce({ basis, stages: [{ stage: 1 }, { stage: 2 }] })
      .mockRejectedValueOnce({
        code: 'cancelled',
        message: 'interrupted',
        retryable: true,
      })
    await expect(
      client.repositoryResolveManualConflict('/repo', 'file', 'edited', {
        ours: true,
        theirs: false,
      })
    ).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('recovery history'),
    })
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo',
          operation: {
            method: 'stage_conflict',
            path: 'file',
            basis,
            allow_markers: true,
          },
        },
      })
    )
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('uses certified native discard and returns its undo capability', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null)
    installWryBridge({ invoke })
    const client = new BackendClient()
    const selection = { basis: 'diff-basis', lines: [1] }
    const id = '12345678-1234-1234-1234-123456789abc'
    invoke
      .mockResolvedValueOnce({ basis: 'a'.repeat(64) })
      .mockResolvedValueOnce({ code: 0, undo_id: id })
      .mockResolvedValueOnce({ code: 0 })
    await expect(
      client.repositoryDiscardSelection('/repo-a', 'file', selection)
    ).resolves.toBe(id)
    await client.undoRepositoryDiscard('/repo-a', id)
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo-a',
          operation: {
            method: 'discard_preview',
            path: 'file',
            scope: 'working_tree',
            selection,
          },
        },
      })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo-a',
          operation: {
            method: 'discard',
            path: 'file',
            scope: 'working_tree',
            selection,
            basis: 'a'.repeat(64),
          },
        },
      })
    )
    expect(invoke).toHaveBeenNthCalledWith(
      3,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo-a',
          operation: { method: 'undo_discard', undo_id: id },
        },
      })
    )
  })

  it('never submits a discard with an invalid preview', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => ({ basis: 'bad' }))
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryDiscardSelection('/repo-a', 'file', {
        basis: 'diff-basis',
        lines: [1],
      })
    ).rejects.toMatchObject({ code: 'invalid_response' })
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('does not replay an interrupted backup deletion', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => {
      throw { code: 'cancelled', message: 'interrupted', retryable: true }
    })
    installWryBridge({ invoke })
    const client = new BackendClient()
    const id = '12345678-1234-1234-1234-123456789abc'
    await expect(
      client.forgetRepositoryDiscard('/repo-a', id)
    ).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
      message: expect.stringContaining('inspect recovery history'),
    })
    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo-a',
          operation: { method: 'forget_discard', undo_id: id },
        },
      })
    )
  })

  it('validates and submits a reviewed multi-file discard', async () => {
    const id = '12345678-1234-1234-1234-123456789abc'
    const invoke = vi.fn(async (): Promise<unknown> => null)
    installWryBridge({ invoke })
    const client = new BackendClient()
    invoke
      .mockResolvedValueOnce({
        basis: 'b'.repeat(64),
        files: [{ path: 'new' }, { path: { bytes: [111, 108, 100] } }],
      })
      .mockResolvedValueOnce({ code: 0, undo_id: id })
    const review = await client.repositoryDiscardBatchPreview('/repo', ['new'])
    expect(review).toEqual({ basis: 'b'.repeat(64), files: ['new', 'old'] })
    await expect(
      client.repositoryDiscardBatch('/repo', ['new'], review.basis)
    ).resolves.toBe(id)
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'desktop.backend.git_info',
      expect.objectContaining({
        operation: {
          type: 'reviewed_discard',
          repository_path: '/repo',
          operation: {
            method: 'discard_batch',
            paths: ['new'],
            basis: 'b'.repeat(64),
          },
        },
      })
    )
    invoke.mockResolvedValueOnce({
      basis: 'b'.repeat(64),
      files: [{ path: 'other' }],
    })
    await expect(
      client.repositoryDiscardBatchPreview('/repo', ['new'])
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates discard history before presenting recovery actions', async () => {
    const id = '12345678-1234-1234-1234-123456789abc'
    const invoke = vi.fn(
      async (): Promise<unknown> => [
        {
          id,
          state: 'prepared',
          created_ns: 1_700_000_000_000_000_000,
          purpose: 'discard',
          files: [{ display_path: 'file' }],
          lfs_payloads_unavailable: 0,
        },
      ]
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.repositoryDiscardHistory('/repo-a')).resolves.toEqual([
      {
        id,
        state: 'prepared',
        createdMs: 1_700_000_000_000,
        purpose: 'discard',
        files: ['file'],
        unavailableLfs: 0,
      },
    ])
    invoke.mockResolvedValueOnce([
      { id, state: 'invalid', created_ns: 0, error: 'private data' },
    ])
    await expect(client.repositoryDiscardHistory('/repo-a')).resolves.toEqual([
      {
        id,
        state: 'invalid',
        createdMs: 0,
        purpose: 'unknown',
        files: [],
        unavailableLfs: 0,
      },
    ])
    invoke.mockResolvedValueOnce([
      {
        id,
        state: 'applied',
        created_ns: 0,
        purpose: 'discard',
        files: [{ display_path: 4 }],
        lfs_payloads_unavailable: 0,
      },
    ])
    await expect(
      client.repositoryDiscardHistory('/repo-a')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates ahead and behind counts', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({ ahead: 3, behind: 2 })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryAheadBehind('/repo-a', 'main...topic')
    ).resolves.toEqual({ ahead: 3, behind: 2 })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo-a',
        method: 'ahead_behind',
        range: 'main...topic',
      })
    )
    for (const value of [
      { ahead: -1, behind: 1 },
      { ahead: 1.5, behind: 1 },
      { ahead: Number.MAX_SAFE_INTEGER + 1, behind: 1 },
      { ahead: 1, behind: '2' },
    ]) {
      invoke.mockResolvedValueOnce(value)
      await expect(
        client.repositoryAheadBehind('/repo-a', 'main...topic')
      ).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('validates typed branch enumeration responses', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => [
        {
          ref: 'refs/heads/main',
          name: 'main',
          upstream: null,
          upstream_ref: null,
          current: true,
          oid: 'abc',
        },
      ]
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.repositoryBranches('/repo-a', ['refs/heads'])
    ).resolves.toMatchObject([{ name: 'main' }])
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo-a',
        method: 'branch_enumeration',
        prefixes: ['refs/heads'],
      })
    )
    invoke.mockResolvedValueOnce([
      {
        ref: 'refs/heads/main',
        name: 'main',
        upstream: null,
        upstream_ref: null,
        current: true,
        oid: 42,
      },
    ])
    await expect(
      client.repositoryBranches('/repo-a', [])
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('validates merged and point-at branch responses', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => [{ ref: 'refs/heads/topic', oid: 'abc' }]
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.mergedRepositoryBranches('/repo-a', 'main')
    ).resolves.toEqual([{ ref: 'refs/heads/topic', oid: 'abc' }])
    invoke.mockResolvedValueOnce([{ ref: 'refs/heads/topic', oid: null }])
    await expect(
      client.mergedRepositoryBranches('/repo-a', 'main')
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce(null)
    await expect(
      client.branchesPointingAt('/repo-a', 'missing')
    ).resolves.toBeNull()
    invoke.mockResolvedValueOnce(['topic', 42])
    await expect(
      client.branchesPointingAt('/repo-a', 'HEAD')
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('rejects unscoped Copilot requests in the desktop shell', async () => {
    const invoke = vi.fn()
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(client.copilotCreateSession()).rejects.toMatchObject({
      code: 'unsupported',
    })
    await expect(client.copilotCloseSession('session-1')).rejects.toMatchObject(
      { code: 'unsupported' }
    )
    expect(invoke).not.toHaveBeenCalled()
  })

  it('forwards the chosen model, effort and timeout for commit generation', async () => {
    const invoke = vi.fn(async () => ({
      summary: 'fix: example',
      description: 'Example',
      basis: 'staged_diff',
    }))
    installWryBridge({ invoke })
    const client = new BackendClient()
    await client.copilotGenerateForRepository('/repo-a', {
      paths: ['selected.txt'],
      remove_paths: ['old-name.txt'],
      source: 'working_tree',
      partial_selections: [
        {
          path: 'partial.txt',
          original_path: 'old-partial.txt',
          basis: 'reviewed',
          lines: [1, 2],
        },
      ],
      amend_head: 'abc123',
      expected_head: { ref: 'refs/heads/main', sha: 'abc123' },
      rule_descriptions: ['Include an issue number'],
      account: { host: 'github.com', login: 'AliceCase', id: 42 },
      model: 'selected-model',
      reasoning_effort: 'high',
      timeout_ms: 10000,
      provider: {
        type: 'azure',
        baseUrl: 'https://example.invalid',
        bearerToken: 'synthetic-provider-token',
        azure: { apiVersion: '2025-01-01' },
      },
    })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.copilot',
      expect.objectContaining({
        repository_path: '/repo-a',
        operation: {
          method: 'copilot_generate_commit_message',
          paths: ['selected.txt'],
          remove_paths: ['old-name.txt'],
          source: 'working_tree',
          partial_selections: [
            {
              path: 'partial.txt',
              original_path: 'old-partial.txt',
              basis: 'reviewed',
              lines: [1, 2],
            },
          ],
          amend_head: 'abc123',
          expected_head: { ref: 'refs/heads/main', sha: 'abc123' },
          rule_descriptions: ['Include an issue number'],
          account: { host: 'github.com', login: 'AliceCase', id: 42 },
          model: 'selected-model',
          reasoning_effort: 'high',
          timeout_ms: 10000,
          provider: {
            type: 'azure',
            baseUrl: 'https://example.invalid',
            bearerToken: 'synthetic-provider-token',
            azure: { apiVersion: '2025-01-01' },
          },
        },
        request_id: expect.any(String),
        deadline_ms: 170000,
      })
    )
  })

  it('requests a HEAD-based preview for a byte-preserving path', async () => {
    const invoke = vi.fn(async () => ({
      path: { bytes: [102, 255] },
      basis: 'reviewed',
      kind: 'text',
      can_select: true,
      hunks: [],
    }))
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.copilotCommitDiffForRepository(
        '/repo-a',
        { bytes: [102, 255] },
        {},
        'old-file'
      )
    ).resolves.toMatchObject({ basis: 'reviewed' })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.copilot',
      expect.objectContaining({
        repository_path: '/repo-a',
        operation: {
          method: 'copilot_commit_diff_detail',
          path: { bytes: [102, 255] },
          original_path: 'old-file',
        },
        request_id: expect.any(String),
        deadline_ms: 170000,
      })
    )
  })

  it('rejects malformed scoped Copilot responses', async () => {
    const invoke = vi.fn(
      async (): Promise<unknown> => ({
        path: { bytes: [256] },
        basis: 'reviewed',
        kind: 'text',
        can_select: true,
        hunks: [],
      })
    )
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.copilotCommitDiffForRepository('/repo-a', 'bad')
    ).rejects.toMatchObject({ code: 'invalid_response' })
    invoke.mockResolvedValueOnce({
      summary: '',
      description: 'bad',
      basis: 'staged_diff',
    })
    await expect(
      client.copilotGenerateForRepository('/repo-a', {
        account: { host: 'github.com', login: 'AliceCase', id: 42 },
      })
    ).rejects.toMatchObject({ code: 'invalid_response', retryable: false })
  })

  it('scopes and cancels a native Copilot request without replaying it', async () => {
    const invoke = vi.fn(
      (_channel: string, _request: { request_id: string }) =>
        new Promise(() => {})
    )
    const send = vi.fn()
    installWryBridge({ invoke, send })
    const client = new BackendClient()
    const controller = new AbortController()
    const pending = client.copilotGenerateForRepository(
      '/repo-a',
      {
        account: { host: 'github.com', login: 'Alice', id: 42 },
        timeout_ms: 300_000,
      },
      { signal: controller.signal }
    )
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.copilot',
      expect.objectContaining({
        repository_path: '/repo-a',
        operation: {
          method: 'copilot_generate_commit_message',
          paths: [],
          account: { host: 'github.com', login: 'Alice', id: 42 },
          timeout_ms: 300_000,
        },
        request_id: expect.any(String),
        deadline_ms: 330_000,
      })
    )
    const request = invoke.mock.calls[0][1] as { request_id: string }
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
    })
    expect(send).toHaveBeenCalledWith('desktop.backend.cancel', {
      request_id: request.request_id,
    })
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('requests read-only state for the explicitly selected repository', async () => {
    const invoke = vi.fn(async () => ({ root: '/repo-a' }))
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.readRepositoryState('/repo-a', 'snapshot')
    ).resolves.toEqual({ root: '/repo-a' })
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo-a',
        method: 'snapshot',
        request_id: expect.any(String),
        deadline_ms: 60000,
      })
    )
    expect(client.capabilities().cancel).toBe(true)
    await expect(
      client.request('other', {}, { signal: new AbortController().signal })
    ).rejects.toMatchObject({ code: 'unsupported' })
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('passes the untracked mode through to the byte-preserving status operation', async () => {
    const records = [{ kind: 'entry', path: { bytes: [255] } }]
    const invoke = vi.fn(async () => records)
    installWryBridge({ invoke })
    const client = new BackendClient()
    await expect(
      client.detailedRepositoryStatus('/repo-a', false)
    ).resolves.toEqual(records)
    expect(invoke).toHaveBeenCalledWith(
      'desktop.backend.read',
      expect.objectContaining({
        repository_path: '/repo-a',
        method: 'status_detailed',
        include_untracked: false,
        request_id: expect.any(String),
        deadline_ms: 60000,
      })
    )
  })

  it('cancels the matching read and removes its abort listener after completion', async () => {
    let complete!: (value: unknown) => void
    const invoke = vi.fn(
      (
        _channel: string,
        _params: { request_id: string; deadline_ms: number }
      ) =>
        new Promise(resolve => {
          complete = resolve
        })
    )
    const send = vi.fn()
    installWryBridge({ invoke, send })
    const client = new BackendClient()
    const controller = new AbortController()
    const result = client.detailedRepositoryStatus('/repo-a', true, {
      signal: controller.signal,
      deadlineMs: 5000,
    })
    const request = invoke.mock.calls[0][1]
    expect(request.deadline_ms).toBe(5000)
    controller.abort()
    await expect(result).rejects.toMatchObject({ code: 'cancelled' })
    expect(send).toHaveBeenCalledWith('desktop.backend.cancel', {
      request_id: request.request_id,
    })
    complete([])

    const second = new AbortController()
    const done = client.detailedRepositoryStatus('/repo-a', true, {
      signal: second.signal,
    })
    complete([])
    await expect(done).resolves.toEqual([])
    second.abort()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not dispatch a pre-cancelled read and cancels on deadline', async () => {
    vi.useFakeTimers()
    try {
      const invoke = vi.fn(() => new Promise(() => {}))
      const send = vi.fn()
      installWryBridge({ invoke, send })
      const client = new BackendClient()
      const controller = new AbortController()
      controller.abort()
      await expect(
        client.detailedRepositoryStatus('/repo-a', true, {
          signal: controller.signal,
        })
      ).rejects.toMatchObject({ code: 'cancelled' })
      expect(invoke).not.toHaveBeenCalled()
      const result = client.detailedRepositoryStatus('/repo-a', true, {
        deadlineMs: 10,
      })
      const rejected = expect(result).rejects.toMatchObject({
        code: 'ETIMEDOUT',
      })
      vi.advanceTimersByTime(10)
      await rejected
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not claim cancellation when the host only has protocol fallback', async () => {
    const invoke = vi.fn(async () => [])
    installWryBridge({ invoke, supportsCancellation: () => false })
    const client = new BackendClient()
    expect(client.capabilities().cancel).toBe(false)
    await expect(
      client.detailedRepositoryStatus('/repo-a', true, {
        signal: new AbortController().signal,
      })
    ).rejects.toMatchObject({ code: 'unsupported' })
    expect(invoke).not.toHaveBeenCalled()
  })
})
