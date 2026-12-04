/**
 * Host-integration domain endpoints for the backend client: terminal
 * and editor discovery/launch, shell environment, executable
 * resolution and git version/config — including validation. Extracted from client.ts; behavior unchanged.
 */

import {
  backendFailure,
  invalidResponse,
  rewriteUncertainSideEffectError,
  toBackendError,
} from './client-support'
import type { ICustomEditorCommand } from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class HostIntegrationBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  async availableRustTerminals(): Promise<
    ReadonlyArray<{ name: string; path: string; bundleID?: string }>
  > {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'available_terminals' },
          })
        : await this.requestFn('available_terminals', {})
    if (
      !isRecord(value) ||
      !Array.isArray(value.terminals) ||
      value.terminals.length > 64
    ) {
      throw invalidResponse('Invalid terminal discovery response')
    }
    return value.terminals.map(terminal => {
      if (
        !isRecord(terminal) ||
        typeof terminal.name !== 'string' ||
        !terminal.name ||
        terminal.name.length > 256 ||
        typeof terminal.path !== 'string' ||
        !terminal.path ||
        terminal.path.length > 65536 ||
        (terminal.bundle_id !== undefined &&
          (typeof terminal.bundle_id !== 'string' ||
            !terminal.bundle_id ||
            terminal.bundle_id.length > 256))
      ) {
        throw invalidResponse('Invalid terminal discovery response')
      }
      return {
        name: terminal.name,
        path: terminal.path,
        ...(typeof terminal.bundle_id === 'string'
          ? { bundleID: terminal.bundle_id }
          : {}),
      }
    })
  }

  async openRepositoryTerminal(
    repositoryPath: string,
    name: string,
    directory: string
  ): Promise<void> {
    try {
      if (this.transportKind() === 'wry') {
        await this.requestFn('git_info', {
          operation: {
            type: 'open_terminal',
            repository_path: repositoryPath,
            name,
            directory,
          },
        })
      } else {
        await this.requestFn('open_terminal', {
          repository_path: repositoryPath,
          name,
          directory,
        })
      }
    } catch (error) {
      const result = toBackendError(error)
      if (
        !result.retryable &&
        result.message.includes('The terminal may have launched')
      )
        throw error
      const rewritten = rewriteUncertainSideEffectError(
        error,
        'The terminal may have launched; check before retrying.'
      )
      if (rewritten === undefined) throw error
      throw rewritten
    }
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
    const terminal = {
      program: command.program,
      args: command.args,
      ...(command.bundleID === undefined
        ? {}
        : { bundle_id: command.bundleID }),
    }
    try {
      if (this.transportKind() === 'wry') {
        await this.requestFn('git_info', {
          operation: {
            type: 'open_custom_terminal',
            repository_path: repositoryPath,
            directory,
            terminal,
          },
        })
      } else {
        await this.requestFn('open_custom_terminal', {
          repository_path: repositoryPath,
          directory,
          terminal,
        })
      }
    } catch (error) {
      const rewritten = rewriteUncertainSideEffectError(
        error,
        'The terminal may have launched; check before retrying.'
      )
      if (rewritten === undefined) throw error
      throw rewritten
    }
  }

  async availableRustEditors(): Promise<
    ReadonlyArray<{ editor: string; path: string }>
  > {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'available_editors' },
          })
        : await this.requestFn('available_editors', {})
    if (
      !isRecord(value) ||
      !Array.isArray(value.editors) ||
      value.editors.length > 128
    ) {
      throw invalidResponse('Invalid editor discovery response')
    }
    return value.editors
      .map(editor => {
        if (
          !isRecord(editor) ||
          typeof editor.name !== 'string' ||
          !editor.name ||
          editor.name.length > 256 ||
          typeof editor.program !== 'string' ||
          !editor.program ||
          editor.program.length > 65536 ||
          typeof editor.terminal !== 'boolean' ||
          typeof editor.directories !== 'boolean'
        ) {
          throw invalidResponse('Invalid editor discovery response')
        }
        return editor
      })
      .filter(editor => !editor.terminal)
      .map(editor => ({
        editor:
          editor.name === 'Visual Studio Code Insiders'
            ? 'Visual Studio Code (Insiders)'
            : (editor.name as string),
        path: editor.program as string,
      }))
  }

  async openNamedRepositoryEditor(
    repositoryPath: string,
    path: string | null,
    name: string
  ): Promise<void> {
    const nativeName =
      name === 'Visual Studio Code (Insiders)'
        ? 'Visual Studio Code Insiders'
        : name
    try {
      if (this.transportKind() === 'wry') {
        await this.requestFn('git_info', {
          operation: {
            type: 'open_named_editor',
            repository_path: repositoryPath,
            path,
            name: nativeName,
          },
        })
      } else {
        await this.repositoryReadFn(repositoryPath, 'open_editor', {
          path,
          editor_name: nativeName,
        })
      }
    } catch (error) {
      const rewritten = rewriteUncertainSideEffectError(
        error,
        'The editor may have launched; check before retrying.'
      )
      if (rewritten === undefined) throw error
      throw rewritten
    }
  }

  async validateCustomIntegrationPath(
    path: string
  ): Promise<{ readonly isValid: boolean; readonly bundleID?: string }> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'validate_custom_integration', path },
          })
        : await this.requestFn('validate_custom_integration', { path })
    if (
      !isRecord(value) ||
      typeof value.is_valid !== 'boolean' ||
      (value.bundle_id !== undefined &&
        value.bundle_id !== null &&
        typeof value.bundle_id !== 'string')
    ) {
      throw invalidResponse('Invalid custom integration validation response')
    }
    return {
      isValid: value.is_valid,
      bundleID:
        typeof value.bundle_id === 'string' ? value.bundle_id : undefined,
    }
  }

  async resolveMacOSAppPath(bundleID: string): Promise<string> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'resolve_macos_app_path', bundle_id: bundleID },
          })
        : await this.requestFn('resolve_macos_app_path', {
            bundle_id: bundleID,
          })
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > 4096 ||
      !value.startsWith('/') ||
      !value.endsWith('.app') ||
      value.includes('\0')
    ) {
      throw invalidResponse('Invalid macOS application path response')
    }
    return value
  }

  async parseWindowsIntegrationArguments(
    argumentsString: string
  ): Promise<ReadonlyArray<string>> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'parse_windows_integration_arguments',
              arguments: argumentsString,
            },
          })
        : await this.requestFn('parse_windows_integration_arguments', {
            arguments: argumentsString,
          })
    if (
      !Array.isArray(value) ||
      value.length > 64 ||
      !value.every(item => typeof item === 'string')
    ) {
      throw invalidResponse('Invalid custom integration arguments')
    }
    return value
  }

  async openCustomRepositoryEditor(
    repositoryPath: string,
    path: string | null,
    command: ICustomEditorCommand
  ): Promise<void> {
    const editor = {
      program: command.program,
      args: command.args,
      macos_app: command.macosApp,
    }
    try {
      if (this.transportKind() === 'wry') {
        await this.requestFn('git_info', {
          operation: {
            type: 'open_custom_editor',
            repository_path: repositoryPath,
            path,
            editor,
          },
        })
      } else {
        await this.repositoryReadFn(repositoryPath, 'open_custom_editor', {
          path,
          editor,
        })
      }
    } catch (error) {
      const rewritten = rewriteUncertainSideEffectError(
        error,
        'The editor may have launched; check before retrying.'
      )
      if (rewritten === undefined) throw error
      throw rewritten
    }
  }

  async openCustomGlobalGitConfigEditor(
    command: ICustomEditorCommand
  ): Promise<void> {
    const editor = {
      program: command.program,
      args: command.args,
      macos_app: command.macosApp,
    }
    try {
      if (this.transportKind() === 'wry') {
        await this.requestFn('git_info', {
          operation: { type: 'open_custom_global_git_config_editor', editor },
        })
      } else {
        await this.requestFn('open_custom_global_git_config_editor', { editor })
      }
    } catch (error) {
      const rewritten = rewriteUncertainSideEffectError(
        error,
        'The editor may have launched; check before retrying.'
      )
      if (rewritten === undefined) throw error
      throw rewritten
    }
  }

  async openGlobalGitConfigEditor(name: string): Promise<void> {
    const nativeName =
      name === 'Visual Studio Code (Insiders)'
        ? 'Visual Studio Code Insiders'
        : name
    try {
      if (this.transportKind() === 'wry') {
        await this.requestFn('git_info', {
          operation: {
            type: 'open_global_git_config_editor',
            name: nativeName,
          },
        })
      } else {
        await this.requestFn('open_global_git_config_editor', {
          editor_name: nativeName,
        })
      }
    } catch (error) {
      const rewritten = rewriteUncertainSideEffectError(
        error,
        'The editor may have launched; check before retrying.'
      )
      if (rewritten === undefined) throw error
      throw rewritten
    }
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
    if (cwd !== undefined && (cwd.length === 0 || cwd.includes('\0'))) {
      throw backendFailure('invalid_input', 'Invalid hooks shell directory')
    }
    if (
      shellKind !== undefined &&
      !['git-bash', 'pwsh', 'powershell', 'cmd'].includes(shellKind)
    ) {
      throw backendFailure('invalid_input', 'Invalid hooks shell kind')
    }
    const params: Record<string, string> = {}
    if (cwd !== undefined) params.cwd = cwd
    if (shellKind !== undefined) params.shell_kind = shellKind
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'renderer_shell_env', ...params },
          })
        : await this.requestFn('renderer_shell_env', params)
    if (
      !isRecord(value) ||
      (value.kind !== 'success' && value.kind !== 'failure')
    ) {
      throw invalidResponse('Invalid hooks shell environment response')
    }
    if (value.kind === 'failure') {
      return { kind: 'failure', shellKind }
    }
    if (!isRecord(value.env) || Object.keys(value.env).length > 1024) {
      throw invalidResponse('Invalid hooks shell environment entries')
    }
    const env: Record<string, string> = Object.create(null)
    for (const [name, entry] of Object.entries(value.env)) {
      if (
        name.length === 0 ||
        name.length > 4096 ||
        name.includes('\0') ||
        name.includes('=') ||
        typeof entry !== 'string' ||
        entry.length > 256 * 1024 ||
        entry.includes('\0')
      ) {
        throw invalidResponse('Invalid hooks shell environment entry')
      }
      env[name] = entry
    }
    return { kind: 'success', env }
  }

  async resolveExecutable(
    command: string,
    path?: string
  ): Promise<string | null> {
    if (
      command.length === 0 ||
      command.length > 4096 ||
      command.includes('\0') ||
      (path !== undefined && (path.length > 1024 * 1024 || path.includes('\0')))
    ) {
      throw backendFailure(
        'invalid_request',
        'Invalid executable resolution request'
      )
    }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'resolve_executable',
              command,
              ...(path === undefined ? {} : { path }),
            },
          })
        : await this.requestFn('resolve_executable', {
            command,
            ...(path === undefined ? {} : { path }),
          })
    if (
      value !== null &&
      (typeof value !== 'string' ||
        value.length === 0 ||
        value.length > 65536 ||
        value.includes('\0'))
    ) {
      throw invalidResponse('Invalid executable resolution response')
    }
    return value
  }

  async gitForWindowsInstallPath(): Promise<string | null> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'git_for_windows_install_path' },
          })
        : await this.requestFn('git_for_windows_install_path', {})
    if (
      value !== null &&
      (typeof value !== 'string' ||
        value.length === 0 ||
        value.length > 4096 ||
        value.includes('\0'))
    ) {
      throw invalidResponse('Invalid Git install path response')
    }
    return value
  }

  async windowsCopilotInstallMetadata(): Promise<{
    readonly displayName: string | null
    readonly publisher: string | null
    readonly installLocation: string | null
    readonly mainBinaryName: string | null
    readonly displayIcon: string | null
  }> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'windows_copilot_install_metadata' },
          })
        : await this.requestFn('windows_copilot_install_metadata', {})
    const validString = (entry: unknown) =>
      entry === null ||
      (typeof entry === 'string' &&
        entry.length <= 4096 &&
        !entry.includes('\0'))
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !validString((value as Record<string, unknown>).display_name) ||
      !validString((value as Record<string, unknown>).publisher) ||
      !validString((value as Record<string, unknown>).install_location) ||
      !validString((value as Record<string, unknown>).main_binary_name) ||
      !validString((value as Record<string, unknown>).display_icon)
    ) {
      throw invalidResponse('Invalid Copilot install metadata response')
    }
    const record = value as Record<string, unknown>
    return {
      displayName: record.display_name as string | null,
      publisher: record.publisher as string | null,
      installLocation: record.install_location as string | null,
      mainBinaryName: record.main_binary_name as string | null,
      displayIcon: record.display_icon as string | null,
    }
  }

  async openCopilotApp(
    executable: string,
    repositoryPath: string
  ): Promise<{
    readonly kind: 'success' | 'not-found' | 'launch-failed'
    readonly message: string
  }> {
    for (const value of [executable, repositoryPath]) {
      if (value.length === 0 || value.length > 4096 || value.includes('\0')) {
        throw backendFailure(
          'invalid_request',
          'Invalid Copilot app handoff path'
        )
      }
    }
    const operation = {
      type: 'open_copilot_app',
      executable,
      repository_path: repositoryPath,
    }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', { operation })
        : await this.requestFn('open_copilot_app', {
            executable,
            repository_path: repositoryPath,
          })
    if (
      !isRecord(value) ||
      (value.kind !== 'success' &&
        value.kind !== 'not-found' &&
        value.kind !== 'launch-failed') ||
      typeof value.message !== 'string' ||
      value.message.length > 1024 * 1024
    ) {
      throw invalidResponse('Invalid Copilot app handoff response')
    }
    return { kind: value.kind, message: value.message }
  }

  async gitVersion(): Promise<string> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', { operation: { type: 'version' } })
        : await this.requestFn('git_version', {})
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
      throw invalidResponse('Invalid Git version response')
    }
    return value
  }

  async globalGitSettingValue(
    key: 'user.name' | 'user.email' | 'init.defaultbranch'
  ): Promise<string | null> {
    const result =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', { operation: { type: 'read' } })
        : await this.requestFn('git_settings', { scope: 'global' })
    if (
      !isRecord(result) ||
      result.scope !== 'global' ||
      !isRecord(result.values)
    ) {
      throw invalidResponse('Invalid global Git settings response')
    }
    const value = result.values[key]
    if (value !== null && typeof value !== 'string') {
      throw invalidResponse('Invalid global Git setting value')
    }
    return value
  }

  async setGlobalGitSetting(
    key: 'user.name' | 'user.email' | 'init.defaultbranch',
    value: string
  ): Promise<void> {
    if (this.transportKind() === 'wry') {
      await this.requestFn('git_info', {
        operation: { type: 'set', key, value },
      })
    } else {
      await this.requestFn('set_git_setting', { scope: 'global', key, value })
    }
  }
}
