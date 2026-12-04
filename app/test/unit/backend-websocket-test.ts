import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackendClient } from '../../src/backend/client'

class FakeSocket {
  static readonly OPEN = 1
  static instances: FakeSocket[] = []
  readonly sent: Array<Record<string, unknown>> = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(readonly url: string) {
    FakeSocket.instances.push(this)
  }
  send(value: string): void {
    this.sent.push(JSON.parse(value))
  }
  open(): void {
    this.readyState = 1
    this.onopen?.()
  }
  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) })
  }
  disconnect(code = 1006): void {
    this.readyState = 3
    this.onclose?.({ code })
  }
  close(): void {
    this.disconnect(1000)
  }
}

const ready = {
  ready: true,
  version: 3,
  capabilities: { cancel: true, max_pending: 32 },
}
const clients: BackendClient[] = []

function client(): BackendClient {
  const value = new BackendClient()
  clients.push(value)
  return value
}

async function connected(): Promise<{
  client: BackendClient
  socket: FakeSocket
}> {
  const value = client()
  const pending = value.waitReady()
  const socket = FakeSocket.instances.at(-1)!
  socket.open()
  expect(socket.sent[0]).toEqual({ token: 'secret' })
  socket.message(ready)
  await pending
  return { client: value, socket }
}

describe('WebSocket backend transport', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.instances = []
    sessionStorage.clear()
    Reflect.deleteProperty(window, '__desktop')
    window.history.replaceState(null, '', '/#token=secret')
    vi.stubGlobal('WebSocket', FakeSocket)
  })
  afterEach(() => {
    for (const value of clients.splice(0)) value.close()
    Reflect.deleteProperty(window, '__desktop')
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('routes hooks shell environment capture through the host operation', async () => {
    const { client: value, socket } = await connected()
    const pending = value.shellEnvironment('/tmp/repository', 'git-bash')
    const sent = socket.sent.at(-1)!
    expect(sent).toMatchObject({
      method: 'renderer_shell_env',
      cwd: '/tmp/repository',
      shell_kind: 'git-bash',
    })
    socket.message({
      id: sent.id,
      result: {
        kind: 'success',
        env: { PATH: '/usr/bin', EMPTY: '', UNICODE: '☃' },
      },
    })
    await expect(pending).resolves.toEqual({
      kind: 'success',
      env: { PATH: '/usr/bin', EMPTY: '', UNICODE: '☃' },
    })
  })

  it('routes Copilot app handoff through the scoped host operation', async () => {
    const { client: value, socket } = await connected()
    const pending = value.openCopilotApp(
      '/opt/Copilot/github',
      '/tmp/repository'
    )
    const sent = socket.sent.at(-1)!
    expect(sent).toMatchObject({
      method: 'open_copilot_app',
      executable: '/opt/Copilot/github',
      repository_path: '/tmp/repository',
    })
    socket.message({
      id: sent.id,
      result: { kind: 'success', message: '' },
    })
    await expect(pending).resolves.toEqual({ kind: 'success', message: '' })
  })

  it('rejects malformed Copilot app handoff responses', async () => {
    const { client: value, socket } = await connected()
    const pending = value.openCopilotApp(
      '/opt/Copilot/github',
      '/tmp/repository'
    )
    const sent = socket.sent.at(-1)!
    socket.message({
      id: sent.id,
      result: { kind: 'sometimes', message: '' },
    })
    await expect(pending).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('rejects malformed hooks shell environment entries', async () => {
    const { client: value, socket } = await connected()
    const pending = value.shellEnvironment()
    const sent = socket.sent.at(-1)!
    socket.message({
      id: sent.id,
      result: { kind: 'success', env: { BAD: null } },
    })
    await expect(pending).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('routes Copilot runtime probes through the host operation', async () => {
    const { client: value, socket } = await connected()
    const pending = value.copilotProbe('/runtime')
    const sent = socket.sent.at(-1)!
    expect(sent).toMatchObject({
      method: 'copilot_probe',
      runtime_root: '/runtime',
    })
    const capability = {
      available: true,
      reason: 'runtime at /runtime/copilot-runtime',
      runtime_path: '/runtime/copilot-runtime',
      sdk_version: '1.0.27-preview.1',
      min_protocol_version: 3,
    }
    socket.message({ id: sent.id, result: capability })
    await expect(pending).resolves.toEqual(capability)
  })

  it('rejects malformed Copilot runtime probe responses', async () => {
    const { client: value, socket } = await connected()
    const pending = value.copilotProbe()
    const sent = socket.sent.at(-1)!
    socket.message({
      id: sent.id,
      result: { available: 'yes', reason: '', sdk_version: '' },
    })
    await expect(pending).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('routes Copilot model and quota metadata through host operations', async () => {
    const account = { host: 'github.com', login: 'monalisa', id: 42 }
    const { client: value, socket } = await connected()
    const models = value.copilotListModels(account)
    const modelsRequest = socket.sent.at(-1)!
    expect(modelsRequest).toMatchObject({
      method: 'copilot_list_models',
      account,
    })
    socket.message({
      id: modelsRequest.id,
      result: { models: [{ id: 'model-a' }] },
    })
    await expect(models).resolves.toEqual([{ id: 'model-a' }])

    const quota = value.copilotQuotaSnapshots(account)
    const quotaRequest = socket.sent.at(-1)!
    expect(quotaRequest).toMatchObject({
      method: 'copilot_quota_snapshots',
      account,
    })
    socket.message({
      id: quotaRequest.id,
      result: { quotaSnapshots: { chat: { usedRequests: 2 } } },
    })
    await expect(quota).resolves.toEqual({ chat: { usedRequests: 2 } })
  })

  it('routes commit events only to the pending owning request', async () => {
    const { client: value, socket } = await connected()
    const first = vi.fn()
    const second = vi.fn()
    const global = vi.fn()
    const unsubscribe = value.subscribe('commit_output', global)
    const pendingFirst = value.request('first', {}, { onCommitEvent: first })
    const pendingSecond = value.request('second', {}, { onCommitEvent: second })
    const firstId = socket.sent.at(-2)!.id
    const secondId = socket.sent.at(-1)!.id
    socket.message({
      event: 'commit_output',
      request_id: firstId,
      checkpoint_id: 'same',
      stream: 'stderr',
      data: 'aGk=',
    })
    socket.message({
      event: 'commit_hook_progress',
      request_id: secondId,
      checkpoint_id: 'same',
      hook_name: 'pre-commit',
      status: 'started',
    })
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(global).not.toHaveBeenCalled()
    socket.message({ id: firstId, result: {} })
    await pendingFirst
    socket.message({
      event: 'commit_output',
      request_id: firstId,
      checkpoint_id: 'same',
      stream: 'stderr',
      data: 'aGk=',
    })
    expect(first).toHaveBeenCalledTimes(1)
    socket.message({ id: secondId, result: {} })
    await pendingSecond
    unsubscribe()
  })

  it('forwards validated assisted hook progress only to the owning request', async () => {
    const { client: value, socket } = await connected()
    const onHookProgress = vi.fn()
    const pending = value.repositoryAssistedCommitCreate('/repo', 'message', {
      skipHooks: false,
      signOff: false,
      allowEmpty: false,
      onHookProgress,
    })
    const id = socket.sent.at(-1)!.id
    const base = {
      event: 'commit_hook_progress',
      checkpoint_id: '12345678-1234-4234-8234-123456789abc',
      hook_name: 'pre-commit',
    }
    socket.message({ ...base, request_id: Number(id) + 1, status: 'started' })
    socket.message({ ...base, request_id: id, status: 'invalid' })
    socket.message({ ...base, request_id: id, status: 'started' })
    socket.message({ ...base, request_id: id, status: 'finished' })
    socket.message({
      id,
      result: { code: 0, stdout_base64: '', stderr_base64: '' },
    })
    await pending
    expect(onHookProgress.mock.calls).toEqual([
      [{ hookName: 'pre-commit', status: 'started' }],
      [{ hookName: 'pre-commit', status: 'finished' }],
    ])
  })

  it('keeps an assisted commit request pending after host cancellation is requested', async () => {
    const { client: value, socket } = await connected()
    const controller = new AbortController()
    const pending = value.repositoryAssistedCommitCreate('/repo', 'message', {
      skipHooks: false,
      signOff: false,
      allowEmpty: false,
      signal: controller.signal,
    })
    let settled = false
    void pending.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    const id = socket.sent.at(-1)!.id as number
    controller.abort()
    const cancellation = socket.sent.find(
      message => message.method === 'cancel'
    )
    expect(cancellation).toMatchObject({ method: 'cancel', request_id: id })
    socket.message({ id: cancellation!.id, result: null })
    for (let index = 0; index < 10; index++) {
      await Promise.resolve()
    }
    expect(settled).toBe(false)
    socket.message({ id, error: 'cancelled', error_code: 'cancelled' })
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    expect(settled).toBe(true)
  })

  it('routes one assisted hook decision to its owning request', async () => {
    const { client: value, socket } = await connected()
    const onHookFailure = vi.fn(async () => 'ignore' as const)
    const pending = value.repositoryAssistedCommitCreate('/repo', 'message', {
      skipHooks: false,
      signOff: false,
      allowEmpty: false,
      onHookFailure,
    })
    const id = socket.sent.at(-1)!.id as number
    const decisionId = '12345678-1234-4234-8234-123456789abc'
    const event = {
      event: 'hook_decision',
      decision_id: decisionId,
      hook_name: 'commit-msg',
      output: 'aGk=',
    }
    socket.message({ ...event, request_id: id + 1 })
    socket.message({ ...event, request_id: id })
    socket.message({ ...event, request_id: id })
    const decisions = () =>
      socket.sent.filter(message => message.method === 'hook_decision')
    await vi.waitFor(() => expect(decisions()).toHaveLength(1))
    expect(decisions()[0]).toMatchObject({
      request_id: id,
      decision_id: decisionId,
      ignore_failure: true,
    })
    expect(onHookFailure.mock.calls).toEqual([
      ['commit-msg', Uint8Array.from([104, 105])],
    ])
    socket.message({
      id,
      result: { code: 0, stdout_base64: '', stderr_base64: '' },
    })
    await pending
    expect(decisions()).toHaveLength(1)
  })

  it('rejects malformed assisted hook decisions and ignores late replies', async () => {
    const { client: value, socket } = await connected()
    let settle: (choice: 'abort' | 'ignore') => void = () => {}
    const onHookFailure = vi.fn()
    onHookFailure.mockRejectedValueOnce(new Error('declined'))
    onHookFailure.mockImplementationOnce(
      () =>
        new Promise<'abort' | 'ignore'>(resolve => {
          settle = resolve
        })
    )
    const pending = value.repositoryAssistedCommitCreate('/repo', 'message', {
      skipHooks: false,
      signOff: false,
      allowEmpty: false,
      onHookFailure,
    })
    const id = socket.sent.at(-1)!.id as number
    const event = (decisionId: string, hookName: string, output: string) => ({
      event: 'hook_decision',
      request_id: id,
      decision_id: decisionId,
      hook_name: hookName,
      output,
    })
    socket.message(
      event('22345678-1234-4234-8234-123456789abc', 'post-commit', 'aGk=')
    )
    socket.message(
      event('32345678-1234-4234-8234-123456789abc', 'commit-msg', 'not-base64!')
    )
    socket.message(
      event('42345678-1234-4234-8234-123456789abc', 'commit-msg', 'aGk=')
    )
    socket.message(
      event('52345678-1234-4234-8234-123456789abc', 'commit-msg', 'aGk=')
    )
    const decisions = () =>
      socket.sent.filter(message => message.method === 'hook_decision')
    await vi.waitFor(() => expect(decisions()).toHaveLength(3))
    expect(decisions().map(message => message.ignore_failure)).toEqual([
      false,
      false,
      false,
    ])
    expect(onHookFailure).toHaveBeenCalledTimes(2)
    socket.message({
      id,
      result: { code: 0, stdout_base64: '', stderr_base64: '' },
    })
    await pending
    settle('ignore')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(decisions()).toHaveLength(3)
  })

  it('sends typed ref-lock context reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const expected = 'a'.repeat(40)
    const pending = value.repositoryRefLockContext(
      '/repo',
      'refs/heads/main',
      expected
    )
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'ref_lock_context',
      reference: 'refs/heads/main',
      expected_value: expected,
      repository_path: '/repo',
    })
    socket.message({
      id: 1,
      result: {
        paths: ['/repo/.git/HEAD', '/repo/.git/refs/heads/main'],
        matches: true,
      },
    })
    await expect(pending).resolves.toEqual({
      paths: ['/repo/.git/HEAD', '/repo/.git/refs/heads/main'],
      matches: true,
    })

    const invalid = value.repositoryRefLockContext('/repo', 'HEAD', expected)
    socket.message({ id: 2, result: { paths: 'not-an-array', matches: true } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends the exact WebSocket branch deletion wire payloads', async () => {
    const { client: value, socket } = await connected()
    const oid = 'b'.repeat(40)
    const basis = 'a'.repeat(64)
    const receiptId = '12345678-1234-4234-8234-123456789abc'
    const pending = value.deleteRepositoryBranch('/repo', 'feature', oid)
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'delete_branch_preview',
      repository_path: '/repo',
      name: 'refs/heads/feature',
      to_checkout: null,
      upstream: null,
    })
    socket.message({
      id: 1,
      result: {
        basis,
        branch: { ref: 'refs/heads/feature', oid },
        current: false,
        checkout: null,
        in_use_worktree: null,
      },
    })
    for (let i = 0; i < 10 && socket.sent.length < 3; i++) {
      await Promise.resolve()
    }
    expect(socket.sent[2]).toEqual({
      id: 2,
      method: 'delete_branch',
      repository_path: '/repo',
      name: 'refs/heads/feature',
      to_checkout: null,
      upstream: null,
      basis,
      ref_only: true,
      force: true,
    })
    socket.message({
      id: 2,
      result: {
        code: 0,
        receipt_id: receiptId,
        backup_ref: `refs/desktop/deleted-branches/${receiptId}`,
      },
    })
    await expect(pending).resolves.toBeUndefined()
  })

  it('sends typed assisted-commit safety reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitSafety('/repo')
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_safety',
      repository_path: '/repo',
    })
    socket.message({ id: 1, result: { kind: 'ok' } })
    await expect(pending).resolves.toEqual({ kind: 'ok' })
    const invalid = value.repositoryAssistedCommitSafety('/repo')
    socket.message({ id: 2, result: { kind: 'invalid' } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends typed assisted-commit configuration reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitConfig('/repo')
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_config',
      repository_path: '/repo',
    })
    socket.message({
      id: 1,
      result: {
        entries: [
          {
            section: 'branch',
            subsection: 'main',
            name: 'remote',
            value: 'origin',
          },
        ],
      },
    })
    await expect(pending).resolves.toEqual([
      {
        section: 'branch',
        subsection: 'main',
        name: 'remote',
        value: 'origin',
      },
    ])

    const invalid = value.repositoryAssistedCommitConfig('/repo')
    socket.message({ id: 2, result: { entries: [{ section: 1 }] } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends typed assisted push configuration reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitPushConfiguration('/repo', {
      GIT_CONFIG: undefined,
      GIT_CONFIG_GLOBAL: '/tmp/global-config',
    })
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_push_config',
      repository_path: '/repo',
      environment: {
        GIT_CONFIG: null,
        GIT_CONFIG_GLOBAL: '/tmp/global-config',
      },
    })
    socket.message({
      id: 1,
      result: {
        entries: [
          {
            origin: 'file:/repo/.git/config',
            key: 'branch.main.remote',
            value: 'origin',
          },
        ],
      },
    })
    await expect(pending).resolves.toEqual([
      {
        origin: 'file:/repo/.git/config',
        key: 'branch.main.remote',
        value: 'origin',
      },
    ])

    const invalid = value.repositoryAssistedCommitPushConfiguration('/repo')
    socket.message({
      id: 2,
      result: { entries: [{ key: 'branch.main.remote' }] },
    })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends typed assisted configuration value reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitConfigValues(
      '/repo',
      'branch.main.remote',
      { GIT_CONFIG_GLOBAL: '/tmp/global-config' }
    )
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_config_values',
      repository_path: '/repo',
      key: 'branch.main.remote',
      environment: { GIT_CONFIG_GLOBAL: '/tmp/global-config' },
    })
    socket.message({ id: 1, result: { values: ['origin'] } })
    await expect(pending).resolves.toEqual(['origin'])

    const invalid = value.repositoryAssistedCommitConfigValues(
      '/repo',
      'branch.main.remote'
    )
    socket.message({ id: 2, result: { values: [null] } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends typed assisted remote push URL reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitRemotePushUrls(
      '/repo',
      'origin',
      true,
      { GIT_CONFIG_PARAMETERS: '-c remote.origin.url=https://example.invalid' }
    )
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_remote_push_urls',
      repository_path: '/repo',
      remote: 'origin',
      all: true,
      environment: {
        GIT_CONFIG_PARAMETERS: '-c remote.origin.url=https://example.invalid',
      },
    })
    socket.message({
      id: 1,
      result: { exit_code: 0, stdout: 'https://example.invalid\n', stderr: '' },
    })
    await expect(pending).resolves.toEqual({
      exitCode: 0,
      stdout: 'https://example.invalid\n',
      stderr: '',
    })

    const invalid = value.repositoryAssistedCommitRemotePushUrls(
      '/repo',
      'origin',
      false
    )
    socket.message({ id: 2, result: { exit_code: 1, stdout: '', stderr: '' } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends typed assisted config path and ref format reads', async () => {
    const { client: value, socket } = await connected()
    const pathPending = value.repositoryAssistedCommitConfigPath(
      '/repo',
      'GIT_CONFIG_GLOBAL',
      { GIT_CONFIG_GLOBAL: '/tmp/global-config' }
    )
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_config_path',
      repository_path: '/repo',
      variable: 'GIT_CONFIG_GLOBAL',
      environment: { GIT_CONFIG_GLOBAL: '/tmp/global-config' },
    })
    socket.message({ id: 1, result: { stdout: '/tmp/global-config\n' } })
    await expect(pathPending).resolves.toBe('/tmp/global-config\n')

    const formatPending = value.repositoryAssistedCommitRefFormat(
      '/repo',
      'refs/heads/main'
    )
    expect(socket.sent[2]).toEqual({
      id: 2,
      method: 'assisted_commit_ref_format',
      repository_path: '/repo',
      reference: 'refs/heads/main',
    })
    socket.message({ id: 2, result: { valid: true } })
    await expect(formatPending).resolves.toBe(true)
  })

  it('uploads staged configuration before reading values', async () => {
    const { client: value, socket } = await connected()
    const input = Buffer.from('[user]\n\temail = test@example.com\n')
    const pending = value.repositoryAssistedCommitStagedConfigValues(
      '/repo',
      'user.email',
      input,
      { GIT_CONFIG_NOSYSTEM: '1' }
    )
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'renderer_resolution_begin',
      repository_path: '/repo',
    })
    socket.message({
      id: 1,
      result: {
        kind: 'snapshot',
        id: '11111111-1111-4111-8111-111111111111',
        size: 0,
      },
    })
    for (let i = 0; i < 10 && socket.sent.length < 3; i++) {
      await Promise.resolve()
    }
    expect(socket.sent[2]).toEqual({
      id: 2,
      method: 'renderer_resolution_append',
      repository_path: '/repo',
      snapshot_id: '11111111-1111-4111-8111-111111111111',
      offset: 0,
      data: input.toString('base64'),
    })
    socket.message({ id: 2, result: { size: input.length } })
    for (let i = 0; i < 10 && socket.sent.length < 4; i++) {
      await Promise.resolve()
    }
    expect(socket.sent[3]).toEqual({
      id: 3,
      method: 'assisted_commit_staged_config_values',
      repository_path: '/repo',
      key: 'user.email',
      snapshot_id: '11111111-1111-4111-8111-111111111111',
      size: input.length,
      environment: { GIT_CONFIG_NOSYSTEM: '1' },
    })
    socket.message({ id: 3, result: { values: ['test@example.com'] } })
    await expect(pending).resolves.toEqual(['test@example.com'])
  })

  it('sends typed assisted-commit refs reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitRefs('/repo')
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_refs',
      repository_path: '/repo',
    })
    socket.message({
      id: 1,
      result: {
        refs: [
          {
            object_id: 'a'.repeat(40),
            name: 'refs/heads/main',
            target: null,
          },
        ],
      },
    })
    await expect(pending).resolves.toEqual([
      {
        objectId: 'a'.repeat(40),
        name: 'refs/heads/main',
        target: null,
      },
    ])

    const invalid = value.repositoryAssistedCommitRefs('/repo')
    socket.message({ id: 2, result: { refs: [{ object_id: 'bad' }] } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends typed assisted-commit index-entry reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitIndexEntries('/repo')
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_index_entries',
      repository_path: '/repo',
    })
    const entry = `100644 ${'a'.repeat(40)} 0\tfile\0`
    socket.message({
      id: 1,
      result: { entries_base64: Buffer.from(entry, 'utf8').toString('base64') },
    })
    await expect(
      pending.then(entries => entries.toString('utf8'))
    ).resolves.toBe(entry)

    const invalid = value.repositoryAssistedCommitIndexEntries('/repo')
    socket.message({ id: 2, result: { entries_base64: 1 } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('sends typed assisted-commit HEAD reads and validates their response', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryAssistedCommitHead('/repo')
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'assisted_commit_head',
      repository_path: '/repo',
    })
    socket.message({
      id: 1,
      result: {
        kind: 'ok',
        git_dir: '/repo/.git',
        worktree_root: '/repo',
        canonical_git_dir: '/repo/.git',
        canonical_worktree_root: '/repo',
        head_bytes_base64: Buffer.from('ref: refs/heads/main').toString(
          'base64'
        ),
        ref_format: 'files',
        ref: 'refs/heads/main',
        sha: 'a'.repeat(40),
      },
    })
    await expect(pending).resolves.toEqual({
      kind: 'ok',
      gitDir: '/repo/.git',
      worktreeRoot: '/repo',
      canonicalGitDir: '/repo/.git',
      canonicalWorktreeRoot: '/repo',
      headBytesBase64: Buffer.from('ref: refs/heads/main').toString('base64'),
      refFormat: 'files',
      ref: 'refs/heads/main',
      sha: 'a'.repeat(40),
    })

    const invalid = value.repositoryAssistedCommitHead('/repo')
    socket.message({ id: 2, result: { kind: 'ok', git_dir: '' } })
    await expect(invalid).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('retains the token for a reload while removing it from the URL', () => {
    const first = client()
    expect(first.transportKind).toBe('ws')
    expect(window.location.hash).toBe('')
    expect(sessionStorage.getItem('desktopBridgeToken')).toBe('secret')
    expect(client().transportKind).toBe('ws')
  })

  it('does not use a stored token when the URL explicitly provides an empty token', () => {
    sessionStorage.setItem('desktopBridgeToken', 'old-secret')
    window.history.replaceState(null, '', '/#token=')
    expect(client().transportKind).toBe('none')
    expect(sessionStorage.getItem('desktopBridgeToken')).toBeNull()
  })

  it('does not mistake the loopback shim for the native Wry transport', () => {
    const first = client()
    expect(first.transportKind).toBe('ws')
    Object.defineProperty(window, '__desktop', {
      configurable: true,
      value: { __transport: 'ws', invoke: vi.fn(), on: vi.fn() },
    })
    expect(client().transportKind).toBe('ws')
  })

  it('cleans up abort listeners after success and sends no late cancellation', async () => {
    const { client: value, socket } = await connected()
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const pending = value.request(
      'snapshot',
      {},
      { signal: controller.signal, repositoryId: 'repo-1' }
    )
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'snapshot',
      repository_id: 'repo-1',
    })
    socket.message({ id: 1, result: { root: 'repo-1' } })
    await expect(pending).resolves.toEqual({ root: 'repo-1' })
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    controller.abort()
    expect(socket.sent).toHaveLength(2)
  })

  it('isolates fetch output to the active matching request', async () => {
    const { client: value, socket } = await connected()
    const first = vi.fn()
    const second = vi.fn()
    const broadcast = vi.fn()
    value.subscribe('fetch_output', broadcast)
    const firstResult = value.request(
      'renderer_fetch',
      {},
      { onProgress: first }
    )
    const secondResult = value.request(
      'renderer_fetch',
      {},
      { onProgress: second }
    )
    socket.message({
      event: 'fetch_output',
      request_id: 1,
      stream: 'stderr',
      data: 'aGk=',
    })
    socket.message({
      event: 'fetch_output',
      request_id: 2,
      stream: 'lfs',
      data: 'eA==',
    })
    socket.message({
      event: 'fetch_output',
      request_id: 2,
      stream: 'invalid',
      data: 'eA==',
    })
    socket.message({
      event: 'fetch_output',
      request_id: 999,
      stream: 'stderr',
      data: 'eA==',
    })
    expect(first).toHaveBeenCalledExactlyOnceWith({
      stream: 'stderr',
      data: 'aGk=',
    })
    expect(second).toHaveBeenCalledExactlyOnceWith({
      stream: 'lfs',
      data: 'eA==',
    })
    expect(broadcast).not.toHaveBeenCalled()
    socket.message({ id: 1, result: { code: 0 } })
    await firstResult
    socket.message({
      event: 'fetch_output',
      request_id: 1,
      stream: 'stderr',
      data: 'bGF0ZQ==',
    })
    expect(first).toHaveBeenCalledOnce()
    socket.message({ id: 2, result: { code: 0 } })
    await secondResult
  })

  it('allows a fetch mutation to run beyond the ordinary request timeout', async () => {
    const { client: value, socket } = await connected()
    const pending = value.fetchRepositoryRemote(
      '/repo',
      'origin',
      '/source',
      false
    )
    await vi.waitFor(() =>
      expect(socket.sent[1]?.method).toBe('renderer_fetch_preview')
    )
    socket.message({
      id: 1,
      result: {
        remote: 'origin',
        recurse_submodules: false,
        basis: 'a'.repeat(64),
      },
    })
    await vi.waitFor(() =>
      expect(socket.sent[2]?.method).toBe('renderer_fetch')
    )
    await vi.advanceTimersByTimeAsync(170_001)
    expect(socket.sent.some(message => message.method === 'cancel')).toBe(false)
    socket.message({ id: 2, result: { code: 0, error_kind: null } })
    await expect(pending).resolves.toBeUndefined()
  })

  it.each([0, 1, 128])(
    'accepts remote HEAD refresh exit code %s',
    async code => {
      const { client: value, socket } = await connected()
      const pending = value.refreshRepositoryRemoteHead(
        '/repo',
        'origin',
        '/source',
        false
      )
      await vi.waitFor(() =>
        expect(socket.sent[1]?.method).toBe('renderer_remote_head_preview')
      )
      socket.message({
        id: 1,
        result: { remote: 'origin', basis: 'a'.repeat(64) },
      })
      await vi.waitFor(() =>
        expect(socket.sent[2]?.method).toBe('renderer_remote_head')
      )
      socket.message({ id: 2, result: { code } })
      await expect(pending).resolves.toBeUndefined()
    }
  )

  it('does not retry unsupported remote HEAD refresh over the browser bridge', async () => {
    const { client: value, socket } = await connected()
    const pending = value.refreshRepositoryRemoteHead(
      '/repo',
      'origin',
      '/source',
      false
    )
    await vi.waitFor(() =>
      expect(socket.sent[1]?.method).toBe('renderer_remote_head_preview')
    )
    socket.message({ id: 1, result: { kind: 'unsupported' } })
    await expect(pending).rejects.toMatchObject({
      code: 'unsupported',
      retryable: false,
    })
    expect(
      socket.sent.some(message => message.method === 'renderer_remote_head')
    ).toBe(false)
  })

  it('cancels a fetch mutation at the bounded deadline without retrying', async () => {
    const { client: value, socket } = await connected()
    const pending = value.fetchRepositoryRemote(
      '/repo',
      'origin',
      '/source',
      false
    )
    const result = expect(pending).rejects.toMatchObject({
      code: 'timeout',
      retryable: false,
    })
    await vi.waitFor(() =>
      expect(socket.sent[1]?.method).toBe('renderer_fetch_preview')
    )
    socket.message({
      id: 1,
      result: {
        remote: 'origin',
        recurse_submodules: false,
        basis: 'a'.repeat(64),
      },
    })
    await vi.waitFor(() =>
      expect(socket.sent[2]?.method).toBe('renderer_fetch')
    )
    await vi.advanceTimersByTimeAsync(3_600_001)
    await result
    expect(
      socket.sent.filter(message => message.method === 'renderer_fetch')
    ).toHaveLength(1)
    expect(socket.sent).toContainEqual(
      expect.objectContaining({ method: 'cancel', request_id: 2 })
    )
  })

  it('uploads working-file contents in chunks before writing them', async () => {
    const { client: value, socket } = await connected()
    const pending = value.repositoryWriteWorkingFile(
      '/repo',
      'file.txt',
      'resolved'
    )
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'renderer_resolution_begin',
      repository_path: '/repo',
    })
    socket.message({
      id: 1,
      result: {
        kind: 'snapshot',
        id: '11111111-1111-4111-8111-111111111111',
        size: 0,
      },
    })
    for (let i = 0; i < 10 && socket.sent.length < 3; i++) {
      await Promise.resolve()
    }
    expect(socket.sent[2]).toEqual({
      id: 2,
      method: 'renderer_resolution_append',
      repository_path: '/repo',
      snapshot_id: '11111111-1111-4111-8111-111111111111',
      offset: 0,
      data: 'cmVzb2x2ZWQ=',
    })
    socket.message({ id: 2, result: { size: 8 } })
    for (let i = 0; i < 10 && socket.sent.length < 4; i++) {
      await Promise.resolve()
    }
    expect(socket.sent[3]).toEqual({
      id: 3,
      method: 'renderer_write_working_file',
      repository_path: '/repo',
      path: 'file.txt',
      snapshot_id: '11111111-1111-4111-8111-111111111111',
      size: 8,
    })
    socket.message({ id: 3, result: { written: true } })
    await expect(pending).resolves.toBeUndefined()
  })

  it('allows a long Copilot turn to finish before the transport deadline', async () => {
    const { client: value, socket } = await connected()
    let finished = false
    const pending = value
      .copilotGenerateCommitMessage({ timeout_ms: 300_000 })
      .finally(() => {
        finished = true
      })
    await vi.advanceTimersByTimeAsync(170_001)
    expect(finished).toBe(false)
    expect(socket.sent).toHaveLength(2)
    socket.message({
      id: 1,
      result: {
        summary: 'fix: example',
        description: '',
        basis: 'staged_diff',
      },
    })
    await expect(pending).resolves.toMatchObject({ summary: 'fix: example' })
  })

  it('binds a Copilot request to the requested repository before sending it', async () => {
    const { client: value, socket } = await connected()
    const pending = value.copilotGenerateForRepository('/repo-a', {
      account: { host: 'github.com', login: 'Alice', id: 42 },
      paths: ['selected.txt'],
      remove_paths: ['old-name.txt'],
    })
    for (let i = 0; i < 10 && socket.sent.length < 2; i++) {
      await Promise.resolve()
    }
    expect(
      socket.sent.some(message => message.method === 'repository_binding')
    ).toBe(false)
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'copilot_generate_commit_message',
      repository_path: '/repo-a',
      account: { host: 'github.com', login: 'Alice', id: 42 },
      paths: ['selected.txt'],
      remove_paths: ['old-name.txt'],
    })
    socket.message({
      id: 1,
      result: {
        summary: 'fix: example',
        description: '',
        basis: 'staged_diff',
      },
    })
    await expect(pending).resolves.toMatchObject({ summary: 'fix: example' })
  })

  it('sends only the selected identity when creating and closing a session', async () => {
    const { client: value, socket } = await connected()
    const creating = value.copilotCreateSession({
      account: { host: 'github.com', login: 'Alice', id: 42 },
    })
    expect(socket.sent[1]).toEqual({
      id: 1,
      method: 'copilot_create_session',
      account: { host: 'github.com', login: 'Alice', id: 42 },
    })
    socket.message({
      id: 1,
      result: { id: 'session-1', connection_id: 'connection', model: 'auto' },
    })
    await expect(creating).resolves.toMatchObject({ id: 'session-1' })
    const closing = value.copilotCloseSession('session-1')
    expect(socket.sent[2]).toEqual({
      id: 2,
      method: 'copilot_close_session',
      session_id: 'session-1',
    })
    socket.message({ id: 2, result: { closed: true } })
    await expect(closing).resolves.toEqual({ closed: true })
  })

  it('cancels a sent request on abort or timeout without replaying it', async () => {
    const { client: value, socket } = await connected()
    const controller = new AbortController()
    const pending = value.request(
      'commit',
      { summary: 'one' },
      { signal: controller.signal }
    )
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
    })
    controller.abort()
    await rejected
    expect(socket.sent[2]).toEqual({ id: 2, method: 'cancel', request_id: 1 })
    const timed = value.request('stage', {}, { deadlineMs: 20 })
    const timeout = expect(timed).rejects.toMatchObject({
      code: 'timeout',
      retryable: false,
    })
    await vi.advanceTimersByTimeAsync(20)
    await timeout
    expect(socket.sent[4]).toEqual({ id: 4, method: 'cancel', request_id: 3 })
  })

  it('keeps a cancelled clone pending until the bridge confirms settlement', async () => {
    const { client: value, socket } = await connected()
    const controller = new AbortController()
    const pending = value.request(
      'clone_repository',
      { account: { host: 'github.com', login: 'alice', id: 1 } },
      { signal: controller.signal }
    )
    const settled = vi.fn()
    void pending.catch(settled)
    controller.abort()
    await Promise.resolve()
    expect(socket.sent[2]).toEqual({ id: 2, method: 'cancel', request_id: 1 })
    expect(settled).not.toHaveBeenCalled()
    socket.message({
      id: 1,
      error: 'cancelled after cleanup',
      error_code: 'cancelled',
    })
    await expect(pending).rejects.toMatchObject({
      code: 'cancelled',
      retryable: false,
    })
  })

  it('reports a disconnected cancelled clone as unconfirmed', async () => {
    const { client: value, socket } = await connected()
    const controller = new AbortController()
    const pending = value.request(
      'clone_repository',
      { account: { host: 'github.com', login: 'alice', id: 1 } },
      { signal: controller.signal }
    )
    controller.abort()
    socket.disconnect()
    await expect(pending).rejects.toMatchObject({
      code: 'disconnected',
      retryable: false,
    })
  })

  it('reports an unconfirmed clone if the WebSocket cancel send fails', async () => {
    const { client: value, socket } = await connected()
    const controller = new AbortController()
    const pending = value.request(
      'clone_repository',
      { account: { host: 'github.com', login: 'alice', id: 1 } },
      { signal: controller.signal }
    )
    vi.spyOn(socket, 'send').mockImplementation(() => {
      throw new Error('socket failed')
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'disconnected',
      retryable: false,
    })
  })

  it('reports an unconfirmed clone if WebSocket submission throws', async () => {
    const { client: value, socket } = await connected()
    vi.spyOn(socket, 'send').mockImplementation(() => {
      throw new Error('socket failed')
    })
    await expect(
      value.request('clone_repository', {}, {})
    ).rejects.toMatchObject({ code: 'disconnected', retryable: false })
  })

  it('waits for the bridge after a clone deadline expires', async () => {
    const { client: value, socket } = await connected()
    const pending = value.request(
      'clone_repository',
      { account: { host: 'github.com', login: 'alice', id: 1 } },
      { deadlineMs: 20 }
    )
    const settled = vi.fn()
    void pending.catch(settled)
    await vi.advanceTimersByTimeAsync(20)
    expect(settled).not.toHaveBeenCalled()
    expect(socket.sent[2]).toEqual({ id: 2, method: 'cancel', request_id: 1 })
    socket.message({
      id: 1,
      error: 'cancelled after cleanup',
      error_code: 'cancelled',
    })
    await expect(pending).rejects.toMatchObject({
      code: 'timeout',
      retryable: false,
    })
  })

  it.each([true, false])(
    'reports an unconfirmed clone when cancel capability is %s and the host does not settle',
    async cancel => {
      const value = client()
      const connecting = value.waitReady()
      const socket = FakeSocket.instances.at(-1)!
      socket.open()
      socket.message({
        ...ready,
        capabilities: { ...ready.capabilities, cancel },
      })
      await connecting
      const controller = new AbortController()
      const pending = value.request(
        'clone_repository',
        {},
        { signal: controller.signal }
      )
      const settled = vi.fn()
      void pending.catch(settled)
      controller.abort()
      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).not.toHaveBeenCalled()
      if (cancel)
        expect(socket.sent[2]).toEqual({
          id: 2,
          method: 'cancel',
          request_id: 1,
        })
      else expect(socket.sent).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).rejects.toMatchObject({
        code: 'disconnected',
        retryable: false,
      })
      socket.message({ id: 1, result: { late: true } })
    }
  )

  it('does not start a request aborted or timed out during the handshake', async () => {
    const value = client()
    const controller = new AbortController()
    const pending = value.request('commit', {}, { signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'cancelled',
    })
    controller.abort()
    await rejected
    const timed = value.request('stage', {}, { deadlineMs: 10 })
    const timeout = expect(timed).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(10)
    await timeout
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.message(ready)
    await value.waitReady()
    expect(socket.sent).toEqual([{ token: 'secret' }])
  })

  it('rejects in-flight work on disconnect and waits for the new handshake', async () => {
    const { client: value, socket } = await connected()
    const pending = value.request('commit', {}, {})
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'disconnected',
      retryable: false,
    })
    socket.disconnect()
    await rejected
    expect(value.isReady).toBe(false)
    const next = value.waitReady()
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeSocket.instances[1]
    replacement.open()
    socket.message(ready)
    expect(value.isReady).toBe(false)
    replacement.message(ready)
    await next
    expect(value.isReady).toBe(true)
    expect(replacement.sent).toEqual([{ token: 'secret' }])
  })

  it('rejects invalid authentication and does not reconnect', async () => {
    const value = client()
    const pending = value.waitReady()
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'unauthorized',
      retryable: false,
    })
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.disconnect(1008)
    await rejected
    expect(sessionStorage.getItem('desktopBridgeToken')).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    expect(FakeSocket.instances).toHaveLength(1)
    await expect(value.waitReady()).rejects.toMatchObject({
      code: 'unauthorized',
    })
  })

  it('rejects a failed handshake and permits a later reconnect', async () => {
    const value = client()
    const pending = value.waitReady()
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'disconnected',
    })
    FakeSocket.instances[0].disconnect()
    await rejected
    const next = value.waitReady()
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = FakeSocket.instances[1]
    replacement.open()
    replacement.message(ready)
    await expect(next).resolves.toMatchObject({ ready: true })
  })

  it('bounds an unanswered handshake', async () => {
    const value = client()
    const pending = value.waitReady()
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'disconnected',
    })
    FakeSocket.instances[0].open()
    await vi.advanceTimersByTimeAsync(15_000)
    await rejected
  })

  it('rejects unsupported account scopes and malformed handshakes', async () => {
    const value = client()
    await expect(
      value.request('snapshot', {}, { accountId: 'other' })
    ).rejects.toMatchObject({ code: 'unsupported' })
    const pending = value.waitReady()
    const rejected = expect(pending).rejects.toMatchObject({ code: 'protocol' })
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.message({
      ready: true,
      version: 4,
      capabilities: { cancel: true, max_pending: 32 },
    })
    await rejected
    expect(value.isReady).toBe(false)
  })

  it('rejects in-flight work on malformed frames without reconnecting', async () => {
    const { client: value, socket } = await connected()
    const pending = value.request('commit', {}, {})
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'protocol',
      retryable: false,
    })
    socket.onmessage?.({ data: '{' })
    await rejected
    await vi.advanceTimersByTimeAsync(5000)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  it('delivers events to subscribers and stops after unsubscribe', async () => {
    const { client: value, socket } = await connected()
    const listener = vi.fn()
    const unsubscribe = value.subscribe('repository_changed', listener)
    socket.message({
      event: 'repository_changed',
      snapshot: { root_id: 'one' },
    })
    socket.message({ event: 'repository_changed', snapshot: null })
    unsubscribe()
    socket.message({
      event: 'repository_changed',
      snapshot: { root_id: 'two' },
    })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenNthCalledWith(1, { root_id: 'one' })
    expect(listener).toHaveBeenNthCalledWith(2, null)
  })
})
