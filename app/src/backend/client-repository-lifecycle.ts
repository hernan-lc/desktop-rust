/** Repository initialization and effective-identity endpoints extracted from BackendClient. */

import {
  isBackendGitPath,
  backendFailure,
  invalidResponse,
  serializeGitEnvironment,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class RepositoryLifecycleBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  /** Initialize the requested directory without changing the selected repository. */
  async initializeDesktopRepository(
    path: string,
    defaultBranch: string
  ): Promise<void> {
    const value =
      this.transportKind() === 'wry'
        ? await this.requestFn('git_info', {
            operation: {
              type: 'initialize_repository',
              repository_path: path,
              default_branch: defaultBranch,
            },
          })
        : await this.requestFn('initialize_desktop_repository', {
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
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(
            repositoryPath,
            role === 'author'
              ? 'git_author_identity'
              : 'git_committer_identity',
            { environment: serializedEnvironment }
          )
        : await this.requestFn('git_repository_effective_identity', {
            path: repositoryPath,
            role,
            environment: serializedEnvironment,
          })
    if (value !== null && (typeof value !== 'string' || value.length > 65536)) {
      throw invalidResponse('Invalid effective Git identity response')
    }
    return value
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
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(
            repositoryPath,
            fromGitDir ? 'worktrees_from_git_dir' : 'worktrees',
            {}
          )
        : await this.requestFn(
            fromGitDir
              ? 'repository_worktrees_from_git_dir'
              : 'repository_worktrees',
            { path: repositoryPath }
          )
    const invalid = () => invalidResponse('Invalid working tree list')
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
        throw backendFailure(
          'unsupported_path',
          'A working tree path cannot be represented safely'
        )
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
}
