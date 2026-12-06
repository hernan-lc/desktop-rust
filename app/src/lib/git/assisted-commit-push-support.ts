import { hostHomeDirectory } from '../host-environment'
import {
  hostPathParentDirectory,
  isHostPathAbsolute,
  joinUserHostPath,
} from '../path-basename'
import { Repository } from '../../models/repository'
import { IRemote } from '../../models/remote'
import {
  assistedCommitGitRoutingEnvironment,
  assistedCommitGitRoutingEnvironmentNames,
} from './assisted-commit/git'
import { backend, AssistedCommitPathLayoutError } from '../../backend/client'
import { isErrnoException } from '../errno-exception'
import { AssistedCommitPushURLSource } from './push'
import {
  AssistedCommitFileVersionMismatchError,
  captureFileVersionFence,
  isAssistedCommitPathLayoutError,
} from './file-version-fence'
import { getAssistedCommitProtectedResources } from './repository-operation'
import { IOwnedFileLease, releaseOwnedFileLock } from './owned-file-lock'

/** In-memory ownership for publication metadata cleanup, never history recovery. */
export interface IAssistedCommitPublicationResources {
  readonly locks: IOwnedFileLease[]
}

/** Finish retained publication-only cleanup before releasing repository protection. */
export async function cleanupAssistedCommitPublication(
  resources: IAssistedCommitPublicationResources
): Promise<void> {
  const errors: unknown[] = []
  for (const lock of resources.locks) {
    if (!lock.closed || !lock.consumed) {
      try {
        await releaseOwnedFileLock(lock)
      } catch (error) {
        errors.push(error)
      }
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      'Publication metadata cleanup needs attention'
    )
  }
}

/** Frozen, non-secret-serialized destination intent. No executable state is persisted. */
export type AssistedCommitPushDestination =
  | { readonly kind: 'unavailable'; readonly error: Error }
  | {
      readonly kind: 'configured'
      readonly repositoryId: number
      readonly path: string
      readonly resources: ReadonlyArray<string>
      readonly routingPaths: ReadonlyArray<string>
      readonly admissionPaths: ReadonlyArray<string>
      readonly resourceIdentity: string
      readonly branchRef: string
      readonly remoteRef: string
      readonly remote: IRemote
      readonly pushURL: string
      readonly rawPushURL: string
      readonly pushURLSource: AssistedCommitPushURLSource
      readonly gitDirectory: string
      readonly configurationFile: string
      readonly configurationPath: string
      readonly configurationAlias: string
      readonly branchPath: string
      readonly packedRefsPath: string
      readonly publishBranch: boolean
      readonly configuration: string
    }

export const originalOwnerProofs = new WeakMap<
  AssistedCommitPushDestination,
  {
    readonly verify: () => Promise<void>
    readonly acceptConfiguration: (bytes: Buffer) => void
    readonly fenceIds: ReadonlyArray<string>
  }
>()
/** A changed destination is a local push refusal, never permission to choose another remote. */
export class AssistedCommitPushError extends Error {
  /** An acknowledged push's obsolete metadata obligation must not lock history. */
  public readonly publicationStale: boolean

  public constructor(
    message: string,
    options?: ErrorOptions & { readonly publicationStale?: boolean }
  ) {
    super(message, options)
    this.name = 'AssistedCommitPushError'
    this.publicationStale = options?.publicationStale === true
  }
}

export async function capturePublicationFileVersionFence(
  repository: Repository,
  paths: ReadonlyArray<string>
): Promise<() => Promise<void>> {
  try {
    return await captureFileVersionFence(repository.path, paths)
  } catch (error) {
    if (!(error instanceof AssistedCommitFileVersionMismatchError)) {
      throw error
    }
    throw new AssistedCommitPushError(
      'Commits were pushed, but original configuration or metadata became unavailable before upstream setup.',
      { cause: error, publicationStale: true }
    )
  }
}

/** Certify the original physical/routing owner for admitted post-push operations. */
export async function verifyAssistedCommitPushOwner(
  destination: AssistedCommitPushDestination
): Promise<void> {
  const original = originalOwnerProofs.get(destination)
  if (original === undefined) {
    throw new AssistedCommitPushError(
      'Original push ownership proof is unavailable',
      { publicationStale: true }
    )
  }
  try {
    await original.verify()
  } catch (error) {
    if (
      !(error instanceof AssistedCommitFileVersionMismatchError) &&
      !(error instanceof AssistedCommitPushError && error.publicationStale)
    ) {
      throw error
    }
    throw new AssistedCommitPushError(
      'The original repository owner changed. Follow-up Git operations were stopped.',
      { cause: error, publicationStale: true }
    )
  }
}

/**
 * Release retained publication-proof fences once their run can no longer verify.
 *
 * Mirrors the old closure lifetime: proofs die with their destination. Entry
 * fences are released separately by the operation that captured them.
 */
/** Whether retained publication-proof fences still exist for a destination. */
export function hasAssistedCommitPushOwnerProof(
  destination: AssistedCommitPushDestination | undefined
): boolean {
  return (
    destination !== undefined &&
    destination.kind === 'configured' &&
    originalOwnerProofs.has(destination)
  )
}

export async function releaseAssistedCommitPushProofs(
  destination: AssistedCommitPushDestination | undefined
): Promise<void> {
  if (destination === undefined || destination.kind !== 'configured') {
    return
  }
  const original = originalOwnerProofs.get(destination)
  if (original === undefined) {
    return
  }
  originalOwnerProofs.delete(destination)
  await Promise.all(
    original.fenceIds.map(fenceId =>
      backend()
        .repositoryAssistedCommitFenceRelease(destination.path, fenceId)
        .catch(() => {})
    )
  )
}

/** Certify a requested alias without executing Git through that alias. */
export async function prepareAssistedCommitPushOwner(
  repository: Repository,
  destination: AssistedCommitPushDestination
): Promise<{
  verify: () => Promise<void>
  fenceIds: string[]
  releaseFenceIds: string[]
}> {
  try {
    if (
      destination.kind !== 'configured' ||
      repository.id !== destination.repositoryId ||
      (await hostRealpath(repository, repository.path)) !== destination.path
    ) {
      throw new AssistedCommitPushError(
        'The requested repository alias changed and no longer identifies the original checkout.',
        { publicationStale: true }
      )
    }
    const verifyAlias = await captureFileVersionFence(repository.path, [
      repository.path,
      joinUserHostPath(repository.path, '.git'),
    ])
    const verify = async () => {
      if (hasAssistedCommitPushOwnerProof(destination)) {
        await verifyAssistedCommitPushOwner(destination)
      }
      try {
        await verifyAlias()
        if (
          (await hostRealpath(repository, repository.path)) !== destination.path
        ) {
          throw new AssistedCommitPushError(
            'The requested repository alias changed and no longer identifies the original checkout.',
            { publicationStale: true }
          )
        }
      } catch (error) {
        if (
          !(error instanceof AssistedCommitFileVersionMismatchError) &&
          !(
            error instanceof AssistedCommitPushError && error.publicationStale
          ) &&
          !(isErrnoException(error) && error.code === 'ENOENT') &&
          !isAssistedCommitPathLayoutError(error)
        ) {
          throw error
        }
        throw new AssistedCommitPushError(
          'The requested repository alias changed. Follow-up Git operations were stopped.',
          { cause: error, publicationStale: true }
        )
      }
    }
    await verify()
    return {
      verify,
      fenceIds: [
        verifyAlias.fenceId,
        ...(originalOwnerProofs.get(destination)?.fenceIds ?? []),
      ],
      releaseFenceIds: [verifyAlias.fenceId],
    }
  } catch (error) {
    if (
      error instanceof AssistedCommitFileVersionMismatchError ||
      (isErrnoException(error) && error.code === 'ENOENT') ||
      isAssistedCommitPathLayoutError(error)
    ) {
      throw new AssistedCommitPushError(
        'The requested repository alias is no longer available for refreshing pushed commits.',
        { cause: error, publicationStale: true }
      )
    }
    throw error
  }
}

export interface IConfigEntry {
  readonly origin: string
  readonly key: string
  readonly value: string
}

export function hostPathRoot(path: string): string {
  if (!__WIN32__) {
    return path.startsWith('/') ? '/' : ''
  }
  if (/^[a-zA-Z]:/.test(path)) {
    return path.length === 2 || !/[\\/]/.test(path[2] ?? '')
      ? path.slice(0, 2)
      : path.slice(0, 3)
  }
  return path.startsWith('/') || path.startsWith(String.fromCharCode(92))
    ? String.fromCharCode(92)
    : ''
}

export function rebaseNativePath(base: string, path: string): string {
  const root = hostPathRoot(path)
  if (root.length > 0 && !isHostPathAbsolute(path)) {
    throw new AssistedCommitFileVersionMismatchError(path, {
      cause: new AssistedCommitPushError(
        'Drive-relative paths cannot be certified for assisted push. Use the normal Push action.'
      ),
    })
  }
  if (root === '\\' && /^[a-z]:/i.test(base)) {
    return `${base.slice(0, 2)}${path}`
  }
  return isHostPathAbsolute(path)
    ? path
    : `${base}${__WIN32__ ? String.fromCharCode(92) : '/'}${path}`
}

export function hostMissing(path: string, operation: string): Error {
  return Object.assign(
    new Error(`ENOENT: no such file or directory, ${operation} '${path}'`),
    { code: 'ENOENT', syscall: operation }
  )
}

/** Canonicalize an absolute host path; throws an ENOENT-coded error when missing. */
export async function hostRealpath(
  repository: Repository,
  path: string
): Promise<string> {
  const resolved = await backend().repositoryAssistedCommitRealpath(
    repository.path,
    path
  )
  if (resolved === null) {
    throw hostMissing(path, 'realpath')
  }
  return resolved
}

/** lstat an absolute host path; throws an ENOENT-coded error when missing. */
export async function hostStat(repository: Repository, path: string) {
  const stat = await backend().repositoryAssistedCommitStat(
    repository.path,
    path
  )
  if (stat === null) {
    throw hostMissing(path, 'lstat')
  }
  return stat
}

export const CONFIGURATION_READ_LIMIT = 64 * 1024 * 1024

/**
 * Certified configuration read: the host opens once, reads through the
 * handle, resolves the physical target, and proves it still names the same
 * file. A missing entry with a living directory ancestor reads as absent.
 */
export async function readRegularConfigurationInput(
  repository: Repository,
  path: string
): Promise<{ physical: string | null; bytes: Buffer | null }> {
  try {
    const verified = await backend().repositoryAssistedCommitVerifiedRead(
      repository.path,
      path,
      CONFIGURATION_READ_LIMIT
    )
    return { physical: verified.physical, bytes: verified.bytes }
  } catch (error) {
    if (error instanceof AssistedCommitPathLayoutError) {
      throw new AssistedCommitFileVersionMismatchError(path, { cause: error })
    }
    throw error
  }
}

export async function readConfiguration(
  repository: Repository
): Promise<ReadonlyArray<IConfigEntry>> {
  return backend().repositoryAssistedCommitPushConfiguration(
    repository.path,
    assistedCommitGitRoutingEnvironment()
  )
}

export function configurationInputs(
  repository: Repository,
  entries: ReadonlyArray<IConfigEntry>
): ReadonlyArray<string> {
  const files = entries
    .filter(entry => entry.origin.startsWith('file:'))
    .map(entry => rebaseNativePath(repository.path, entry.origin.slice(5)))
  const includes = entries
    .filter(
      entry =>
        entry.key === 'include.path' ||
        (entry.key.startsWith('includeif.') && entry.key.endsWith('.path'))
    )
    .map(entry => {
      if (entry.value.startsWith('%(prefix)/')) {
        throw new AssistedCommitPushError(
          'Runtime-prefix include paths cannot be certified for assisted push. Use the normal Push action.'
        )
      }
      const home = process.env.HOME ?? hostHomeDirectory()
      const value =
        entry.value === '~'
          ? home
          : entry.value.startsWith('~/')
            ? rebaseNativePath(home, entry.value.slice(2))
            : entry.value
      if (value.startsWith('~')) {
        throw new AssistedCommitPushError(
          'An included configuration path cannot be certified for assisted push. Use the normal Push action.'
        )
      }
      return rebaseNativePath(
        entry.origin.startsWith('file:')
          ? hostPathParentDirectory(
              rebaseNativePath(repository.path, entry.origin.slice(5))
            )
          : repository.path,
        value
      )
    })
  return [...files, ...includes]
}

export function destinationConfiguration(
  entries: ReadonlyArray<IConfigEntry>,
  branch: string,
  remote: string
): string {
  return JSON.stringify(
    entries
      .filter(
        entry =>
          entry.key.startsWith(`branch.${branch}.`) ||
          entry.key.startsWith(`remote.${remote}.`) ||
          entry.key.startsWith('url.') ||
          entry.key === 'remote.pushdefault'
      )
      .map(({ key, value }) => [key, value])
  )
}

/** Capture in-memory native environment authority without persisting its values. */
export function captureAssistedCommitPushEnvironment(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): { readonly full: string; readonly routing: string } {
  const variables: Array<[string, string | undefined]> = Object.entries(
    environment
  ).map(([name, value]) => [
    platform === 'win32' ? name.toUpperCase() : name,
    value,
  ])
  const full = JSON.stringify(
    variables
      .filter(
        ([key]) =>
          key.startsWith('GIT_') ||
          key === 'LOCAL_GIT_DIRECTORY' ||
          key === 'HOME' ||
          key === 'XDG_CONFIG_HOME'
      )
      .sort(([first], [second]) => first.localeCompare(second))
  )

  const routing = JSON.stringify(
    assistedCommitGitRoutingEnvironmentNames
      .map(name => [name, variables.find(([key]) => key === name)?.[1]])
      .concat(
        variables
          .filter(
            ([name]) =>
              name.startsWith('GIT_CONFIG_KEY_') ||
              name.startsWith('GIT_CONFIG_VALUE_')
          )
          .sort(([first], [second]) => first.localeCompare(second))
      )
  )
  return { full, routing }
}

export function gitEnvironment(): string {
  return captureAssistedCommitPushEnvironment(process.env).full
}

export function gitRoutingEnvironment(): string {
  return captureAssistedCommitPushEnvironment(process.env).routing
}

export async function readPushResources(repository: Repository) {
  const {
    paths: routingPaths,
    objectDirectories,
    objectRoutingDiagnostics,
  } = await getAssistedCommitProtectedResources(repository.path)
  // Native discovery can succeed while ignoring missing alternate targets.
  if (objectRoutingDiagnostics.length > 0) {
    throw new AssistedCommitFileVersionMismatchError(repository.path, {
      cause: new Error(objectRoutingDiagnostics),
    })
  }
  const resources = [
    ...new Set(
      await Promise.all(
        routingPaths.map(path => hostRealpath(repository, path))
      )
    ),
  ].sort()
  const resourceIdentity = JSON.stringify(
    await Promise.all(
      resources.map(async path => {
        const stat = await hostStat(repository, path)
        return [stat.dev, stat.ino, stat.mode & 0o170000].join(':')
      })
    )
  )
  return { resources, resourceIdentity, routingPaths, objectDirectories }
}

export async function readAlternateRoutingPaths(
  repository: Repository,
  objectDirectories: ReadonlyArray<string>
): Promise<ReadonlyArray<string>> {
  const environment = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES ?? ''
  const inputs = await Promise.all(
    objectDirectories.map(async directory => ({
      directory,
      ...(await readRegularConfigurationInput(
        repository,
        joinUserHostPath(directory, 'info', 'alternates')
      )),
    }))
  )
  const entries = [
    ...environment
      .split(__WIN32__ ? ';' : ':')
      .filter(Boolean)
      .map(path => ({ base: repository.path, path })),
    ...inputs.flatMap(({ directory, bytes }) => {
      if (bytes === null) {
        return []
      }
      const text = bytes.toString('utf8')
      if (!Buffer.from(text).equals(bytes)) {
        throw new AssistedCommitFileVersionMismatchError(directory)
      }
      return text
        .split(/\r?\n/)
        .filter((path: string) => path.length > 0 && !path.startsWith('#'))
        .map((path: string) => ({ base: directory, path }))
    }),
  ]
  // Native discovery owns the graph. Only retain raw literal edges here;
  // ambiguous quoted lists require the ordinary Push action.
  if (
    environment.includes('"') ||
    entries.some(({ path }) => path.startsWith('"') || path.includes('\0'))
  ) {
    throw new AssistedCommitFileVersionMismatchError(repository.path, {
      cause: new AssistedCommitPushError(
        'Quoted alternate object routes cannot be certified for assisted push. Use the normal Push action.'
      ),
    })
  }
  return entries.map(({ base, path }) => rebaseNativePath(base, path))
}

export async function readConfigurationFiles(
  repository: Repository
): Promise<ReadonlyArray<string>> {
  const results = await Promise.all(
    (['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL'] as const).map(async name => {
      const override = process.env[name]
      const result = {
        stdout: await backend().repositoryAssistedCommitConfigPath(
          repository.path,
          name,
          assistedCommitGitRoutingEnvironment()
        ),
      }
      if (result.stdout.length === 0) {
        return []
      }
      if (override !== undefined) {
        const native = result.stdout.replace(__WIN32__ ? /\r?\n$/ : /\n$/, '')
        const sameSpelling = __WIN32__
          ? native.replace(/\\/g, '/') === override.replace(/\\/g, '/')
          : native === override
        if (!sameSpelling) {
          throw new AssistedCommitFileVersionMismatchError(override)
        }
        return [rebaseNativePath(repository.path, override)]
      }
      if (name === 'GIT_CONFIG_SYSTEM') {
        return [
          rebaseNativePath(
            repository.path,
            result.stdout.replace(__WIN32__ ? /\r?\n$/ : /\n$/, '')
          ),
        ]
      }
      // Default global paths share a line-delimited native output.
      const home = process.env.HOME ?? hostHomeDirectory()
      if (
        /[\r\n]/.test(home) ||
        /[\r\n]/.test(process.env.XDG_CONFIG_HOME ?? '')
      ) {
        throw new AssistedCommitFileVersionMismatchError(home)
      }
      return result.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map(path => rebaseNativePath(repository.path, path))
    })
  )
  return results.flat()
}

export function originalPushBackingPaths(
  repository: Repository,
  destination: Extract<
    AssistedCommitPushDestination,
    { readonly kind: 'configured' }
  >
): ReadonlyArray<string> {
  return [
    repository.path,
    joinUserHostPath(repository.path, '.git'),
    ...destination.resources,
    ...destination.routingPaths,
    destination.gitDirectory,
    destination.configurationFile,
    destination.configurationPath,
    destination.configurationAlias,
    destination.branchPath,
    destination.packedRefsPath,
    joinUserHostPath(destination.gitDirectory, 'HEAD'),
    joinUserHostPath(destination.gitDirectory, 'commondir'),
    joinUserHostPath(destination.gitDirectory, 'gitdir'),
    joinUserHostPath(destination.gitDirectory, 'config.worktree'),
  ]
}

export async function readConfigValues(
  repository: Repository,
  name: string
): Promise<ReadonlyArray<string>> {
  return backend().repositoryAssistedCommitConfigValues(
    repository.path,
    name,
    assistedCommitGitRoutingEnvironment()
  )
}
