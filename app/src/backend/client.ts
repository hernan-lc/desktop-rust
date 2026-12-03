/**
 * Typed frontend client for Rust application operations. Owns transports (Wry via
 * `window.__desktop` and WebSocket via `desktop-rs serve`), error/cancel
 * semantics, subscriptions and reconnection.
 *
 * Transport selection is automatic:
 * - When `window.__desktop.invoke` exists (Tao/Wry shell with injected
 *   `web/ipc-shim.ts`), use Wry IPC. The shim already implements
 *   correlated `{__rpc,id,channel,args}` / `%RpcResult` and
 *   profile-dependent `PENDING_LIMIT`.
 * - Otherwise, when the page was served by the loopback bridge (Termux /
 *   `desktop-rs serve`, URL contains `#token=`), connect a WebSocket to
 *   `/ws`, authenticate with the session token and speak the bridge JSON
 *   protocol (`{id,method,request}` / `{id,result|error,error_code}`).
 *
 * Wry exposes typed repository reads and explicit trust requests; renderer
 * workflows still use existing shims until the remaining operations migrate.
 */

import {
  Capabilities,
  IBackendBranch,
  IBackendBranchRef,
  DetailedStatusRecord,
  ReadyPayload,
} from './contracts'
import { isRecord } from '../lib/is-record'
import type { ReleaseMetadata } from '../models/release-notes'

/** Host-reported lstat fields for bounded filesystem reads. */

import {  AskpassPromptHandler,
  AssistedCommitConfigEntry,
  AssistedCommitHeadResult,
  AssistedCommitRef,
  BackendError,
  BackendGitPath,
  BackendReadableGitSetting,
  BackendRequestOptions,
  CommitCheckpoint,
  CommitCheckpointInspection,
  FetchFailure,
  FetchProgressChunk,
  ICommitHookProgress,
  ICopilotAccount,
  ICopilotCommitDiff,
  ICopilotCommitOptions,
  ICustomEditorCommand,
  IDiscardRecoveryRecord,
  IHostFileStat,
  INativeCloneCompletion,
  INativeCloneRecoveryRecord,
  INativeCloneRecoveryResult,
  INativeCloneRequest,
  IPublishedSelectedCommit,
  IRemoteBranchDeletionResult,
  IRemoteBranchDeletionReview,
  ISelectedCommitReview,
  PullFailure,
  PushFailure,
  RemoteProxy,
  SelectedCommitSelection,
  WebSocketTransport,
  WryBridge,
  WryTransport,
  bridgeToken,
  isBackendGitPath,
  isCopilotCommitDiff,
  rewriteUncertainSideEffectError,
  serializeGitEnvironment,
  toBackendError,
  registerAskpassPromptHandler,
  invalidResponse,
  backendFailure,
} from './client-support'
import { CopilotBackend } from './client-copilot'
import { CloneBackend } from './client-clone'
import { BranchBackend } from './client-branch'
import { CommitBackend } from './client-commit'
import { HostIntegrationBackend } from './client-host-integration'
import { ComparisonSession } from './client-comparison-session'
import { RemoteBackend } from './client-remote'
import { RebaseBackend } from './client-rebase'
import { MergeBackend } from './client-merge'
import { CheckoutBackend } from './client-checkout'
import { StashBackend } from './client-stash'
export * from './client-support'
export class BackendClient {
  private wry: WryTransport | null = null
  private ws: WebSocketTransport | null = null
  private wsChangelog: WebSocketTransport | null = null
  private changelogRequests = 0
  private transport: 'wry' | 'ws' | 'none' = 'none'

  constructor() {
    const w = (window as any).__desktop as WryBridge | undefined
    if (
      w &&
      w.__transport === undefined &&
      typeof w.invoke === 'function' &&
      typeof w.on === 'function'
    ) {
      this.wry = new WryTransport(w)
      this.transport = 'wry'
    } else {
      const token = bridgeToken()
      if (token) {
        this.ws = new WebSocketTransport(token)
        this.transport = 'ws'
      }
    }
  }

  get transportKind(): 'wry' | 'ws' | 'none' {
    return this.transport
  }

  get isReady(): boolean {
    return this.transport === 'wry' || (this.ws?.ready ?? false)
  }

  /** Bind the browser bridge to the selected local repository. */
  async selectBrowserRepository(path: string | null): Promise<void> {
    if (this.transport !== 'ws') return
    const result =
      path === null
        ? await this.request('clear_repository', {})
        : await this.request('open_repository', { path })
    if (path === null) {
      if (result !== null)
        throw invalidResponse('Invalid repository clear response')
    } else if (
      !isRecord(result) ||
      typeof result.root_id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(result.root_id)
    ) {
      throw invalidResponse('Invalid repository selection response')
    }
  }

  /** Bind the browser bridge to the repository containing one explicit path. */
  async selectBrowserRepositoryAtPath(path: string | null): Promise<void> {
    if (this.transport !== 'ws') return
    if (path === null) {
      await this.selectBrowserRepository(null)
      return
    }
    const type = await this.repositoryType(path)
    await this.selectBrowserRepository(
      type.kind === 'regular' ? type.topLevelWorkingDirectory : null
    )
  }

  async waitReady(): Promise<ReadyPayload> {
    if (this.transport === 'wry') {
      return { ready: true, version: 3, capabilities: this.wry!.capabilities() }
    }
    if (this.transport === 'ws') {
      return this.ws!.connect()
    }
    throw new BackendError({
      code: 'no_transport',
      message:
        'no backend transport attached (run via desktop-rs serve or Tao/Wry shell)',
      retryable: false,
    })
  }

  capabilities(): Capabilities {
    if (this.transport === 'wry') return this.wry!.capabilities()
    if (this.transport === 'ws') return this.ws!.capabilities()
    return { cancel: false, max_pending: 32 }
  }

  async request<T = unknown>(
    method: string,
    params: unknown,
    opts: BackendRequestOptions = {}
  ): Promise<T> {
    if (this.transport === 'wry')
      return this.wry!.request(method, params, opts) as Promise<T>
    if (this.transport === 'ws')
      return this.ws!.request(method, params, opts) as Promise<T>
    throw backendFailure('no_transport', 'no backend transport attached')
  }

  cancel(requestId: string): void {
    if (this.transport === 'wry') this.wry!.cancel(requestId)
    else if (this.transport === 'ws') this.ws!.cancel(requestId)
  }

  sendHookDecision(
    requestId: number,
    decisionId: string,
    ignoreFailure: boolean
  ): void {
    if (this.transport === 'ws') {
      this.ws!.hookDecision(requestId, decisionId, ignoreFailure)
    }
  }

  /** Dual-realm hook-decision dispatch — the single home for both branches. */
  private respondHookDecision(
    requestId: unknown,
    decisionId: string,
    ignore: boolean
  ): void {
    if (this.transport === 'wry') this.wry!.hookDecision(decisionId, ignore)
    else if (this.transport === 'ws' && typeof requestId === 'number')
      this.sendHookDecision(requestId, decisionId, ignore)
  }

  sendAskpassReply(
    requestId: number | undefined,
    promptId: string,
    secret: string | null
  ): void {
    if (this.transport === 'wry') this.wry!.askpassReply(promptId, secret)
    else if (this.transport === 'ws' && typeof requestId === 'number')
      this.ws!.askpassReply(requestId, promptId, secret)
  }

  /**
   * Register the single interactive SSH askpass handler. When no handler is
   * registered, prompts are refused immediately so ssh children never hang.
   */
  public setAskpassPromptHandler(handler: AskpassPromptHandler | null): void {
    registerAskpassPromptHandler(handler)
  }

  subscribe(event: string, listener: (...args: unknown[]) => void): () => void {
    if (this.transport === 'wry') return this.wry!.subscribe(event, listener)
    if (this.transport === 'ws') return this.ws!.subscribe(event, listener)
    return () => {}
  }

  close(): void {
    this.ws?.close()
    this.wsChangelog?.close()
  }

  /** Snapshot of current repository (ws) or health/capabilities (wry). */
  async snapshot(opts: BackendRequestOptions = {}): Promise<unknown> {
    if (this.transport === 'ws') return this.request('snapshot', {}, opts)
    if (this.transport === 'wry') {
      const health = (window as any).__desktop as
        | { health?: () => unknown }
        | undefined
      if (typeof health?.health === 'function') return health.health()
      return { version: 3, capabilities: this.wry!.capabilities() }
    }
    throw backendFailure('no_transport', 'no backend transport attached')
  }

  /** Read a specific repository through the native shell's Rust core. */
  async readRepositoryState(
    repositoryPath: string,
    method: 'snapshot' | 'status'
  ): Promise<unknown> {
    if (this.transport !== 'wry') {
      throw backendFailure('unsupported', 'repository-scoped Wry reads require the desktop shell')
    }
    return this.wry!.request(
      'read',
      { repository_path: repositoryPath, method },
      {}
    )
  }

  private async repositoryRead(
    repositoryPath: string,
    method: string,
    params: Record<string, unknown>,
    options: BackendRequestOptions = {}
  ): Promise<unknown> {
    if (this.transport === 'wry') {
      return this.wry!.request(
        'read',
        { ...params, repository_path: repositoryPath, method },
        options
      )
    } else if (this.transport === 'ws') {
      // The request names its repository, so the server resolves it for this
      // request alone; no selection is read or changed in between.
      return this.request(method, params, {
        ...options,
        repositoryPath,
      })
    } else {
      throw backendFailure('unsupported', 'repository-scoped reads require a backend transport')
    }
  }

  /** Find graphical terminals using the Rust host's fixed discovery list. */
  // Host-integration domain — delegated to the extracted HostIntegrationBackend module.
  private readonly hostIntegrationBackend = new HostIntegrationBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options)
  )

  // Comparison-session machinery — mutex + snapshot upload/decode protocol.
  private readonly comparisonSession = new ComparisonSession(
    () => this.transport,
    (method, params) => this.request(method, params),
    (repositoryPath, method, params) =>
      this.repositoryRendererRequest(
        repositoryPath,
        method as 'renderer_resolution_begin',
        params
      )
  )

  async availableRustTerminals(): Promise<
    ReadonlyArray<{ name: string; path: string; bundleID?: string }>
  > {
    return this.hostIntegrationBackend.availableRustTerminals()
  }

  async openRepositoryTerminal(
    repositoryPath: string,
    name: string,
    directory: string
  ): Promise<void> {
    return this.hostIntegrationBackend.openRepositoryTerminal(repositoryPath, name, directory)
  }

  async openCustomRepositoryTerminal(
    repositoryPath: string,
    directory: string,
    command: {
      readonly program: string
      readonly args: ReadonlyArray<string>
      readonly bundleID?: string
    }
  ): Promise<void> {
    return this.hostIntegrationBackend.openCustomRepositoryTerminal(repositoryPath, directory, command)
  }

  async availableRustEditors(): Promise<
    ReadonlyArray<{ editor: string; path: string }>
  > {
    return this.hostIntegrationBackend.availableRustEditors()
  }

  async openNamedRepositoryEditor(
    repositoryPath: string,
    path: string | null,
    name: string
  ): Promise<void> {
    return this.hostIntegrationBackend.openNamedRepositoryEditor(repositoryPath, path, name)
  }

  async validateCustomIntegrationPath(
    path: string
  ): Promise<{ readonly isValid: boolean; readonly bundleID?: string }> {
    return this.hostIntegrationBackend.validateCustomIntegrationPath(path)
  }

  async resolveMacOSAppPath(bundleID: string): Promise<string> {
    return this.hostIntegrationBackend.resolveMacOSAppPath(bundleID)
  }

  async parseWindowsIntegrationArguments(
    argumentsString: string
  ): Promise<ReadonlyArray<string>> {
    return this.hostIntegrationBackend.parseWindowsIntegrationArguments(argumentsString)
  }

  async openCustomRepositoryEditor(
    repositoryPath: string,
    path: string | null,
    command: ICustomEditorCommand
  ): Promise<void> {
    return this.hostIntegrationBackend.openCustomRepositoryEditor(repositoryPath, path, command)
  }

  async openCustomGlobalGitConfigEditor(
    command: ICustomEditorCommand
  ): Promise<void> {
    return this.hostIntegrationBackend.openCustomGlobalGitConfigEditor(command)
  }

  async openGlobalGitConfigEditor(name: string): Promise<void> {
    return this.hostIntegrationBackend.openGlobalGitConfigEditor(name)
  }

  async shellEnvironment(
    cwd?: string,
    shellKind?: 'git-bash' | 'pwsh' | 'powershell' | 'cmd'
  ): Promise<
    | { readonly kind: 'success'; readonly env: Record<string, string> }
    | {
        readonly kind: 'failure'
        readonly shellKind?: 'git-bash' | 'pwsh' | 'powershell' | 'cmd'
      }
  > {
    return this.hostIntegrationBackend.shellEnvironment(cwd, shellKind)
  }

  async resolveExecutable(
    command: string,
    path?: string
  ): Promise<string | null> {
    return this.hostIntegrationBackend.resolveExecutable(command, path)
  }

  async gitForWindowsInstallPath(): Promise<string | null> {
    return this.hostIntegrationBackend.gitForWindowsInstallPath()
  }

  async windowsCopilotInstallMetadata(): Promise<{
    readonly displayName: string | null
    readonly publisher: string | null
    readonly installLocation: string | null
    readonly mainBinaryName: string | null
    readonly displayIcon: string | null
  }> {
    return this.hostIntegrationBackend.windowsCopilotInstallMetadata()
  }

  async openCopilotApp(
    executable: string,
    repositoryPath: string
  ): Promise<{
    readonly kind: 'success' | 'not-found' | 'launch-failed'
    readonly message: string
  }> {
    return this.hostIntegrationBackend.openCopilotApp(executable, repositoryPath)
  }

  async gitVersion(): Promise<string> {
    return this.hostIntegrationBackend.gitVersion()
  }

  async globalGitSettingValue(
    key: 'user.name' | 'user.email' | 'init.defaultbranch'
  ): Promise<string | null> {
    return this.hostIntegrationBackend.globalGitSettingValue(key)
  }

  async setGlobalGitSetting(
    key: 'user.name' | 'user.email' | 'init.defaultbranch',
    value: string
  ): Promise<void> {
    return this.hostIntegrationBackend.setGlobalGitSetting(key, value)
  }

  /** Launch a fixed host terminal in a directory inside the requested repository. */
  /** Launch a validated custom terminal in a directory inside the requested repository. */
  /** Reveal a saved repository with the host's fixed file manager command. */
  async revealRegisteredRepository(
    repositoryPath: string,
    options: BackendRequestOptions = {}
  ): Promise<void> {
    try {
      const value =
        this.transport === 'wry'
          ? await this.request(
              'git_info',
              {
                operation: {
                  type: 'reveal_repository',
                  repository_path: repositoryPath,
                },
              },
              options
            )
          : await this.request(
              'reveal_repository',
              { repository_path: repositoryPath },
              options
            )
      if (!isRecord(value) || value.launched !== true) {
        throw new BackendError({
          code: 'invalid_response',
          message:
            'Invalid file manager response. The file manager may have opened; check before retrying.',
          retryable: false,
        })
      }
    } catch (error) {
      const rewritten = rewriteUncertainSideEffectError(
        error,
        'The file manager may have opened; check before retrying.'
      )
      if (rewritten === undefined) throw error
      throw rewritten
    }
  }

  /** Read the public Desktop changelog through the Rust host. */
  async releaseChangelog(
    channel: 'beta' | 'test' | null,
    limit?: number
  ): Promise<ReadonlyArray<ReleaseMetadata>> {
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 0 || limit > 250)
    ) {
      throw backendFailure('invalid_request', 'Invalid changelog limit')
    }

    let value: unknown
    if (this.transport === 'wry') {
      value = await this.request(
        'git_info',
        {
          operation: {
            type: 'release_changelog',
            channel,
            limit: limit ?? null,
          },
        },
        { deadlineMs: 40_000 }
      )
    } else if (this.transport === 'ws') {
      // Release notes can take up to 30 seconds over the network. The bridge
      // serializes each connection, so use a separate authenticated connection
      // to keep repository operations responsive.
      const changelog = (this.wsChangelog ??= this.ws!.auxiliary())
      this.changelogRequests++
      try {
        value = await changelog.request(
          'release_changelog',
          {
            channel,
            limit: limit ?? null,
          },
          { deadlineMs: 40_000 }
        )
      } finally {
        this.changelogRequests--
        if (this.changelogRequests === 0 && this.wsChangelog === changelog) {
          this.wsChangelog = null
          changelog.close()
        }
      }
    } else {
      throw backendFailure('unsupported', 'Changelog requires a Rust backend transport')
    }
    if (
      !Array.isArray(value) ||
      !value.every(
        entry =>
          isRecord(entry) &&
          typeof entry.name === 'string' &&
          typeof entry.pub_date === 'string' &&
          typeof entry.version === 'string' &&
          Array.isArray(entry.notes) &&
          entry.notes.every((note: unknown) => typeof note === 'string')
      )
    ) {
      throw invalidResponse('Invalid changelog response')
    }
    return value
  }

  /** Find graphical editors using the Rust host's fixed discovery list. */
  /** Launch an explicitly selected discovered editor on a repository path. */
  /** Validate a user-selected executable or macOS application on the host. */
  /** Resolve a macOS application bundle identifier through the host. */
  /** Parse Windows arguments with the same operating-system API used by the previous host. */
  /** Launch the user-selected custom editor on the bound repository. */
  /** Open only the host-selected global Git configuration with a custom editor. */
  /** Open the host-selected global Git configuration, without accepting a path. */
  /** Capture the login-shell environment for hooks through the Rust host. */
  /** Resolve an executable through the Rust host without renderer filesystem access. */
  /** Read Git for Windows' install location through the host registry. */
  /** Read the fixed Copilot uninstall metadata used for Windows discovery. */
  /** Open a repository in GitHub Copilot through scoped host process execution. */
  /** Read the installed Git version through the Rust host. */
  /** Read one allowlisted global Git setting through Rust. */
  /** Write one allowlisted global Git setting through Rust. */
  /** Prepare the global Git config file and return the path chosen by Git. */
  async globalGitConfigPath(): Promise<string> {
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: { type: 'global_config_path' },
          })
        : await this.request('git_global_config_path', {})
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > 65536 ||
      value.includes('\0')
    ) {
      throw invalidResponse('Invalid global Git configuration path')
    }
    return value
  }

  /** Check Git LFS availability without invoking a renderer process shim. */
  async lfsAvailable(): Promise<boolean> {
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', { operation: { type: 'lfs_status' } })
        : await this.request('lfs_tool_status', {})
    if (!isRecord(value) || typeof value.available !== 'boolean') {
      throw invalidResponse('Invalid Git LFS status response')
    }
    return value.available
  }

  /** Install the global LFS filters through the Rust host. */
  async installGlobalLfsFilters(force: boolean): Promise<void> {
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: { type: 'lfs_install', force },
          })
        : await this.request('lfs_install', {
            scope: 'global',
            force,
            skip_repo: true,
            skip_smudge: false,
          })
    this.validateLfsInstallResult(value)
  }

  /** Install LFS hooks for the requested repository. */
  async installRepositoryLfsHooks(
    repositoryPath: string,
    force: boolean
  ): Promise<void> {
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'lfs_install_repository',
              repository_path: repositoryPath,
              force,
            },
          })
        : await this.request('lfs_repository', {
            path: repositoryPath,
            action: { type: 'install_hooks', force },
          })
    this.validateLfsInstallResult(value)
  }

  private validateLfsInstallResult(value: unknown): void {
    if (
      !isRecord(value) ||
      !Number.isInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    ) {
      throw invalidResponse('Invalid Git LFS setup response')
    }
    if (value.code !== 0) {
      throw new BackendError({
        code: 'lfs_install_failed',
        message:
          'Git LFS configuration was not fully installed; inspect existing hooks and filters before retrying',
        retryable: false,
      })
    }
  }

  /** Read whether the repository has any Git LFS tracking patterns. */
  async repositoryUsesLfs(repositoryPath: string): Promise<boolean> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(repositoryPath, 'lfs_status', {})
        : await this.request('lfs_repository', {
            path: repositoryPath,
            action: { type: 'status' },
          })
    if (
      !isRecord(value) ||
      typeof value.available !== 'boolean' ||
      (value.available
        ? typeof value.using_lfs !== 'boolean'
        : value.using_lfs !== null)
    ) {
      throw invalidResponse('Invalid repository Git LFS status response')
    }
    return value.using_lfs === true
  }

  /** Read effective Git LFS attributes for literal repository-relative paths. */
  async repositoryLfsFileTracking(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<ReadonlyArray<boolean>> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(repositoryPath, 'lfs_file_tracking', {
            paths,
          })
        : await this.request('lfs_repository', {
            path: repositoryPath,
            action: { type: 'file_tracking', paths },
          })
    if (
      !Array.isArray(value) ||
      value.length !== paths.length ||
      !value.every(item => typeof item === 'boolean')
    ) {
      throw invalidResponse('Invalid Git LFS attribute response')
    }
    return value
  }

  /** Read an allowlisted local or inherited repository setting. */
  async repositoryGitReadSetting(
    repositoryPath: string,
    key: BackendReadableGitSetting,
    onlyLocal: boolean,
    canonicalBool: boolean
  ): Promise<string | null> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(repositoryPath, 'git_read_setting', {
            key,
            only_local: onlyLocal,
            canonical_bool: canonicalBool,
          })
        : await this.request('git_read_repository_setting', {
            path: repositoryPath,
            key,
            only_local: onlyLocal,
            canonical_bool: canonicalBool,
          })
    if (
      value !== null &&
      (typeof value !== 'string' ||
        (canonicalBool && value !== 'true' && value !== 'false'))
    ) {
      throw invalidResponse('Invalid Git setting response')
    }
    return value
  }

  /** Read the selected repository's Git description. */
  async repositoryGitDescription(repositoryPath: string): Promise<string> {
    const value = await this.repositoryRead(
      repositoryPath,
      'git_description',
      {}
    )
    if (typeof value !== 'string') {
      throw invalidResponse('Invalid repository description response')
    }
    return value
  }

  /** Return a credential-free link for a locally configured submodule. */
  async repositorySubmoduleDisplayUrl(
    repositoryPath: string,
    path: string
  ): Promise<string | null> {
    const value = await this.repositoryRead(
      repositoryPath,
      'submodule_display_url',
      this.transport === 'wry' ? { submodule_path: path } : { path }
    )
    if (value === null) return null
    if (typeof value === 'string' && value.length <= 16384) {
      try {
        const url = new URL(value)
        if (
          url.protocol === 'https:' &&
          url.username === '' &&
          url.password === '' &&
          url.search === '' &&
          url.hash === ''
        )
          return value
      } catch {}
    }
    throw invalidResponse('Invalid submodule link response')
  }

  /** Write the description of the explicitly requested repository. */
  async setRepositoryGitDescription(
    repositoryPath: string,
    description: string
  ): Promise<void> {
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'set_description',
              repository_path: repositoryPath,
              description,
            },
          })
        : await this.request('set_repository_description', {
            path: repositoryPath,
            description,
          })
    if (value !== null) {
      throw invalidResponse('Invalid repository description update response')
    }
  }

  /** Read or update the repository-root ignore file. */
  async repositoryGitIgnore(
    repositoryPath: string,
    action:
      | { readonly type: 'read' }
      | { readonly type: 'save' | 'append'; readonly text: string }
  ): Promise<string | null> {
    const params = { path: repositoryPath, action }
    if (
      this.transport !== 'wry' &&
      new TextEncoder().encode(
        JSON.stringify({
          ...params,
          method: 'repository_git_ignore',
          id: Number.MAX_SAFE_INTEGER,
        })
      ).length > 65536
    ) {
      throw backendFailure('invalid_request', 'Ignore file update exceeds the bridge request limit')
    }
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'git_ignore',
              repository_path: repositoryPath,
              action,
            },
          })
        : await this.request('repository_git_ignore', params)
    if (
      value !== null &&
      (action.type !== 'read' || typeof value !== 'string')
    ) {
      throw invalidResponse('Invalid ignore file response')
    }
    return value as string | null
  }

  /** Write a file offered by the new-repository dialog. */
  async writeRepositoryCreationFile(
    repositoryPath: string,
    kind: 'readme' | 'gitignore' | 'license' | 'git_attributes',
    contents: string
  ): Promise<void> {
    const params = { path: repositoryPath, kind, contents }
    if (
      this.transport !== 'wry' &&
      new TextEncoder().encode(
        JSON.stringify({
          ...params,
          method: 'write_repository_creation_file',
          id: Number.MAX_SAFE_INTEGER,
        })
      ).length > 65536
    ) {
      throw backendFailure('invalid_request', 'Creation file exceeds the bridge request limit')
    }
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'write_creation_file',
              repository_path: repositoryPath,
              kind,
              contents,
            },
          })
        : await this.request('write_repository_creation_file', params)
    if (value !== null) {
      throw invalidResponse('Invalid creation file update response')
    }
  }

  /** Stage the displayed paths and make the first commit at an explicit root. */
  // Commit domain — delegated to the extracted CommitBackend module.
  private readonly commitBackend = new CommitBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options),
    (repositoryPath, method, params) =>
      this.repositoryRendererRequest(
        repositoryPath,
        method as 'renderer_resolution_begin',
        params
      ),
    (requestId, decisionId, ignore) =>
      this.respondHookDecision(requestId, decisionId, ignore),
    this.comparisonSession
  )

  async createInitialCommit(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    return this.commitBackend.createInitialCommit(repositoryPath, paths)
  }

  async repositoryAssistedCommitConfig(
    repositoryPath: string
  ): Promise<ReadonlyArray<AssistedCommitConfigEntry>> {
    return this.commitBackend.repositoryAssistedCommitConfig(repositoryPath)
  }

  async repositoryAssistedCommitPushConfiguration(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<{ origin: string; key: string; value: string }>> {
    return this.commitBackend.repositoryAssistedCommitPushConfiguration(repositoryPath, environment)
  }

  async repositoryAssistedCommitConfigValues(
    repositoryPath: string,
    key: string,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<string>> {
    return this.commitBackend.repositoryAssistedCommitConfigValues(repositoryPath, key, environment)
  }

  async repositoryAssistedCommitAttributeSource(
    repositoryPath: string,
    variable: 'GIT_ATTR_SYSTEM' | 'GIT_ATTR_GLOBAL',
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly exitCode: number
    readonly stdout: string
    readonly stderr: string
  }> {
    return this.commitBackend.repositoryAssistedCommitAttributeSource(repositoryPath, variable, environment)
  }

  async repositoryAssistedCommitConfigPath(
    repositoryPath: string,
    variable: 'GIT_CONFIG_SYSTEM' | 'GIT_CONFIG_GLOBAL',
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    return this.commitBackend.repositoryAssistedCommitConfigPath(repositoryPath, variable, environment)
  }

  async repositoryAssistedCommitRefFormat(
    repositoryPath: string,
    reference: string
  ): Promise<boolean> {
    return this.commitBackend.repositoryAssistedCommitRefFormat(repositoryPath, reference)
  }

  async repositoryAssistedCommitStagedConfigValues(
    repositoryPath: string,
    key: string,
    input: Buffer,
    environment?: Record<string, string | undefined>
  ): Promise<ReadonlyArray<string>> {
    return this.commitBackend.repositoryAssistedCommitStagedConfigValues(repositoryPath, key, input, environment)
  }

  async repositoryAssistedCommitRefs(
    repositoryPath: string
  ): Promise<ReadonlyArray<AssistedCommitRef>> {
    return this.commitBackend.repositoryAssistedCommitRefs(repositoryPath)
  }

  async repositoryAssistedCommitIndexEntries(
    repositoryPath: string
  ): Promise<Buffer> {
    return this.commitBackend.repositoryAssistedCommitIndexEntries(repositoryPath)
  }

  async repositoryAssistedCommitIndexState(
    repositoryPath: string,
    path: string
  ): Promise<
    | {
        readonly kind: 'ok'
        readonly state: {
          readonly bytesBase64: string
          readonly mode: number
          readonly atimeMs: number
          readonly mtimeMs: number
        } | null
      }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    return this.commitBackend.repositoryAssistedCommitIndexState(repositoryPath, path)
  }


  async repositoryAssistedCommitRealpath(
    repositoryPath: string,
    path: string
  ): Promise<string | null> {
    return this.commitBackend.repositoryAssistedCommitRealpath(repositoryPath, path)
  }

  async repositoryAssistedCommitStat(
    repositoryPath: string,
    path: string
  ): Promise<IHostFileStat | null> {
    return this.commitBackend.repositoryAssistedCommitStat(repositoryPath, path)
  }

  async repositoryAssistedCommitReadFile(
    repositoryPath: string,
    path: string,
    maxBytes: number
  ): Promise<Buffer | null> {
    return this.commitBackend.repositoryAssistedCommitReadFile(repositoryPath, path, maxBytes)
  }

  async repositoryAssistedCommitReadLink(
    repositoryPath: string,
    path: string
  ): Promise<Buffer | null> {
    return this.commitBackend.repositoryAssistedCommitReadLink(repositoryPath, path)
  }

  async repositoryAssistedCommitVerifiedRead(
    repositoryPath: string,
    path: string,
    maxBytes: number
  ): Promise<
    | { readonly physical: string; readonly bytes: Buffer }
    | { readonly physical: null; readonly bytes: null }
  > {
    return this.commitBackend.repositoryAssistedCommitVerifiedRead(repositoryPath, path, maxBytes)
  }

  async repositoryAssistedCommitVerifiedReadMany(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    maxBytes: number
  ): Promise<
    ReadonlyArray<
      | { readonly physical: string; readonly bytes: Buffer }
      | { readonly physical: null; readonly bytes: null }
    >
  > {
    return this.commitBackend.repositoryAssistedCommitVerifiedReadMany(repositoryPath, paths, maxBytes)
  }

  async repositoryAssistedCommitWorkspaceCreate(
    repositoryPath: string
  ): Promise<{ readonly path: string; readonly stat: IHostFileStat }> {
    return this.commitBackend.repositoryAssistedCommitWorkspaceCreate(repositoryPath)
  }

  async repositoryAssistedCommitWorkspaceRemove(
    repositoryPath: string,
    path: string,
    dev: number,
    ino: number
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitWorkspaceRemove(repositoryPath, path, dev, ino)
  }

  async repositoryAssistedCommitRename(
    repositoryPath: string,
    from: string,
    to: string
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitRename(repositoryPath, from, to)
  }

  async repositoryAssistedCommitUnlink(
    repositoryPath: string,
    path: string
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitUnlink(repositoryPath, path)
  }

  async repositoryAssistedCommitSelectedFileState(
    repositoryPath: string,
    path: string
  ): Promise<
    | { readonly kind: 'missing' }
    | { readonly kind: 'unsafe' | 'changed'; readonly message: string }
    | {
        readonly kind: 'directory'
        readonly mode: number
      }
    | {
        readonly kind: 'file' | 'symlink'
        readonly mode: number
        readonly bytesBase64: string
        readonly dev: number
        readonly ino: number
        readonly mtimeMs: number
        readonly ctimeMs: number
      }
  > {
    return this.commitBackend.repositoryAssistedCommitSelectedFileState(repositoryPath, path)
  }

  async repositoryAssistedCommitReadDir(
    repositoryPath: string,
    path: string
  ): Promise<ReadonlyArray<string> | null> {
    return this.commitBackend.repositoryAssistedCommitReadDir(repositoryPath, path)
  }

  async repositoryAssistedCommitPushParentsVerify(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<
    { readonly kind: 'ok' } | { readonly kind: 'unsafe'; readonly path: string }
  > {
    return this.commitBackend.repositoryAssistedCommitPushParentsVerify(repositoryPath, paths)
  }

  async repositoryAssistedCommitSelectedFilesVerify(
    repositoryPath: string,
    files: ReadonlyArray<{
      readonly path: string
      readonly expected: {
        readonly kind: 'missing' | 'directory' | 'file' | 'symlink'
        readonly mode: number
        readonly dev: number
        readonly ino: number
        readonly mtimeMs: number
        readonly ctimeMs: number
      }
    }>
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'mismatch'; readonly path: string }
    | { readonly kind: 'unsafe'; readonly path: string }
  > {
    return this.commitBackend.repositoryAssistedCommitSelectedFilesVerify(repositoryPath, files)
  }

  async repositoryAssistedCommitPushDirectoryScan(
    repositoryPath: string,
    path: string
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'mismatch'; readonly path: string }
  > {
    return this.commitBackend.repositoryAssistedCommitPushDirectoryScan(repositoryPath, path)
  }

  async repositoryAssistedCommitTreeEntry(
    repositoryPath: string,
    tree: string,
    path: string,
    environment?: Record<string, string | undefined>
  ): Promise<
    | { readonly kind: 'missing' }
    | { readonly kind: 'unsupported' }
    | { readonly kind: 'entry'; readonly mode: string; readonly sha: string }
  > {
    return this.commitBackend.repositoryAssistedCommitTreeEntry(repositoryPath, tree, path, environment)
  }

  async repositoryAssistedCommitTreeRevision(
    repositoryPath: string,
    revision: string,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    return this.commitBackend.repositoryAssistedCommitTreeRevision(repositoryPath, revision, environment)
  }

  async repositoryAssistedCommitCaptureConfig(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly filemode: boolean | null
    readonly symlinks: boolean | null
    readonly filterOutput: string
  }> {
    return this.commitBackend.repositoryAssistedCommitCaptureConfig(repositoryPath, environment)
  }

  async repositoryAssistedCommitIndexTree(
    repositoryPath: string,
    base: string | null,
    options: {
      readonly entries?: ReadonlyArray<{
        readonly path: string
        readonly entry: { readonly mode: string; readonly sha: string } | null
      }>
      readonly indexEntries?: Buffer
      readonly includeIndex?: boolean
      readonly useEnvironmentIndex?: boolean
      readonly environment?: Record<string, string | undefined>
    } = {}
  ): Promise<{ readonly tree: string; readonly index: Buffer | null }> {
    return this.commitBackend.repositoryAssistedCommitIndexTree(repositoryPath, base, options)
  }

  async repositoryAssistedCommitDiffDriver(
    repositoryPath: string,
    path: string,
    environment?: Record<string, string | undefined>
  ): Promise<
    | { readonly kind: 'safe' }
    | { readonly kind: 'ambiguous-sentinel' }
    | { readonly kind: 'textconv' }
    | { readonly kind: 'fallback-textconv' }
  > {
    return this.commitBackend.repositoryAssistedCommitDiffDriver(repositoryPath, path, environment)
  }

  async repositoryAssistedCommitBlob(
    repositoryPath: string,
    sha: string,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    return this.commitBackend.repositoryAssistedCommitBlob(repositoryPath, sha, environment)
  }

  async repositoryAssistedCommitHashBlob(
    repositoryPath: string,
    bytes: Buffer,
    path: string | undefined,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    return this.commitBackend.repositoryAssistedCommitHashBlob(repositoryPath, bytes, path, environment)
  }

  async repositoryAssistedCommitVerifyCreatedCommit(
    repositoryPath: string,
    sha: string,
    parent: string | null,
    tree: string,
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly replacementOrGraft: boolean
    readonly object: Buffer
    readonly hookIndexTree: string
  }> {
    return this.commitBackend.repositoryAssistedCommitVerifyCreatedCommit(repositoryPath, sha, parent, tree, environment)
  }

  async repositoryAssistedCommitValidateMessages(
    repositoryPath: string,
    initialSha: string | null,
    trees: ReadonlyArray<string>,
    messages: ReadonlyArray<string>,
    signOff: boolean,
    environment?: Record<string, string | undefined>,
    signal?: AbortSignal
  ): Promise<ReadonlyArray<Buffer>> {
    return this.commitBackend.repositoryAssistedCommitValidateMessages(repositoryPath, initialSha, trees, messages, signOff, environment, signal)
  }

  async repositoryAssistedCommitPrivateTip(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<string | null> {
    return this.commitBackend.repositoryAssistedCommitPrivateTip(repositoryPath, environment)
  }

  async repositoryAssistedCommitFrozenDiff(
    repositoryPath: string,
    base: string,
    tree: string,
    paths: ReadonlyArray<string>,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    return this.commitBackend.repositoryAssistedCommitFrozenDiff(repositoryPath, base, tree, paths, environment)
  }

  async repositoryAssistedCommitCertifyDiff(
    repositoryPath: string,
    base: string | null,
    path: string,
    environment?: Record<string, string | undefined>
  ): Promise<Buffer> {
    return this.commitBackend.repositoryAssistedCommitCertifyDiff(repositoryPath, base, path, environment)
  }

  async repositoryAssistedCommitNativeFullConversion(
    repositoryPath: string,
    baseTree: string,
    revision: string,
    path: string,
    bytes: Buffer,
    mode: string,
    filterOutput: string,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    return this.commitBackend.repositoryAssistedCommitNativeFullConversion(repositoryPath, baseTree, revision, path, bytes, mode, filterOutput, environment)
  }

  async repositoryAssistedCommitCreate(
    repositoryPath: string,
    message: string,
    options: {
      readonly skipHooks: boolean
      readonly signOff: boolean
      readonly allowEmpty: boolean
      readonly environment?: Record<string, string | undefined>
      readonly signal?: AbortSignal
      readonly onHookProgress?: (event: {
        readonly hookName: string
        readonly status: 'started' | 'finished' | 'failed'
      }) => void
      readonly onHookFailure?: (
        hookName: string,
        output: Uint8Array
      ) => Promise<'abort' | 'ignore'>
      readonly onOutput?: (output: {
        readonly stream: 'stdout' | 'stderr'
        readonly bytes: Uint8Array
      }) => void
    }
  ): Promise<{
    readonly code: number
    readonly stdout: Buffer
    readonly stderr: Buffer
  }> {
    return this.commitBackend.repositoryAssistedCommitCreate(repositoryPath, message, options)
  }

  async repositoryAssistedCommitGitPath(
    repositoryPath: string,
    gitPath: string
  ): Promise<string> {
    return this.commitBackend.repositoryAssistedCommitGitPath(repositoryPath, gitPath)
  }

  async repositoryAssistedCommitPushPaths(
    repositoryPath: string,
    branchRef: string,
    environment?: Record<string, string | undefined>
  ): Promise<{
    readonly gitDirectory: string
    readonly config: string
    readonly commonDirectory: string
    readonly branch: string
    readonly packedRefs: string
    readonly shallow: string
    readonly grafts: string
    readonly replace: string
  }> {
    return this.commitBackend.repositoryAssistedCommitPushPaths(repositoryPath, branchRef, environment)
  }

  async repositoryAssistedCommitSafety(
    repositoryPath: string
  ): Promise<
    | { readonly kind: 'ok' }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    return this.commitBackend.repositoryAssistedCommitSafety(repositoryPath)
  }

  async repositoryAssistedCommitHead(
    repositoryPath: string,
    environment?: Record<string, string | undefined>
  ): Promise<AssistedCommitHeadResult> {
    return this.commitBackend.repositoryAssistedCommitHead(repositoryPath, environment)
  }


  async repositoryAssistedCommitFenceCapture(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    mode: 'versions' | 'mutable_file' | 'mutable_tree' | 'object_tree',
    budget = 4096
  ): Promise<string> {
    return this.commitBackend.repositoryAssistedCommitFenceCapture(repositoryPath, paths, mode, budget)
  }

  async repositoryAssistedCommitFenceVerify(
    repositoryPath: string,
    fenceId: string
  ): Promise<string | null> {
    return this.commitBackend.repositoryAssistedCommitFenceVerify(repositoryPath, fenceId)
  }

  async repositoryAssistedCommitFenceVerifyMany(
    repositoryPath: string,
    fenceIds: ReadonlyArray<string>
  ): Promise<string | null> {
    return this.commitBackend.repositoryAssistedCommitFenceVerifyMany(repositoryPath, fenceIds)
  }

  async repositoryAssistedCommitFenceRelease(
    repositoryPath: string,
    fenceId: string
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitFenceRelease(repositoryPath, fenceId)
  }

  async repositoryAssistedCommitLockAcquire(
    repositoryPath: string,
    path: string,
    mode?: number,
    createParent = false
  ): Promise<{
    readonly lockId: number
    readonly dev: number
    readonly ino: number
    readonly mode: number
  }> {
    return this.commitBackend.repositoryAssistedCommitLockAcquire(repositoryPath, path, mode, createParent)
  }

  async repositoryAssistedCommitLockRelease(
    repositoryPath: string,
    lockId: number,
    closeOnly = false
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitLockRelease(repositoryPath, lockId, closeOnly)
  }

  async repositoryAssistedCommitLockConsume(
    repositoryPath: string,
    lockId: number
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitLockConsume(repositoryPath, lockId)
  }

  async repositoryAssistedCommitLockWrite(
    repositoryPath: string,
    lockId: number,
    write: {
      readonly data?: Uint8Array
      readonly chmod?: number
      readonly atimeMs?: number
      readonly mtimeMs?: number
      readonly sync?: boolean
    }
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitLockWrite(repositoryPath, lockId, write)
  }

  async repositoryAssistedCommitInstallFile(
    repositoryPath: string,
    lockId: number,
    targetPath: string,
    expectedPreState: 'unchanged' | 'may_exist' | 'missing'
  ): Promise<void> {
    return this.commitBackend.repositoryAssistedCommitInstallFile(repositoryPath, lockId, targetPath, expectedPreState)
  }

  async repositoryAssistedCommitInitializePrivate(
    repositoryPath: string,
    input: {
      readonly directory: string
      readonly workTree: string
      readonly headBase64: string
      readonly indexPath: string
      readonly passthrough?: Record<string, string | undefined>
      readonly externalAttributesBase64?: string
    }
  ): Promise<
    | {
        readonly kind: 'ok'
        readonly environment: Record<string, string | undefined>
      }
    | { readonly kind: 'invalid'; readonly message: string }
  > {
    return this.commitBackend.repositoryAssistedCommitInitializePrivate(repositoryPath, input)
  }

  async repositoryHasMergeCommits(
    repositoryPath: string,
    range: string
  ): Promise<boolean> {
    return this.commitBackend.repositoryHasMergeCommits(repositoryPath, range)
  }

  async repositoryRendererCommit(
    repositoryPath: string,
    revision: string
  ): Promise<string | null> {
    return this.commitBackend.repositoryRendererCommit(repositoryPath, revision)
  }

  async checkoutDetachedCommit(
    repositoryPath: string,
    commit: string,
    allowFileProtocol: boolean
  ): Promise<void> {
    return this.checkoutBackend.checkoutDetachedCommit(repositoryPath, commit, allowFileProtocol)
  }

  async repositoryRendererCommitChanges(
    repositoryPath: string,
    revision: string
  ): Promise<string> {
    return this.commitBackend.repositoryRendererCommitChanges(repositoryPath, revision)
  }

  async repositoryRendererCommitDiff(
    repositoryPath: string,
    revision: string,
    path: string,
    oldPath: string | undefined,
    hideWhitespace: boolean
  ): Promise<Uint8Array | { kind: 'unrenderable'; prefix: Uint8Array }> {
    return this.commitBackend.repositoryRendererCommitDiff(repositoryPath, revision, path, oldPath, hideWhitespace)
  }

  async repositorySelectedCommitPreview(
    repositoryPath: string,
    selection: SelectedCommitSelection
  ): Promise<ISelectedCommitReview> {
    return this.commitBackend.repositorySelectedCommitPreview(repositoryPath, selection)
  }


  async prepareSelectedCommit(
    repositoryPath: string,
    selection: SelectedCommitSelection,
    basis: string,
    options: Pick<BackendRequestOptions, 'signal' | 'deadlineMs'> = {}
  ): Promise<string> {
    return this.commitBackend.prepareSelectedCommit(repositoryPath, selection, basis, options)
  }

  async publishSelectedCommit(
    repositoryPath: string,
    id: string,
    message: string,
    options: {
      readonly noVerify?: boolean
      readonly signOff?: boolean
      readonly allowLargeFiles?: boolean
      readonly signal?: AbortSignal
      readonly deadlineMs?: number
      readonly onHookProgress?: (progress: ICommitHookProgress) => void
      readonly onOutput?: (output: {
        readonly stream: 'stdout' | 'stderr'
        readonly bytes: Uint8Array
      }) => void
    } = {}
  ): Promise<IPublishedSelectedCommit> {
    return this.commitBackend.publishSelectedCommit(repositoryPath, id, message, options)
  }

  async listCommitCheckpoints(
    repositoryPath: string
  ): Promise<ReadonlyArray<CommitCheckpoint>> {
    return this.commitBackend.listCommitCheckpoints(repositoryPath)
  }

  async forgetCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<void> {
    return this.commitBackend.forgetCommitCheckpoint(repositoryPath, id)
  }

  async inspectCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<CommitCheckpointInspection> {
    return this.commitBackend.inspectCommitCheckpoint(repositoryPath, id)
  }

  async recoverPublishedCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<string> {
    return this.commitBackend.recoverPublishedCommitCheckpoint(repositoryPath, id)
  }

  async closeUnchangedCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<void> {
    return this.commitBackend.closeUnchangedCommitCheckpoint(repositoryPath, id)
  }

  async revalidateCommitCheckpoint(
    repositoryPath: string,
    id: string
  ): Promise<{ readonly basis: string; readonly matches: boolean }> {
    return this.commitBackend.revalidateCommitCheckpoint(repositoryPath, id)
  }

  async revertReviewedCommit(
    repositoryPath: string,
    commit: string,
    expected: {
      readonly head: string
      readonly branch: string | null
      readonly merge: boolean
    }
  ): Promise<void> {
    return this.commitBackend.revertReviewedCommit(repositoryPath, commit, expected)
  }

  /** Initialize the requested directory without changing the selected repository. */
  async initializeDesktopRepository(
    path: string,
    defaultBranch: string
  ): Promise<void> {
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'initialize_repository',
              repository_path: path,
              default_branch: defaultBranch,
            },
          })
        : await this.request('initialize_desktop_repository', {
            path,
            default_branch: defaultBranch,
          })
    if (value !== null) {
      throw invalidResponse('Invalid repository initialization response')
    }
  }

  /** Resolve the author or committer identity Git would use. */
  async repositoryEffectiveGitIdentity(
    repositoryPath: string,
    role: 'author' | 'committer',
    environment?: Record<string, string | undefined>
  ): Promise<string | null> {
    const serializedEnvironment = serializeGitEnvironment(environment)
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(
            repositoryPath,
            role === 'author'
              ? 'git_author_identity'
              : 'git_committer_identity',
            { environment: serializedEnvironment }
          )
        : await this.request('git_repository_effective_identity', {
            path: repositoryPath,
            role,
            environment: serializedEnvironment,
          })
    if (value !== null && (typeof value !== 'string' || value.length > 65536)) {
      throw invalidResponse('Invalid effective Git identity response')
    }
    return value
  }

  /** Resolve ordinary fetch remotes, or return null for sensitive URL forms. */
  // Remote domain — delegated to the extracted RemoteBackend module.
  private readonly remoteBackend = new RemoteBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options)
    ,
    (requestId, decisionId, ignoreFailure) =>
      this.sendHookDecision(requestId,decisionId,ignoreFailure)
    ,
    (decisionId, ignore) => this.wry!.hookDecision(decisionId, ignore)
  )

  async repositorySafeFetchRemotes(
    repositoryPath: string
  ): Promise<ReadonlyArray<{
    readonly name: string
    readonly url: string
  }> | null> {
    return this.remoteBackend.repositorySafeFetchRemotes(repositoryPath)
  }

  async repositorySafeRemoteUrl(
    repositoryPath: string,
    name: string
  ): Promise<
    | { readonly kind: 'resolved'; readonly url: string }
    | { readonly kind: 'missing' | 'unsupported' }
  > {
    return this.remoteBackend.repositorySafeRemoteUrl(repositoryPath, name)
  }

  async manageRepositoryRemote(
    repositoryPath: string,
    action:
      | {
          readonly type: 'add' | 'set_url'
          readonly name: string
          readonly url: string
        }
      | { readonly type: 'remove'; readonly name: string }
  ): Promise<'updated' | 'unsupported'> {
    return this.remoteBackend.manageRepositoryRemote(repositoryPath, action)
  }

  async repositoryAssistedCommitRemotePushUrls(
    repositoryPath: string,
    remote: string,
    all: boolean,
    environment?: Record<string, string | undefined>
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return this.remoteBackend.repositoryAssistedCommitRemotePushUrls(repositoryPath, remote, all, environment)
  }

  async refreshRepositoryRemoteHead(
    repositoryPath: string,
    remote: string,
    expectedUrl: string,
    isBackgroundTask: boolean
  ): Promise<void | 'unsupported'> {
    return this.remoteBackend.refreshRepositoryRemoteHead(repositoryPath, remote, expectedUrl, isBackgroundTask)
  }

  async pullRepositoryRemote(
    repositoryPath: string,
    request: {
      readonly remote: string
      readonly expected_url: string
      readonly no_verify: boolean
      readonly report_progress: boolean
      readonly require_hook_callbacks: boolean
      readonly expected_saml_owner?: string
      readonly proxy?: RemoteProxy
    },
    onProgress?: (chunk: FetchProgressChunk) => void,
    onReviewed?: () => void
  ): Promise<PullFailure | undefined> {
    return this.remoteBackend.pullRepositoryRemote(repositoryPath, request, onProgress, onReviewed)
  }

  async fetchRepositoryRemote(
    repositoryPath: string,
    remote: string,
    expectedUrl: string,
    recurseSubmodules: boolean,
    isBackgroundTask = false,
    expectedSamlOwner?: string,
    onProgress?: (chunk: FetchProgressChunk) => void,
    refspec?: string,
    proxy?: RemoteProxy
  ): Promise<FetchFailure | undefined> {
    return this.remoteBackend.fetchRepositoryRemote(repositoryPath, remote, expectedUrl, recurseSubmodules, isBackgroundTask, expectedSamlOwner, onProgress, refspec, proxy)
  }

  async pushRepositoryRemote(
    repositoryPath: string,
    request: {
      readonly fence_ids?: ReadonlyArray<string>
      readonly remote: string
      readonly expected_url: string
      readonly local_branch: string
      readonly remote_branch: string | null
      readonly tags: ReadonlyArray<string>
      readonly force_with_lease: boolean
      readonly no_verify: boolean
      readonly report_progress: boolean
      readonly require_hook_callbacks: boolean
      readonly interactive_hook_decision?: boolean
      readonly proxy?: RemoteProxy
      readonly account?: {
        readonly host: string
        readonly login: string
        readonly id: number
      }
      readonly assisted?: {
        readonly expected_tip: string
        readonly remote_ref: string
        readonly raw_push_url: string
        readonly push_url_source: 'push-url' | 'fetch-url'
        readonly configured_url: string
        readonly config_parameters: string
      }
    },
    onProgress?: (chunk: FetchProgressChunk) => void,
    checkDestinations?: (destinations: ReadonlyArray<string>) => Promise<void>,
    onHookProgress?: (event: ICommitHookProgress) => void,
    signal?: AbortSignal,
    onHookFailure?: (output: Uint8Array) => Promise<'abort' | 'ignore'>,
    onSpawnVerification?: () => Promise<void>
  ): Promise<PushFailure | undefined> {
    return this.remoteBackend.pushRepositoryRemote(repositoryPath, request, onProgress, checkDestinations, onHookProgress, signal, onHookFailure, onSpawnVerification)
  }

  async repositoryWorktrees(
    repositoryPath: string,
    fromGitDir = false
  ): Promise<
    ReadonlyArray<{
      readonly path: string
      readonly head: string
      readonly branch: string | null
      readonly isDetached: boolean
      readonly type: 'main' | 'linked'
      readonly isLocked: boolean
      readonly isPrunable: boolean
    }>
  > {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(
            repositoryPath,
            fromGitDir ? 'worktrees_from_git_dir' : 'worktrees',
            {}
          )
        : await this.request(
            fromGitDir
              ? 'repository_worktrees_from_git_dir'
              : 'repository_worktrees',
            { path: repositoryPath }
          )
    const invalid = () =>
      invalidResponse('Invalid working tree list')
    if (!Array.isArray(value)) throw invalid()
    const seen = new Set<string>()
    return value.map((entry, index) => {
      if (
        !isRecord(entry) ||
        !isBackendGitPath(entry.path) ||
        typeof entry.head !== 'string' ||
        !(entry.branch === null || typeof entry.branch === 'string') ||
        typeof entry.detached !== 'boolean' ||
        !(entry.locked === null || typeof entry.locked === 'string') ||
        !(entry.prunable === null || typeof entry.prunable === 'string') ||
        entry.main !== (index === 0) ||
        typeof entry.bare !== 'boolean'
      )
        throw invalid()
      let path: string
      try {
        path =
          typeof entry.path === 'string'
            ? entry.path
            : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
                new Uint8Array(entry.path.bytes)
              )
      } catch {
        throw backendFailure('unsupported_path', 'A working tree path cannot be represented safely')
      }
      if (!path || path.includes('\0') || seen.has(path)) throw invalid()
      seen.add(path)
      return {
        path,
        head: entry.head,
        branch: entry.branch,
        isDetached: entry.detached,
        type: entry.main ? 'main' : 'linked',
        isLocked: entry.locked !== null,
        isPrunable: entry.prunable !== null,
      }
    })
  }

  /** Resolve one remote, retaining a distinct fallback for sensitive URLs. */
  /** Apply a supported remote configuration change without echoing its URL. */
  /**
   * Read the real index state through the Rust host. `path` must be the
   * repository's resolved index path; the host rejects anything else.
   */

  /** Canonicalize an absolute host path; `null` means the entry is missing. */
  /** lstat an absolute host path; `null` means the entry is missing. */
  /** Read a bounded regular file; `null` means the entry is missing. */
  /** Read a symlink's target; `null` means the entry is missing. */
  /**
   * Verified open/read/recheck of a regular file. Returns the resolved
   * physical path and bytes, or nulls when the entry (or its parent chain)
   * is absent.
   */
  /** Verified-read several absolute host paths in one call, order preserved. */
  /** Create an owned temporary workspace directory. */
  /** Remove an owned workspace directory after identity proof. */
  /** Rename an absolute host path onto another. */
  /** Remove a single non-directory host path. */
  /**
   * Capture one selected repository file's identity and contents. The host
   * verifies ancestors, stats, reads, and re-stats in one operation.
   */
  /** List directory entry names; `null` means the directory is missing. */
  /** Verify absolute parent paths are real directories. */
  /** Re-verify selected files against snapshot expectations. */
  /** Verify every entry under a path is a real directory. */
  async repositoryRendererHooks(
    repositoryPath: string,
    filter: ReadonlyArray<string> | undefined,
    environment?: Record<string, string | undefined>
  ): Promise<{ readonly path: string; readonly hooks: ReadonlyArray<string> }> {
    const value = await this.repositoryRead(repositoryPath, 'renderer_hooks', {
      filter: filter ?? null,
      environment: serializeGitEnvironment(environment),
    })
    if (
      isRecord(value) &&
      typeof value.path === 'string' &&
      value.path.length > 0 &&
      value.path.length <= 65536 &&
      Array.isArray(value.hooks) &&
      value.hooks.length <= 64 &&
      value.hooks.every(
        hook =>
          typeof hook === 'string' && hook.length > 0 && hook.length <= 256
      )
    ) {
      return { path: value.path, hooks: value.hooks }
    }
    throw invalidResponse('Invalid renderer hooks response')
  }

  async repositoryRendererCredential(
    repositoryPath: string,
    command: 'fill' | 'approve' | 'reject',
    input: string,
    interactive: boolean,
    softwareRendering: boolean
  ): Promise<Buffer> {
    if (input.length > 256 * 1024) {
      throw backendFailure('invalid_request', 'Invalid renderer credential request')
    }
    const value = await this.repositoryRead(
      repositoryPath,
      'renderer_credential',
      {
        command,
        input_base64: Buffer.from(input, 'utf8').toString('base64'),
        interactive,
        software_rendering: softwareRendering,
      }
    )
    if (
      isRecord(value) &&
      typeof value.bytes_base64 === 'string' &&
      value.bytes_base64.length <= 2 * 1024 * 1024
    ) {
      const bytes = Buffer.from(value.bytes_base64, 'base64')
      if (bytes.length <= 1024 * 1024) {
        return bytes
      }
    }
    throw invalidResponse('Invalid renderer credential response')
  }

  /** Read the assisted-commit HEAD identity and Git directory through Rust. */
  /** Read the validated paths and expected value for a parent-owned ref lock. */
  async repositoryRefLockContext(
    repositoryPath: string,
    reference: string,
    expectedValue: string
  ): Promise<{
    readonly paths: ReadonlyArray<string>
    readonly matches: boolean
  }> {
    const value = await this.repositoryRead(
      repositoryPath,
      'ref_lock_context',
      {
        reference,
        expected_value: expectedValue,
      }
    )
    if (
      !isRecord(value) ||
      !Array.isArray(value.paths) ||
      value.paths.length < 1 ||
      value.paths.length > 2 ||
      !value.paths.every(
        path =>
          typeof path === 'string' && path.length > 0 && path.length <= 65536
      ) ||
      typeof value.matches !== 'boolean'
    ) {
      throw invalidResponse('Invalid ref lock context response')
    }
    return { paths: value.paths, matches: value.matches }
  }

  /** Run one typed assisted-commit file operation through the host. */
  /** Capture a reusable host metadata/routing certificate. Release after use. */
  /** Recheck without consuming the fence. Null means all certified paths match. */
  /** Recheck several fences in one call; null means all certified paths match. */
  /** Explicitly retire a host-held fence; repeated release is harmless. */
  /**
   * Exclusively create a lock file owned by the host and pin its (dev, ino)
   * identity. The descriptor stays host-side until release or install.
   */
  /**
   * Close the pinned descriptor and, unless the lock was consumed or
   * `closeOnly` was requested, re-verify identity and unlink the lock path.
   */
  /** Mark a lock consumed so a later release cannot unlink a replacement. */
  /** Apply staged write/chmod/utimes/sync steps on the pinned descriptor. */
  /**
   * Verify the lock still owns its pinned inode, check the target pre-state,
   * close the descriptor and install the staged file with a rename.
   */
  /**
   * Materialize the private assisted-commit Git directory in the Rust host.
   * `directory` must be a fresh empty directory and `indexPath` must live
   * directly inside it; the host rejects anything else.
   */
  /** Read a symbolic ref in the requested repository. */
  async repositorySymbolicRef(
    repositoryPath: string,
    reference: string
  ): Promise<string | null> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(repositoryPath, 'symbolic_ref', {
            reference,
          })
        : await this.request('repository_symbolic_ref', {
            path: repositoryPath,
            reference,
          })
    if (value !== null && (typeof value !== 'string' || value.length > 65536)) {
      throw invalidResponse('Invalid symbolic ref response')
    }
    return value
  }

  /** Read a repository's local or inherited Git identity through Rust. */
  async repositoryGitIdentityValue(
    repositoryPath: string,
    key: 'user.name' | 'user.email',
    onlyLocal: boolean
  ): Promise<string | null> {
    const value = await this.repositoryRead(
      repositoryPath,
      'git_identity_value',
      {
        key,
        only_local: onlyLocal,
      }
    )
    if (value !== null && typeof value !== 'string') {
      throw invalidResponse('Invalid repository Git identity response')
    }
    return value
  }

  /** Update or remove one local identity field for the intended repository. */
  async setRepositoryGitIdentityValue(
    repositoryPath: string,
    key: 'user.name' | 'user.email',
    value: string | null
  ): Promise<void> {
    if (this.transport === 'wry') {
      const operation =
        value === null
          ? { type: 'unset_repository', repository_path: repositoryPath, key }
          : {
              type: 'set_repository',
              repository_path: repositoryPath,
              key,
              value,
            }
      await this.request('git_info', { operation }, {})
      return
    }
    await this.repositoryRead(repositoryPath, 'set_git_setting', {
      scope: 'local',
      key,
      value,
    })
  }

  /** Classify a directory before it has been selected as a repository. */
  async repositoryType(
    path: string
  ): Promise<
    | { kind: 'bare' | 'missing' }
    | { kind: 'regular'; topLevelWorkingDirectory: string; gitDir: string }
    | { kind: 'unsafe'; path: string }
  > {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(path, 'repository_type', {})
        : await this.request('repository_type', { path })
    if (isRecord(value)) {
      if (value.kind === 'bare' || value.kind === 'missing')
        return { kind: value.kind }
      if (value.kind === 'unsafe' && typeof value.path === 'string')
        return { kind: 'unsafe', path: value.path }
      if (
        value.kind === 'regular' &&
        typeof value.topLevelWorkingDirectory === 'string' &&
        typeof value.gitDir === 'string'
      ) {
        return {
          kind: 'regular',
          topLevelWorkingDirectory: value.topLevelWorkingDirectory,
          gitDir: value.gitDir,
        }
      }
    }
    throw invalidResponse('Invalid repository type response')
  }

  /** Check a directory independently of the currently selected repository. */
  async directoryExists(path: string): Promise<boolean> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(path, 'directory_exists', {})
        : await this.request('directory_exists', { path })
    if (typeof value !== 'boolean') {
      throw invalidResponse('Invalid directory check response')
    }
    return value
  }

  /** Check for a file or directory without selecting a repository. */
  async pathExists(path: string): Promise<boolean> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(path, 'path_exists', {})
        : await this.request('path_exists', { path })
    if (typeof value !== 'boolean') {
      throw invalidResponse('Invalid path check response')
    }
    return value
  }

  /** Describe a clone destination without selecting a repository. */
  // Clone domain — delegated to the extracted CloneBackend module.
  private readonly cloneBackend = new CloneBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts)
  )

  async cloneDestinationStatus(
    path: string
  ): Promise<
    | 'missing'
    | 'empty'
    | 'not_empty'
    | 'not_directory'
    | 'dangling_symlink'
    | 'unreadable'
  > {
    return this.cloneBackend.cloneDestinationStatus(path)
  }

  /** List pending selected-clone recoveries without exposing credentials. */
  async listNativeCloneRecoveries(): Promise<
    ReadonlyArray<INativeCloneRecoveryRecord>
  > {
    return this.cloneBackend.listNativeCloneRecoveries()
  }

  /** Clone without a renderer-mediated account through the typed host operation. */
  async cloneRepository(
    input: {
      readonly url: string
      readonly path: string
      readonly branch?: string
      readonly default_branch?: string
      readonly proxy?: { readonly http?: string; readonly https?: string }
      readonly allow_protocol?: string
      readonly config_parameters?: string
      readonly account?: {
        readonly host: string
        readonly login: string
        readonly id: number
      }
    },
    options: BackendRequestOptions = {}
  ): Promise<void> {
    return this.cloneBackend.cloneRepository(input, options)
  }

  /** Clone into an unselected destination with the explicitly selected account. */
  async cloneSelectedRepository(
    input: INativeCloneRequest,
    options: BackendRequestOptions = {}
  ): Promise<INativeCloneCompletion> {
    return this.cloneBackend.cloneSelectedRepository(input, options)
  }

  /** Recover a ready selected clone while retaining its staging path. */
  async recoverNativeClone(
    recoveryId: string,
    options: BackendRequestOptions = {}
  ): Promise<INativeCloneRecoveryResult> {
    return this.cloneBackend.recoverNativeClone(recoveryId, options)
  }

  /** Resolve an existing path or a prospective destination through Rust. */
  async canonicalMutationPath(path: string): Promise<string> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(path, 'canonical_mutation_path', {})
        : await this.request('canonical_mutation_path', { path })
    if (typeof value !== 'string') {
      throw invalidResponse('Invalid canonical path response')
    }
    return value
  }

  /** Trust one repository root after the user confirms the exception. */
  async trustRepository(path: string): Promise<void> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(path, 'trust_repository', {})
        : await this.request('trust_repository', { path })
    if (!isRecord(value) || value.trusted !== true) {
      throw invalidResponse('Invalid repository trust response')
    }
  }

  /** Fetch Git's disambiguated branches for one explicit repository. */
  async repositoryBranches(
    repositoryPath: string,
    prefixes: ReadonlyArray<string>
  ): Promise<ReadonlyArray<IBackendBranch>> {
    const value = await this.repositoryRead(
      repositoryPath,
      'branch_enumeration',
      { prefixes }
    )
    if (
      !Array.isArray(value) ||
      !value.every(
        branch =>
          branch !== null &&
          typeof branch === 'object' &&
          typeof branch.ref === 'string' &&
          typeof branch.name === 'string' &&
          (branch.upstream === null || typeof branch.upstream === 'string') &&
          (branch.upstream_ref === null ||
            typeof branch.upstream_ref === 'string') &&
          typeof branch.current === 'boolean' &&
          typeof branch.oid === 'string'
      )
    ) {
      throw invalidResponse('Invalid branch enumeration response')
    }
    return value
  }

  /** Fetch local refs merged into a selected branch. */
  async mergedRepositoryBranches(
    repositoryPath: string,
    branch: string
  ): Promise<ReadonlyArray<IBackendBranchRef>> {
    const value = await this.repositoryRead(repositoryPath, 'branch_merged', {
      branch,
    })
    if (
      !Array.isArray(value) ||
      !value.every(
        item =>
          item !== null &&
          typeof item === 'object' &&
          typeof item.ref === 'string' &&
          typeof item.oid === 'string'
      )
    ) {
      throw invalidResponse('Invalid merged branches response')
    }
    return value
  }

  async branchesPointingAt(
    repositoryPath: string,
    commitish: string
  ): Promise<ReadonlyArray<string> | null> {
    const value = await this.repositoryRead(
      repositoryPath,
      'branch_points_at',
      { commitish }
    )
    if (
      value !== null &&
      (!Array.isArray(value) || !value.every(item => typeof item === 'string'))
    ) {
      throw invalidResponse('Invalid branches pointing at response')
    }
    return value
  }

  async repositoryAheadBehind(
    repositoryPath: string,
    range: string
  ): Promise<{ readonly ahead: number; readonly behind: number } | null> {
    const value = await this.repositoryRead(repositoryPath, 'ahead_behind', {
      range,
    })
    if (value === null) return null
    if (
      !isRecord(value) ||
      typeof value.ahead !== 'number' ||
      typeof value.behind !== 'number' ||
      !Number.isSafeInteger(value.ahead) ||
      !Number.isSafeInteger(value.behind) ||
      value.ahead < 0 ||
      value.behind < 0
    ) {
      throw invalidResponse('Invalid ahead/behind response')
    }
    return { ahead: value.ahead, behind: value.behind }
  }

  /** Fetch the renderer's rebase-ordered revision list. */
  async repositoryRevisionList(
    repositoryPath: string,
    range: string
  ): Promise<string | null> {
    const value = await this.repositoryRead(repositoryPath, 'revision_list', {
      range,
    })
    if (value !== null && typeof value !== 'string') {
      throw invalidResponse('Invalid revision list response')
    }
    return value
  }

  async mutateRepositoryWorktree(
    repositoryPath: string,
    action:
      | {
          kind: 'add'
          path: string
          create_branch: string | null
          commitish: string | null
        }
      | { kind: 'remove'; path: string; force: boolean }
      | { kind: 'move'; from: string; to: string }
  ): Promise<void> {
    const call = (
      method: 'renderer_worktree_preview' | 'renderer_worktree_apply',
      extra: Record<string, unknown> = {}
    ) =>
      this.transport === 'wry'
        ? this.request('git_info', {
            operation: {
              type: 'worktree_mutation',
              repository_path: repositoryPath,
              operation: { method, action, ...extra },
            },
          })
        : this.repositoryRead(repositoryPath, method, { action, ...extra })
    let preview: unknown
    try {
      preview = await call('renderer_worktree_preview')
    } catch (error) {
      throw backendFailure('worktree_review_failed', `Unable to review worktree; refresh before retrying: ${toBackendError(error).message}`)
    }
    if (
      !isRecord(preview) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw backendFailure('worktree_review_failed', 'Invalid worktree review; refresh before retrying')
    let result: unknown
    try {
      result = await call('renderer_worktree_apply', { basis: preview.basis })
    } catch (error) {
      throw backendFailure('worktree_outcome_uncertain', `Worktree outcome is uncertain; inspect its location before retrying: ${toBackendError(error).message}`)
    }
    if (
      isRecord(result) &&
      result.kind === 'refused' &&
      typeof result.message === 'string'
    )
      throw backendFailure('git_error', result.message)
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stderr !== 'string'
    )
      throw new BackendError({
        code: 'worktree_outcome_uncertain',
        message:
          'Worktree outcome is uncertain; inspect its location before retrying',
        retryable: false,
      })
    if (result.code !== 0)
      throw backendFailure('worktree_outcome_uncertain', `Worktree operation failed; inspect its location before retrying: ${result.stderr || 'Git reported an error'}`)
  }

  /** Read staged paths without losing Git's filename boundaries. */
  async repositoryIndexChanges(repositoryPath: string): Promise<
    ReadonlyArray<{
      readonly path: string
      readonly status: 'A' | 'D' | 'M' | 'T' | 'U' | 'X'
    }>
  > {
    const value = await this.repositoryRead(repositoryPath, 'index_changes', {})
    if (!Array.isArray(value)) {
      throw invalidResponse('Invalid index changes response')
    }
    const seen = new Set<string>()
    return value.map(entry => {
      if (
        !isRecord(entry) ||
        !isBackendGitPath(entry.path) ||
        typeof entry.status !== 'string' ||
        !['A', 'D', 'M', 'T', 'U', 'X'].includes(entry.status)
      ) {
        throw invalidResponse('Invalid index changes response')
      }
      let path: string
      try {
        path =
          typeof entry.path === 'string'
            ? entry.path
            : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
                new Uint8Array(entry.path.bytes)
              )
      } catch {
        throw new BackendError({
          code: 'unsupported_path',
          message:
            'A staged filename cannot be represented safely; inspect the index before discarding changes',
          retryable: false,
        })
      }
      if (path.length === 0 || path.includes('\0') || seen.has(path)) {
        throw invalidResponse('Invalid or duplicate staged path')
      }
      seen.add(path)
      return { path, status: entry.status as 'A' | 'D' | 'M' | 'T' | 'U' | 'X' }
    })
  }

  async repositoryAuthors(
    repositoryPath: string,
    revisions: ReadonlyArray<string>
  ): Promise<
    ReadonlyArray<{ readonly oid: string; readonly identity: string }>
  > {
    const value = await this.repositoryRead(
      repositoryPath,
      'renderer_authors',
      { revisions }
    )
    const invalid = () =>
      invalidResponse('Invalid author response')
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !isRecord(value) ||
      !Array.isArray(value.resolved) ||
      value.resolved.length !== revisions.length ||
      !Array.isArray(value.authors) ||
      value.authors.length > 500
    )
      throw invalid()
    const resolved: string[] = []
    for (const [index, id] of value.resolved.entries()) {
      if (typeof id !== 'string' || !oid.test(id)) throw invalid()
      if (
        /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(revisions[index]) &&
        revisions[index].toLowerCase() !== id
      )
        throw invalid()
      resolved.push(id)
    }
    const expected = Array.from(new Set(resolved))
    if (value.authors.length !== expected.length) throw invalid()
    return value.authors.map((entry, index) => {
      if (
        !isRecord(entry) ||
        typeof entry.oid !== 'string' ||
        entry.oid !== expected[index] ||
        typeof entry.identity !== 'string' ||
        entry.identity.length > 131072
      )
        throw invalid()
      return { oid: entry.oid, identity: entry.identity }
    })
  }

  async repositoryRendererHistory(
    repositoryPath: string,
    revision: string | undefined,
    limit: number | undefined,
    skip: number | undefined,
    firstParent: boolean,
    excludeRemotes: boolean
  ): Promise<string | null> {
    if (
      [limit, skip].some(
        value =>
          value !== undefined && (!Number.isSafeInteger(value) || value < 0)
      )
    )
      throw backendFailure('invalid_request', 'Invalid history pagination')
    const params = {
      ...(this.transport === 'wry' ? { commitish: revision } : { revision }),
      limit,
      skip,
      first_parent: firstParent,
      exclude_remotes: excludeRemotes,
    }
    const value = await this.repositoryRead(
      repositoryPath,
      'renderer_history',
      params
    )
    if (
      value !== null &&
      (typeof value !== 'string' ||
        value.length > 3_000_000 ||
        value.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    )
      throw invalidResponse('Invalid history response')
    return value as string | null
  }

  async repositoryRendererReflog(
    repositoryPath: string,
    kind: 'branches' | 'stash'
  ): Promise<string | null> {
    const value = await this.repositoryRead(
      repositoryPath,
      kind === 'branches' ? 'renderer_recent_branches' : 'renderer_stash_log',
      {}
    )
    if (
      value !== null &&
      (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
    )
      throw invalidResponse('Invalid reflog response')
    return value as string | null
  }

  async repositoryProtectedResources(repositoryPath: string): Promise<{
    readonly paths: ReadonlyArray<string>
    readonly objectDirectories: ReadonlyArray<string>
    readonly objectRoutingDiagnostics: string
  }> {
    const value =
      this.transport === 'wry'
        ? await this.repositoryRead(repositoryPath, 'protected_resources', {})
        : await this.request('repository_protected_resources', {
            path: repositoryPath,
          })
    if (
      !isRecord(value) ||
      !Array.isArray(value.paths) ||
      !Array.isArray(value.object_directories) ||
      typeof value.object_routing_diagnostics !== 'string' ||
      value.paths.length < 4 ||
      value.paths.length > 32768 ||
      value.object_directories.length < 1 ||
      value.object_directories.length > 16384 ||
      ![...value.paths, ...value.object_directories].every(
        path =>
          typeof path === 'string' && path.length > 0 && !path.includes('\0')
      )
    )
      throw invalidResponse('Invalid repository resource paths')
    const paths = value.paths as string[]
    const objectDirectories = value.object_directories as string[]
    if (
      paths.length !== 2 * (3 + objectDirectories.length) ||
      paths[0] !== repositoryPath ||
      !objectDirectories.every((path, index) => paths[3 + index] === path)
    )
      throw invalidResponse('Incomplete repository resource paths')
    return {
      paths,
      objectDirectories,
      objectRoutingDiagnostics: value.object_routing_diagnostics,
    }
  }

  // Checkout domain — delegated to the extracted CheckoutBackend module.
  private readonly checkoutBackend = new CheckoutBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options)
    ,
    (repositoryPath, paths, action) =>
      this.repositoryMutateIndex(repositoryPath, paths, action)
  )

  async repositoryBranchCheckouts(
    repositoryPath: string,
    afterDate: Date
  ): Promise<string | null> {
    return this.checkoutBackend.repositoryBranchCheckouts(repositoryPath, afterDate)
  }

  async repositoryCheckoutIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    return this.checkoutBackend.repositoryCheckoutIndex(repositoryPath, paths)
  }

  async repositoryCheckoutHeadPaths(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    return this.checkoutBackend.repositoryCheckoutHeadPaths(repositoryPath, paths)
  }

  async reviewBranchCheckout(
    repositoryPath: string,
    reference: string,
    expectedTip: string
  ): Promise<{
    basis: string
    dirty: boolean
    sourceBranch: string | null
    sourceHead: string | null
    sourceStash: string | null
  }> {
    return this.checkoutBackend.reviewBranchCheckout(repositoryPath, reference, expectedTip)
  }

  async checkoutReviewedBranch(
    repositoryPath: string,
    reference: string,
    basis: string,
    strategy: 'AskForConfirmation' | 'StashOnCurrentBranch' | 'MoveToNewBranch',
    replaceStash: boolean
  ): Promise<void> {
    return this.checkoutBackend.checkoutReviewedBranch(repositoryPath, reference, basis, strategy, replaceStash)
  }

  async checkoutDirectBranch(
    repositoryPath: string,
    reference: string,
    expectedTip: string,
    allowFileProtocol: boolean
  ): Promise<void> {
    return this.checkoutBackend.checkoutDirectBranch(repositoryPath, reference, expectedTip, allowFileProtocol)
  }

  async repositoryRendererTagRefs(repositoryPath: string): Promise<string> {
    const value = await this.repositoryRead(
      repositoryPath,
      'renderer_tag_refs',
      {}
    )
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
      throw invalidResponse('Invalid tag refs response')
    return value
  }

  private async repositoryRendererRequest(
    repositoryPath: string,
    method:
      | 'renderer_commit_diff'
      | 'renderer_compare_diff'
      | 'renderer_compare_changes'
      | 'renderer_staged_diff'
      | 'renderer_resolution_begin'
      | 'renderer_resolution_append'
      | 'renderer_resolution_diff'
      | 'renderer_compare_diff_chunk'
      | 'renderer_compare_diff_release'
      | 'renderer_blob_prefix'
      | 'renderer_blob_snapshot'
      | 'renderer_blob_chunk'
      | 'renderer_working_diff'
      | 'renderer_working_file'
      | 'renderer_working_file_metadata'
      | 'renderer_write_working_file'
      | 'diff_detail'
      | 'select_diff'
      | 'select_renamed_diff'
      | 'discard_preview'
      | 'discard'
      | 'undo_discard'
      | 'list_discards'
      | 'forget_discard'
      | 'discard_batch_preview'
      | 'discard_batch'
      | 'conflict_detail'
      | 'stage_conflict'
      | 'resolve_conflict',
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (this.transport === 'wry') {
      return this.request('git_info', {
        operation: {
          type: 'reviewed_discard',
          repository_path: repositoryPath,
          operation: { method, ...params },
        },
      })
    }
    return this.repositoryRead(repositoryPath, method, params)
  }

  async repositoryWorkingFileMetadataVersions(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<ReadonlyArray<string | null>> {
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_working_file_metadata',
      { paths }
    )
    if (
      !isRecord(value) ||
      !Array.isArray(value.versions) ||
      value.versions.length !== paths.length ||
      value.versions.some(
        version =>
          version !== null &&
          (typeof version !== 'string' ||
            version.length === 0 ||
            version.length > 512 ||
            [...version].some(character => character.charCodeAt(0) < 0x20))
      )
    ) {
      throw invalidResponse('Invalid working file metadata response')
    }
    return value.versions as ReadonlyArray<string | null>
  }

  async repositoryWriteWorkingFile(
    repositoryPath: string,
    path: string,
    contents: string
  ): Promise<void> {
    const content = new TextEncoder().encode(contents)
    if (content.length > 70_000_000)
      throw backendFailure('invalid_request', 'Working file contents exceed the supported size')
    const upload = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_resolution_begin',
      {}
    )
    if (
      !isRecord(upload) ||
      upload.kind !== 'snapshot' ||
      upload.size !== 0 ||
      typeof upload.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(upload.id)
    )
      throw invalidResponse('Invalid working file upload')
    const uploadId = upload.id
    try {
      for (let offset = 0; offset < content.length; ) {
        const chunk = content.subarray(offset, offset + 24 * 1024)
        const data = btoa(String.fromCharCode(...chunk))
        const result = await this.repositoryRendererRequest(
          repositoryPath,
          'renderer_resolution_append',
          { snapshot_id: uploadId, offset, data }
        )
        offset += chunk.length
        if (!isRecord(result) || result.size !== offset)
          throw invalidResponse('Invalid working file upload progress')
      }
      const value = await this.repositoryRendererRequest(
        repositoryPath,
        'renderer_write_working_file',
        { path, snapshot_id: uploadId, size: content.length }
      )
      if (!isRecord(value) || value.written !== true)
        throw invalidResponse('Working file write outcome is uncertain')
    } catch (error) {
      try {
        await this.repositoryRendererRequest(
          repositoryPath,
          'renderer_compare_diff_release',
          { snapshot_id: uploadId }
        )
      } catch {}
      throw error
    }
  }

  /**
   * Capture the conflict certificate used for a suggestion. Delete-vs-modify
   * actions pass `null, true` to include large files, symlinks and gitlinks
   * without loading their contents into the renderer.
   */
  async repositoryCopilotConflictBasis(
    repositoryPath: string,
    path: string,
    maxWorkingBytes: number | null = 10_485_760,
    allowNonRegular = false
  ): Promise<{
    readonly basis: string
    readonly sha256: string | null
    readonly size: number | null
    readonly ours: boolean
    readonly theirs: boolean
  }> {
    if (
      maxWorkingBytes !== null &&
      (!Number.isSafeInteger(maxWorkingBytes) ||
        maxWorkingBytes < 0 ||
        maxWorkingBytes > 70_000_000)
    ) {
      throw backendFailure('invalid_request', 'Invalid conflict file size limit')
    }
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'conflict_detail',
      {
        path,
        ...(maxWorkingBytes === null
          ? {}
          : { max_working_bytes: maxWorkingBytes }),
        certificate_only: true,
      }
    )
    const invalid = () =>
      invalidResponse('Invalid conflict review')
    if (isRecord(value) && value.kind === 'too_large') {
      throw backendFailure('file_too_large', 'Conflict file exceeds the supported size')
    }
    if (
      !isRecord(value) ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      !Array.isArray(value.stages)
    ) {
      throw invalid()
    }
    const stages = new Set<number>()
    for (const item of value.stages) {
      if (
        !isRecord(item) ||
        (item.stage !== 1 && item.stage !== 2 && item.stage !== 3) ||
        stages.has(item.stage)
      ) {
        throw invalid()
      }
      stages.add(item.stage)
    }
    if (!stages.has(2) && !stages.has(3)) {
      throw invalid()
    }
    const working = value.working
    if (working === null && allowNonRegular) {
      return {
        basis: value.basis,
        sha256: null,
        size: null,
        ours: stages.has(2),
        theirs: stages.has(3),
      }
    }
    if (
      !isRecord(working) ||
      (working.kind !== 'regular' &&
        working.kind !== 'absent' &&
        !(allowNonRegular && working.kind === 'symlink'))
    ) {
      throw backendFailure('unsupported', 'Conflict file type cannot be reviewed')
    }
    const hashed = working.kind === 'regular' || working.kind === 'symlink'
    if (
      hashed &&
      (typeof working.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(working.sha256) ||
        typeof working.size !== 'number' ||
        !Number.isSafeInteger(working.size) ||
        working.size < 0)
    ) {
      throw invalid()
    }
    return {
      basis: value.basis,
      sha256:
        hashed && typeof working.sha256 === 'string' ? working.sha256 : null,
      size: hashed && typeof working.size === 'number' ? working.size : null,
      ours: stages.has(2),
      theirs: stages.has(3),
    }
  }

  /** Recheck a conflicted path and resolve it with a journaled Rust operation. */
  async repositoryResolveManualConflict(
    repositoryPath: string,
    path: string,
    choice: 'ours' | 'theirs' | 'delete' | 'edited',
    expected: { readonly ours: boolean; readonly theirs: boolean }
  ): Promise<void> {
    const detail = await this.repositoryRendererRequest(
      repositoryPath,
      'conflict_detail',
      { path }
    )
    if (
      !isRecord(detail) ||
      typeof detail.basis !== 'string' ||
      !/^[0-9a-f]{64}$/.test(detail.basis)
    )
      throw invalidResponse('Invalid conflict review; refresh the repository')
    if (!Array.isArray(detail.stages))
      throw invalidResponse('Invalid conflict stages')
    const stages = new Set<number>()
    for (const stage of detail.stages) {
      if (
        !isRecord(stage) ||
        (stage.stage !== 1 && stage.stage !== 2 && stage.stage !== 3) ||
        stages.has(stage.stage)
      )
        throw invalidResponse('Invalid conflict stages')
      stages.add(stage.stage)
    }
    if (stages.has(2) !== expected.ours || stages.has(3) !== expected.theirs)
      throw backendFailure('conflict_changed', 'Conflict sides changed; refresh and review the resolution')
    let result: unknown
    try {
      result =
        choice === 'edited'
          ? await this.repositoryRendererRequest(
              repositoryPath,
              'stage_conflict',
              { path, basis: detail.basis, allow_markers: true }
            )
          : await this.repositoryRendererRequest(
              repositoryPath,
              'resolve_conflict',
              { path, basis: detail.basis, choice }
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the conflict and recovery history before retrying`,
        retryable: false,
        recoveryId: cause.recoveryId,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.undo_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(result.undo_id)
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Conflict resolution outcome is uncertain; inspect the conflict and recovery history',
        retryable: false,
      })
  }

  async repositoryRendererCompareDiff(
    repositoryPath: string,
    before: string,
    after: string,
    mergeBase: boolean,
    path: string,
    oldPath: string | undefined,
    hideWhitespace: boolean
  ): Promise<Uint8Array | { kind: 'unrenderable'; prefix: Uint8Array } | null> {
    // A transport handles one request at a time. Keep each snapshot and its
    // chunk reads together so another comparison cannot block their release.
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      return await this.readComparisonSnapshot(
        repositoryPath,
        before,
        after,
        mergeBase,
        path,
        oldPath,
        hideWhitespace
      )
    } finally {
      releaseTurn()
    }
  }

  async repositoryRendererCompareChanges(
    repositoryPath: string,
    before: string,
    after: string,
    mergeBase: boolean
  ): Promise<Uint8Array | null> {
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      const result = await this.readComparisonSnapshot(
        repositoryPath,
        before,
        after,
        mergeBase,
        '',
        undefined,
        false,
        true
      )
      if (result !== null && !(result instanceof Uint8Array))
        throw invalidResponse('Changed files output exceeds the supported size')
      return result
    } finally {
      releaseTurn()
    }
  }

  private async readComparisonSnapshot(
    repositoryPath: string,
    before: string,
    after: string,
    mergeBase: boolean,
    path: string,
    oldPath: string | undefined,
    hideWhitespace: boolean,
    changes = false
  ): Promise<Uint8Array | { kind: 'unrenderable'; prefix: Uint8Array } | null> {
    const params = changes
      ? { before, after, merge_base: mergeBase }
      : {
          before,
          after,
          merge_base: mergeBase,
          path,
          old_path: oldPath ?? null,
          hide_whitespace: hideWhitespace,
        }
    let value: unknown
    try {
      value = await this.repositoryRendererRequest(
        repositoryPath,
        changes ? 'renderer_compare_changes' : 'renderer_compare_diff',
        changes ? params : { ...params, snapshot: true }
      )
    } catch (error) {
      // Older hosts reject unknown request fields before executing Git. The
      // read-only legacy request still has its original 2 MiB output bound.
      const message = error instanceof Error ? error.message : ''
      if (
        changes ||
        !/invalid typed repository request|invalid Git identity request|unknown field [`'“]?snapshot/i.test(
          message
        )
      )
        throw error
      value = await this.repositoryRendererRequest(
        repositoryPath,
        'renderer_compare_diff',
        params
      )
    }
    return this.comparisonSession.decodeComparisonSnapshot(repositoryPath, value, !mergeBase)
  }

  async repositoryReadSnapshot(
    repositoryPath: string,
    method: 'renderer_staged_diff' | 'renderer_working_file',
    params: Record<string, unknown>,
    expectedSha256?: string
  ): Promise<Uint8Array | null> {
    if (
      expectedSha256 !== undefined &&
      (method !== 'renderer_working_file' ||
        !/^[a-f0-9]{64}$/.test(expectedSha256))
    ) {
      throw backendFailure('invalid_request', 'Invalid working file certificate')
    }
    const requestedLimit = params.max_bytes
    if (
      requestedLimit !== undefined &&
      (method !== 'renderer_working_file' ||
        typeof requestedLimit !== 'number' ||
        !Number.isSafeInteger(requestedLimit) ||
        requestedLimit < 0 ||
        requestedLimit > 70_000_000)
    ) {
      throw backendFailure('invalid_request', 'Invalid working file size limit')
    }
    const maxBytes =
      typeof requestedLimit === 'number'
        ? requestedLimit
        : method === 'renderer_staged_diff'
          ? 10 * 1024 * 1024
          : 70_000_000
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      const value = await this.repositoryRendererRequest(
        repositoryPath,
        method,
        expectedSha256 === undefined ? params : { ...params, sha256: true }
      )
      if (
        method === 'renderer_working_file' &&
        requestedLimit !== undefined &&
        isRecord(value) &&
        value.kind === 'too_large'
      )
        throw backendFailure('file_too_large', 'Working file exceeds the supported size')
      const result = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        method === 'renderer_staged_diff',
        maxBytes
      )
      if (result !== null && !(result instanceof Uint8Array))
        throw invalidResponse('Invalid comparison snapshot')
      if (
        expectedSha256 !== undefined &&
        (!isRecord(value) || value.sha256 !== expectedSha256)
      ) {
        throw backendFailure('conflict_changed', 'Conflict file changed while reading')
      }
      return result
    } finally {
      releaseTurn()
    }
  }

  async repositoryResolutionDiff(
    repositoryPath: string,
    path: string,
    options: { content: string } | { stage: 'ours' | 'theirs' },
    hideWhitespace: boolean
  ): Promise<{ oldContents: string; newContents: string; raw: Uint8Array }> {
    const releaseTurn = await this.comparisonSession.acquireTurn()
    let uploadId: string | undefined
    try {
      const content = new TextEncoder().encode(
        'content' in options ? options.content : ''
      )
      if (content.length > 70_000_000)
        throw backendFailure('invalid_request', 'Resolution content exceeds the supported size')
      const upload = await this.repositoryRendererRequest(
        repositoryPath,
        'renderer_resolution_begin',
        {}
      )
      if (
        !isRecord(upload) ||
        upload.kind !== 'snapshot' ||
        upload.size !== 0 ||
        typeof upload.id !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(upload.id)
      )
        throw invalidResponse('Invalid resolution upload')
      uploadId = upload.id
      for (let offset = 0; offset < content.length; ) {
        const chunk = content.subarray(offset, offset + 24 * 1024)
        const data = btoa(String.fromCharCode(...chunk))
        const result = await this.repositoryRendererRequest(
          repositoryPath,
          'renderer_resolution_append',
          { snapshot_id: uploadId, offset, data }
        )
        offset += chunk.length
        if (!isRecord(result) || result.size !== offset)
          throw invalidResponse('Invalid resolution upload progress')
      }
      const value = await this.repositoryRendererRequest(
        repositoryPath,
        'renderer_resolution_diff',
        {
          snapshot_id: uploadId,
          size: content.length,
          path,
          stage: 'stage' in options ? (options.stage === 'ours' ? 2 : 3) : null,
          hide_whitespace: hideWhitespace,
        }
      )
      const result = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false
      )
      if (!(result instanceof Uint8Array) || result.length < 8)
        throw invalidResponse('Invalid resolution preview')
      const lengths = new DataView(result.buffer, result.byteOffset, 8)
      const oldLength = lengths.getUint32(0)
      const newLength = lengths.getUint32(4)
      const end = 8 + oldLength + newLength
      if (end > result.length)
        throw invalidResponse('Invalid resolution preview lengths')
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
      return {
        oldContents: decoder.decode(result.subarray(8, 8 + oldLength)),
        newContents: decoder.decode(result.subarray(8 + oldLength, end)),
        raw: result.subarray(end),
      }
    } finally {
      if (uploadId !== undefined) await this.comparisonSession.releaseComparisonSnapshot(uploadId)
      releaseTurn()
    }
  }

  /** Capture a review basis without publishing the selected index or committing. */
  async verifySelectedIndex(
    repositoryPath: string,
    review: Pick<ISelectedCommitReview, 'tree' | 'head' | 'branch'>
  ): Promise<boolean> {
    const operation = {
      method: 'verify_selected_index',
      tree: review.tree,
      head: review.head,
      branch: review.branch,
    }
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'selected_commit_preview',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryRead(repositoryPath, operation.method, operation)
    if (!isRecord(value) || typeof value.matches !== 'boolean')
      throw invalidResponse('Invalid staged tree verification')
    return value.matches
  }

  /** Live output is best-effort and bounded; the result contains the final output tails. */
  async repositoryInterpretTrailers(
    repositoryPath: string,
    message: string,
    trailers: ReadonlyArray<{ readonly token: string; readonly value: string }>,
    parse: boolean,
    unfold: boolean,
    environment?: Record<string, string | undefined>
  ): Promise<string> {
    const operation = {
      method: 'interpret_trailers',
      message,
      trailers,
      parse,
      unfold,
      environment: serializeGitEnvironment(environment),
    }
    const size = new TextEncoder().encode(
      JSON.stringify({
        ...operation,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transport === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure('invalid_request', 'Commit trailer request exceeds the transport limit')
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'interpret_trailers',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryRead(repositoryPath, operation.method, operation)
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
      throw invalidResponse('Invalid Git trailer response')
    return value
  }

  async repositoryResetIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    return this.repositoryMutateIndex(repositoryPath, paths, 'reset')
  }

  async repositoryUpdateIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    forceRemove: boolean
  ): Promise<void> {
    if (paths.length === 0 || paths.length > 4096)
      throw backendFailure('invalid_request', 'Invalid index selection')
    const operation = {
      method: 'renderer_update_index',
      paths,
      force_remove: forceRemove,
    }
    const size = new TextEncoder().encode(
      JSON.stringify({
        ...operation,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transport === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure('invalid_request', 'Index selection exceeds the request limit')
    let value: unknown
    try {
      value =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: 'update_index',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw invalidResponse('Index update outcome is uncertain; inspect the index')
    if (value.code !== 0)
      throw backendFailure('git_error', `${value.stderr || 'Unable to update the index'}; inspect the index`)
  }

  async repositoryUnstageAll(repositoryPath: string): Promise<void> {
    return this.repositoryClearIndex(repositoryPath, false)
  }

  async repositoryRemoveIndexAll(repositoryPath: string): Promise<void> {
    return this.repositoryClearIndex(repositoryPath, true)
  }

  /** Run a prepared ref transaction while the owning renderer verifies state. */
  async repositoryUpdateRefWithVerification(
    repositoryPath: string,
    input: {
      readonly reference: string
      readonly old_value: string
      readonly new_value: string | null
      readonly reason?: string
      readonly environment?: Record<string, string | undefined>
    },
    verify: () => Promise<void>,
    options: BackendRequestOptions = {}
  ): Promise<void> {
    const validOid = (value: string) =>
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
    const validReference = (value: string) =>
      value === 'HEAD' ||
      (value.startsWith('refs/') &&
        value.length <= 4096 &&
        value.split('/').every(
          part =>
            part.length > 0 &&
            !part.startsWith('.') &&
            !part.endsWith('.') &&
            !part.endsWith('.lock') &&
            !part.includes('..') &&
            [...part].every(character => {
              const code = character.charCodeAt(0)
              return (
                code > 0x20 && code !== 0x7f && !'~^:?*[\\'.includes(character)
              )
            })
        ))
    if (
      !validReference(input.reference) ||
      !validOid(input.old_value) ||
      (input.new_value !== null && !validOid(input.new_value)) ||
      (input.reason !== undefined &&
        (input.reason.length === 0 ||
          input.reason.length > 4096 ||
          [...input.reason].some(
            character =>
              character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f
          )))
    ) {
      throw backendFailure('invalid_request', 'Invalid guarded ref transaction')
    }

    let verification: Promise<void> | undefined
    let verificationError: unknown
    let verificationFailed = false
    const onCommitEvent = (event: unknown) => {
      if (
        !isRecord(event) ||
        event.event !== 'hook_decision' ||
        typeof event.decision_id !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(event.decision_id)
      ) {
        return
      }
      const decisionId = event.decision_id
      const requestId = event.request_id
      const respond = (verified: boolean) => {
        this.respondHookDecision(requestId, decisionId, verified)
      }
      if (verification !== undefined) {
        respond(false)
        return
      }
      verification = (async () => {
        try {
          await verify()
          respond(true)
        } catch (error) {
          verificationError = error
          verificationFailed = true
          respond(false)
        }
      })()
    }

    const operation = {
      method: 'renderer_update_ref_transaction',
      reference: input.reference,
      old_value: input.old_value,
      new_value: input.new_value,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      environment: serializeGitEnvironment(input.environment),
    }
    const requestOptions: BackendRequestOptions = {
      ...options,
      deadlineMs: 125_000,
      onCommitEvent,
    }
    let operationError: unknown
    try {
      if (this.transport === 'wry') {
        await this.request(
          'git_info',
          {
            operation: {
              type: 'update_ref_transaction',
              repository_path: repositoryPath,
              operation,
            },
          },
          requestOptions
        )
      } else {
        await this.repositoryRead(
          repositoryPath,
          operation.method,
          operation,
          requestOptions
        )
      }
    } catch (error) {
      operationError = toBackendError(error)
    }
    await verification
    if (operationError !== undefined) {
      if (verificationFailed) {
        throw new AggregateError(
          [operationError, verificationError],
          'Git ref guard and guarded work failed'
        )
      }
      throw operationError
    }
    if (verificationFailed) {
      throw verificationError
    }
    if (verification === undefined) {
      throw invalidResponse('Git ref transaction did not prepare')
    }
  }

  async repositoryDeleteInitialHead(
    repositoryPath: string,
    expectedOid: string
  ): Promise<void> {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(expectedOid))
      throw backendFailure('invalid_request', 'Invalid expected commit ID')
    const operation = {
      method: 'renderer_delete_initial_head',
      expected_oid: expectedOid,
    }
    let value: unknown
    try {
      value =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: 'delete_initial_head',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD and the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'HEAD deletion outcome is uncertain; inspect HEAD and the index',
        retryable: false,
      })
    if (value.code !== 0)
      throw backendFailure('git_error', `${value.stderr || 'Unable to delete HEAD'}; inspect HEAD and the index`)
  }

  private async repositoryClearIndex(
    repositoryPath: string,
    remove: boolean
  ): Promise<void> {
    const operation = {
      method: remove ? 'renderer_remove_index_all' : 'renderer_unstage_all',
    }
    let value: unknown
    try {
      value =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: 'reset_index',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw invalidResponse('Unstage outcome is uncertain; inspect the index')
    if (value.code !== 0)
      throw backendFailure('git_error', `${value.stderr || 'Unable to unstage files'}; inspect the index`)
  }

  private async repositoryMutateIndex(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    action: 'checkout' | 'reset' | 'head'
  ): Promise<void> {
    if ((paths.length === 0 && action !== 'head') || paths.length > 4096)
      throw backendFailure('invalid_request', 'Invalid index selection')
    const operation = {
      method:
        action === 'checkout'
          ? 'renderer_checkout_index'
          : action === 'head'
            ? 'renderer_checkout_head_paths'
            : 'renderer_reset_index',
      paths,
    }
    const size = new TextEncoder().encode(
      JSON.stringify({
        ...operation,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transport === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure('invalid_request', 'Index selection exceeds the request limit')
    let value: unknown
    try {
      value =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: action === 'reset' ? 'reset_index' : 'checkout_index',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the selected files before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Index operation outcome is uncertain; inspect the selected files',
        retryable: false,
      })
    if (value.code !== 0 && (action !== 'checkout' || value.code !== 1))
      throw backendFailure('git_error', `${value.stderr || 'Index operation failed'}; inspect the selected files`)
  }

  async repositorySubmoduleStatus(repositoryPath: string): Promise<string> {
    const operation = { method: 'renderer_submodule_status' }
    const value =
      this.transport === 'wry'
        ? await this.request('git_info', {
            operation: {
              type: 'submodule_status',
              repository_path: repositoryPath,
              operation,
            },
          })
        : await this.repositoryRead(repositoryPath, operation.method, operation)
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024)
      throw invalidResponse('Invalid submodule status response')
    return value
  }

  async repositoryResetSubmodules(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<void> {
    if (
      paths.length === 0 ||
      paths.length > 4096 ||
      new Set(paths).size !== paths.length
    )
      throw backendFailure('invalid_request', 'Select distinct submodule paths')
    const operation = { method: 'renderer_reset_submodules', paths }
    const size = new TextEncoder().encode(
      JSON.stringify({
        ...operation,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transport === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure('invalid_request', 'Submodule selection exceeds the request limit')
    let value: unknown
    try {
      value =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: 'reset_submodules',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the selected submodules before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Submodule reset outcome is uncertain; inspect the selected submodules',
        retryable: false,
      })
    if (value.code !== 0)
      throw backendFailure('git_error', `${value.stderr || 'Submodule reset failed'}; inspect the selected submodules`)
  }

  async repositoryUpdateSubmodules(
    repositoryPath: string,
    allowFileProtocol: boolean
  ): Promise<void> {
    const operation = {
      method: 'renderer_update_submodules',
      allow_file_protocol: allowFileProtocol,
    }
    let value: unknown
    try {
      value =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: 'update_submodules',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect submodules before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw invalidResponse('Submodule update outcome is uncertain; inspect submodules')
    if (value.code !== 0)
      throw backendFailure('git_error', `${value.stderr || 'Submodule update failed'}; inspect submodules`)
  }

  // Merge domain — delegated to the extracted MergeBackend module.
  private readonly mergeBackend = new MergeBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options)
  )

  async repositoryMergeBase(
    repositoryPath: string,
    first: string,
    second: string
  ): Promise<string | null> {
    return this.mergeBackend.repositoryMergeBase(repositoryPath, first, second)
  }

  async repositoryMergeTreePreview(
    repositoryPath: string,
    ours: string,
    theirs: string
  ): Promise<
    | { readonly kind: 'clean' | 'invalid' }
    | { readonly kind: 'conflicts'; readonly conflictedFiles: number }
  > {
    return this.mergeBackend.repositoryMergeTreePreview(repositoryPath, ours, theirs)
  }

  async finishRepositoryMergeCommit(repositoryPath: string): Promise<string> {
    return this.mergeBackend.finishRepositoryMergeCommit(repositoryPath)
  }

  async abortRepositorySquashMerge(
    repositoryPath: string,
    expectedHead: string,
    expectedBranch: string
  ): Promise<void> {
    return this.mergeBackend.abortRepositorySquashMerge(repositoryPath, expectedHead, expectedBranch)
  }

  async fastForwardRepositoryBranches(
    repositoryPath: string,
    branches: ReadonlyArray<{
      readonly ref: string
      readonly sha: string
      readonly upstreamRef: string
      readonly upstreamSha: string
    }>,
    recurseSubmodules: boolean
  ): Promise<void> {
    return this.mergeBackend.fastForwardRepositoryBranches(repositoryPath, branches, recurseSubmodules)
  }

  async startRepositoryMerge(
    repositoryPath: string,
    request: {
      readonly source_ref: string
      readonly source_head: string
      readonly current_ref: string
      readonly current_head: string
      readonly squash: boolean
      readonly no_verify: boolean
    }
  ): Promise<'complete' | 'conflict' | 'up_to_date'> {
    return this.mergeBackend.startRepositoryMerge(repositoryPath, request)
  }

  async mutateRepositoryTag(
    repositoryPath: string,
    operation:
      | {
          readonly method: 'tag_create_annotated'
          readonly name: string
          readonly target: string
        }
      | { readonly method: 'tag_delete'; readonly name: string }
  ): Promise<void> {
    if (
      operation.name.length === 0 ||
      operation.name.length > 4096 ||
      operation.name.includes('\0') ||
      (operation.method === 'tag_create_annotated' &&
        (operation.target.length === 0 ||
          operation.target.length > 4096 ||
          operation.target.includes('\0')))
    )
      throw backendFailure('invalid_request', 'Invalid tag request')
    let value: unknown
    try {
      value =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: 'tag_mutation',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect tags before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(value) ||
      !Number.isSafeInteger(value.code) ||
      typeof value.stdout !== 'string' ||
      typeof value.stderr !== 'string'
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Tag operation outcome is uncertain; inspect tags before retrying',
        retryable: false,
      })
    if (value.code !== 0)
      throw backendFailure('git_error', value.stderr || 'Git tag operation failed')
  }

  // Branch-lifecycle domain — delegated to the extracted BranchBackend module.
  private readonly branchBackend = new BranchBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options)
  )

  async createRepositoryBranch(
    repositoryPath: string,
    name: string,
    startPoint: string | null,
    noTrack: boolean
  ): Promise<void> {
    return this.branchBackend.createRepositoryBranch(repositoryPath, name, startPoint, noTrack)
  }

  async previewRemoteBranchDeletion(
    repositoryPath: string,
    remote: string,
    branch: string
  ): Promise<IRemoteBranchDeletionReview> {
    return this.branchBackend.previewRemoteBranchDeletion(repositoryPath, remote, branch)
  }

  async previewCombinedBranchDeletion(
    repositoryPath: string,
    name: string,
    tip: string,
    checkout: string | null,
    remote: string,
    branch: string
  ): Promise<IRemoteBranchDeletionReview> {
    return this.branchBackend.previewCombinedBranchDeletion(repositoryPath, name, tip, checkout, remote, branch)
  }

  async applyRemoteBranchDeletion(
    repositoryPath: string,
    review: IRemoteBranchDeletionReview
  ): Promise<IRemoteBranchDeletionResult> {
    return this.branchBackend.applyRemoteBranchDeletion(repositoryPath, review)
  }

  async remoteBranchDeletionHistory(repositoryPath: string): Promise<
    ReadonlyArray<{
      readonly id: string
      readonly reference: string
      readonly phase: string
      readonly endpoints: ReadonlyArray<{
        readonly index: number
        readonly destination: string
        readonly displaySafe: boolean
        readonly phase: string
        readonly backupOid: string | null
      }>
    }>
  > {
    return this.branchBackend.remoteBranchDeletionHistory(repositoryPath)
  }

  async restoreRemoteBranchTip(
    repositoryPath: string,
    receiptId: string,
    endpoint: number,
    name: string
  ): Promise<void> {
    return this.branchBackend.restoreRemoteBranchTip(repositoryPath, receiptId, endpoint, name)
  }

  async deleteRepositoryBranch(
    repositoryPath: string,
    name: string,
    expectedTip: string
  ): Promise<void> {
    return this.branchBackend.deleteRepositoryBranch(repositoryPath, name, expectedTip)
  }

  async renameRepositoryBranch(
    repositoryPath: string,
    name: string,
    newName: string,
    expectedTip: string
  ): Promise<void> {
    return this.branchBackend.renameRepositoryBranch(repositoryPath, name, newName, expectedTip)
  }

  // Stash domain — delegated to the extracted StashBackend module.
  private readonly stashBackend = new StashBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options)
  )

  async repositoryStashChanges(
    repositoryPath: string,
    oid: string
  ): Promise<string> {
    return this.stashBackend.repositoryStashChanges(repositoryPath, oid)
  }

  async saveDesktopStash(
    repositoryPath: string,
    branch: string
  ): Promise<boolean> {
    return this.stashBackend.saveDesktopStash(repositoryPath, branch)
  }

  async mutateDesktopStash(
    repositoryPath: string,
    oid: string,
    action: 'pop' | 'drop'
  ): Promise<void> {
    return this.stashBackend.mutateDesktopStash(repositoryPath, oid, action)
  }

  async repositoryBlobSnapshot(
    repositoryPath: string,
    revision: string,
    path: string
  ): Promise<Uint8Array | null | 'unsupported'> {
    const releaseTurn = await this.comparisonSession.acquireTurn()
    try {
      let value: unknown
      try {
        value = await this.repositoryRendererRequest(
          repositoryPath,
          'renderer_blob_snapshot',
          { revision, path }
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (
          /invalid typed repository request|invalid Git identity request|unknown variant [`'“]?renderer_blob_snapshot/i.test(
            message
          )
        )
          return 'unsupported'
        throw error
      }
      if (value === null) return null
      if (isRecord(value) && value.kind === 'too_large') return 'unsupported'
      const result = await this.comparisonSession.decodeComparisonSnapshot(
        repositoryPath,
        value,
        false
      )
      if (!(result instanceof Uint8Array))
        throw invalidResponse('Invalid blob snapshot')
      return result
    } finally {
      releaseTurn()
    }
  }

  async repositoryBlobPrefix(
    repositoryPath: string,
    revision: string,
    path: string,
    length: number
  ): Promise<string | null> {
    if (!Number.isSafeInteger(length) || length < 0 || length > 1024 * 1024)
      throw backendFailure('invalid_request', 'Invalid blob preview length')
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_blob_prefix',
      { revision, path, length }
    )
    if (
      value !== null &&
      (typeof value !== 'string' ||
        value.length > Math.ceil(length / 3) * 4 ||
        value.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    )
      throw invalidResponse('Invalid blob preview response')
    if (
      typeof value === 'string' &&
      (value.length / 4) * 3 -
        (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0) >
        length
    )
      throw invalidResponse('Oversized blob preview response')
    return value as string | null
  }

  async repositoryBlobChunk(
    repositoryPath: string,
    revision: string,
    path: string,
    offset: number,
    length: number,
    expectedOid: string | null
  ): Promise<{ oid: string; size: number; data: string } | null> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > 1024 * 1024 ||
      (expectedOid !== null &&
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedOid))
    )
      throw backendFailure('invalid_request', 'Invalid blob chunk request')
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_blob_chunk',
      { revision, path, offset, length, expected_oid: expectedOid }
    )
    if (value === null && expectedOid === null && offset === 0) return null
    if (
      !isRecord(value) ||
      typeof value.oid !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.oid) ||
      (expectedOid !== null && value.oid !== expectedOid) ||
      !Number.isSafeInteger(value.size) ||
      (value.size as number) < offset ||
      typeof value.data !== 'string' ||
      value.data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)
    )
      throw invalidResponse('Invalid blob chunk response')
    const bytes =
      (value.data.length / 4) * 3 -
      (value.data.endsWith('==') ? 2 : value.data.endsWith('=') ? 1 : 0)
    if (bytes !== Math.min(length, (value.size as number) - offset))
      throw invalidResponse('Incomplete blob chunk response')
    return { oid: value.oid, size: value.size as number, data: value.data }
  }

  async repositoryRendererWorkingDiff(
    repositoryPath: string,
    path: string,
    base: 'head' | 'index' | 'empty',
    hideWhitespace: boolean,
    noTextconv: boolean
  ): Promise<{ stdout: string; stderr: string }> {
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'renderer_working_diff',
      { path, base, hide_whitespace: hideWhitespace, no_textconv: noTextconv }
    )
    const valid = (v: unknown): v is string =>
      typeof v === 'string' &&
      v.length <= 3_000_000 &&
      v.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(v)
    if (!isRecord(value) || !valid(value.stdout) || !valid(value.stderr))
      throw invalidResponse('Invalid working diff response')
    return { stdout: value.stdout, stderr: value.stderr }
  }

  async repositoryDiscardBatchPreview(
    repositoryPath: string,
    paths: ReadonlyArray<string>
  ): Promise<{
    readonly basis: string
    readonly files: ReadonlyArray<string>
  }> {
    if (
      paths.length === 0 ||
      paths.length > 4096 ||
      new Set(paths).size !== paths.length
    )
      throw backendFailure('invalid_request', 'Select distinct files to discard')
    if (
      this.transport === 'ws' &&
      new TextEncoder().encode(
        JSON.stringify({
          method: 'discard_batch',
          paths,
          basis: 'f'.repeat(64),
          id: Number.MAX_SAFE_INTEGER,
          repository_id: 'f'.repeat(64),
        })
      ).length > 65536
    )
      throw backendFailure('invalid_request', 'The selected files exceed the bridge request limit')
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'discard_batch_preview',
      { paths }
    )
    if (
      !isRecord(value) ||
      typeof value.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.basis) ||
      !Array.isArray(value.files) ||
      value.files.length === 0 ||
      value.files.length > 8192
    )
      throw invalidResponse('Invalid discard review')
    const seen = new Set<string>()
    const files = value.files.map(entry => {
      if (!isRecord(entry) || !isBackendGitPath(entry.path))
        throw invalidResponse('Invalid discard review path')
      let path: string
      try {
        path =
          typeof entry.path === 'string'
            ? entry.path
            : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
                new Uint8Array(entry.path.bytes)
              )
      } catch {
        throw new BackendError({
          code: 'unsupported_path',
          message:
            'An affected filename cannot be represented safely; review it using the command line',
          retryable: false,
        })
      }
      if (!path || path.includes('\0') || seen.has(path))
        throw invalidResponse('Invalid discard review path')
      seen.add(path)
      return path
    })
    if (paths.some(path => !seen.has(path)))
      throw invalidResponse('Discard review omitted a selected path')
    return { basis: value.basis, files }
  }

  async repositoryDiscardBatch(
    repositoryPath: string,
    paths: ReadonlyArray<string>,
    basis: string
  ): Promise<string> {
    let result: unknown
    try {
      result = await this.repositoryRendererRequest(
        repositoryPath,
        'discard_batch',
        { paths, basis }
      )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the files and recovery history before retrying`,
        retryable: false,
        recoveryId: cause.recoveryId,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.undo_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(result.undo_id)
    )
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Discard outcome is uncertain; inspect the files and recovery history',
        retryable: false,
      })
    return result.undo_id
  }

  async repositoryDiscardHistory(
    repositoryPath: string
  ): Promise<ReadonlyArray<IDiscardRecoveryRecord>> {
    const value = await this.repositoryRendererRequest(
      repositoryPath,
      'list_discards',
      {}
    )
    const invalid = () =>
      invalidResponse('Invalid discard recovery history')
    if (!Array.isArray(value) || value.length > 1000) throw invalid()
    const ids = new Set<string>()
    return value.map(entry => {
      if (
        !isRecord(entry) ||
        typeof entry.id !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
          entry.id
        ) ||
        ids.has(entry.id) ||
        typeof entry.state !== 'string' ||
        !['applied', 'prepared', 'undone', 'invalid'].includes(entry.state) ||
        typeof entry.created_ns !== 'number' ||
        !Number.isFinite(entry.created_ns) ||
        entry.created_ns < 0 ||
        entry.created_ns / 1_000_000 > 8_640_000_000_000_000
      )
        throw invalid()
      ids.add(entry.id)
      if (entry.state === 'invalid')
        return {
          id: entry.id,
          state: 'invalid',
          createdMs: 0,
          purpose: 'unknown',
          files: [],
          unavailableLfs: 0,
        }
      if (
        !Array.isArray(entry.files) ||
        !entry.files.every(
          file => isRecord(file) && typeof file.display_path === 'string'
        ) ||
        typeof entry.purpose !== 'string' ||
        !['discard', 'conflict_choice', 'conflict_stage'].includes(
          entry.purpose
        ) ||
        typeof entry.lfs_payloads_unavailable !== 'number' ||
        !Number.isSafeInteger(entry.lfs_payloads_unavailable) ||
        entry.lfs_payloads_unavailable < 0
      )
        throw invalid()
      return {
        id: entry.id,
        state: entry.state as IDiscardRecoveryRecord['state'],
        createdMs: Math.floor(entry.created_ns / 1_000_000),
        purpose: entry.purpose as IDiscardRecoveryRecord['purpose'],
        files: entry.files.map(file => file.display_path as string),
        unavailableLfs: entry.lfs_payloads_unavailable,
      }
    })
  }

  async repositoryWorkingDiff(
    repositoryPath: string,
    path: string
  ): Promise<ICopilotCommitDiff> {
    const result = await this.repositoryRendererRequest(
      repositoryPath,
      'diff_detail',
      { path, staged: false }
    )
    if (!isCopilotCommitDiff(result))
      throw invalidResponse('Invalid working diff response')
    return result
  }

  async repositoryStageSelectedLines(
    repositoryPath: string,
    path: string,
    basis: string,
    lines: ReadonlyArray<number>
  ): Promise<void> {
    return this.repositoryStageLines(
      repositoryPath,
      path,
      undefined,
      basis,
      lines
    )
  }

  async repositoryStageRenamedLines(
    repositoryPath: string,
    path: string,
    originalPath: string,
    basis: string,
    lines: ReadonlyArray<number>,
    preserveSource = false
  ): Promise<void> {
    return this.repositoryStageLines(
      repositoryPath,
      path,
      originalPath,
      basis,
      lines,
      preserveSource
    )
  }

  private async repositoryStageLines(
    repositoryPath: string,
    path: string,
    originalPath: string | undefined,
    basis: string,
    lines: ReadonlyArray<number>,
    preserveSource = false
  ): Promise<void> {
    if (
      !/^[a-f0-9]{64}$/.test(basis) ||
      lines.length === 0 ||
      lines.some(line => !Number.isSafeInteger(line) || line < 0) ||
      new Set(lines).size !== lines.length
    )
      throw backendFailure('invalid_request', 'Invalid line selection')
    const method =
      originalPath === undefined ? 'select_diff' : 'select_renamed_diff'
    const params =
      originalPath === undefined
        ? { path, staged: false, basis, lines }
        : {
            path,
            original_path: originalPath,
            basis,
            lines,
            preserve_source: preserveSource,
          }
    const size = new TextEncoder().encode(
      JSON.stringify({
        method,
        ...params,
        id: Number.MAX_SAFE_INTEGER,
        repository_id: 'f'.repeat(64),
      })
    ).length
    if (size > (this.transport === 'ws' ? 65_536 : 1_048_576))
      throw backendFailure('invalid_request', 'Line selection exceeds the request limit')
    let result: unknown
    try {
      result = await this.repositoryRendererRequest(
        repositoryPath,
        method,
        params
      )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the index before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse('Line staging outcome is uncertain; inspect the index')
  }

  async repositoryDiscardSelection(
    repositoryPath: string,
    path: string,
    selection: { readonly basis: string; readonly lines: ReadonlyArray<number> }
  ): Promise<string> {
    const params = { path, scope: 'working_tree', selection }
    if (
      this.transport === 'ws' &&
      new TextEncoder().encode(
        JSON.stringify({
          ...params,
          method: 'discard',
          basis: 'f'.repeat(64),
          id: Number.MAX_SAFE_INTEGER,
          repository_id: 'f'.repeat(64),
        })
      ).length > 65536
    ) {
      throw backendFailure('invalid_request', 'The selected lines exceed the bridge request limit')
    }
    const preview = await this.repositoryRendererRequest(
      repositoryPath,
      'discard_preview',
      params
    )
    if (
      !isRecord(preview) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    ) {
      throw invalidResponse('Invalid discard preview')
    }
    let result: unknown
    try {
      result = await this.repositoryRendererRequest(repositoryPath, 'discard', {
        ...params,
        basis: preview.basis,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the file and recovery history before retrying`,
        retryable: false,
        recoveryId: cause.recoveryId,
      })
    }
    if (
      !isRecord(result) ||
      result.code !== 0 ||
      typeof result.undo_id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(result.undo_id)
    ) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Discard outcome is uncertain; inspect the file and recovery history',
        retryable: false,
      })
    }
    return result.undo_id
  }

  async undoRepositoryDiscard(
    repositoryPath: string,
    undoId: string
  ): Promise<void> {
    let result: unknown
    try {
      result = await this.repositoryRendererRequest(
        repositoryPath,
        'undo_discard',
        { undo_id: undoId }
      )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the file and recovery history before retrying`,
        retryable: false,
        recoveryId: cause.recoveryId,
      })
    }
    if (!isRecord(result) || result.code !== 0) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Undo outcome is uncertain; inspect the file and recovery history',
        retryable: false,
      })
    }
  }

  async forgetRepositoryDiscard(
    repositoryPath: string,
    undoId: string
  ): Promise<void> {
    let result: unknown
    try {
      result = await this.repositoryRendererRequest(
        repositoryPath,
        'forget_discard',
        { undo_id: undoId }
      )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect recovery history before retrying`,
        retryable: false,
      })
    }
    if (!isRecord(result) || result.code !== 0) {
      throw new BackendError({
        code: 'invalid_response',
        message:
          'Backup deletion outcome is uncertain; inspect recovery history',
        retryable: false,
      })
    }
  }

  /** Complete an existing merge or squash with Git's prepared message. */
  /** Abort a squash only if the reviewed branch and tip are still current. */
  /** Refresh a named remote's HEAD after reviewing its configuration and refs. */
  /** Pull a reviewed remote once; a failed invocation must never be retried automatically. */
  /** Fetch a named remote after reviewing its configuration and repository state. */
  /** Push a reviewed branch and selected tags using the repository's assigned account. */
  /** Fast-forward reviewed local tracking branches without rewriting FETCH_HEAD. */
  /** Reset HEAD to a reviewed commit using a destructive mode owned by Rust. */
  async resetRepository(
    repositoryPath: string,
    target: string,
    mode: 'hard' | 'soft'
  ): Promise<void> {
    if (
      target.length === 0 ||
      target.length > 1024 ||
      target.includes('\0') ||
      (mode !== 'hard' && mode !== 'soft')
    )
      throw backendFailure('invalid_request', 'A valid reset target and mode are required')
    const call = (
      method: 'renderer_reset_preview' | 'renderer_reset',
      extra: Record<string, unknown> = {}
    ) =>
      this.transport === 'wry'
        ? this.request('git_info', {
            operation: {
              type: 'reset',
              repository_path: repositoryPath,
              operation: { method, target, mode, ...extra },
            },
          })
        : this.repositoryRead(repositoryPath, method, {
            target,
            mode,
            ...extra,
          })
    const preview = await call('renderer_reset_preview')
    if (
      !isRecord(preview) ||
      preview.target !== target ||
      preview.mode !== mode ||
      typeof preview.resolved !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(preview.resolved) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid reset review')
    let result: unknown
    try {
      result = await call('renderer_reset', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD, index and working files before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      result.target !== target ||
      result.mode !== mode ||
      result.resolved !== preview.resolved ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse('Reset outcome is uncertain; inspect the repository')
    if (result.code !== 0)
      throw backendFailure('git_error', `${result.stderr || 'Unable to reset'}; inspect HEAD and index before retrying`)
  }

  /** Reset HEAD and the index after reviewing the exact current repository state. */
  async mixedResetRepository(
    repositoryPath: string,
    request: {
      readonly target: string
      readonly head: string
      readonly branch: string | null
      readonly undo: boolean
    }
  ): Promise<void> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !oid.test(request.target) ||
      !oid.test(request.head) ||
      request.target.length !== request.head.length ||
      (request.branch !== null && !request.branch.startsWith('refs/heads/'))
    )
      throw backendFailure('invalid_request', 'Reviewed current and target commits are required')
    const call = (
      method: 'renderer_mixed_reset_preview' | 'renderer_mixed_reset',
      extra: Record<string, unknown> = {}
    ) =>
      this.transport === 'wry'
        ? this.request('git_info', {
            operation: {
              type: 'mixed_reset',
              repository_path: repositoryPath,
              operation: { method, request, ...extra },
            },
          })
        : this.repositoryRead(repositoryPath, method, { request, ...extra })
    const preview = await call('renderer_mixed_reset_preview')
    if (
      !isRecord(preview) ||
      !isRecord(preview.request) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid reset review')
    const reviewed = preview.request
    if (Object.entries(request).some(([key, value]) => reviewed[key] !== value))
      throw invalidResponse('Invalid reset review')
    let result: unknown
    try {
      result = await call('renderer_mixed_reset', { basis: preview.basis })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect HEAD, index and working files before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      result.target !== request.target ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse('Reset outcome is uncertain; inspect the repository')
    if (result.code !== 0)
      throw backendFailure('git_error', `${result.stderr || 'Unable to reset'}; inspect HEAD and index before retrying`)
  }

  /** Start a reviewed merge without replaying an uncertain result. */
  /** Run a renderer-generated interactive rebase program on the host. */
  // Rebase domain — delegated to the extracted RebaseBackend module.
  private readonly rebaseBackend = new RebaseBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryRead(repositoryPath, method, params, options)
  )

  async repositoryRebaseInteractive(
    repositoryPath: string,
    request: {
      readonly todo: string
      readonly retained_commit: string | null
      readonly expected_head: string
      readonly no_verify: boolean
      readonly commit_message: string | null
    },
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<{
    readonly outcome: 'complete' | 'conflict' | 'up_to_date' | 'failed'
    readonly code: number
    readonly stdout: string
    readonly stderr: string
  }> {
    return this.rebaseBackend.repositoryRebaseInteractive(repositoryPath, request, onProgress)
  }

  async startRepositoryRebase(
    repositoryPath: string,
    request: {
      readonly base_ref: string
      readonly base_head: string
      readonly target_ref: string
      readonly target_head: string
      readonly current_head: string
      readonly current_branch: string | null
    },
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict' | 'up_to_date'> {
    return this.rebaseBackend.startRepositoryRebase(repositoryPath, request, onProgress)
  }

  async continueRepositoryRebase(
    repositoryPath: string,
    expected: string,
    empty: boolean,
    noVerify: boolean,
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict'> {
    return this.rebaseBackend.continueRepositoryRebase(repositoryPath, expected, empty, noVerify, onProgress)
  }

  async repositoryRebaseState(repositoryPath: string): Promise<{
    readonly head: string
    readonly backend: 'merge' | 'apply'
    readonly progress: {
      readonly original: string | null
      readonly branch: string | null
      readonly onto: string | null
      readonly current: string | null
      readonly total: string | null
    } | null
  } | null> {
    return this.rebaseBackend.repositoryRebaseState(repositoryPath)
  }

  /** Start a reviewed rebase without replaying an uncertain result. */
  /** Continue a reviewed rebase without replaying an uncertain result. */
  /** Start a reviewed cherry-pick without replaying an uncertain result. */
  async startRepositoryCherryPick(
    repositoryPath: string,
    commits: readonly string[],
    expected: { readonly head: string; readonly branch: string | null },
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict'> {
    const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (
      !oid.test(expected.head) ||
      commits.length === 0 ||
      commits.length > 4096 ||
      commits.some(id => !oid.test(id) || id.length !== expected.head.length) ||
      (expected.branch !== null && !expected.branch.startsWith('refs/heads/'))
    )
      throw backendFailure('invalid_request', 'Reviewed commit IDs and current branch are required')
    const call = (
      method:
        | 'renderer_cherry_pick_start_preview'
        | 'renderer_cherry_pick_start',
      extra: Record<string, unknown> = {}
    ) => {
      const options =
        method === 'renderer_cherry_pick_start' ? { onProgress } : {}
      return this.transport === 'wry'
        ? this.request(
            'git_info',
            {
              operation: {
                type: 'start_cherry_pick',
                repository_path: repositoryPath,
                operation: {
                  method,
                  commits,
                  expected_head: expected.head,
                  expected_branch: expected.branch,
                  ...extra,
                },
              },
            },
            options
          )
        : this.repositoryRead(
            repositoryPath,
            method,
            {
              commits,
              expected_head: expected.head,
              expected_branch: expected.branch,
              ...extra,
            },
            options
          )
    }
    const preview = await call('renderer_cherry_pick_start_preview')
    if (
      !isRecord(preview) ||
      preview.head !== expected.head ||
      preview.branch !== expected.branch ||
      !Array.isArray(preview.commits) ||
      preview.commits.length !== commits.length ||
      preview.commits.some((id, i) => id !== commits[i]) ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid cherry-pick review')
    let result: unknown
    try {
      result = await call('renderer_cherry_pick_start', {
        basis: preview.basis,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect cherry-pick state and history before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse('Cherry-pick outcome is uncertain; inspect the repository')
    if (result.code === 0 && result.outcome === 'complete') return 'complete'
    if (result.code !== 0 && result.outcome === 'conflict') return 'conflict'
    throw backendFailure('git_error', `${result.stderr || 'Unable to start cherry-pick'}; inspect the repository`)
  }

  /** Continue a reviewed cherry-pick without replaying an uncertain result. */
  async continueRepositoryCherryPick(
    repositoryPath: string,
    expected: string,
    empty: boolean,
    onProgress?: (chunk: FetchProgressChunk) => void
  ): Promise<'complete' | 'conflict'> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected))
      throw backendFailure('invalid_request', 'A reviewed cherry-pick is required')
    const call = (
      method:
        | 'renderer_cherry_pick_continue_preview'
        | 'renderer_cherry_pick_continue',
      extra: Record<string, unknown> = {}
    ) => {
      const options =
        method === 'renderer_cherry_pick_continue' ? { onProgress } : {}
      return this.transport === 'wry'
        ? this.request(
            'git_info',
            {
              operation: {
                type: 'continue_cherry_pick',
                repository_path: repositoryPath,
                operation: { method, expected, ...extra },
              },
            },
            options
          )
        : this.repositoryRead(
            repositoryPath,
            method,
            { expected, ...extra },
            options
          )
    }
    const preview = await call('renderer_cherry_pick_continue_preview')
    if (
      !isRecord(preview) ||
      preview.head !== expected ||
      typeof preview.basis !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.basis)
    )
      throw invalidResponse('Invalid cherry-pick review')
    let result: unknown
    try {
      result = await call('renderer_cherry_pick_continue', {
        basis: preview.basis,
        empty,
      })
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect cherry-pick state and history before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse('Cherry-pick outcome is uncertain; inspect the repository')
    if (result.code === 0 && result.outcome === 'complete') return 'complete'
    if (result.code !== 0 && result.outcome === 'conflict') return 'conflict'
    throw backendFailure('git_error', `${result.stderr || 'Unable to continue cherry-pick'}; inspect the repository`)
  }

  /** Abort only the named in-progress Git operation; never replay an uncertain result. */
  async abortRepositoryGitOperation(
    repositoryPath: string,
    kind: 'merge' | 'rebase' | 'cherry_pick'
  ): Promise<void> {
    const operation = { method: 'recover', kind, action: 'abort' }
    let result: unknown
    try {
      result =
        this.transport === 'wry'
          ? await this.request('git_info', {
              operation: {
                type: 'abort_git_operation',
                repository_path: repositoryPath,
                operation,
              },
            })
          : await this.repositoryRead(
              repositoryPath,
              operation.method,
              operation
            )
    } catch (error) {
      const cause = toBackendError(error)
      throw new BackendError({
        code: cause.code,
        message: `${cause.message}; inspect the repository before retrying`,
        retryable: false,
      })
    }
    if (
      !isRecord(result) ||
      !Number.isSafeInteger(result.code) ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string'
    )
      throw invalidResponse('Abort outcome is uncertain; inspect the repository')
    if (result.code !== 0)
      throw backendFailure('git_error', `${result.stderr || 'Unable to abort the Git operation'}; inspect the repository`)
  }

  /** Read the active rebase and its fixed progress files from the Rust host. */
  /** Read the active cherry-pick sequencer from its repository-owned Git directory. */
  async repositoryCherryPickState(repositoryPath: string): Promise<{
    readonly head: string
    readonly sequence: {
      readonly head: string
      readonly abortSafety: string
      readonly todo: string
    } | null
  } | null> {
    const value = await this.repositoryRead(
      repositoryPath,
      'renderer_cherry_pick_state',
      {}
    )
    if (value === null) return null
    if (
      !isRecord(value) ||
      typeof value.head !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value.head)
    )
      throw invalidResponse('Invalid cherry-pick state')
    if (value.sequence === null) return { head: value.head, sequence: null }
    if (
      !isRecord(value.sequence) ||
      typeof value.sequence.head !== 'string' ||
      value.sequence.head.length > 128 ||
      typeof value.sequence.abort_safety !== 'string' ||
      value.sequence.abort_safety.length > 128 ||
      typeof value.sequence.todo !== 'string' ||
      value.sequence.todo.length > 1_048_576
    )
      throw invalidResponse('Invalid cherry-pick sequence')
    return {
      head: value.head,
      sequence: {
        head: value.sequence.head,
        abortSafety: value.sequence.abort_safety,
        todo: value.sequence.todo,
      },
    }
  }

  async repositoryLastFetch(
    repositoryPath: string
  ): Promise<
    | { readonly kind: 'empty' | 'unavailable' }
    | { readonly kind: 'fetched'; readonly time: number }
  > {
    const value = await this.repositoryRead(
      repositoryPath,
      'renderer_last_fetch',
      {}
    )
    if (
      isRecord(value) &&
      (value.kind === 'empty' || value.kind === 'unavailable')
    )
      return { kind: value.kind }
    if (
      isRecord(value) &&
      value.kind === 'fetched' &&
      Number.isSafeInteger(value.time) &&
      Math.abs(value.time as number) <= 8_640_000_000_000_000
    )
      return { kind: 'fetched', time: value.time as number }
    throw invalidResponse('Invalid last fetch time')
  }

  async repositoryStatusContext(
    repositoryPath: string,
    creation = false
  ): Promise<{
    readonly mergeHeadFound: boolean
    readonly squashMsgFound: boolean
    readonly isCherryPickingHeadFound: boolean
    readonly rebaseInternalState: {
      readonly originalBranchTip: string
      readonly targetBranch: string
      readonly baseBranchTip: string
    } | null
  }> {
    const value =
      creation && this.transport === 'ws'
        ? await this.request('read_repository_creation_status', {
            path: repositoryPath,
            action: { type: 'context' },
          })
        : await this.repositoryRead(repositoryPath, 'status_context', {})
    if (
      !isRecord(value) ||
      typeof value.mergeHeadFound !== 'boolean' ||
      typeof value.squashMsgFound !== 'boolean' ||
      typeof value.isCherryPickingHeadFound !== 'boolean'
    ) {
      throw invalidResponse('Invalid repository status context response')
    }
    const rebase = value.rebaseInternalState
    let rebaseInternalState = null
    if (rebase !== null) {
      if (
        !isRecord(rebase) ||
        typeof rebase.originalBranchTip !== 'string' ||
        typeof rebase.targetBranch !== 'string' ||
        typeof rebase.baseBranchTip !== 'string'
      ) {
        throw invalidResponse('Invalid repository rebase context response')
      }
      rebaseInternalState = {
        originalBranchTip: rebase.originalBranchTip,
        targetBranch: rebase.targetBranch,
        baseBranchTip: rebase.baseBranchTip,
      }
    }
    return {
      mergeHeadFound: value.mergeHeadFound,
      squashMsgFound: value.squashMsgFound,
      isCherryPickingHeadFound: value.isCherryPickingHeadFound,
      rebaseInternalState,
    }
  }

  async repositoryConflictDetails(
    repositoryPath: string,
    kind: 'merge' | 'rebase' | 'working',
    creation = false
  ): Promise<{
    readonly check: string
    readonly numstat: string
    readonly attributes: string
  }> {
    const value =
      creation && this.transport === 'ws'
        ? await this.request('read_repository_creation_status', {
            path: repositoryPath,
            action: { type: 'conflict_details', kind },
          })
        : await this.repositoryRead(repositoryPath, 'status_conflict_details', {
            kind,
          })
    if (
      !isRecord(value) ||
      typeof value.check !== 'string' ||
      typeof value.numstat !== 'string' ||
      typeof value.attributes !== 'string'
    ) {
      throw invalidResponse('Invalid conflict details response')
    }
    return {
      check: value.check,
      numstat: value.numstat,
      attributes: value.attributes,
    }
  }

  /** Fetch byte-preserving status records for one explicit repository. */
  async detailedRepositoryStatus(
    repositoryPath: string,
    includeUntracked = true,
    options: BackendRequestOptions = {},
    creation = false
  ): Promise<ReadonlyArray<DetailedStatusRecord>> {
    if (creation && this.transport === 'ws') {
      return this.request(
        'read_repository_creation_status',
        {
          path: repositoryPath,
          action: { type: 'detailed', include_untracked: includeUntracked },
        },
        options
      ) as Promise<ReadonlyArray<DetailedStatusRecord>>
    }
    return this.repositoryRead(
      repositoryPath,
      'status_detailed',
      {
        include_untracked: includeUntracked,
      },
      options
    ) as Promise<ReadonlyArray<DetailedStatusRecord>>
  }

  // ---------------------------------------------------------------------------
  // Copilot — typed operations exposed by the Rust service. The existing
  // renderer assistant flows still use the SDK until their account, model,
  // provider, rules and diff-selection behavior has migrated.
  // ---------------------------------------------------------------------------

  private async repositoryCopilot(
    repositoryPath: string,
    method: 'copilot_commit_diff_detail' | 'copilot_generate_commit_message',
    params: Record<string, unknown>,
    options: BackendRequestOptions
  ): Promise<unknown> {
    if (this.transport === 'wry') {
      return this.request(
        'copilot',
        { repository_path: repositoryPath, operation: { ...params, method } },
        options
      )
    }
    return this.repositoryRead(repositoryPath, method, params, options)
  }


  // Copilot domain — delegated to the extracted CopilotBackend module.
  private readonly copilotBackend = new CopilotBackend(
    () => this.transport,
    (method, params, opts) => this.request(method, params, opts),
    (repositoryPath, method, params, options) =>
      this.repositoryCopilot(repositoryPath, method, params, options)
  )

  async copilotProbe(runtimeRoot?: string): Promise<{
    available: boolean
    reason: string
    runtime_path: string | null
    sdk_version: string
    min_protocol_version: number
  }> {
    return this.copilotBackend.copilotProbe(runtimeRoot)
  }

  async copilotListModels(
    account: ICopilotAccount
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    return this.copilotBackend.copilotListModels(account)
  }

  async copilotQuotaSnapshots(
    account: ICopilotAccount
  ): Promise<Record<string, Record<string, unknown>>> {
    return this.copilotBackend.copilotQuotaSnapshots(account)
  }

  copilotCreateSession(
    opts: {
      model?: string
      reasoning_effort?: string
      system_message?: string
      account?: ICopilotAccount
      provider?: ICopilotCommitOptions['provider']
    } = {},
    requestOptions: BackendRequestOptions = {}
  ): Promise<{ id: string; connection_id: string; model: string }> {
    return this.copilotBackend.copilotCreateSession(opts, requestOptions)
  }

  copilotSendMessage(
    sessionId: string,
    message: string,
    opts: BackendRequestOptions & { readonly timeout_ms?: number } = {}
  ): Promise<{ content: string; session_id: string }> {
    return this.copilotBackend.copilotSendMessage(sessionId, message, opts)
  }

  copilotCloseSession(
    sessionId: string,
    opts: BackendRequestOptions = {}
  ): Promise<{ closed: boolean }> {
    return this.copilotBackend.copilotCloseSession(sessionId, opts)
  }

  copilotCommitDiffDetail(
    path: BackendGitPath,
    opts: BackendRequestOptions = {}
  ): Promise<ICopilotCommitDiff> {
    return this.copilotBackend.copilotCommitDiffDetail(path, opts)
  }

  async copilotCommitDiffForRepository(
    repositoryPath: string,
    path: BackendGitPath,
    options: BackendRequestOptions = {},
    originalPath?: BackendGitPath
  ): Promise<ICopilotCommitDiff> {
    return this.copilotBackend.copilotCommitDiffForRepository(
      repositoryPath,
      path,
      options,
      originalPath
    )
  }

  async copilotGenerateForRepository(
    repositoryPath: string,
    opts: ICopilotCommitOptions & { readonly account: ICopilotAccount },
    options: BackendRequestOptions = {}
  ): Promise<{ summary: string; description: string; basis: string }> {
    return this.copilotBackend.copilotGenerateForRepository(
      repositoryPath,
      opts,
      options
    )
  }

  copilotGenerateCommitMessage(
    opts: ICopilotCommitOptions = {},
    backendOpts: BackendRequestOptions = {}
  ): Promise<{ summary: string; description: string; basis: string }> {
    return this.copilotBackend.copilotGenerateCommitMessage(opts, backendOpts)
  }
}

// Singleton — shared by all stores; renderer subscribes/proxies once.
let singleton: BackendClient | null = null
export function backend(): BackendClient {
  if (!singleton) singleton = new BackendClient()
  return singleton
}

/**
 * Test seam: route `backend()` to a specific client (for example one attached
 * to a real Rust server), or restore the default with `null`.
 */
export function overrideBackendForTests(client: BackendClient | null): void {
  singleton = client
}
