import * as FileSystem from 'fs/promises'
import { join, resolve } from 'path'
import {
  createForEachRefParser,
  createLogParser,
} from '../../../src/lib/git/git-delimiter-parser'
import * as Dugite from '../../helpers/host-git-exec'
import type { BoundaryNodeBackendDependencies } from './assisted-commit-push-boundary-node-deps'

export function createBoundaryBackendRendererRefsMethods(
  deps: BoundaryNodeBackendDependencies
) {
  return {
    repositoryAssistedCommitIndexState: async (repo: string, path: string) => {
      const gitPathResult = (await deps.boundaryModules.actualExec(
        ['rev-parse', '--path-format=absolute', '--git-path', 'index'],
        repo
      )) as Dugite.IGitStringResult
      if (gitPathResult.exitCode !== 0) {
        return {
          kind: 'invalid',
          message: 'Cannot resolve the repository index',
        }
      }
      const resolved = gitPathResult.stdout.trim()
      if (resolve(path) !== resolve(resolved)) {
        return {
          kind: 'invalid',
          message: 'index path does not match the repository index',
        }
      }
      const fs = await deps.hostPromises()
      let meta
      try {
        // Plain lstat keeps fs-mock hooks live on the index path.
        await fs.lstat(path)
        meta = await fs.lstat(path, { bigint: true })
      } catch (error) {
        if (deps.hostCode(error) === 'ENOENT') {
          return { kind: 'ok', state: null }
        }
        throw error
      }
      if (!meta.isFile()) {
        return {
          kind: 'invalid',
          message: 'The real Git index is not a regular file',
        }
      }
      if (Number(meta.size) > 2 * 1024 * 1024 * 1024) {
        throw new Error('Git index exceeds the assisted-commit read limit')
      }
      const bytes = await fs.readFile(path)
      return {
        kind: 'ok',
        state: {
          bytesBase64: bytes.toString('base64'),
          mode: Number(meta.mode & 0o777n),
          atimeMs: Number(meta.atimeNs / 1_000_000n),
          mtimeMs: Number(meta.mtimeNs / 1_000_000n),
        },
      }
    },
    repositoryAssistedCommitHead: async (path: string) => {
      const run = async (args: string[]) =>
        deps.boundaryModules.actualExec(args, path)
      const line = (value: string) => value.trimEnd()
      const directory = await run(['rev-parse', '--absolute-git-dir'])
      if (directory.exitCode !== 0) {
        return { kind: 'invalid', message: 'Cannot read the Git directory' }
      }
      const top = await run(['rev-parse', '--show-toplevel'])
      if (top.exitCode !== 0) {
        return { kind: 'invalid', message: 'Cannot read the worktree root' }
      }
      const format = await run(['rev-parse', '--show-ref-format'])
      if (format.exitCode !== 0) {
        return { kind: 'invalid', message: 'Cannot read the ref format' }
      }
      const symbolic = await run([
        'symbolic-ref',
        '--quiet',
        '--no-recurse',
        'HEAD',
      ])
      const ref = symbolic.exitCode === 0 ? line(symbolic.stdout) : null
      const tip = await run([
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        'HEAD^{commit}',
      ])
      const sha = tip.exitCode === 0 ? line(tip.stdout) : null
      if (ref === null && sha === null) {
        return {
          kind: 'invalid',
          message: 'An unborn detached HEAD cannot be committed',
        }
      }
      const gitDir = line(directory.stdout)
      const worktreeRoot = line(top.stdout)
      const fs = await deps.hostPromises()
      const [canonicalGitDir, canonicalWorktreeRoot, headBytes] =
        await Promise.all([
          fs.realpath(gitDir),
          fs.realpath(worktreeRoot),
          fs.readFile(join(gitDir, 'HEAD')),
        ])
      return {
        kind: 'ok',
        gitDir,
        worktreeRoot,
        canonicalGitDir,
        canonicalWorktreeRoot,
        headBytesBase64: headBytes.toString('base64'),
        refFormat: line(format.stdout),
        ref,
        sha,
      }
    },
    repositoryRefLockContext: async (
      path: string,
      reference: string,
      expectedValue: string
    ) => {
      const format = await deps.boundaryModules.actualExec(
        ['rev-parse', '--show-ref-format'],
        path
      )
      if (format.exitCode !== 0 || format.stdout.trim() !== 'files') {
        throw new Error('Parent-owned ref locks require file-backed Git refs')
      }
      const names = reference === 'HEAD' ? ['HEAD'] : ['HEAD', reference]
      const paths = []
      for (const name of names) {
        const output = await deps.boundaryModules.actualExec(
          ['rev-parse', '--path-format=absolute', '--git-path', name],
          path
        )
        if (output.exitCode !== 0) {
          throw new Error('Cannot resolve ref lock path')
        }
        paths.push(output.stdout.trim())
      }
      const current = await deps.boundaryModules.actualExec(
        [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${reference}^{commit}`,
        ],
        path,
        { successExitCodes: new Set([0, 1]) } as never
      )
      const actual =
        current.exitCode === 0
          ? current.stdout.trim()
          : '0'.repeat(expectedValue.length)
      return { paths, matches: actual === expectedValue }
    },
    repositoryProtectedResources: async (path: string) => {
      const gitOutput = async (args: string[]) => {
        const result = await deps.boundaryModules.actualExec(args, path)
        if (result.exitCode !== 0) {
          throw new Error(`Git resource discovery failed: ${result.stderr}`)
        }
        return result
      }
      const outputPath = (output: string) => output.replace(/\r?\n$/, '')
      const directory = outputPath(
        (await gitOutput(['rev-parse', '--absolute-git-dir'])).stdout
      )
      const common = outputPath(
        (
          await gitOutput([
            'rev-parse',
            '--path-format=absolute',
            '--git-common-dir',
          ])
        ).stdout
      )
      const object = outputPath(
        (
          await gitOutput([
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'objects',
          ])
        ).stdout
      )
      const alternates = await gitOutput([
        '-c',
        'core.quotePath=false',
        'count-objects',
        '-v',
      ])
      const objects = [object]
      for (const line of alternates.stdout.split('\n')) {
        if (line.startsWith('alternate: ')) {
          objects.push(line.slice('alternate: '.length).replace(/\r$/, ''))
        }
      }
      const original = [path, directory, common, ...objects]
      const canonical = await Promise.all(
        original.map(async value => await FileSystem.realpath(value))
      )
      return {
        paths: [...original, ...canonical],
        objectDirectories: objects,
        objectRoutingDiagnostics: alternates.stderr
          .split('\n')
          .filter(
            line =>
              line.length > 0 && !line.startsWith('warning: garbage found: ')
          )
          .join('\n'),
      }
    },
    canonicalMutationPath: (path: string) =>
      deps.boundaryModules.rustClient.canonicalMutationPath(path),
    repositoryRendererCommitDiff: async (
      path: string,
      revision: string,
      file: string,
      oldPath: string | undefined,
      hideWhitespace: boolean
    ) => {
      const result = await deps.boundaryModules.actualExec(
        [
          '--literal-pathspecs',
          'log',
          ...(hideWhitespace ? ['-w'] : []),
          '-m',
          '-1',
          '--first-parent',
          '--patch-with-raw',
          '--format=',
          '-z',
          '--no-color',
          '--end-of-options',
          revision,
          '--',
          file,
          ...(oldPath === undefined ? [] : [oldPath]),
        ],
        path,
        { encoding: 'buffer' } as never
      )
      if (result.exitCode !== 0) {
        throw new Error(result.stderr.toString())
      }
      return Buffer.isBuffer(result.stdout)
        ? new Uint8Array(result.stdout)
        : new Uint8Array(Buffer.from(result.stdout))
    },
    repositoryRendererHistory: async (
      path: string,
      revision: string | undefined,
      limit: number | undefined,
      skip: number | undefined,
      firstParent: boolean,
      excludeRemotes: boolean
    ) => {
      deps.throwPendingHistoryFailure()
      const { formatArgs } = createLogParser({
        sha: '%H',
        shortSha: '%h',
        summary: '%s',
        body: '%b',
        author: '%an <%ae> %ad',
        committer: '%cn <%ce> %cd',
        parents: '%P',
        trailers: '%(trailers:unfold,only)',
        refs: '%D',
      })
      const result = await deps.boundaryModules.actualExec(
        [
          'log',
          '--date=raw',
          ...(limit === undefined || limit === null
            ? []
            : [`--max-count=${limit}`]),
          ...(skip === undefined || skip === null ? [] : [`--skip=${skip}`]),
          ...formatArgs,
          '--no-show-signature',
          '--no-color',
          ...(firstParent ? ['--first-parent'] : []),
          ...(excludeRemotes ? ['--not', '--remotes'] : []),
          ...(revision === undefined
            ? []
            : [
                ...(excludeRemotes ? ['--not'] : []),
                '--end-of-options',
                revision,
              ]),
          '--',
        ],
        path,
        { successExitCodes: new Set([0, 128]) } as never
      )
      return result.exitCode === 128
        ? null
        : Buffer.from(result.stdout).toString('base64')
    },
    repositoryRendererCommit: async (path: string, ref: string) => {
      deps.throwPendingHistoryFailure()
      await deps.fireHarnessHook(deps.boundaryState.afterHistoryRead)
      const { formatArgs } = createLogParser({
        sha: '%H',
        shortSha: '%h',
        summary: '%s',
        body: '%b',
        author: '%an <%ae> %ad',
        committer: '%cn <%ce> %cd',
        parents: '%P',
        trailers: '%(trailers:unfold,only)',
        refs: '%D',
      })
      const result = await deps.boundaryModules.actualExec(
        [
          'log',
          '--date=raw',
          ...formatArgs,
          '--no-show-signature',
          '--no-color',
          '--end-of-options',
          ref,
          '--',
        ],
        path,
        { successExitCodes: new Set([0, 128]) } as any
      )
      return Buffer.from(result.stdout).toString('base64')
    },
    repositoryRendererCommitChanges: async (path: string, sha: string) => {
      deps.throwPendingHistoryFailure()
      await deps.fireHarnessHook(deps.boundaryState.afterHistoryRead)
      const result = await deps.boundaryModules.actualExec(
        [
          'log',
          sha,
          '-C',
          '-M',
          '-m',
          '-1',
          '--no-show-signature',
          '--first-parent',
          '--raw',
          '--format=format:',
          '--numstat',
          '-z',
          '--',
        ],
        path
      )
      return result.stdout
    },
    repositoryAuthors: async (
      path: string,
      revisions: ReadonlyArray<string>
    ) => {
      const result = await deps.boundaryModules.actualExec(
        [
          'log',
          '--format=%H%x00%an <%ae> %ad',
          '--no-walk=unsorted',
          '--date=raw',
          '-z',
          '--stdin',
        ],
        path,
        { stdin: revisions.join('\n') } as any
      )
      const parts = result.stdout.split('\0')
      const entries = []
      for (let i = 0; i + 1 < parts.length; i += 2) {
        entries.push({ oid: parts[i], identity: parts[i + 1] })
      }
      return entries
    },
    repositoryBranches: async (
      path: string,
      prefixes: ReadonlyArray<string>
    ) => {
      const { formatArgs, parse } = createForEachRefParser({
        fullName: '%(refname)',
        shortName: '%(refname:short)',
        upstreamShortName: '%(upstream:short)',
        upstream: '%(upstream)',
        sha: '%(objectname)',
        symref: '%(symref)',
        head: '%(HEAD)',
      })
      const result = await deps.boundaryModules.actualExec(
        ['for-each-ref', ...formatArgs, ...prefixes],
        path
      )
      return parse(result.stdout).map(ref => ({
        ref: ref.fullName,
        name: ref.shortName,
        upstream:
          ref.upstreamShortName.length > 0 ? ref.upstreamShortName : null,
        upstream_ref: ref.upstream.length > 0 ? ref.upstream : null,
        oid: ref.sha,
        current: ref.head === '*',
      }))
    },
    repositoryRendererTagRefs: async (path: string) => {
      const result = await deps.boundaryModules.actualExec(
        ['show-ref', '--tags', '-d'],
        path,
        {
          successExitCodes: new Set([0, 1]),
        } as any
      )
      return result.stdout
    },
    repositorySymbolicRef: async (path: string, ref: string) => {
      const result = await deps.boundaryModules.actualExec(
        ['symbolic-ref', '-q', ref],
        path,
        {
          successExitCodes: new Set([0, 1, 128]),
        } as any
      )
      return result.exitCode === 0 ? result.stdout.trim() : null
    },
    repositoryRendererReflog: async (path: string, kind: string) => {
      if (kind !== 'branches') return null
      const result = await deps.boundaryModules.actualExec(
        [
          'log',
          '-g',
          '--no-abbrev-commit',
          '--pretty=oneline',
          'HEAD',
          '-n',
          '2500',
          '--',
        ],
        path,
        { successExitCodes: new Set([0, 128]) } as any
      )
      return result.exitCode === 128 ? null : result.stdout
    },
    repositoryBranchCheckouts: async (path: string, afterDate: Date) => {
      const result = await deps.boundaryModules.actualExec(
        [
          'reflog',
          '--date=iso',
          `--after="${afterDate.toISOString()}"`,
          '--pretty=%H %gd %gs',
          '--grep-reflog=checkout: moving from .* to .*$',
          '--',
        ],
        path,
        { successExitCodes: new Set([0, 128]) } as any
      )
      return result.exitCode === 128 ? null : result.stdout
    },
  }
}
