/**
 * Ref lock contexts, symbolic refs, local Git identity, branch enumeration,
 * revision ranges and author reads for the backend client. Extracted from
 * client.ts; behavior unchanged.
 */

import type { IBackendBranch, IBackendBranchRef } from './contracts'
import { invalidResponse } from './client-support'
import { isRecord } from '../lib/is-record'
import type { CopilotTransportKind, CopilotRequestFn } from './client-copilot'
import type { RepositoryReadFn } from './client-branch'

export class RepositoryRefsBackend {
  public constructor(
    private readonly transportKind: CopilotTransportKind,
    private readonly requestFn: CopilotRequestFn,
    private readonly repositoryReadFn: RepositoryReadFn
  ) {}

  /** Read the validated paths and expected value for a parent-owned ref lock. */
  async repositoryRefLockContext(
    repositoryPath: string,
    reference: string,
    expectedValue: string
  ): Promise<{
    readonly paths: ReadonlyArray<string>
    readonly matches: boolean
  }> {
    const value = await this.repositoryReadFn(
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

  /** Read a symbolic ref in the requested repository. */
  async repositorySymbolicRef(
    repositoryPath: string,
    reference: string
  ): Promise<string | null> {
    const value =
      this.transportKind() === 'wry'
        ? await this.repositoryReadFn(repositoryPath, 'symbolic_ref', {
            reference,
          })
        : await this.requestFn('repository_symbolic_ref', {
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
    const value = await this.repositoryReadFn(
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
    if (this.transportKind() === 'wry') {
      const operation =
        value === null
          ? { type: 'unset_repository', repository_path: repositoryPath, key }
          : {
              type: 'set_repository',
              repository_path: repositoryPath,
              key,
              value,
            }
      await this.requestFn('git_info', { operation }, {})
      return
    }
    await this.repositoryReadFn(repositoryPath, 'set_git_setting', {
      scope: 'local',
      key,
      value,
    })
  }

  /** Fetch Git's disambiguated branches for one explicit repository. */
  async repositoryBranches(
    repositoryPath: string,
    prefixes: ReadonlyArray<string>
  ): Promise<ReadonlyArray<IBackendBranch>> {
    const value = await this.repositoryReadFn(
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
    const value = await this.repositoryReadFn(repositoryPath, 'branch_merged', {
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
    const value = await this.repositoryReadFn(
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
    const value = await this.repositoryReadFn(repositoryPath, 'ahead_behind', {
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
    const value = await this.repositoryReadFn(repositoryPath, 'revision_list', {
      range,
    })
    if (value !== null && typeof value !== 'string') {
      throw invalidResponse('Invalid revision list response')
    }
    return value
  }

  async repositoryAuthors(
    repositoryPath: string,
    revisions: ReadonlyArray<string>
  ): Promise<
    ReadonlyArray<{ readonly oid: string; readonly identity: string }>
  > {
    const value = await this.repositoryReadFn(
      repositoryPath,
      'renderer_authors',
      { revisions }
    )
    const invalid = () => invalidResponse('Invalid author response')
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
}
