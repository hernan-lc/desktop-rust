import * as FileSystem from 'fs/promises'
import * as OS from 'os'
import { join, resolve } from 'path'
import * as Dugite from '../../helpers/host-git-exec'
import type { BoundaryNodeBackendDependencies } from './assisted-commit-push-boundary-node-deps'

export function createBoundaryBackendCommitDiffMethods(
  deps: BoundaryNodeBackendDependencies
) {
  return {
    repositoryStatusContext: async (path: string) => {
      const gitDirResult = await deps.boundaryModules.actualExec(
        ['rev-parse', '--git-dir'],
        path
      )
      const gitDir = resolve(path, gitDirResult.stdout.trim())
      const exists = async (name: string) => {
        try {
          await FileSystem.lstat(join(gitDir, name))
          return true
        } catch {
          return false
        }
      }
      return {
        mergeHeadFound: await exists('MERGE_HEAD'),
        squashMsgFound: await exists('SQUASH_MSG'),
        isCherryPickingHeadFound: await exists('CHERRY_PICK_HEAD'),
        rebaseInternalState: null,
      }
    },
    initializeDesktopRepository: async (path: string, branch: string) => {
      const check = await deps.boundaryModules.actualExec(
        ['check-ref-format', `refs/heads/${branch}`],
        process.cwd()
      )
      if (check.exitCode !== 0) {
        throw new Error('invalid default branch')
      }
      await FileSystem.mkdir(path, { recursive: true })
      const directory = await FileSystem.realpath(path)
      const bare = await deps.boundaryModules.actualExec(
        ['rev-parse', '--is-bare-repository'],
        directory,
        { successExitCodes: new Set([0, 128]) } as never
      )
      if (bare.exitCode !== 0 && bare.exitCode !== 128) {
        throw new Error('Unable to inspect repository destination')
      }
      if (bare.exitCode === 0 && bare.stdout.trim().toLowerCase() === 'true') {
        throw new Error('Destination is already a bare repository')
      }
      try {
        await FileSystem.mkdir(join(directory, '.git'))
      } catch {
        throw new Error(
          'Destination already has a Git directory or cannot be initialized'
        )
      }
      const init = await deps.boundaryModules.actualExec(
        ['-c', `init.defaultBranch=${branch}`, 'init'],
        directory
      )
      if (init.exitCode !== 0) {
        throw new Error(
          'Repository initialization failed; inspect the destination before retrying'
        )
      }
    },
    repositoryAssistedCommitGitPath: async (path: string, gitPath: string) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        ['rev-parse', '--path-format=absolute', '--git-path', gitPath],
        path
      )) as Dugite.IGitStringResult
      return result.stdout.trim()
    },
    repositoryAssistedCommitTreeEntry: async (
      path: string,
      tree: string,
      entryPath: string,
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['ls-tree', '-z', '--full-tree', tree, '--', entryPath], path, {
        encoding: 'buffer',
        env: environment,
      } as never)) as Dugite.IGitBufferResult
      if (result.exitCode !== 0) {
        throw new Error('Cannot read assisted tree entry')
      }
      const stdout = Buffer.isBuffer(result.stdout)
        ? result.stdout
        : Buffer.from(result.stdout)
      const records: Buffer[] = []
      let start = 0
      for (let index = 0; index < stdout.length; index++) {
        if (stdout[index] === 0) {
          if (index > start) {
            records.push(stdout.subarray(start, index))
          }
          start = index + 1
        }
      }
      if (start < stdout.length) {
        records.push(stdout.subarray(start))
      }
      if (records.length === 0) {
        return { kind: 'missing' }
      }
      if (records.length !== 1) {
        return { kind: 'unsupported' }
      }
      const tab = records[0].indexOf(0x09)
      const fields = records[0]
        .subarray(0, tab === -1 ? 0 : tab)
        .toString('ascii')
        .split(' ')
      if (
        tab === -1 ||
        !records[0].subarray(tab + 1).equals(Buffer.from(entryPath)) ||
        fields.length !== 3 ||
        fields[1] !== 'blob'
      ) {
        return { kind: 'unsupported' }
      }
      return { kind: 'entry', mode: fields[0], sha: fields[2] }
    },
    repositoryAssistedCommitBlob: async (
      path: string,
      sha: string,
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['cat-file', 'blob', sha], path, {
        encoding: 'buffer',
        env: environment,
      } as never)) as Dugite.IGitBufferResult
      if (result.exitCode !== 0) {
        throw new Error('Cannot read assisted blob')
      }
      return Buffer.isBuffer(result.stdout)
        ? result.stdout
        : Buffer.from(result.stdout)
    },
    repositoryAssistedCommitTreeRevision: async (
      path: string,
      revision: string,
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        ['rev-parse', '--verify', '--end-of-options', `${revision}^{tree}`],
        path,
        { env: environment } as never
      )) as Dugite.IGitStringResult
      return result.stdout.trim()
    },
    repositoryAssistedCommitCaptureConfig: async (
      path: string,
      environment?: Record<string, string | undefined>
    ) => {
      const readBoolean = async (key: string) => {
        const result = (await deps.interceptingGitExec(
          deps.boundaryModules.actualExec
        )(['config', '--bool', '--get', key], path, {
          successExitCodes: new Set([0, 1]),
          env: environment,
        } as never)) as Dugite.IGitStringResult
        return result.exitCode === 1 ? null : result.stdout.trim() === 'true'
      }
      const filters = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        ['config', '--null', '--get-regexp', '^filter\\..*\\.(clean|process)$'],
        path,
        { successExitCodes: new Set([0, 1]), env: environment } as never
      )) as Dugite.IGitStringResult
      return {
        filemode: await readBoolean('core.filemode'),
        symlinks: await readBoolean('core.symlinks'),
        filterOutput: filters.stdout,
      }
    },
    repositoryAssistedCommitHashBlob: async (
      path: string,
      bytes: Buffer,
      entryPath: string | undefined,
      environment?: Record<string, string | undefined>
    ) => {
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        [
          'hash-object',
          '-w',
          '--stdin',
          ...(entryPath === undefined
            ? ['--no-filters']
            : [`--path=${entryPath}`]),
        ],
        path,
        { env: environment, stdin: bytes } as never
      )) as Dugite.IGitStringResult
      if (result.exitCode !== 0) {
        throw new Error('Cannot write assisted blob')
      }
      return result.stdout.trim()
    },
    repositoryAssistedCommitCreate: async (
      path: string,
      message: string,
      options: {
        readonly skipHooks: boolean
        readonly signOff: boolean
        readonly allowEmpty: boolean
        readonly environment?: Record<string, string | undefined>
      }
    ) => {
      const environment = options.environment
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(
        [
          'commit',
          '-F',
          '-',
          ...(options.skipHooks ? ['--no-verify'] : []),
          ...(options.signOff ? ['--signoff'] : []),
          ...(options.allowEmpty ? ['--allow-empty'] : []),
        ],
        path,
        { encoding: 'buffer', env: environment, stdin: message } as never
      )) as Dugite.IGitBufferResult
      return {
        code: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      }
    },
    repositoryAssistedCommitNativeFullConversion: async (
      path: string,
      baseTree: string,
      revision: string,
      filePath: string,
      bytes: Buffer,
      mode: string,
      filterOutput: string,
      environment?: Record<string, string | undefined>
    ) => {
      const directory = await FileSystem.mkdtemp(
        join(OS.tmpdir(), 'desktop-assisted-native-test-')
      )
      try {
        const captureWorktree = join(directory, 'capture-worktree')
        await FileSystem.mkdir(captureWorktree)
        const capturedPath = join(captureWorktree, filePath)
        await FileSystem.mkdir(resolve(capturedPath, '..'), {
          recursive: true,
        })
        await FileSystem.writeFile(capturedPath, bytes)
        await FileSystem.chmod(capturedPath, mode === '100755' ? 0o555 : 0o444)
        const index = join(directory, 'native-full-index')
        const indexEnvironment = { ...environment, GIT_INDEX_FILE: index }
        const noHooks = ['-c', `core.hooksPath=${join(directory, 'no-hooks')}`]
        const run = async (
          args: ReadonlyArray<string>,
          options: Record<string, unknown> = {}
        ) =>
          (await deps.interceptingGitExec(deps.boundaryModules.actualExec)(
            [...args],
            path,
            {
              env: indexEnvironment,
              ...options,
            } as never
          )) as Dugite.IGitBufferResult
        const readTree = await run([...noHooks, 'read-tree', baseTree])
        if (readTree.exitCode !== 0) {
          throw new Error('Cannot initialize native conversion index')
        }
        const filterConfiguration: string[] = []
        for (const field of filterOutput
          .split('\0')
          .filter(field => field.length > 0)) {
          const delimiter = field.indexOf('\n')
          if (delimiter === -1) {
            throw new Error('Cannot freeze malformed Git filter configuration')
          }
          const key = field.slice(0, delimiter)
          const command = field.slice(delimiter + 1)
          if (command.length > 0) {
            filterConfiguration.push(
              '-c',
              `${key}=(cd -- "$DESKTOP_ASSISTED_CAPTURE_ROOT" && export GIT_WORK_TREE="$DESKTOP_ASSISTED_CAPTURE_ROOT" && {\n${command}\n})`
            )
          }
        }
        const native = await run(
          [
            ...filterConfiguration,
            '-c',
            'diff.noprefix=false',
            '-c',
            'diff.mnemonicPrefix=false',
            'diff',
            '--src-prefix=a/',
            '--dst-prefix=b/',
            '--binary',
            '--full-index',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            '--no-color',
            '--patch',
            '--unified=3',
            '-O',
            '/dev/null',
            '--end-of-options',
            revision,
            '--',
            filePath,
          ],
          {
            encoding: 'buffer',
            env: {
              ...indexEnvironment,
              GIT_OPTIONAL_LOCKS: '0',
              GIT_WORK_TREE: captureWorktree,
              DESKTOP_ASSISTED_CAPTURE_ROOT: await FileSystem.realpath(path),
              GIT_DIFF_OPTS: '--unified=3',
            },
          }
        )
        if (native.exitCode !== 0) {
          throw new Error('Cannot convert native assisted file')
        }
        if (native.stdout.length > 0) {
          const apply = await run(
            [
              ...noHooks,
              'apply',
              '--cached',
              '--binary',
              '--whitespace=nowarn',
              '-',
            ],
            { encoding: 'buffer', stdin: native.stdout }
          )
          if (apply.exitCode !== 0) {
            throw new Error('Cannot apply native assisted conversion')
          }
        }
        const written = await run([...noHooks, 'write-tree'])
        if (written.exitCode !== 0) {
          throw new Error('Cannot write native assisted conversion tree')
        }
        const nativeTree = written.stdout.toString('utf8').replace(/\r?\n$/, '')
        const entry = await run([
          'ls-tree',
          '-z',
          '--full-tree',
          nativeTree,
          '--',
          filePath,
        ])
        const record = entry.stdout.toString('utf8').split('\0')[0]
        const match = /^([^ ]+) blob ([0-9a-f]{40,64})\t/.exec(record)
        if (match === null || !['100644', '100755'].includes(match[1])) {
          throw new Error(
            'Native conversion did not preserve the selected regular file'
          )
        }
        return match[2]
      } finally {
        await FileSystem.rm(directory, { recursive: true, force: true })
      }
    },
    repositoryAssistedCommitCertifyDiff: async (
      path: string,
      base: string | null,
      filePath: string,
      environment?: Record<string, string | undefined>
    ) => {
      const nativeArgs =
        base === null
          ? [
              'diff',
              '--no-index',
              '--no-ext-diff',
              '--no-textconv',
              '--no-color',
              '--patch',
              '--',
              '/dev/null',
              filePath,
            ]
          : [
              'diff',
              '--no-ext-diff',
              '--no-textconv',
              '--no-renames',
              '--no-color',
              '--patch',
              '--end-of-options',
              base,
              '--',
              filePath,
            ]
      const result = (await deps.interceptingGitExec(
        deps.boundaryModules.actualExec
      )(['-c', 'diff.suppressBlankEmpty=false', ...nativeArgs], path, {
        encoding: 'buffer',
        env: { ...environment, GIT_OPTIONAL_LOCKS: '0' },
      } as never)) as Dugite.IGitBufferResult
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        throw new Error('Cannot certify the assisted partial diff')
      }
      return result.stdout
    },
  }
}
