/**
 * Repository classification, host path checks, trust, protected resources
 * and staged-path reads for the backend client. Extracted from client.ts;
 * behavior unchanged.
 */

import {
  BackendError,
  invalidResponse,
  isBackendGitPath,
} from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class RepositoryPathBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  /** Classify a directory before it has been selected as a repository. */
  async repositoryType(
    path: string
  ): Promise<
    | { kind: 'bare' | 'missing' }
    | { kind: 'regular'; topLevelWorkingDirectory: string; gitDir: string }
    | { kind: 'unsafe'; path: string }
  > {
    const value =
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(path, 'repository_type', {})
        : await this.requestFn('repository_type', { path })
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
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(path, 'directory_exists', {})
        : await this.requestFn('directory_exists', { path })
    if (typeof value !== 'boolean') {
      throw invalidResponse('Invalid directory check response')
    }
    return value
  }

  /** Check for a file or directory without selecting a repository. */
  async pathExists(path: string): Promise<boolean> {
    const value =
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(path, 'path_exists', {})
        : await this.requestFn('path_exists', { path })
    if (typeof value !== 'boolean') {
      throw invalidResponse('Invalid path check response')
    }
    return value
  }

  /** Resolve an existing path or a prospective destination through Rust. */
  async canonicalMutationPath(path: string): Promise<string> {
    const value =
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(path, 'canonical_mutation_path', {})
        : await this.requestFn('canonical_mutation_path', { path })
    if (typeof value !== 'string') {
      throw invalidResponse('Invalid canonical path response')
    }
    return value
  }

  /** Trust one repository root after the user confirms the exception. */
  async trustRepository(path: string): Promise<void> {
    const value =
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(path, 'trust_repository', {})
        : await this.requestFn('trust_repository', { path })
    if (!isRecord(value) || value.trusted !== true) {
      throw invalidResponse('Invalid repository trust response')
    }
  }

  /** Read staged paths without losing Git's filename boundaries. */
  async repositoryIndexChanges(repositoryPath: string): Promise<
    ReadonlyArray<{
      readonly path: string
      readonly status: 'A' | 'D' | 'M' | 'T' | 'U' | 'X'
    }>
  > {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'index_changes',
      {}
    )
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

  async repositoryProtectedResources(repositoryPath: string): Promise<{
    readonly paths: ReadonlyArray<string>
    readonly objectDirectories: ReadonlyArray<string>
    readonly objectRoutingDiagnostics: string
  }> {
    const value =
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(repositoryPath, 'protected_resources', {})
        : await this.requestFn('repository_protected_resources', {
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
}
