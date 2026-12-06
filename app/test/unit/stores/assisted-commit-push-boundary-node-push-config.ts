import * as FileSystem from 'fs/promises'
import { join } from 'path'
import * as Dugite from '../../helpers/host-git-exec'
import type { BoundaryNodeBackendDependencies } from './assisted-commit-push-boundary-node-deps'

export function createBoundaryBackendPushConfigMethods(
  deps: BoundaryNodeBackendDependencies
) {
  return {
    repositoryAssistedCommitConfigValues: async (path: string, key: string) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['config', '--null', '--get-all', '--', key], path, {
        successExitCodes: new Set([0, 1]),
        env: { GIT_CONFIG: undefined },
      } as never)) as Dugite.IGitStringResult
      return result.exitCode === 1 ? [] : result.stdout.split('\0').slice(0, -1)
    },
    repositoryAssistedCommitRemotePushUrls: async (
      path: string,
      remote: string,
      all: boolean,
      environment?: Record<string, string | undefined>
    ) => {
      const args = ['remote', 'get-url', '--push']
      if (all) args.push('--all')
      args.push('--', remote)
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(args, path, {
        successExitCodes: new Set([0, 2]),
        env: { GIT_CONFIG: undefined, ...environment },
      } as never)) as Dugite.IGitStringResult
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      }
    },
    repositoryAssistedCommitAttributeSource: async (
      path: string,
      variable: 'GIT_ATTR_SYSTEM' | 'GIT_ATTR_GLOBAL',
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['var', variable], path, {
        successExitCodes: new Set([0, 1]),
        env: { GIT_CONFIG: undefined, ...environment },
      } as never)) as Dugite.IGitStringResult
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      }
    },
    repositoryAssistedCommitConfigPath: async (
      path: string,
      variable: 'GIT_CONFIG_SYSTEM' | 'GIT_CONFIG_GLOBAL'
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['var', variable], path, {
        env: { GIT_CONFIG: undefined },
      } as never)) as Dugite.IGitStringResult
      return result.stdout
    },
    repositoryAssistedCommitRefFormat: async (
      path: string,
      reference: string
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['check-ref-format', reference], path, {
        successExitCodes: new Set([0, 1]),
      } as never)) as Dugite.IGitStringResult
      return result.exitCode === 0
    },
    repositoryAssistedCommitStagedConfigValues: async (
      path: string,
      key: string,
      input: Buffer,
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        [
          'config',
          '--no-includes',
          '--null',
          '--file',
          '-',
          '--get-all',
          '--',
          key,
        ],
        path,
        {
          stdin: input,
          env: { GIT_CONFIG: undefined, ...environment },
        } as never
      )) as Dugite.IGitStringResult
      return result.stdout.length === 0
        ? []
        : result.stdout.split('\0').slice(0, -1)
    },
    repositoryLastFetch: async (path: string) => {
      const gitDirResult = await deps.boundaryModules.actualExec(
        ['rev-parse', '--absolute-git-dir'],
        path
      )
      if (gitDirResult.exitCode !== 0) return { kind: 'unavailable' }
      try {
        const metadata = await FileSystem.stat(
          join(gitDirResult.stdout.trim(), 'FETCH_HEAD')
        )
        if (metadata.size === 0) return { kind: 'empty' }
        return { kind: 'fetched', time: Math.floor(metadata.mtimeMs) }
      } catch {
        return { kind: 'unavailable' }
      }
    },
    repositoryEffectiveGitIdentity: async (
      path: string,
      role: 'author' | 'committer'
    ) => {
      const result = await deps.boundaryModules.actualExec(
        ['var', role === 'author' ? 'GIT_AUTHOR_IDENT' : 'GIT_COMMITTER_IDENT'],
        path,
        { successExitCodes: new Set([0, 128]) } as never
      )
      return result.exitCode === 0 ? result.stdout : null
    },
    repositoryWorktrees: async (path: string) => {
      const head = await deps.boundaryModules.actualExec(
        ['rev-parse', '--verify', '--quiet', 'HEAD'],
        path,
        { successExitCodes: new Set([0, 1]) } as never
      )
      const symbolic = await deps.boundaryModules.actualExec(
        ['symbolic-ref', '--quiet', '--short', 'HEAD'],
        path,
        { successExitCodes: new Set([0, 1]) } as never
      )
      return [
        {
          path,
          head: head.exitCode === 0 ? head.stdout.trim() : '0'.repeat(40),
          branch: symbolic.exitCode === 0 ? symbolic.stdout.trim() : null,
          isDetached: symbolic.exitCode !== 0,
          type: 'main',
          isLocked: false,
          isPrunable: false,
        },
      ]
    },
    repositoryGitReadSetting: async (
      path: string,
      key: string,
      onlyLocal: boolean,
      canonicalBool: boolean
    ) => {
      const result = await deps.boundaryModules.actualExec(
        [
          'config',
          ...(onlyLocal ? ['--local'] : []),
          ...(canonicalBool ? ['--type=bool'] : []),
          '--get',
          key,
        ],
        path,
        { successExitCodes: new Set([0, 1]) } as never
      )
      return result.exitCode === 0 ? result.stdout.trimEnd() : null
    },
    repositoryWorkingFileMetadataVersions: async (
      path: string,
      paths: ReadonlyArray<string>
    ) =>
      Promise.all(
        paths.map(async file => {
          try {
            const metadata = await FileSystem.lstat(join(path, file), {
              bigint: true,
            })
            return [
              metadata.dev,
              metadata.ino,
              metadata.mode,
              metadata.size,
              metadata.mtimeNs,
              metadata.ctimeNs,
            ].join(':')
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return null
            }
            throw error
          }
        })
      ),
    repositoryAssistedCommitConfig: async (path: string) => {
      const result = await deps.boundaryModules.actualExec(
        ['config', '--null', '--list', '--includes'],
        path,
        {
          env: {
            GIT_CONFIG: undefined,
            GIT_CONFIG_COUNT: '0',
            GIT_CONFIG_PARAMETERS: '',
          },
        } as never
      )
      if (result.exitCode !== 0) {
        throw new Error('Cannot capture Git configuration')
      }
      return result.stdout
        .split('\0')
        .filter(item => item.length > 0)
        .flatMap(item => {
          const delimiter = item.indexOf('\n')
          const key = delimiter === -1 ? item : item.slice(0, delimiter)
          const value = delimiter === -1 ? null : item.slice(delimiter + 1)
          const firstDot = key.indexOf('.')
          const lastDot = key.lastIndexOf('.')
          if (firstDot === -1 || lastDot === -1) {
            throw new Error('configuration key has no section')
          }
          const section = key.slice(0, firstDot)
          if (
            section.toLowerCase() === 'include' ||
            section.toLowerCase() === 'includeif'
          ) {
            return []
          }
          return [
            {
              section,
              subsection:
                firstDot === lastDot ? null : key.slice(firstDot + 1, lastDot),
              name: key.slice(lastDot + 1),
              value,
            },
          ]
        })
    },
    repositoryAssistedCommitRefs: async (path: string) => {
      const result = await deps.boundaryModules.actualExec(
        ['for-each-ref', '--format=%(objectname)%00%(refname)%00%(symref)'],
        path
      )
      if (result.exitCode !== 0) {
        throw new Error('Cannot capture repository references')
      }
      return result.stdout
        .replace(/\n$/, '')
        .split('\n')
        .filter(row => row.length > 0)
        .map(row => {
          const [objectId, name, target] = row.split('\0')
          return { objectId, name, target: target || null }
        })
    },
    repositoryAssistedCommitIndexEntries: async (path: string) => {
      const result = await deps.boundaryModules.actualExec(
        ['ls-files', '--stage', '-z'],
        path,
        {
          encoding: 'buffer',
        } as never
      )
      if (result.exitCode !== 0) {
        throw new Error('Cannot capture index entries')
      }
      return Buffer.isBuffer(result.stdout)
        ? result.stdout
        : Buffer.from(result.stdout)
    },
    repositoryAssistedCommitSafety: async (path: string) => {
      const replacements = await deps.boundaryModules.actualExec(
        ['replace', '--list'],
        path
      )
      if (replacements.exitCode !== 0) {
        throw new Error('Cannot inspect replacement refs')
      }
      if (replacements.stdout.length > 0) {
        return {
          kind: 'invalid',
          message:
            'Assisted commits do not support replacement refs or grafted history',
        }
      }
      const gitDirResult = await deps.boundaryModules.actualExec(
        ['rev-parse', '--absolute-git-dir'],
        path
      )
      const gitDir = gitDirResult.stdout.trim()
      const exists = async (name: string) => {
        try {
          await FileSystem.lstat(join(gitDir, name))
          return true
        } catch {
          return false
        }
      }
      if (await exists('info/grafts')) {
        return {
          kind: 'invalid',
          message:
            'Assisted commits do not support replacement refs or grafted history',
        }
      }
      for (const name of [
        'MERGE_HEAD',
        'CHERRY_PICK_HEAD',
        'REVERT_HEAD',
        'rebase-merge',
        'rebase-apply',
        'sequencer',
        'BISECT_LOG',
      ]) {
        if (await exists(name)) {
          return {
            kind: 'invalid',
            message: `Cannot create assisted commits during a Git operation (${name})`,
          }
        }
      }
      const conflicts = await deps.boundaryModules.actualExec(
        ['ls-files', '--unmerged', '-z'],
        path
      )
      if (conflicts.exitCode !== 0) {
        throw new Error('Cannot inspect unresolved index entries')
      }
      if (conflicts.stdout.length > 0) {
        return {
          kind: 'invalid',
          message: 'The real index contains unresolved conflicts',
        }
      }
      return { kind: 'ok' }
    },
    repositoryRendererWorkingDiff: async (
      path: string,
      file: string,
      base: 'head' | 'index' | 'empty',
      hideWhitespace: boolean,
      noTextconv: boolean
    ) => {
      const common = [
        'diff',
        ...(noTextconv ? ['--no-textconv'] : []),
        ...(hideWhitespace ? ['-w'] : []),
        '--no-ext-diff',
        '--patch-with-raw',
        '-z',
        '--no-color',
      ]
      if (base === 'empty') {
        let input: Buffer
        try {
          input = await FileSystem.readFile(join(path, file))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EISDIR') {
            return { stdout: '', stderr: '' }
          }
          throw error
        }
        const empty = await deps.boundaryModules.actualExec(
          [...common, '--no-index', '--', '/dev/null', '-'],
          path,
          {
            encoding: 'buffer',
            stdin: input,
            successExitCodes: new Set([0, 1]),
          } as never
        )
        const emptyBytes = (value: string | Buffer) =>
          Buffer.isBuffer(value) ? value : Buffer.from(value)
        return {
          stdout: emptyBytes(empty.stdout).toString('base64'),
          stderr: emptyBytes(empty.stderr).toString('base64'),
        }
      }
      const result = await deps.boundaryModules.actualExec(
        [...common, ...(base === 'head' ? ['HEAD'] : []), '--', file],
        path,
        { encoding: 'buffer' } as never
      )
      const bytes = (value: string | Buffer) =>
        Buffer.isBuffer(value) ? value : Buffer.from(value)
      return {
        stdout: bytes(result.stdout).toString('base64'),
        stderr: bytes(result.stderr).toString('base64'),
      }
    },
  }
}
