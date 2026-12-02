import { hostHomeDirectory } from '../host-environment'
import {
  hostPathParentDirectory,
  isHostPathAbsolute,
  joinUserHostPath,
  platformPathBasename,
} from '../path-basename'
import { GitErrorKind } from './error-kind'
import { Repository } from '../../models/repository'
import { IRemote } from '../../models/remote'
import { IAssistedCommitHead } from '../../models/assisted-commit'
import { AssistedCommitError, readAssistedCommitHead } from './assisted-commit'
import {
  assistedCommitGitRoutingEnvironment,
  assistedCommitGitRoutingEnvironmentNames,
  quoteConfig,
} from './assisted-commit/git'
import { isGitError } from './core'
import {
  backend,
  AssistedCommitPathLayoutError,
  BackendError,
} from '../../backend/client'
import { isErrnoException } from '../errno-exception'
import { getRemotes } from './remote'
import {
  AssistedCommitPushURLSource,
  getAssistedCommitPushConfigParameters,
} from './push'
import { findDefaultRemote } from '../stores/helpers/find-default-remote'
import {
  AssistedCommitFileVersionMismatchError,
  captureFileVersionFence,
  captureMutableFileRoutingFence,
  captureMutableTreeRoutingFence,
  captureObjectDirectoryRoutingFence,
  isAssistedCommitPathLayoutError,
} from './file-version-fence'
import {
  assertAssistedCommitGitResourceAdmission,
  getAssistedCommitProtectedResources,
  type IRepositoryGitScope,
} from './repository-operation'
import {
  acquireOwnedFileLock,
  IOwnedFileLease,
  releaseOwnedFileLock,
} from './owned-file-lock'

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

const originalOwnerProofs = new WeakMap<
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

async function capturePublicationFileVersionFence(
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

interface IConfigEntry {
  readonly origin: string
  readonly key: string
  readonly value: string
}

function hostPathRoot(path: string): string {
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

function rebaseNativePath(base: string, path: string): string {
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

function hostMissing(path: string, operation: string): Error {
  return Object.assign(
    new Error(`ENOENT: no such file or directory, ${operation} '${path}'`),
    { code: 'ENOENT', syscall: operation }
  )
}

/** Canonicalize an absolute host path; throws an ENOENT-coded error when missing. */
async function hostRealpath(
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
async function hostStat(repository: Repository, path: string) {
  const stat = await backend().repositoryAssistedCommitStat(
    repository.path,
    path
  )
  if (stat === null) {
    throw hostMissing(path, 'lstat')
  }
  return stat
}

const CONFIGURATION_READ_LIMIT = 64 * 1024 * 1024

/**
 * Certified configuration read: the host opens once, reads through the
 * handle, resolves the physical target, and proves it still names the same
 * file. A missing entry with a living directory ancestor reads as absent.
 */
async function readRegularConfigurationInput(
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

async function readConfiguration(
  repository: Repository
): Promise<ReadonlyArray<IConfigEntry>> {
  return backend().repositoryAssistedCommitPushConfiguration(
    repository.path,
    assistedCommitGitRoutingEnvironment()
  )
}

function configurationInputs(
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

function destinationConfiguration(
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

function gitEnvironment(): string {
  return captureAssistedCommitPushEnvironment(process.env).full
}

function gitRoutingEnvironment(): string {
  return captureAssistedCommitPushEnvironment(process.env).routing
}

async function readPushResources(repository: Repository) {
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

async function readAlternateRoutingPaths(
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

async function readConfigurationFiles(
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

function originalPushBackingPaths(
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

async function readConfigValues(
  repository: Repository,
  name: string
): Promise<ReadonlyArray<string>> {
  return backend().repositoryAssistedCommitConfigValues(
    repository.path,
    name,
    assistedCommitGitRoutingEnvironment()
  )
}

/** Resolve the original branch's configured upstream, or Desktop's normal default remote. */
export async function readAssistedCommitPushDestination(
  repository: Repository,
  branchRef: string | null,
  scope?: IRepositoryGitScope
): Promise<AssistedCommitPushDestination> {
  try {
    return await readAssistedCommitPushDestinationCore(
      repository,
      branchRef,
      scope
    )
  } catch (error) {
    if (
      !(error instanceof AssistedCommitFileVersionMismatchError) &&
      !(error instanceof AssistedCommitError && error.code === 'busy')
    ) {
      throw error
    }
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'The push configuration could not be certified. Local commits will be kept. Review repository settings and use the normal Push action.',
        { cause: error }
      ),
    }
  }
}

async function readAssistedCommitPushDestinationCore(
  repository: Repository,
  branchRef: string | null,
  scope?: IRepositoryGitScope
): Promise<AssistedCommitPushDestination> {
  if (
    (process.env.GIT_REPLACE_REF_BASE !== undefined &&
      process.env.GIT_REPLACE_REF_BASE !== 'refs/replace/') ||
    (process.env.GIT_NAMESPACE !== undefined &&
      process.env.GIT_NAMESPACE.length > 0)
  ) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'Custom replacement-ref or Git namespaces require review with the normal Push action. Local commits were kept.'
      ),
    }
  }
  if (branchRef === null || !branchRef.startsWith('refs/heads/')) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'Commits were kept locally. Check out a branch before using Push.'
      ),
    }
  }
  const branch = branchRef.slice('refs/heads/'.length)
  const [remoteValues, mergeValues] = await Promise.all([
    readConfigValues(repository, `branch.${branch}.remote`),
    readConfigValues(repository, `branch.${branch}.merge`),
  ])
  if (remoteValues.length > 1 || mergeValues.length > 1) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'Assisted push requires one configured upstream. Multiple upstream values require review with the normal Push action.'
      ),
    }
  }
  const upstreamRemote = remoteValues[0] ?? null
  const upstreamRef = mergeValues[0] ?? null
  const remotes = await getRemotes(repository, scope)
  const remote =
    upstreamRemote === null
      ? findDefaultRemote(remotes)
      : (remotes.find(candidate => candidate.name === upstreamRemote) ?? null)
  if (remote === null) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'Commits were kept locally. Configure a remote and use the normal Push or Publish action.'
      ),
    }
  }
  if (
    (upstreamRemote === null) !== (upstreamRef === null) ||
    (upstreamRef !== null && !upstreamRef.startsWith('refs/heads/'))
  ) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'The branch has an unsupported upstream. Review its remote configuration and use the normal Push action.'
      ),
    }
  }
  const remoteRef = upstreamRef ?? branchRef
  const format = await backend().repositoryAssistedCommitRefFormat(
    repository.path,
    remoteRef
  )
  if (!format) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'The configured upstream branch name is invalid. Local commits were kept. Review repository settings and use the normal Push action.'
      ),
    }
  }
  const url = await backend().repositoryAssistedCommitRemotePushUrls(
    repository.path,
    remote.name,
    false,
    assistedCommitGitRoutingEnvironment()
  )
  if (url.exitCode === 2) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'The configured remote is unavailable to assisted push. Local commits were kept. Review repository settings and use the normal Push action.',
        { cause: new Error(url.stderr.trim(), { cause: url }) }
      ),
    }
  }
  const urls = await backend().repositoryAssistedCommitRemotePushUrls(
    repository.path,
    remote.name,
    true,
    assistedCommitGitRoutingEnvironment()
  )
  if (url.stdout !== urls.stdout || url.stdout.length <= 1) {
    return {
      kind: 'unavailable',
      error: new AssistedCommitPushError(
        'Assisted push requires one configured push destination. Use the normal Push action to review this remote.'
      ),
    }
  }
  const configuration = await readConfiguration(repository)
  try {
    configurationInputs(repository, configuration)
  } catch (error) {
    if (!(error instanceof AssistedCommitPushError)) {
      throw error
    }
    return { kind: 'unavailable', error }
  }
  const rawPushValues = await readConfigValues(
    repository,
    `remote.${remote.name}.pushurl`
  )
  const rawValues = rawPushValues.slice(rawPushValues.lastIndexOf('') + 1)
  const rawFetchValues = await readConfigValues(
    repository,
    `remote.${remote.name}.url`
  )
  const rawFetch = rawFetchValues.slice(rawFetchValues.lastIndexOf('') + 1)
  const rawPushURL = rawValues[0] ?? rawFetch[0]
  if (rawPushURL === undefined || rawPushURL.length === 0) {
    throw new AssistedCommitPushError(
      'The configured raw push URL is unavailable'
    )
  }
  const {
    resources,
    resourceIdentity,
    routingPaths,
    objectDirectories: discoveredObjectDirectories,
  } = await readPushResources(repository)
  const verifyAlternateFiles = await captureFileVersionFence(
    repository.path,
    discoveredObjectDirectories.map(path =>
      joinUserHostPath(path, 'info', 'alternates')
    )
  )
  const alternateRoutingPaths = await readAlternateRoutingPaths(
    repository,
    discoveredObjectDirectories
  )
  const verifyAlternatePaths = await captureFileVersionFence(
    repository.path,
    alternateRoutingPaths
  )
  const checkedAlternateRoutingPaths = await readAlternateRoutingPaths(
    repository,
    discoveredObjectDirectories
  )
  const verifyAlternateRouting = async () => {
    await verifyAlternateFiles()
    await verifyAlternatePaths()
  }
  await verifyAlternateRouting()
  if (
    JSON.stringify(checkedAlternateRoutingPaths) !==
    JSON.stringify(alternateRoutingPaths)
  ) {
    throw new AssistedCommitFileVersionMismatchError(repository.path, {
      cause: new AssistedCommitPushError(
        'Raw alternate object routes changed while preparing push.'
      ),
    })
  }
  const checkedResources = await readPushResources(repository)
  await verifyAlternateRouting()
  if (
    JSON.stringify(checkedResources.routingPaths) !==
      JSON.stringify(routingPaths) ||
    checkedResources.resourceIdentity !== resourceIdentity
  ) {
    throw new AssistedCommitFileVersionMismatchError(repository.path, {
      cause: new AssistedCommitPushError(
        'The original Git object routing changed while preparing push.'
      ),
    })
  }
  const pushPaths = await backend().repositoryAssistedCommitPushPaths(
    repository.path,
    branchRef,
    assistedCommitGitRoutingEnvironment()
  )
  const configurationFile = pushPaths.config
  const canonicalGitDirectory = await hostRealpath(
    repository,
    pushPaths.gitDirectory
  )
  const configurationPath = await hostRealpath(repository, configurationFile)
  const canonicalCommonDirectory = await hostRealpath(
    repository,
    pushPaths.commonDirectory
  )
  const shallowPaths = [
    joinUserHostPath(canonicalGitDirectory, 'shallow'),
    joinUserHostPath(canonicalCommonDirectory, 'shallow'),
    pushPaths.shallow,
    ...(process.env.GIT_SHALLOW_FILE === undefined
      ? []
      : [rebaseNativePath(repository.path, process.env.GIT_SHALLOW_FILE)]),
  ]
  const mutableMetadata = [
    joinUserHostPath(canonicalGitDirectory, 'index'),
    joinUserHostPath(canonicalGitDirectory, 'FETCH_HEAD'),
    joinUserHostPath(canonicalCommonDirectory, 'packed-refs'),
    pushPaths.packedRefs,
    ...shallowPaths,
    ...(process.env.GIT_INDEX_FILE === undefined
      ? []
      : [rebaseNativePath(repository.path, process.env.GIT_INDEX_FILE)]),
  ]
  const verifyMutableMetadata = await captureMutableFileRoutingFence(
    repository.path,
    mutableMetadata
  ).catch(error => {
    const mismatchPath =
      error instanceof BackendError &&
      error.code === 'assisted_commit_file_version_mismatch'
        ? (error.details as { path?: unknown } | undefined)?.path
        : undefined
    if (
      (isErrnoException(error) &&
        error.code === 'ENOENT' &&
        'path' in error &&
        typeof error.path === 'string' &&
        shallowPaths.some(
          path => hostPathParentDirectory(path) === error.path
        )) ||
      (typeof mismatchPath === 'string' &&
        shallowPaths.some(
          path => hostPathParentDirectory(path) === mismatchPath
        ))
    ) {
      throw new AssistedCommitFileVersionMismatchError(repository.path, {
        cause: error,
      })
    }
    throw error
  })
  const graftPaths = [
    pushPaths.grafts,
    ...(process.env.GIT_GRAFT_FILE === undefined
      ? []
      : [rebaseNativePath(repository.path, process.env.GIT_GRAFT_FILE)]),
  ]
  const objectDirectories = discoveredObjectDirectories
  const verifyObjectRouting = await captureObjectDirectoryRoutingFence(
    repository.path,
    await Promise.all(
      objectDirectories.map(path => hostRealpath(repository, path))
    )
  )
  const verifyHeadCondition = await captureFileVersionFence(repository.path, [
    joinUserHostPath(canonicalGitDirectory, 'HEAD'),
  ])
  const headCondition = await readRegularConfigurationInput(
    repository,
    joinUserHostPath(canonicalGitDirectory, 'HEAD')
  )
  if (
    headCondition.bytes?.toString('utf8').replace(/\r?\n$/, '') !==
    `ref: ${branchRef}`
  ) {
    throw new AssistedCommitFileVersionMismatchError(repository.path, {
      cause: new AssistedCommitPushError(
        'Symbolic branch aliases cannot be certified for assisted push. Use the normal Push action.'
      ),
    })
  }
  const verifyBranchCondition = async () => {
    const { bytes } = await readRegularConfigurationInput(
      repository,
      pushPaths.branch
    )
    if (bytes !== null && bytes.toString('utf8').startsWith('ref:')) {
      throw new AssistedCommitFileVersionMismatchError(repository.path, {
        cause: new AssistedCommitPushError(
          'The committed branch became a symbolic alias before follow-up work.'
        ),
      })
    }
  }
  const verifyRefRouting = await captureMutableTreeRoutingFence(
    repository.path,
    [
      joinUserHostPath(canonicalGitDirectory, 'refs'),
      joinUserHostPath(canonicalGitDirectory, 'logs'),
      joinUserHostPath(canonicalCommonDirectory, 'refs'),
      joinUserHostPath(canonicalCommonDirectory, 'logs'),
    ]
  )
  const verifyReplacementHistory = async () => {
    const scan = await backend().repositoryAssistedCommitPushDirectoryScan(
      repository.path,
      pushPaths.replace
    )
    if (scan.kind === 'mismatch') {
      throw new AssistedCommitFileVersionMismatchError(scan.path)
    }
    const packed = await readRegularConfigurationInput(
      repository,
      pushPaths.packedRefs
    )
    if (
      packed.bytes
        ?.toString('utf8')
        .split(/\r?\n/)
        .some(line =>
          line.slice(line.indexOf(' ') + 1).startsWith('refs/replace/')
        )
    ) {
      throw new AssistedCommitFileVersionMismatchError(pushPaths.packedRefs)
    }
  }
  const admittedMetadata = await Promise.all(
    [...new Set([...mutableMetadata, ...graftPaths, configurationPath])].map(
      async path => {
        try {
          return joinUserHostPath(
            await hostRealpath(repository, hostPathParentDirectory(path)),
            platformPathBasename(path)
          )
        } catch (error) {
          if (
            (graftPaths.includes(path) || shallowPaths.includes(path)) &&
            isErrnoException(error) &&
            error.code === 'ENOENT'
          ) {
            throw new AssistedCommitFileVersionMismatchError(path, {
              cause: error,
            })
          }
          throw error
        }
      }
    )
  )
  const destination = Object.freeze({
    kind: 'configured',
    repositoryId: repository.id,
    path: await hostRealpath(repository, repository.path),
    resources: Object.freeze(resources),
    routingPaths: Object.freeze([
      ...new Set([
        ...routingPaths,
        ...objectDirectories,
        ...alternateRoutingPaths,
        ...(process.env.GIT_OBJECT_DIRECTORY === undefined
          ? [joinUserHostPath(canonicalCommonDirectory, 'objects')]
          : []),
        ...[
          'GIT_DIR',
          'GIT_COMMON_DIR',
          'GIT_WORK_TREE',
          'GIT_OBJECT_DIRECTORY',
        ].flatMap(name => {
          const path = process.env[name]
          return path === undefined
            ? []
            : [rebaseNativePath(repository.path, path)]
        }),
        ...configuration
          .filter(entry => entry.key === 'core.worktree')
          .map(entry => rebaseNativePath(canonicalGitDirectory, entry.value)),
      ]),
    ]),
    resourceIdentity,
    admissionPaths: Object.freeze(
      admittedMetadata.flatMap(path => [path, `${path}.lock`])
    ),
    branchRef,
    remoteRef,
    remote: Object.freeze({ ...remote }),
    pushURL: url.stdout.slice(0, -1),
    rawPushURL,
    pushURLSource: rawValues.length > 0 ? 'push-url' : 'fetch-url',
    gitDirectory: canonicalGitDirectory,
    configurationFile,
    configurationPath,
    configurationAlias: joinUserHostPath(canonicalCommonDirectory, 'config'),
    branchPath: pushPaths.branch,
    packedRefsPath: pushPaths.packedRefs,
    publishBranch: upstreamRef === null,
    configuration: destinationConfiguration(configuration, branch, remote.name),
  })
  const routing = gitRoutingEnvironment()
  assertAssistedCommitGitResourceAdmission(
    repository.path,
    destination.admissionPaths
  )
  const verifyOwner = await captureFileVersionFence(repository.path, [
    repository.path,
    joinUserHostPath(repository.path, '.git'),
    ...destination.resources,
    ...destination.routingPaths,
    destination.gitDirectory,
    joinUserHostPath(destination.gitDirectory, 'commondir'),
    joinUserHostPath(destination.gitDirectory, 'gitdir'),
    ...graftPaths,
    ...graftPaths.map(path => hostPathParentDirectory(path)),
  ])
  const configurationPaths = [
    ...new Set([
      destination.configurationFile,
      destination.configurationPath,
      destination.configurationAlias,
      joinUserHostPath(destination.gitDirectory, 'config.worktree'),
      ...(await readConfigurationFiles(repository)),
      ...configurationInputs(repository, configuration),
    ]),
  ]
  const verifyConfigurationVersions = await captureFileVersionFence(
    repository.path,
    configurationPaths
  )
  const inputs = await Promise.all(
    configurationPaths.map(async path => ({
      path,
      ...(await readRegularConfigurationInput(repository, path)),
    }))
  )
  const checkedConfiguration = await readConfiguration(repository)
  await verifyConfigurationVersions()
  await verifyOwner()
  await verifyMutableMetadata()
  await verifyRefRouting()
  await verifyReplacementHistory()
  await verifyObjectRouting()
  await verifyAlternateRouting()
  await verifyHeadCondition()
  await verifyBranchCondition()
  if (JSON.stringify(checkedConfiguration) !== JSON.stringify(configuration)) {
    throw new AssistedCommitFileVersionMismatchError(repository.path, {
      cause: new AssistedCommitPushError(
        'Configuration dependencies changed while freezing push ownership.'
      ),
    })
  }
  const proofFenceIds = [
    verifyOwner.fenceId,
    verifyMutableMetadata.fenceId,
    verifyRefRouting.fenceId,
    verifyObjectRouting.fenceId,
    verifyAlternateFiles.fenceId,
    verifyAlternatePaths.fenceId,
    verifyHeadCondition.fenceId,
    verifyConfigurationVersions.fenceId,
  ]
  originalOwnerProofs.set(destination, {
    fenceIds: proofFenceIds,
    verify: async () => {
      if (gitRoutingEnvironment() !== routing) {
        throw new AssistedCommitPushError(
          'The original Git repository routing environment changed',
          { publicationStale: true }
        )
      }
      const mismatched =
        await backend().repositoryAssistedCommitFenceVerifyMany(
          repository.path,
          [
            verifyOwner.fenceId,
            verifyMutableMetadata.fenceId,
            verifyRefRouting.fenceId,
            verifyObjectRouting.fenceId,
            verifyAlternateFiles.fenceId,
            verifyAlternatePaths.fenceId,
            verifyHeadCondition.fenceId,
          ]
        )
      if (mismatched !== null) {
        throw new AssistedCommitFileVersionMismatchError(mismatched)
      }
      const scan = await backend().repositoryAssistedCommitPushDirectoryScan(
        repository.path,
        pushPaths.replace
      )
      if (scan.kind === 'mismatch') {
        throw new AssistedCommitFileVersionMismatchError(scan.path)
      }
      const readPaths = [
        pushPaths.packedRefs,
        pushPaths.branch,
        ...inputs.map(input => input.path),
      ]
      const reads = await backend()
        .repositoryAssistedCommitVerifiedReadMany(
          repository.path,
          readPaths,
          CONFIGURATION_READ_LIMIT
        )
        .catch(error => {
          if (error instanceof AssistedCommitPathLayoutError) {
            throw new AssistedCommitFileVersionMismatchError(repository.path, {
              cause: error,
            })
          }
          throw error
        })
      const [packed, branch, ...inputReads] = reads
      if (
        packed.bytes
          ?.toString('utf8')
          .split(/\r?\n/)
          .some(line =>
            line.slice(line.indexOf(' ') + 1).startsWith('refs/replace/')
          )
      ) {
        throw new AssistedCommitFileVersionMismatchError(pushPaths.packedRefs)
      }
      if (
        branch.bytes !== null &&
        branch.bytes.toString('utf8').startsWith('ref:')
      ) {
        throw new AssistedCommitFileVersionMismatchError(repository.path, {
          cause: new AssistedCommitPushError(
            'The committed branch became a symbolic alias before follow-up work.'
          ),
        })
      }
      for (let index = 0; index < inputs.length; index++) {
        const input = inputs[index]
        const read = inputReads[index]
        if (
          read.physical !== input.physical ||
          (input.bytes === null
            ? read.bytes !== null
            : read.bytes === null || !read.bytes.equals(input.bytes))
        ) {
          throw new AssistedCommitFileVersionMismatchError(input.path)
        }
      }
    },
    acceptConfiguration: bytes => {
      for (const input of inputs) {
        if (input.physical === destination.configurationPath) {
          input.bytes = Buffer.from(bytes)
        }
      }
    },
  })
  return destination
}

/**
 * Complete only the original published branch's tracking metadata.
 *
 * Both tracking keys install together under the native configuration lock.
 * Failed metadata work is retryable without repeating network push.
 */
export async function completeAssistedCommitPushPublication(
  repository: Repository,
  destination: AssistedCommitPushDestination,
  head: IAssistedCommitHead,
  owned: IAssistedCommitPublicationResources,
  scope?: IRepositoryGitScope
): Promise<void> {
  await cleanupAssistedCommitPublication(owned)
  if (destination.kind !== 'configured' || !destination.publishBranch) {
    throw new AssistedCommitPushError(
      'The original publication intent is unavailable'
    )
  }
  try {
    const original = originalOwnerProofs.get(destination)
    if (original === undefined) {
      throw new AssistedCommitPushError(
        'Original publication ownership proof is unavailable',
        { publicationStale: true }
      )
    }
    await original.verify()
  } catch (error) {
    if (
      !(error instanceof AssistedCommitFileVersionMismatchError) &&
      !(error instanceof AssistedCommitPushError && error.publicationStale)
    ) {
      throw error
    }
    throw new AssistedCommitPushError(
      'Commits were pushed, but the original repository owner is no longer available for upstream setup.',
      { cause: error, publicationStale: true }
    )
  }
  const environment = gitEnvironment()
  const verifyOwner = await capturePublicationFileVersionFence(
    repository,
    originalPushBackingPaths(repository, destination)
  )
  const configurationFiles = await readConfigurationFiles(repository)
  const verifyDefaultConfiguration = await capturePublicationFileVersionFence(
    repository,
    configurationFiles
  )
  const verifyOriginalOwner = async () => {
    try {
      if (gitEnvironment() !== environment) {
        throw new AssistedCommitPushError(
          'Git environment changed during publication setup',
          { publicationStale: true }
        )
      }
      await verifyOwner()
      await verifyDefaultConfiguration()
    } catch (error) {
      if (
        !(error instanceof AssistedCommitFileVersionMismatchError) &&
        !(error instanceof AssistedCommitPushError && error.publicationStale)
      ) {
        throw error
      }
      throw new AssistedCommitPushError(
        'Commits were pushed, but the original repository or configuration changed before upstream setup.',
        { cause: error, publicationStale: true }
      )
    }
  }
  const resources = await readPushResources(repository).catch(error => {
    if (!isGitError(error, GitErrorKind.NotAGitRepository)) {
      throw error
    }
    throw new AssistedCommitPushError(
      'Commits were pushed, but the original repository metadata is no longer available for upstream setup.',
      { cause: error, publicationStale: true }
    )
  })
  const currentHead = await readAssistedCommitHead(repository).catch(error => {
    if (
      !(
        (error instanceof AssistedCommitError &&
          error.code === 'unsafe-selection') ||
        isGitError(error, GitErrorKind.NotAGitRepository)
      )
    ) {
      throw error
    }
    throw new AssistedCommitPushError(
      'Commits were pushed, but the original branch now has an unsupported HEAD or ref layout. Review the repository and use the normal Push action.',
      { cause: error, publicationStale: true }
    )
  })
  const remote = (await getRemotes(repository, scope)).find(
    remote => remote.name === destination.remote.name
  )
  if (remote === undefined) {
    throw new AssistedCommitPushError(
      'Commits were pushed, but the original remote was removed before upstream setup. Review repository settings.',
      { publicationStale: true }
    )
  }
  const url = await backend().repositoryAssistedCommitRemotePushUrls(
    repository.path,
    destination.remote.name,
    true,
    assistedCommitGitRoutingEnvironment()
  )
  if (url.exitCode === 2) {
    throw new AssistedCommitPushError(
      'Commits were pushed, but the original remote is no longer available for automatic upstream setup. Review repository settings and use the normal Push action.',
      {
        cause: new Error(url.stderr.trim(), { cause: url }),
        publicationStale: true,
      }
    )
  }
  if (
    repository.id !== destination.repositoryId ||
    (await hostRealpath(repository, repository.path)) !== destination.path ||
    JSON.stringify(resources.resources) !==
      JSON.stringify(destination.resources) ||
    resources.resourceIdentity !== destination.resourceIdentity ||
    currentHead.ref !== head.ref ||
    currentHead.sha !== head.sha ||
    remote?.url !== destination.remote.url ||
    url.stdout !== `${destination.pushURL}\n`
  ) {
    throw new AssistedCommitPushError(
      'Commits were pushed, but the original branch, repository, or destination changed before upstream setup.',
      { publicationStale: true }
    )
  }
  const branch = destination.branchRef.slice('refs/heads/'.length)
  const keys = [
    { name: `branch.${branch}.remote`, expected: destination.remote.name },
    { name: `branch.${branch}.merge`, expected: destination.remoteRef },
  ]
  const config = await backend().repositoryAssistedCommitGitPath(
    repository.path,
    'config'
  )
  await verifyOriginalOwner()
  const configPath = await hostRealpath(repository, config)
  if (configPath !== destination.configurationPath) {
    throw new AssistedCommitPushError(
      'The original publication configuration owner changed. Review repository settings.',
      { publicationStale: true }
    )
  }
  const mode = (await hostStat(repository, configPath)).mode & 0o777
  await verifyOriginalOwner()
  let failed = false
  let failure: unknown
  try {
    const lock = await acquireOwnedFileLock(
      `${configPath}.lock`,
      repository.path,
      mode,
      ownedLock => owned.locks.push(ownedLock)
    )
    const entries = await readConfiguration(repository)
    const inputs = (() => {
      try {
        return configurationInputs(repository, entries)
      } catch (error) {
        if (!(error instanceof AssistedCommitPushError)) {
          throw error
        }
        throw new AssistedCommitPushError(
          'Commits were pushed, but included configuration no longer supports automatic upstream setup. Use the normal Push action.',
          { cause: error, publicationStale: true }
        )
      }
    })()
    const verify = await capturePublicationFileVersionFence(repository, [
      config,
      configPath,
      ...inputs,
    ])
    const checkedEntries = await readConfiguration(repository)
    if (JSON.stringify(checkedEntries) !== JSON.stringify(entries)) {
      throw new AssistedCommitPushError(
        'Configuration dependencies changed during publication setup. Review repository settings.',
        { publicationStale: true }
      )
    }
    const verifyConfiguration = async () => {
      await verifyOriginalOwner()
      try {
        await verify()
      } catch (error) {
        if (!(error instanceof AssistedCommitFileVersionMismatchError)) {
          throw error
        }
        throw new AssistedCommitPushError(
          'The published branch configuration changed before upstream setup. Review repository settings.',
          { cause: error, publicationStale: true }
        )
      }
    }
    const values = await Promise.all(
      keys.map(key => readConfigValues(repository, key.name))
    )
    if (
      values.some(
        (value, index) =>
          value.length > 1 ||
          (value[0] !== undefined && value[0] !== keys[index].expected)
      )
    ) {
      throw new AssistedCommitPushError(
        'The published branch tracking choice changed. Review repository settings before retrying refresh.',
        { publicationStale: true }
      )
    }
    const missing = keys.filter((_, index) => values[index].length === 0)
    if (missing.length === 0) {
      await verifyConfiguration()
      return
    }
    const input = await readRegularConfigurationInput(repository, configPath)
    await verifyConfiguration()
    if (input.physical !== configPath || input.bytes === null) {
      throw new AssistedCommitFileVersionMismatchError(configPath)
    }
    const staged = Buffer.concat([
      input.bytes,
      Buffer.from(
        `\n[branch "${quoteConfig(branch)}"]\n${missing
          .map(
            key =>
              `\t${key.name.slice(
                key.name.lastIndexOf('.') + 1
              )} = "${quoteConfig(key.expected)}"\n`
          )
          .join('')}`
      ),
    ])
    for (const key of missing) {
      const parsed = await backend().repositoryAssistedCommitStagedConfigValues(
        repository.path,
        key.name,
        staged,
        assistedCommitGitRoutingEnvironment()
      )
      if (parsed.length !== 1 || parsed[0] !== key.expected) {
        throw new Error(
          'Git could not validate the original branch tracking configuration'
        )
      }
    }
    await lock.handle.writeStaged(staged, mode)
    const held = await hostStat(repository, lock.path)
    if (held.dev !== lock.stat.dev || held.ino !== lock.stat.ino) {
      throw new Error('Publication configuration lock was replaced')
    }
    await verifyConfiguration()
    await lock.handle.close()
    lock.closed = true
    await verifyConfiguration()
    const closedLock = await hostStat(repository, lock.path)
    if (
      !closedLock.isFile ||
      closedLock.isSymlink ||
      closedLock.dev !== lock.stat.dev ||
      closedLock.ino !== lock.stat.ino ||
      (closedLock.mode & 0o777) !== mode
    ) {
      throw new Error(
        'Publication configuration lock changed before installation'
      )
    }
    const reading = await hostStat(repository, lock.path)
    const verifiedRead = await backend()
      .repositoryAssistedCommitVerifiedRead(
        repository.path,
        lock.path,
        CONFIGURATION_READ_LIMIT
      )
      .catch(error => {
        if (error instanceof AssistedCommitPathLayoutError) {
          throw new Error(
            'Publication configuration lock changed before installation'
          )
        }
        throw error
      })
    const current =
      verifiedRead.physical === null
        ? null
        : await hostStat(repository, verifiedRead.physical)
    const verifiedBytes = verifiedRead.bytes
    if (
      verifiedRead.physical === null ||
      verifiedBytes === null ||
      current === null ||
      !reading.isFile ||
      reading.dev !== lock.stat.dev ||
      reading.ino !== lock.stat.ino ||
      (reading.mode & 0o777) !== mode ||
      reading.size !== staged.length ||
      !verifiedBytes.equals(staged) ||
      !current.isFile ||
      current.isSymlink ||
      current.dev !== reading.dev ||
      current.ino !== reading.ino ||
      current.mode !== reading.mode ||
      current.size !== reading.size ||
      current.mtimeMs !== reading.mtimeMs ||
      current.ctimeMs !== reading.ctimeMs
    ) {
      throw new Error(
        'Publication configuration lock changed before installation'
      )
    }
    await backend().repositoryAssistedCommitRename(
      repository.path,
      lock.path,
      configPath
    )
    await backend().repositoryAssistedCommitLockConsume(
      repository.path,
      lock.handle.lockId
    )
    lock.consumed = true
    const original = originalOwnerProofs.get(destination)
    if (original === undefined) {
      throw new Error('Accepted publication lost its original ownership proof')
    }
    original.acceptConfiguration(staged)
  } catch (error) {
    failed = true
    failure =
      error instanceof AssistedCommitFileVersionMismatchError
        ? new AssistedCommitPushError(
            'The published branch configuration changed before upstream setup. Review repository settings.',
            { cause: error, publicationStale: true }
          )
        : error
    throw failure
  } finally {
    try {
      await cleanupAssistedCommitPublication(owned)
    } catch (error) {
      throw new AggregateError(
        failed ? [failure, error] : [error],
        'Publication metadata and cleanup need attention'
      )
    }
  }
}

/**
 * Verify a frozen push intent under its caller's Git lease.
 *
 * The synchronous return closes config, environment, path, HEAD and ref sampling
 * before native spawn. The actual refspec uses the full frozen SHA, never live HEAD.
 */
export async function prepareAssistedCommitPushDestination(
  requestedRepository: Repository,
  destination: AssistedCommitPushDestination,
  head: IAssistedCommitHead,
  scope?: IRepositoryGitScope
): Promise<{
  verify: () => Promise<void>
  fenceIds: string[]
  releaseFenceIds: string[]
}> {
  if (destination.kind === 'unavailable') {
    throw destination.error
  }
  const original = originalOwnerProofs.get(destination)
  if (original === undefined) {
    throw new AssistedCommitPushError(
      'Original push ownership proof is unavailable'
    )
  }
  let verifyRequested: {
    verify: () => Promise<void>
    fenceIds: string[]
    releaseFenceIds: string[]
  }
  try {
    await original.verify()
    verifyRequested = await prepareAssistedCommitPushOwner(
      requestedRepository,
      destination
    )
  } catch (error) {
    throw new AssistedCommitPushError(
      'The original repository or push destination changed. Local commits were kept. Review repository settings.',
      { cause: error }
    )
  }
  const repository =
    requestedRepository.path === destination.path
      ? requestedRepository
      : new Repository(
          destination.path,
          requestedRepository.id,
          requestedRepository.gitHubRepository,
          requestedRepository.missing,
          requestedRepository.alias,
          requestedRepository.workflowPreferences,
          requestedRepository.isTutorialRepository,
          requestedRepository.gitDir,
          requestedRepository.mainWorktreePath
        )
  const environment = gitEnvironment()
  const verifyOwner = await captureFileVersionFence(
    repository.path,
    originalPushBackingPaths(repository, destination)
  )
  const entries = await readConfiguration(repository)
  const configurationFiles = await readConfigurationFiles(repository)
  const paths = await Promise.all(
    ['config', 'config.worktree', 'packed-refs', destination.branchRef].map(
      name => backend().repositoryAssistedCommitGitPath(repository.path, name)
    )
  )
  const verifyFiles = await captureFileVersionFence(repository.path, [
    ...paths,
    ...configurationFiles,
    ...configurationInputs(repository, entries),
  ])
  const checkedEntries = await readConfiguration(repository)
  if (JSON.stringify(checkedEntries) !== JSON.stringify(entries)) {
    throw new AssistedCommitPushError(
      'Configuration dependencies changed before push entry. Local commits were kept. Review repository settings.'
    )
  }
  const current = await readAssistedCommitPushDestination(
    repository,
    destination.branchRef,
    scope
  )
  const currentHead = await readAssistedCommitHead(repository)
  if (
    current.kind !== 'configured' ||
    repository.id !== destination.repositoryId ||
    current.path !== destination.path ||
    JSON.stringify(current.resources) !==
      JSON.stringify(destination.resources) ||
    current.resourceIdentity !== destination.resourceIdentity ||
    current.branchRef !== destination.branchRef ||
    current.remoteRef !== destination.remoteRef ||
    current.remote.name !== destination.remote.name ||
    current.remote.url !== destination.remote.url ||
    current.pushURL !== destination.pushURL ||
    current.rawPushURL !== destination.rawPushURL ||
    current.pushURLSource !== destination.pushURLSource ||
    current.gitDirectory !== destination.gitDirectory ||
    current.configurationFile !== destination.configurationFile ||
    current.configurationPath !== destination.configurationPath ||
    current.configurationAlias !== destination.configurationAlias ||
    current.branchPath !== destination.branchPath ||
    current.packedRefsPath !== destination.packedRefsPath ||
    current.configuration !== destination.configuration ||
    currentHead.ref !== head.ref ||
    currentHead.sha !== head.sha
  ) {
    throw new AssistedCommitPushError(
      'The original branch, commit, repository, or push destination changed. Local commits were kept. Review the repository and use the normal Push action.'
    )
  }
  const pinned = await backend().repositoryAssistedCommitRemotePushUrls(
    repository.path,
    destination.remote.name,
    true,
    {
      ...assistedCommitGitRoutingEnvironment(),
      GIT_CONFIG_PARAMETERS: getAssistedCommitPushConfigParameters(
        destination.remote.name,
        destination.rawPushURL,
        destination.pushURLSource
      ),
    }
  )
  // Git lists a URL reset (an empty value) as a blank line in `--all` output on
  // some versions (2.56) and omits it on others (2.45). Git also lists a URL
  // once per matching entry, so a `pushInsteadOf` rewrite can repeat the same
  // destination (2.45). Only entries after the last reset count; the distinct
  // remaining destinations must be exactly the reviewed one.
  const listed = pinned.stdout.endsWith('\n')
    ? pinned.stdout.slice(0, -1).split('\n')
    : pinned.stdout.split('\n')
  const destinations = [...new Set(listed.slice(listed.lastIndexOf('') + 1))]
  if (destinations.length !== 1 || destinations[0] !== destination.pushURL) {
    throw new AssistedCommitPushError(
      'The configured URL cannot be preserved for assisted push. Local commits were kept. Review repository settings.'
    )
  }
  return {
    verify: async () => {
      if (gitEnvironment() !== environment) {
        throw new AssistedCommitPushError(
          'Git environment changed before push entry'
        )
      }
      try {
        await verifyRequested.verify()
        await original.verify()
        await verifyOwner()
        await verifyFiles()
      } catch (error) {
        throw new AssistedCommitPushError(
          'Repository or push configuration changed before push entry. Local commits were kept.',
          { cause: error }
        )
      }
    },
    fenceIds: [
      ...new Set([
        ...verifyRequested.fenceIds,
        ...(original.fenceIds ?? []),
        verifyOwner.fenceId,
        verifyFiles.fenceId,
      ]),
    ],
    releaseFenceIds: [
      ...new Set([
        ...verifyRequested.releaseFenceIds,
        verifyOwner.fenceId,
        verifyFiles.fenceId,
      ]),
    ],
  }
}
