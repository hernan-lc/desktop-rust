import { ICloneProgress } from '../../models/progress'
import { CloneOptions } from '../../models/clone-options'
import { CloneProgressParser } from '../progress'
import type { IGitOutput, IGitProgress } from '../progress/git'
import { FetchStreamProgressParser } from '../progress/fetch-stream'
import { backend } from '../../backend/client'
import { getDefaultBranch } from '../helpers/default-branch'
import { getHTMLURL } from '../api'
import { backendRemoteProxy, envForProxy } from './environment'
import { hostPathParentDirectory } from '../path-basename'
import { Repository } from '../../models/repository'
import { getRepositoryType } from './rev-parse'
import { listWorktrees } from './worktree'
import {
  canonicalMutationPath,
  getAssistedCommitProtectedPaths,
  withoutRepositoryGitAccess,
  withRepositoryGitOperation,
  withRepositoryGitResourceMutation,
} from './repository-operation'

const unsupportedCloneProtocols: ReadonlyArray<string> = ['ext', 'ext.exe']

const hexadecimalByte = /^[0-9a-fA-F]{2}$/

/**
 * Decode percent-encoded file URL input using Git's forgiving semantics.
 * Valid percent-encoded bytes are UTF-8 decoded; malformed percent sequences
 * and plus signs remain literal.
 */
function decodeFilePath(value: string): string {
  const decoder = new TextDecoder()
  const bytes: number[] = []
  let output = ''

  const flushBytes = () => {
    if (bytes.length !== 0) {
      output += decoder.decode(new Uint8Array(bytes))
      bytes.length = 0
    }
  }

  for (let index = 0; index < value.length; index++) {
    const encoded = value.slice(index + 1, index + 3)
    if (value[index] === '%' && hexadecimalByte.test(encoded)) {
      bytes.push(parseInt(encoded, 16))
      index += 2
      continue
    }

    flushBytes()
    output += value[index]
  }

  flushBytes()
  return output
}

const windowsSeparator = String.fromCharCode(92)

function isWindowsSeparator(character: string | undefined): boolean {
  return character === '/' || character === windowsSeparator
}

function win32Root(
  path: string
): { readonly root: string; readonly rest: string } | null {
  if (/^[a-zA-Z]:/.test(path) && isWindowsSeparator(path[2])) {
    return {
      root: `${path.slice(0, 2)}${windowsSeparator}`,
      rest: path.slice(3),
    }
  }
  if (!isWindowsSeparator(path[0]) || !isWindowsSeparator(path[1])) {
    return null
  }
  let index = 2
  while (index < path.length && isWindowsSeparator(path[index])) index++
  const serverStart = index
  while (index < path.length && !isWindowsSeparator(path[index])) index++
  const server = path.slice(serverStart, index)
  while (index < path.length && isWindowsSeparator(path[index])) index++
  const shareStart = index
  while (index < path.length && !isWindowsSeparator(path[index])) index++
  const share = path.slice(shareStart, index)
  if (server.length === 0 || share.length === 0) {
    return null
  }
  return {
    root: `${windowsSeparator}${windowsSeparator}${server}${windowsSeparator}${share}${windowsSeparator}`,
    rest: path.slice(index + (index < path.length ? 1 : 0)),
  }
}

function normalizeWin32Separators(path: string): string {
  return path.replaceAll('/', windowsSeparator)
}

function resolveWin32ClonePath(cwd: string, input: string): string {
  const path = normalizeWin32Separators(input)
  if (/^[a-zA-Z]:/.test(path) && isWindowsSeparator(path[2])) {
    return path
  }
  if (win32Root(path) !== null) {
    return path
  }
  if (/^[a-zA-Z]:/.test(path)) {
    const drive = path.slice(0, 2)
    const remainder = path.slice(2)
    return cwd.slice(0, 2).toLowerCase() === drive.toLowerCase()
      ? `${cwd}${windowsSeparator}${remainder}`
      : `${drive}${windowsSeparator}${remainder}`
  }
  if (isWindowsSeparator(path[0])) {
    const cwdRoot =
      win32Root(cwd)?.root ?? `${cwd.slice(0, 2)}${windowsSeparator}`
    return `${cwdRoot}${path.replace(/^[\\]+/, '')}`
  }
  return `${cwd}${windowsSeparator}${path}`
}

function resolvePosixClonePath(cwd: string, input: string): string {
  // Keep `.`/`..` and symlink components intact until the host canonicalizes
  // the path. Lexically folding `..` here is not equivalent when an earlier
  // component is a symlink. Redundant separators carry no such meaning.
  const path = input.replace(/\/{2,}/g, '/')
  return path.startsWith('/') ? path : `${cwd}/${path}`
}

/**
 * Match Rust `Path::parent` closely enough for clone coordination: current-
 * directory components carry no filesystem meaning, while parent components
 * must remain intact because symlinks can make lexical `..` resolution wrong.
 */
function win32ComponentStart(path: string): number {
  const devicePrefix =
    path.startsWith(
      `${windowsSeparator}${windowsSeparator}.${windowsSeparator}`
    ) ||
    path.startsWith(
      `${windowsSeparator}${windowsSeparator}?${windowsSeparator}`
    )
  if (devicePrefix) {
    const prefixLength = 4
    const rest = path.slice(prefixLength)
    if (/^UNC/i.test(rest) && isWindowsSeparator(rest[3])) {
      const uncStart = prefixLength + 4
      let index = uncStart
      while (index < path.length && !isWindowsSeparator(path[index])) index++
      while (index < path.length && isWindowsSeparator(path[index])) index++
      while (index < path.length && !isWindowsSeparator(path[index])) index++
      return index < path.length ? index + 1 : index
    }
    return (
      prefixLength +
      (/^[a-zA-Z]:/.test(rest) && isWindowsSeparator(rest[2]) ? 3 : 0)
    )
  }
  if (/^[a-zA-Z]:/.test(path) && isWindowsSeparator(path[2])) {
    return 3
  }
  const root = win32Root(path)
  return root === null ? 0 : root.root.length
}

export function cloneHostParentDirectory(
  path: string,
  platform: 'win32' | 'posix'
): string {
  if (platform === 'posix') {
    const withoutCurrent = path
      .split('/')
      .filter(part => part !== '.')
      .join('/')
    return hostPathParentDirectory(withoutCurrent, platform)
  }

  const normalized = normalizeWin32Separators(path)
  const start = win32ComponentStart(normalized)
  const withoutCurrent =
    normalized.slice(0, start) +
    normalized
      .slice(start)
      .split(windowsSeparator)
      .filter(part => part !== '.')
      .join(windowsSeparator)
  return hostPathParentDirectory(withoutCurrent, platform)
}

function resolveCloneHostPath(cwd: string, path: string): string {
  return __WIN32__
    ? resolveWin32ClonePath(cwd, path)
    : resolvePosixClonePath(cwd, path)
}

/** Resolve the filesystem source read by Git's local and file transports. */
export function getLocalCloneSourcePath(
  url: string,
  platform: 'posix' | 'win32' = __WIN32__ ? 'win32' : 'posix',
  cwd: string = __dirname
): string | null {
  if (url.startsWith('file://')) {
    // Git decodes before parsing; unlike a browser URL, #, ? and + stay in the path.
    const source = decodeFilePath(url.slice('file://'.length))
    if (platform === 'win32') {
      if (/^[a-z]:/i.test(source)) {
        return resolveWin32ClonePath(cwd, source)
      }
      if (!source.startsWith('/') && /[\\/]/.test(source)) {
        // Git for Windows retains authorities (including localhost) as UNC servers.
        return resolveWin32ClonePath(cwd, `//${source}`)
      }
    }
    const start = source.indexOf('/')
    if (start === -1) {
      return null
    }
    // POSIX Git ignores authorities; a Windows /C:/ root denotes the local drive.
    const path = source.slice(start)
    return platform === 'win32'
      ? resolveWin32ClonePath(
          cwd,
          /^\/[a-z]:/i.test(path) ? path.slice(1) : path
        )
      : resolvePosixClonePath(cwd, path)
  }
  const colon = url.indexOf(':')
  const slash = url.indexOf('/')
  if (
    colon !== -1 &&
    (slash === -1 || colon < slash) &&
    !(platform === 'win32' && /^[a-z]:/i.test(url))
  ) {
    return null
  }
  return platform === 'win32'
    ? resolveWin32ClonePath(cwd, url)
    : resolvePosixClonePath(cwd, url)
}

async function withLocalCloneSourceRead(
  path: string,
  operation: () => Promise<void>,
  tryGitSuffix = true
): Promise<void> {
  return withRepositoryGitOperation(path, 'read', async () => {
    const type = await getRepositoryType(path)
    if (type.kind === 'missing' && tryGitSuffix) {
      // Git also accepts a repository name with its trailing .git omitted.
      return withLocalCloneSourceRead(`${path}.git`, operation, false)
    }
    if (type.kind !== 'regular' && type.kind !== 'bare') {
      return operation()
    }
    const resources = await getAssistedCommitProtectedPaths(path)
    const worktrees = await listWorktrees(new Repository(path, -1, null, false))
    const paths = [
      ...new Set(
        await Promise.all(
          [...resources, ...worktrees.map(worktree => worktree.path)].map(
            canonicalMutationPath
          )
        )
      ),
    ]
    // Peer worktrees publish into the same refs and object store that clone reads.
    const read = (index: number): Promise<void> =>
      index === paths.length
        ? operation()
        : withRepositoryGitOperation(paths[index], 'read', () =>
            read(index + 1)
          )
    return read(0)
  })
}

/**
 * Clones a repository from a given url into to the specified path.
 *
 * @param url     - The remote repository URL to clone from
 *
 * @param path    - The destination path for the cloned repository. If the
 *                  path does not exist it will be created. Cloning into an
 *                  existing directory is only allowed if the directory is
 *                  empty.
 *
 * @param options  - Options specific to the clone operation, see the
 *                   documentation for CloneOptions for more details.
 *
 * @param progressCallback - An optional function which will be invoked
 *                           with information about the current progress
 *                           of the clone operation. When provided this enables
 *                           the '--progress' command line flag for
 *                           'git clone'.
 */
export async function clone(
  url: string,
  path: string,
  options: CloneOptions,
  progressCallback?: (progress: ICloneProgress) => void
): Promise<void> {
  const unsupportedProtocol = unsupportedCloneProtocols.find(protocol =>
    url.startsWith(`${protocol}::`)
  )
  if (unsupportedProtocol !== undefined) {
    throw new Error(
      `The "${unsupportedProtocol}" transport is not supported for cloning in ${__APP_NAME__}.`
    )
  }

  const operationPath = resolveCloneHostPath(__dirname, path)
  return withRepositoryGitResourceMutation([operationPath], async () => {
    const destination = await canonicalMutationPath(operationPath)
    return withRepositoryGitResourceMutation([destination], async () => {
      // The host canonicalizes the destination parent before running Git, but
      // intentionally preserves a final symlinked destination component. Use
      // that parent, rather than the fully resolved destination, as the local
      // source base. Keep the fully canonical destination for mutation protection.
      const commandDirectory = await canonicalMutationPath(
        cloneHostParentDirectory(operationPath, __WIN32__ ? 'win32' : 'posix')
      )
      const source = getLocalCloneSourcePath(
        url,
        __WIN32__ ? 'win32' : 'posix',
        commandDirectory
      )
      // Keep the user's local source spelling for the transport and use the
      // destination-parent interpretation only for cooperative read protection.
      const operation = () => cloneCore(url, path, options, progressCallback)
      return source === null
        ? operation()
        : withLocalCloneSourceRead(source, operation)
    })
  })
}

async function cloneCore(
  url: string,
  path: string,
  options: CloneOptions,
  progressCallback?: (progress: ICloneProgress) => void
): Promise<void> {
  const defaultBranch = options.defaultBranch ?? (await getDefaultBranch())
  const title = `Cloning into ${path}`
  const kind = 'clone'
  const emit = (progress: IGitProgress | IGitOutput) => {
    const description =
      progress.kind === 'progress' ? progress.details.text : progress.text
    withoutRepositoryGitAccess(() =>
      progressCallback?.({ kind, title, description, value: progress.percent })
    )
  }

  const parser =
    progressCallback === undefined
      ? undefined
      : new FetchStreamProgressParser(emit, new CloneProgressParser())
  withoutRepositoryGitAccess(() =>
    progressCallback?.({ kind, title, value: 0 })
  )
  const proxy = backendRemoteProxy(await envForProxy(url))
  // A verified account scopes host-native HTTPS credentials to the clone URL.
  // The host only accepts account credentials for HTTPS endpoints, so SSH,
  // file, and plain HTTP transports use the host's native credential path.
  const account =
    options.account !== undefined && url.startsWith('https://')
      ? {
          host: new URL(getHTMLURL(options.account.endpoint)).host,
          login: options.account.login,
          id: options.account.id,
        }
      : undefined
  try {
    await backend().cloneRepository(
      {
        url,
        path,
        default_branch: defaultBranch,
        ...(options.branch === undefined ? {} : { branch: options.branch }),
        ...(proxy === undefined ? {} : { proxy }),
        ...(process.env.GIT_ALLOW_PROTOCOL === undefined
          ? {}
          : { allow_protocol: process.env.GIT_ALLOW_PROTOCOL }),
        ...(process.env.GIT_CONFIG_PARAMETERS === undefined
          ? {}
          : { config_parameters: process.env.GIT_CONFIG_PARAMETERS }),
        ...(account === undefined ? {} : { account }),
      },
      {
        deadlineMs: 3_600_000,
        ...(progressCallback === undefined
          ? {}
          : {
              onProgress: chunk => {
                try {
                  parser?.push(chunk)
                } catch {
                  // Progress observers cannot terminate a clone.
                }
              },
            }),
      }
    )
  } finally {
    try {
      parser?.finish()
    } catch {
      // Progress observers cannot invalidate a completed clone.
    }
  }
}
