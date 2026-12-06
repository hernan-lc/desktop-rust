import * as FileSystem from 'fs/promises'
import * as OS from 'os'
import { join } from 'path'
import * as Dugite from '../../helpers/host-git-exec'
import type { BoundaryNodeBackendDependencies } from './assisted-commit-push-boundary-node-deps'

export function createBoundaryBackendCommitConfigMethods(
  deps: BoundaryNodeBackendDependencies
) {
  return {
    repositoryAssistedCommitFrozenDiff: async (
      path: string,
      base: string,
      tree: string,
      paths: ReadonlyArray<string>,
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        [
          '-c',
          'diff.suppressBlankEmpty=false',
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--no-color',
          '--patch',
          '--end-of-options',
          base,
          tree,
          '--',
          ...paths,
        ],
        path,
        { encoding: 'buffer', env: environment } as never
      )) as Dugite.IGitBufferResult
      if (result.exitCode !== 0) {
        throw new Error('Cannot create the frozen assisted diff')
      }
      return result.stdout
    },
    repositoryAssistedCommitPrivateTip: async (
      path: string,
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          'HEAD^{commit}',
        ],
        path,
        {
          env: environment,
          successExitCodes: new Set([0, 1]),
        } as never
      )) as Dugite.IGitStringResult
      return result.exitCode === 0 ? result.stdout.trim() : null
    },
    repositoryAssistedCommitValidateMessages: async (
      path: string,
      initialSha: string | null,
      trees: ReadonlyArray<string>,
      messages: ReadonlyArray<string>,
      signOff: boolean,
      environment?: Record<string, string | undefined>
    ) => {
      const sourceGitDir = environment?.GIT_DIR
      if (sourceGitDir === undefined) {
        throw new Error('native validation requires the private Git directory')
      }
      const directory = await FileSystem.mkdtemp(
        join(OS.tmpdir(), 'assisted-message-validation-test-')
      )
      try {
        await FileSystem.mkdir(join(directory, 'objects'), {
          recursive: true,
        })
        await FileSystem.mkdir(join(directory, 'refs', 'heads'), {
          recursive: true,
        })
        await FileSystem.copyFile(
          join(sourceGitDir, 'config'),
          join(directory, 'config')
        )
        await FileSystem.writeFile(
          join(directory, 'HEAD'),
          initialSha === null
            ? 'ref: refs/heads/message-validation\n'
            : `${initialSha}\n`
        )
        const scratchEnvironment = {
          ...environment,
          GIT_DIR: directory,
          GIT_COMMON_DIR: directory,
          GIT_INDEX_FILE: join(directory, 'index'),
        }
        const noHooks = [
          '-c',
          `core.hooksPath=${join(directory, 'no-hooks')}`,
          '-c',
          'commit.gpgsign=false',
        ]
        const objects: Buffer[] = []
        for (const [index, tree] of trees.entries()) {
          const read = (await deps.interceptingGitExec(
            deps.boundaryModules.actualExec
          )([...noHooks, 'read-tree', tree], path, {
            env: scratchEnvironment,
          } as never)) as Dugite.IGitStringResult
          if (read.exitCode !== 0) {
            throw new Error('Cannot prepare native message validation')
          }
          const commit = (await deps.interceptingGitExec(
            deps.boundaryModules.actualExec
          )(
            [
              ...noHooks,
              'commit',
              '--allow-empty',
              '--no-verify',
              '-F',
              '-',
              ...(signOff ? ['--signoff'] : []),
            ],
            path,
            {
              env: scratchEnvironment,
              stdin: messages[index],
            } as never
          )) as Dugite.IGitStringResult
          if (commit.exitCode !== 0) {
            throw new Error('Cannot create native validation commit')
          }
          const object = (await deps.interceptingGitExec(
            deps.boundaryModules.actualExec
          )(['cat-file', 'commit', 'HEAD'], path, {
            env: scratchEnvironment,
          } as never)) as Dugite.IGitStringResult
          if (object.exitCode !== 0) {
            throw new Error('Cannot read native validation commit')
          }
          objects.push(Buffer.from(object.stdout))
        }
        return objects
      } finally {
        await FileSystem.rm(directory, { recursive: true, force: true })
      }
    },
    repositoryAssistedCommitVerifyCreatedCommit: async (
      path: string,
      sha: string,
      parent: string | null,
      tree: string,
      environment?: Record<string, string | undefined>
    ) => {
      const run = async (args: string[], stdin?: string) =>
        (await deps.interceptingGitExec(deps.boundaryModules.actualExec)(
          args,
          path,
          {
            env: environment,
            stdin,
          } as never
        )) as Dugite.IGitStringResult
      const replacements = await run(['replace', '--list'])
      if (replacements.exitCode !== 0) {
        throw new Error('Cannot verify private replacement state')
      }
      const object = await run([
        '--no-replace-objects',
        'cat-file',
        'commit',
        sha,
      ])
      if (object.exitCode !== 0) {
        throw new Error('Cannot read the created commit')
      }
      const written = await run(['write-tree'])
      if (written.exitCode !== 0) {
        throw new Error('Cannot verify the hook-visible index')
      }
      const gitDir = environment?.GIT_DIR
      let grafts = false
      if (gitDir !== undefined) {
        try {
          await FileSystem.lstat(join(gitDir, 'info', 'grafts'))
          grafts = true
        } catch {
          grafts = false
        }
      }
      return {
        replacementOrGraft: replacements.stdout.length > 0 || grafts,
        object: Buffer.from(object.stdout),
        hookIndexTree: written.stdout.trim(),
      }
    },
    repositoryAssistedCommitIndexTree: async (
      path: string,
      base: string | null,
      options: {
        readonly entries?: ReadonlyArray<{
          readonly path: string
          readonly entry: {
            readonly mode: string
            readonly sha: string
          } | null
        }>
        readonly indexEntries?: Buffer
        readonly includeIndex?: boolean
        readonly useEnvironmentIndex?: boolean
        readonly environment?: Record<string, string | undefined>
      } = {}
    ) => {
      const directory = await FileSystem.mkdtemp(
        join(OS.tmpdir(), 'assisted-index-tree-test-')
      )
      const index = join(directory, 'index')
      const environment =
        options.useEnvironmentIndex === true
          ? { ...options.environment }
          : { ...options.environment, GIT_INDEX_FILE: index }
      try {
        const noHooks = ['-c', `core.hooksPath=${join(directory, 'no-hooks')}`]
        const readArgs =
          base === null
            ? [...noHooks, 'read-tree', '--empty']
            : [...noHooks, 'read-tree', base]
        const read = (await deps.interceptingGitExec(
          deps.boundaryModules.actualExec
        )(readArgs, path, {
          env: environment,
        } as never)) as Dugite.IGitStringResult
        if (read.exitCode !== 0) {
          throw new Error('Cannot initialize assisted scratch index')
        }
        let input = options.indexEntries ?? Buffer.alloc(0)
        if (options.indexEntries === undefined) {
          const parts: Buffer[] = []
          const zero = '0'.repeat(base?.length ?? 40)
          for (const entry of options.entries ?? []) {
            parts.push(Buffer.from(`0 ${zero}\t${entry.path}\0`))
          }
          for (const entry of options.entries ?? []) {
            if (entry.entry !== null) {
              parts.push(
                Buffer.from(
                  `${entry.entry.mode} ${entry.entry.sha}\t${entry.path}\0`
                )
              )
            }
          }
          input = Buffer.concat(parts)
        }
        if (input.length > 0) {
          const update = (await deps.interceptingGitExec(
            deps.boundaryModules.actualExec
          )([...noHooks, 'update-index', '-z', '--index-info'], path, {
            env: environment,
            stdin: input,
          } as never)) as Dugite.IGitStringResult
          if (update.exitCode !== 0) {
            throw new Error('Cannot update assisted scratch index')
          }
        }
        const written = (await deps.interceptingGitExec(
          deps.boundaryModules.actualExec
        )([...noHooks, 'write-tree'], path, {
          env: environment,
        } as never)) as Dugite.IGitStringResult
        if (written.exitCode !== 0) {
          throw new Error('Cannot write assisted tree')
        }
        return {
          tree: written.stdout.trim(),
          index:
            options.includeIndex === true
              ? await FileSystem.readFile(index)
              : null,
        }
      } finally {
        await FileSystem.rm(directory, { recursive: true, force: true })
      }
    },
    repositoryAssistedCommitDiffDriver: async (
      path: string,
      entryPath: string,
      environment?: Record<string, string | undefined>
    ) => {
      const run = async (
        args: string[],
        stdin?: string,
        successExitCodes?: Set<number>
      ) =>
        (await deps.interceptingGitExec(deps.boundaryModules.actualExec)(
          args,
          path,
          {
            stdin,
            successExitCodes,
            env: environment,
          } as never
        )) as Dugite.IGitStringResult
      const attributes = await run(
        ['check-attr', '-z', '--stdin', 'diff'],
        `${entryPath}\0`
      )
      const attribute = attributes.stdout.split('\0')[2]
      const exists = async (driver: string) => {
        const result = await run(
          ['config', '--get', `diff.${driver}.textconv`],
          undefined,
          new Set([0, 1])
        )
        return result.exitCode === 0
      }
      if (
        attribute !== undefined &&
        ['set', 'unset', 'unspecified'].includes(attribute) &&
        (await exists(attribute))
      ) {
        return { kind: 'ambiguous-sentinel' }
      }
      const driver =
        attribute === undefined ||
        attribute === 'unspecified' ||
        attribute === 'set'
          ? 'default'
          : attribute
      if (await exists(driver)) {
        return { kind: 'textconv' }
      }
      if (driver !== 'default' && (await exists('default'))) {
        return { kind: 'fallback-textconv' }
      }
      return { kind: 'safe' }
    },
    repositoryAssistedCommitPushPaths: async (
      path: string,
      branchRef: string,
      environment?: Record<string, string | undefined>
    ) => {
      const run = async (args: string[]) => {
        const result = (await deps.interceptingGitExec(
          deps.boundaryModules.actualExec
        )(args, path, {
          env: { GIT_CONFIG: undefined, ...environment },
        } as never)) as Dugite.IGitStringResult
        return result.stdout.replace(/\r?\n$/, '')
      }
      const gitPath = (name: string) => [
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        name,
      ]
      const [
        gitDirectory,
        config,
        commonDirectory,
        branch,
        packedRefs,
        shallow,
        grafts,
        replace,
      ] = await Promise.all([
        run(['rev-parse', '--absolute-git-dir']),
        run(gitPath('config')),
        run(['rev-parse', '--path-format=absolute', '--git-common-dir']),
        run(gitPath(branchRef)),
        run(gitPath('packed-refs')),
        run(gitPath('shallow')),
        run(gitPath('info/grafts')),
        run(gitPath('refs/replace')),
      ])
      return {
        gitDirectory,
        config,
        commonDirectory,
        branch,
        packedRefs,
        shallow,
        grafts,
        replace,
      }
    },
    repositoryAssistedCommitPushConfiguration: async (path: string) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['config', '--null', '--list', '--show-origin', '--includes'], path, {
        env: { GIT_CONFIG: undefined },
      } as never)) as Dugite.IGitStringResult
      const fields = result.stdout.split('\0').slice(0, -1)
      if (fields.length % 2 !== 0) {
        throw new Error('Git returned incomplete push configuration')
      }
      const entries: Array<{
        origin: string
        key: string
        value: string
      }> = []
      for (let index = 0; index < fields.length; index += 2) {
        const entry = fields[index + 1]
        const separator = entry.indexOf('\n')
        entries.push({
          origin: fields[index],
          key: separator === -1 ? entry : entry.slice(0, separator),
          value: separator === -1 ? '' : entry.slice(separator + 1),
        })
      }
      return entries
    },
  }
}
