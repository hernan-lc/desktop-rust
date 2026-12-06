import * as FileSystem from 'fs/promises'
import { basename, join, resolve } from 'path'
import * as Dugite from '../../helpers/host-git-exec'
import type { BoundaryNodeBackendDependencies } from './assisted-commit-push-boundary-node-deps'

export function createBoundaryBackendBasicMethods(
  deps: BoundaryNodeBackendDependencies
) {
  return {
    transportKind: 'none',
    pathExists: async (path: string) => {
      try {
        await FileSystem.lstat(path)
        return true
      } catch {
        return false
      }
    },
    directoryExists: async (path: string) => {
      try {
        return (await FileSystem.stat(path)).isDirectory()
      } catch {
        return false
      }
    },
    repositoryType: async (path: string) => {
      const fs = await deps.hostPromises()
      const invalid = (p: string) => ({ kind: 'unsafe' as const, path: p })
      let dotGit
      try {
        dotGit = await fs.lstat(join(path, '.git'))
      } catch {
        dotGit = null
      }
      if (dotGit === null) {
        // No .git entry — bare if the directory itself is a git dir.
        try {
          const [head, objects, refs] = await Promise.all([
            fs.lstat(join(path, 'HEAD')),
            fs.lstat(join(path, 'objects')),
            fs.lstat(join(path, 'refs')),
          ])
          if (head.isFile() && objects.isDirectory() && refs.isDirectory()) {
            return { kind: 'bare' as const }
          }
        } catch {
          /* fall through */
        }
        return { kind: 'missing' as const }
      }
      try {
        if (dotGit.isDirectory()) {
          return {
            kind: 'regular' as const,
            topLevelWorkingDirectory: await fs.realpath(path),
            gitDir: await fs.realpath(join(path, '.git')),
          }
        }
        if (dotGit.isFile()) {
          const link = (await fs.readFile(join(path, '.git'), 'utf8')).trim()
          if (!link.startsWith('gitdir:')) return invalid(path)
          const gitDir = resolve(path, link.slice('gitdir:'.length).trim())
          return {
            kind: 'regular' as const,
            topLevelWorkingDirectory: await fs.realpath(path),
            gitDir: await fs.realpath(gitDir),
          }
        }
        return invalid(path)
      } catch {
        return invalid(path)
      }
    },
    fetchRepositoryRemote: async (
      path: string,
      remote: string,
      expectedUrl: string,
      recurseSubmodules: boolean,
      isBackgroundTask = false,
      expectedSamlOwner?: string,
      onProgress?: never,
      refspec?: string,
      proxy?: never
    ) => {
      const result = await deps.boundaryModules.actualExec(
        [
          'fetch',
          '--progress',
          '--prune',
          recurseSubmodules
            ? '--recurse-submodules'
            : '--no-recurse-submodules',
          ...(refspec === undefined ? [] : [refspec]),
          '--',
          remote,
        ],
        path
      )
      if (deps.boundaryState.pushArguments.length > 0) {
        await deps.fireHarnessHook(deps.boundaryState.afterFollowUpFetch)
      }
      return result.exitCode === 0
        ? undefined
        : { exitCode: result.exitCode, errorKind: null }
    },
    pushRepositoryRemote: async (
      path: string,
      request: {
        remote: string
        assisted?: {
          expected_tip: string
          remote_ref: string
          config_parameters: string
        }
      },
      onProgress?: never,
      checkDestinations?: never,
      onHookProgress?: never,
      signal?: AbortSignal,
      onHookFailure?: never,
      onSpawnVerification?: () => Promise<void>
    ) => {
      if (request.assisted === undefined) {
        return deps.boundaryModules.rustClient.pushRepositoryRemote(
          path,
          request as never,
          onProgress,
          checkDestinations,
          onHookProgress,
          signal,
          onHookFailure,
          onSpawnVerification
        )
      }
      await onSpawnVerification?.()
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        [
          'push',
          '--no-force',
          '--no-mirror',
          '--no-follow-tags',
          '--recurse-submodules=no',
          ...((request as { report_progress?: boolean }).report_progress
            ? ['--progress']
            : []),
          '--',
          request.remote,
          `${request.assisted.expected_tip}:${request.assisted.remote_ref}`,
        ],
        path,
        {
          env: {
            GIT_CONFIG: undefined,
            GIT_CONFIG_PARAMETERS: request.assisted.config_parameters,
          },
        } as never
      )) as Dugite.IGitStringResult
      return result.exitCode === 0
        ? undefined
        : { exitCode: result.exitCode, errorKind: null }
    },
    repositoryReadSnapshot: async (
      path: string,
      method: 'renderer_staged_diff' | 'renderer_working_file',
      params: Record<string, unknown>,
      expectedSha256?: string
    ) => {
      if (
        method === 'renderer_working_file' &&
        typeof params.path === 'string' &&
        basename(params.path) === 'image.png'
      ) {
        await deps.boundaryState.beforeImageRead?.()
      }
      return deps.boundaryModules.rustClient.repositoryReadSnapshot(
        path,
        method,
        params,
        expectedSha256
      )
    },
    detailedRepositoryStatus: async (
      path: string,
      includeUntracked = true,
      options = {},
      creation = false
    ) => {
      if (
        deps.boundaryState.statusFailure !== undefined &&
        deps.boundaryState.pushArguments.length > 0
      ) {
        const failure = deps.boundaryState.statusFailure
        deps.boundaryState.statusFailure = undefined
        deps.boundaryState.historyFailure = undefined
        throw failure
      }
      const result = await deps.boundaryModules.actualExec(
        [
          '--no-optional-locks',
          'status',
          '--branch',
          '--porcelain=2',
          '-z',
          ...(includeUntracked ? ['--untracked-files=all'] : []),
        ],
        path
      )
      return deps.parseDetailedStatusOutput(result.stdout) as never
    },
  }
}
