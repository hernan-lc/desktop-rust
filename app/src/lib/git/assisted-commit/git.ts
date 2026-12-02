import { Repository } from '../../../models/repository'
import { IAssistedCommitHead } from '../../../models/assisted-commit'
import { AppFileStatusKind } from '../../../models/status'
import { IRefLock } from '../update-ref'
import {
  acquireOwnedFileLock,
  IOwnedFileLease,
  IOwnedFileLock,
  releaseOwnedFileLock,
} from '../owned-file-lock'
import { AssistedCommitError } from './error'
import {
  CapturedFileState,
  IAssistedCommitData,
  IIndexState,
  ITreeEntry,
} from './state'
import { backend } from '../../../backend/client'
import {
  gitPathToHostPath,
  isHostPathAbsolute,
  joinRepositoryFilePath,
  joinUserHostPath,
} from '../../path-basename'
import * as GitPerf from '../../../ui/lib/git-perf'

export const assistedCommitGitRoutingEnvironmentNames = [
  'LOCAL_GIT_DIRECTORY',
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_INDEX_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_NAMESPACE',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'HOME',
  'XDG_CONFIG_HOME',
] as const

export function assistedCommitGitRoutingEnvironment(): Record<
  string,
  string | undefined
> {
  const environment: Record<string, string | undefined> = {
    GIT_CONFIG: undefined,
  }
  for (const name of assistedCommitGitRoutingEnvironmentNames) {
    environment[name] = process.env[name]
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (
      name.startsWith('GIT_CONFIG_KEY_') ||
      name.startsWith('GIT_CONFIG_VALUE_')
    ) {
      environment[name] = value
    }
  }
  return environment
}

interface IFileMetadata {
  readonly size: number
  readonly mode: number
  readonly dev: number | bigint
  readonly ino: number | bigint
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly atimeMs: number
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

async function optionalHostStat(
  repositoryPath: string,
  path: string
): Promise<IFileMetadata | null> {
  const stat = await backend().repositoryAssistedCommitStat(
    repositoryPath,
    path
  )
  if (stat === null) {
    return null
  }
  return {
    size: stat.size,
    mode: stat.mode,
    dev: stat.dev,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    atimeMs: 0,
    isFile: () => stat.isFile,
    isDirectory: () => stat.isDirectory,
    isSymbolicLink: () => stat.isSymlink,
  }
}

export function removeGitLineEnding(output: string): string {
  return output.replace(/\r?\n$/, '')
}

export async function readOptionalFile(
  repository: Repository,
  path: string
): Promise<Buffer | null> {
  return backend().repositoryAssistedCommitReadFile(
    repository.path,
    path,
    2 * 1024 * 1024 * 1024
  )
}

export async function readHeadContext(repository: Repository): Promise<{
  readonly ref: string | null
  readonly sha: string | null
  readonly gitDir: string
  readonly worktreeRoot: string
  readonly canonicalGitDir: string
  readonly canonicalWorktreeRoot: string
  readonly headBytes: Buffer
  readonly refFormat: string
}> {
  const context = await backend().repositoryAssistedCommitHead(
    repository.path,
    assistedCommitGitRoutingEnvironment()
  )
  if (context.kind === 'invalid') {
    throw new AssistedCommitError('unsafe-selection', context.message)
  }
  return {
    ref: context.ref,
    sha: context.sha,
    gitDir: context.gitDir,
    worktreeRoot: context.worktreeRoot,
    canonicalGitDir: context.canonicalGitDir,
    canonicalWorktreeRoot: context.canonicalWorktreeRoot,
    headBytes: Buffer.from(context.headBytesBase64, 'base64'),
    refFormat: context.refFormat,
  }
}

export async function readHead(
  repository: Repository
): Promise<IAssistedCommitHead> {
  const { ref, sha } = await readHeadContext(repository)
  return Object.freeze({ ref, sha })
}

export async function readIndexState(
  repository: Repository,
  path: string
): Promise<IIndexState> {
  const result = await backend().repositoryAssistedCommitIndexState(
    repository.path,
    path
  )
  if (result.kind === 'invalid') {
    throw new AssistedCommitError('index-changed', result.message)
  }
  if (result.state === null) {
    return { bytes: null, mode: 0o666 }
  }
  return {
    bytes: Buffer.from(result.state.bytesBase64, 'base64'),
    mode: result.state.mode,
    timestamps: {
      atimeMs: result.state.atimeMs,
      mtimeMs: result.state.mtimeMs,
    },
  }
}

export function indexStatesEqual(a: IIndexState, b: IIndexState): boolean {
  return (
    (a.bytes === null
      ? b.bytes === null
      : b.bytes !== null && a.bytes.equals(b.bytes)) &&
    (a.bytes === null || a.mode === b.mode)
  )
}

export async function verifyIndex(
  data: IAssistedCommitData,
  expected: IIndexState = data.originalIndex
): Promise<void> {
  if (
    !indexStatesEqual(
      expected,
      await readIndexState(data.repository, data.indexPath)
    )
  ) {
    throw new AssistedCommitError(
      'index-changed',
      'The real Git index changed during the assisted commit run'
    )
  }
}

export async function verifyHead(
  data: IAssistedCommitData,
  expectedTip: string | null
): Promise<void> {
  const head = await readHeadContext(data.repository)
  if (
    head.canonicalWorktreeRoot !== data.snapshot.repositoryPath ||
    head.canonicalGitDir !== data.gitDirectory ||
    head.ref !== data.snapshot.originalHead.ref ||
    head.sha !== expectedTip ||
    (data.snapshot.originalHead.ref !== null &&
      !head.headBytes.equals(data.originalHeadBytes))
  ) {
    throw new AssistedCommitError(
      'repository-changed',
      'Repository, HEAD, or its full original ref changed during the run'
    )
  }
}

export function validateSelectedPath(path: string): void {
  const parts = path.split('/')
  if (
    path.length === 0 ||
    path.includes('\0') ||
    isHostPathAbsolute(path, 'posix') ||
    isHostPathAbsolute(path, 'win32') ||
    (__WIN32__ && path.includes('\\')) ||
    parts.some(
      p =>
        p.length === 0 || p === '.' || p === '..' || p.toLowerCase() === '.git'
    )
  ) {
    throw new AssistedCommitError(
      'unsafe-selection',
      `Unsafe repository-relative selected path: ${JSON.stringify(path)}`
    )
  }
}

export async function readSelectedFileState(
  root: string,
  path: string
): Promise<CapturedFileState> {
  const state = await backend().repositoryAssistedCommitSelectedFileState(
    root,
    path
  )
  if (state.kind === 'unsafe' || state.kind === 'changed') {
    throw new AssistedCommitError(
      state.kind === 'unsafe' ? 'unsafe-selection' : 'selection-changed',
      state.message
    )
  }
  if (state.kind === 'missing') {
    return { kind: 'missing', mode: 0 }
  }
  if (state.kind === 'directory') {
    return { kind: 'directory', mode: state.mode }
  }
  if (state.kind === 'file' || state.kind === 'symlink') {
    return {
      kind: state.kind,
      mode: state.mode,
      bytes: Buffer.from(state.bytesBase64, 'base64'),
      dev: state.dev,
      ino: state.ino,
      mtimeMs: state.mtimeMs,
      ctimeMs: state.ctimeMs,
    }
  }
  throw new AssistedCommitError(
    'selection-changed',
    `Selected file state was not captured: ${JSON.stringify(path)}`
  )
}

function fileStatesEqual(a: CapturedFileState, b: CapturedFileState): boolean {
  return (
    a.kind === b.kind &&
    a.mode === b.mode &&
    (!('bytes' in a) ||
      ('bytes' in b &&
        a.bytes.equals(b.bytes) &&
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.mtimeMs === b.mtimeMs &&
        a.ctimeMs === b.ctimeMs))
  )
}

export async function verifySelectedFiles(
  data: IAssistedCommitData
): Promise<void> {
  for (const file of data.files) {
    const current = await readSelectedFileState(
      data.snapshot.repositoryPath,
      file.file.path
    )
    if (!fileStatesEqual(file.state, current)) {
      throw new AssistedCommitError(
        'selection-changed',
        `Selected file changed during the run: ${JSON.stringify(
          file.file.path
        )}`
      )
    }
  }
  await Promise.all(
    data.files.map(async file => {
      const current = await optionalHostStat(
        data.repository.path,
        joinRepositoryFilePath(data.snapshot.repositoryPath, file.file.path)
      )
      const expected = file.state
      const matches =
        expected.kind === 'missing'
          ? current === null
          : current !== null &&
            (current.mode & 0o111) === expected.mode &&
            (expected.kind === 'directory'
              ? current.isDirectory()
              : (expected.kind === 'file' || expected.kind === 'symlink') &&
                (expected.kind === 'symlink'
                  ? current.isSymbolicLink()
                  : current.isFile()) &&
                current.dev === expected.dev &&
                current.ino === expected.ino &&
                current.mtimeMs === expected.mtimeMs &&
                current.ctimeMs === expected.ctimeMs)
      if (!matches) {
        throw new AssistedCommitError(
          'selection-changed',
          `Selected file changed across verification: ${JSON.stringify(
            file.file.path
          )}`
        )
      }
    })
  )
  await verifySelectedFileVersions(data)
}

/** Final backing fence after all awaited selected content/metadata reads. */
export async function verifySelectedFileVersions(
  data: IAssistedCommitData
): Promise<void> {
  const result = await backend().repositoryAssistedCommitSelectedFilesVerify(
    data.repository.path,
    data.files.map(({ file, state }) => ({
      path: file.path,
      expected: {
        kind: state.kind,
        mode: state.mode,
        dev: state.kind === 'file' || state.kind === 'symlink' ? state.dev : 0,
        ino: state.kind === 'file' || state.kind === 'symlink' ? state.ino : 0,
        mtimeMs:
          state.kind === 'file' || state.kind === 'symlink'
            ? state.mtimeMs
            : 0,
        ctimeMs:
          state.kind === 'file' || state.kind === 'symlink'
            ? state.ctimeMs
            : 0,
      },
    }))
  )
  if (result.kind !== 'ok') {
    throw new AssistedCommitError(
      result.kind === 'unsafe' ? 'unsafe-selection' : 'selection-changed',
      `Selected file changed at final acceptance fence: ${JSON.stringify(
        result.path
      )}`
    )
  }
}

/** Escape a value inside a quoted Git configuration entry. */
export function quoteConfig(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
}

/**
 * Freeze the effective configuration, including conditional includes.
 *
 * A private HEAD preserves the original branch name for hooks. Flattening
 * includes prevents their gitdir conditions from being reevaluated against the
 * temporary metadata directory.
 */
export async function initializePrivateRepository(
  repository: Repository,
  root: string,
  directory: string,
  headBytes: Buffer,
  indexPath: string
): Promise<Record<string, string | undefined>> {
  // Resolve external attribute sources under the private view before the
  // private attributes file is wired in, matching the host order. The bytes
  // are handed to the host so each `git var` lookup stays certifiable here.
  const objects = await gitPath(repository, 'objects')
  const sourceEnvironment: Record<string, string | undefined> = {
    GIT_DIR: directory,
    GIT_COMMON_DIR: directory,
    GIT_WORK_TREE: root,
    GIT_INDEX_FILE: indexPath,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_GLOBAL: joinUserHostPath(directory, 'empty-config'),
    GIT_CONFIG_SYSTEM: joinUserHostPath(directory, 'empty-config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG: undefined,
    GIT_CONFIG_COUNT: '0',
    GIT_CONFIG_PARAMETERS: '',
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
    GIT_AUTHOR_DATE: process.env.GIT_AUTHOR_DATE,
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
    GIT_COMMITTER_DATE: process.env.GIT_COMMITTER_DATE,
    GIT_SHALLOW_FILE: joinUserHostPath(directory, 'shallow'),
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: joinUserHostPath(directory, 'info', 'grafts'),
  }
  const externalAttributes: Buffer[] = []
  for (const source of ['GIT_ATTR_SYSTEM', 'GIT_ATTR_GLOBAL'] as const) {
    const result = await backend().repositoryAssistedCommitAttributeSource(
      repository.path,
      source,
      sourceEnvironment
    )
    // Git reports a disabled or absent attribute source with empty exit 1.
    if (result.exitCode === 1) {
      if (result.stdout.length !== 0 || result.stderr.length !== 0) {
        throw new AssistedCommitError(
          'unsafe-selection',
          `Could not capture Git attribute source ${source}`,
          { cause: new Error(result.stderr || result.stdout) }
        )
      }
      continue
    }
    const sourcePath = removeGitLineEnding(result.stdout)
    if (sourcePath.length > 0) {
      const bytes = await readOptionalFile(
        repository,
        isHostPathAbsolute(sourcePath)
          ? sourcePath
          : joinUserHostPath(root, gitPathToHostPath(sourcePath))
      )
      if (bytes !== null) {
        externalAttributes.push(bytes, Buffer.from('\n'))
      }
    }
  }
  // Global rules follow system rules, preserving their per-attribute precedence.
  const result = await backend().repositoryAssistedCommitInitializePrivate(
    repository.path,
    {
      directory,
      workTree: root,
      headBase64: headBytes.toString('base64'),
      indexPath,
      passthrough: {
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
        GIT_AUTHOR_DATE: process.env.GIT_AUTHOR_DATE,
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
        GIT_COMMITTER_DATE: process.env.GIT_COMMITTER_DATE,
        GIT_SHALLOW_FILE: process.env.GIT_SHALLOW_FILE,
      },
      externalAttributesBase64: Buffer.concat(externalAttributes).toString(
        'base64'
      ),
    }
  )
  if (result.kind === 'invalid') {
    throw new AssistedCommitError('unsafe-selection', result.message)
  }
  return result.environment
}

export function objectReadEnvironment(
  environment: Record<string, string | undefined>
): Record<string, string | undefined> {
  const result = { ...environment }
  delete result.GIT_ATTR_NOSYSTEM
  delete result.GIT_ATTR_SOURCE
  return result
}

export async function readTreeEntry(
  data: Pick<IAssistedCommitData, 'repository' | 'environment'>,
  tree: string,
  path: string
): Promise<ITreeEntry | null> {
  const result = await backend().repositoryAssistedCommitTreeEntry(
    data.repository.path,
    tree,
    path,
    objectReadEnvironment(data.environment)
  )
  if (result.kind === 'missing') {
    return null
  }
  if (result.kind === 'unsupported') {
    throw new AssistedCommitError(
      'unsafe-selection',
      `Selected trees or submodules are not supported: ${JSON.stringify(path)}`
    )
  }
  return { path, mode: result.mode, sha: result.sha }
}

export async function readBlob(
  data: Pick<IAssistedCommitData, 'repository' | 'environment'>,
  entry: ITreeEntry | null
): Promise<Buffer> {
  return entry === null
    ? Buffer.alloc(0)
    : backend().repositoryAssistedCommitBlob(
        data.repository.path,
        entry.sha,
        objectReadEnvironment(data.environment)
      )
}

export async function hashBlob(
  data: Pick<IAssistedCommitData, 'repository' | 'environment'>,
  bytes: Buffer,
  path?: string
): Promise<string> {
  return backend().repositoryAssistedCommitHashBlob(
    data.repository.path,
    bytes,
    path,
    data.environment
  )
}

export async function writeTree(
  data: Pick<IAssistedCommitData, 'repository' | 'environment'>,
  base: string,
  entries: ReadonlyArray<{
    readonly path: string
    readonly entry: ITreeEntry | null
  }>
): Promise<string> {
  const result = await GitPerf.measure(
    'assistedCommitWriteTree: git index-tree',
    () =>
      backend().repositoryAssistedCommitIndexTree(data.repository.path, base, {
        entries,
        environment: objectReadEnvironment(data.environment),
      })
  )
  return result.tree
}

export function fileTreeUpdates(file: {
  readonly file: {
    readonly path: string
    readonly status: {
      readonly kind: AppFileStatusKind
      readonly oldPath?: string
    }
  }
  readonly selected: ITreeEntry | null
}): ReadonlyArray<{
  readonly path: string
  readonly entry: ITreeEntry | null
}> {
  return [
    ...(file.file.status.kind === AppFileStatusKind.Renamed &&
    file.file.status.oldPath !== undefined
      ? [{ path: file.file.status.oldPath, entry: null }]
      : []),
    { path: file.file.path, entry: file.selected },
  ]
}

export function splitByteLines(bytes: Buffer): ReadonlyArray<Buffer> {
  const lines: Buffer[] = []
  let start = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) {
      lines.push(bytes.subarray(start, i + 1))
      start = i + 1
    }
  }
  if (start < bytes.length) {
    lines.push(bytes.subarray(start))
  }
  return lines
}

export type IOwnedIndexLock = IOwnedFileLock

export async function lockIndex(
  data: IAssistedCommitData,
  onOwnershipAcquired?: (lease: IOwnedFileLease) => void
): Promise<IOwnedIndexLock> {
  const path = `${data.indexPath}.lock`
  return acquireOwnedFileLock(
    path,
    data.repository.path,
    data.originalIndex.mode,
    onOwnershipAcquired
  )
}

async function verifyOwnedLock(lock: IOwnedIndexLock): Promise<void> {
  const stat = await optionalHostStat(lock.repositoryPath, lock.path)
  if (
    stat === null ||
    stat.dev !== lock.stat.dev ||
    stat.ino !== lock.stat.ino
  ) {
    throw new AssistedCommitError(
      'index-changed',
      'The assisted commit index lock was removed or replaced by another writer'
    )
  }
}

export async function releaseIndexLock(lock: IOwnedIndexLock): Promise<void> {
  return releaseOwnedFileLock(lock)
}

export async function installIndex(
  data: IAssistedCommitData,
  lock: IOwnedIndexLock,
  expected: IIndexState,
  next: IIndexState,
  guard: IRefLock
): Promise<void> {
  guard.assertHeld()
  await verifyOwnedLock(lock)
  await verifyIndex(data, expected)
  guard.assertHeld()
  if (next.bytes === null) {
    await backend().repositoryAssistedCommitUnlink(
      data.repository.path,
      data.indexPath
    )
    guard.assertHeld()
    return
  }
  await lock.handle.writeStaged(next.bytes, next.mode, next.timestamps)
  guard.assertHeld()
  // The renderer still byte-verifies the real index; the host then re-verifies
  // the pinned lock identity, closes the descriptor and installs by rename in
  // one operation, so no external writer can slip between close and rename.
  await verifyIndex(data, expected)
  guard.assertHeld()
  await lock.handle.install(data.indexPath, 'may_exist')
  lock.closed = true
  lock.consumed = true
  guard.assertHeld()
}

export async function gitPath(
  repository: Repository,
  path: string
): Promise<string> {
  return backend().repositoryAssistedCommitGitPath(repository.path, path)
}

export async function ensureNoRepositoryOperation(
  repository: Repository
): Promise<void> {
  const safety = await backend().repositoryAssistedCommitSafety(repository.path)
  if (safety.kind === 'invalid') {
    throw new AssistedCommitError('unsafe-selection', safety.message)
  }
}
