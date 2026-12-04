/**
 * Repository metadata, Git configuration, LFS and repository-creation endpoints
 * for the backend client. Extracted from client.ts; behavior unchanged.
 */

import {
  BackendError,
  BackendReadableGitSetting,
  backendFailure,
  invalidResponse,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class RepositoryInfoBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  /** Prepare the global Git config file and return the path chosen by Git. */
  async globalGitConfigPath(): Promise<string> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'global_config_path' },
          })
        : await this.requestFn('git_global_config_path', {})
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
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'lfs_status' },
          })
        : await this.requestFn('lfs_tool_status', {})
    if (!isRecord(value) || typeof value.available !== 'boolean') {
      throw invalidResponse('Invalid Git LFS status response')
    }
    return value.available
  }

  /** Install the global LFS filters through the Rust host. */
  async installGlobalLfsFilters(force: boolean): Promise<void> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: { type: 'lfs_install', force },
          })
        : await this.requestFn('lfs_install', {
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
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'lfs_install_repository',
              repository_path: repositoryPath,
              force,
            },
          })
        : await this.requestFn('lfs_repository', {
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
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(repositoryPath, 'lfs_status', {})
        : await this.requestFn('lfs_repository', {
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
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(repositoryPath, 'lfs_file_tracking', {
            paths,
          })
        : await this.requestFn('lfs_repository', {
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
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(repositoryPath, 'git_read_setting', {
            key,
            only_local: onlyLocal,
            canonical_bool: canonicalBool,
          })
        : await this.requestFn('git_read_repository_setting', {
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
    const value = await this.repositoryReadFn(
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
    const value = await this.repositoryReadFn(
      repositoryPath,
      'submodule_display_url',
      this.transportKind() === 'wry' ? { submodule_path: path } : { path }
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
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'set_description',
              repository_path: repositoryPath,
              description,
            },
          })
        : await this.requestFn('set_repository_description', {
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
      this.transportKind() !== 'wry' &&
      new TextEncoder().encode(
        JSON.stringify({
          ...params,
          method: 'repository_git_ignore',
          id: Number.MAX_SAFE_INTEGER,
        })
      ).length > 65536
    ) {
      throw backendFailure(
        'invalid_request',
        'Ignore file update exceeds the bridge request limit'
      )
    }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'git_ignore',
              repository_path: repositoryPath,
              action,
            },
          })
        : await this.requestFn('repository_git_ignore', params)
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
      this.transportKind() !== 'wry' &&
      new TextEncoder().encode(
        JSON.stringify({
          ...params,
          method: 'write_repository_creation_file',
          id: Number.MAX_SAFE_INTEGER,
        })
      ).length > 65536
    ) {
      throw backendFailure(
        'invalid_request',
        'Creation file exceeds the bridge request limit'
      )
    }
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'write_creation_file',
              repository_path: repositoryPath,
              kind,
              contents,
            },
          })
        : await this.requestFn('write_repository_creation_file', params)
    if (value !== null) {
      throw invalidResponse('Invalid creation file update response')
    }
  }
}
