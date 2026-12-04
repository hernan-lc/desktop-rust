export type PathBasenamePlatform = 'posix' | 'win32'

function isWin32Separator(value: string): boolean {
  return value === '/' || value === '\\'
}

/**
 * Return the final component of a host path for display and naming.
 *
 * This intentionally implements the small platform-sensitive basename subset
 * the renderer needs without depending on Node's `path` module. It supports
 * the host path forms Desktop displays (POSIX paths, Windows drive paths, and
 * UNC paths) and preserves Node's treatment of trailing separators,
 * drive-relative paths, and an exact extension suffix.
 */
export function platformPathBasename(
  path: string,
  suffix?: string,
  platform: PathBasenamePlatform = __WIN32__ ? 'win32' : 'posix'
): string {
  if (platform === 'posix') {
    let end = path.length
    while (end > 0 && path[end - 1] === '/') {
      end--
    }
    let start = end
    while (start > 0 && path[start - 1] !== '/') {
      start--
    }
    const result = path.slice(start, end)
    return suffix !== undefined && result.endsWith(suffix)
      ? result.slice(0, result.length - suffix.length)
      : result
  }

  let end = path.length
  while (end > 0 && isWin32Separator(path[end - 1])) {
    end--
  }
  if (end === 0) {
    return ''
  }

  // A drive root such as `C:` or `C:\` has no basename, while a
  // drive-relative path such as `C:repo` has `repo` as its basename.
  if (
    end === 2 &&
    path[1] === ':' &&
    ((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z'))
  ) {
    return ''
  }

  let start = end
  while (start > 0 && !isWin32Separator(path[start - 1])) {
    start--
  }
  if (
    start === 0 &&
    end > 2 &&
    path[1] === ':' &&
    ((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z'))
  ) {
    start = 2
  }

  const result = path.slice(start, end)
  return suffix !== undefined && result.endsWith(suffix)
    ? result.slice(0, result.length - suffix.length)
    : result
}

/** Return the final component of a repository-relative Git path. */
export function gitPathBasename(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

/**
 * Return the extension of a repository-relative Git path.
 *
 * Git paths use `/` on every host. This intentionally implements only that
 * slash-separated form; it is not a host filesystem path parser.
 */
export function gitPathExtension(path: string): string {
  const basename = path.slice(path.lastIndexOf('/') + 1)
  if (basename === '.' || basename === '..') {
    return ''
  }
  const dot = basename.lastIndexOf('.')
  return dot <= 0 ? '' : basename.slice(dot)
}

/**
 * Join a user-entered host directory and child path for validation.
 *
 * This intentionally only concatenates using the host separator. The Rust host
 * remains responsible for normalization, canonicalization, and rejecting unsafe
 * destinations before the path is used.
 */
export function joinUserHostPath(
  base: string,
  ...children: ReadonlyArray<string>
): string {
  let result = base
  for (const child of children) {
    if (result.length === 0) {
      result = child
    } else if (result.endsWith('/') || (__WIN32__ && result.endsWith('\\'))) {
      result = `${result}${child}`
    } else {
      result = `${result}${__WIN32__ ? '\\' : '/'}${child}`
    }
  }
  return result
}

/** Join fixed Windows path segments for platform-specific discovery code. */
export function joinWindowsHostPath(
  base: string,
  ...children: ReadonlyArray<string>
): string {
  const separator = String.fromCharCode(92)
  let result = base
  for (const child of children) {
    if (result.length === 0) {
      result = child
    } else if (result.endsWith('/') || result.endsWith(separator)) {
      result = `${result}${child}`
    } else {
      result = `${result}${separator}${child}`
    }
  }
  return result
}

/** Return whether a host path is absolute for the current platform. */
export function isHostPathAbsolute(
  path: string,
  platform: PathBasenamePlatform = __WIN32__ ? 'win32' : 'posix'
): boolean {
  if (platform === 'posix') {
    return path.startsWith('/')
  }
  return (
    path.startsWith('/') ||
    path.startsWith('\\') ||
    /^[a-zA-Z]:[\\/]/.test(path)
  )
}

/** Lexically normalize a POSIX path without preserving a trailing slash. */
export function normalizePosixPath(path: string): string {
  if (path.length === 0) {
    return '.'
  }
  const absolute = path.startsWith('/')
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part.length === 0 || part === '.') {
      continue
    }
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop()
      } else if (!absolute) {
        parts.push(part)
      }
    } else {
      parts.push(part)
    }
  }
  const joined = parts.join('/')
  return absolute ? `/${joined}` : joined.length === 0 ? '.' : joined
}

/** Join fixed POSIX path segments and lexically normalize the result. */
export function joinPosixPath(...segments: ReadonlyArray<string>): string {
  return normalizePosixPath(segments.filter(Boolean).join('/'))
}

/**
 * Replace the final component of a host path, preserving its original
 * separator. Returns null when the path has no final component.
 */
export function replaceHostPathBasename(
  path: string,
  replacement: string,
  platform: PathBasenamePlatform = __WIN32__ ? 'win32' : 'posix'
): string | null {
  const separator = (value: string) =>
    platform === 'posix'
      ? value === '/'
      : value === '/' || value === String.fromCharCode(92)
  let end = path.length
  while (end > 0 && separator(path[end - 1])) {
    end--
  }
  let start = end
  while (start > 0 && !separator(path[start - 1])) {
    start--
  }
  if (start === end) {
    return null
  }
  return `${path.slice(0, start)}${replacement}`
}

/**
 * Join a repository root and a repository-relative Git path for handoff to a
 * host file operation. Git paths cannot contain `.` or `..` tree components;
 * the host remains responsible for validation and canonicalization.
 */
export function joinRepositoryFilePath(
  repositoryPath: string,
  path: string
): string {
  const child = __WIN32__ ? path.replaceAll('/', String.fromCharCode(92)) : path
  return joinUserHostPath(repositoryPath, child)
}

const windowsPathSeparator = String.fromCharCode(92)

function isWindowsPathSeparator(character: string | undefined): boolean {
  return character === '/' || character === windowsPathSeparator
}

function windowsPathRoot(
  path: string
): { readonly root: string; readonly rest: string } | null {
  if (/^[a-zA-Z]:/.test(path) && isWindowsPathSeparator(path[2])) {
    return {
      root: `${path.slice(0, 2)}${windowsPathSeparator}`,
      rest: path.slice(3),
    }
  }
  if (!isWindowsPathSeparator(path[0]) || !isWindowsPathSeparator(path[1])) {
    return null
  }
  let index = 2
  while (index < path.length && isWindowsPathSeparator(path[index])) index++
  const serverStart = index
  while (index < path.length && !isWindowsPathSeparator(path[index])) index++
  const server = path.slice(serverStart, index)
  while (index < path.length && isWindowsPathSeparator(path[index])) index++
  const shareStart = index
  while (index < path.length && !isWindowsPathSeparator(path[index])) index++
  const share = path.slice(shareStart, index)
  if (server.length === 0 || share.length === 0) {
    return null
  }
  return {
    root: `${windowsPathSeparator}${windowsPathSeparator}${server}${windowsPathSeparator}${share}${windowsPathSeparator}`,
    rest: path.slice(index + (index < path.length ? 1 : 0)),
  }
}

function normalizeResolvedWindowsPath(path: string): string {
  const parsed = windowsPathRoot(path)
  if (parsed === null) {
    return path
  }
  const parts: string[] = []
  for (const part of parsed.rest.split(/[\\/]/)) {
    if (part.length === 0 || part === '.') {
      continue
    }
    if (part === '..') {
      parts.pop()
    } else {
      parts.push(part)
    }
  }
  return `${parsed.root}${parts.join(windowsPathSeparator)}`
}

function resolveWindowsHostPath(cwd: string, path: string): string {
  if (/^[a-zA-Z]:/.test(path) && isWindowsPathSeparator(path[2])) {
    return normalizeResolvedWindowsPath(path)
  }
  if (windowsPathRoot(path) !== null) {
    return normalizeResolvedWindowsPath(path)
  }
  if (/^[a-zA-Z]:/.test(path)) {
    const drive = path.slice(0, 2)
    const remainder = path.slice(2)
    const combined =
      cwd.slice(0, 2).toLowerCase() === drive.toLowerCase()
        ? `${cwd}${windowsPathSeparator}${remainder}`
        : `${drive}${windowsPathSeparator}${remainder}`
    return normalizeResolvedWindowsPath(combined)
  }
  if (isWindowsPathSeparator(path[0])) {
    const cwdRoot =
      windowsPathRoot(cwd)?.root ?? `${cwd.slice(0, 2)}${windowsPathSeparator}`
    return normalizeResolvedWindowsPath(
      `${cwdRoot}${path.replace(/^[\\/]+/, '')}`
    )
  }
  return normalizeResolvedWindowsPath(`${cwd}${windowsPathSeparator}${path}`)
}

/**
 * Lexically resolve a host path against an absolute working directory.
 *
 * This is a renderer-side convenience for legacy synchronous coordination.
 * Host operations remain responsible for canonicalization and validation.
 */
export function resolveHostPath(cwd: string, path: string): string {
  return __WIN32__
    ? resolveWindowsHostPath(cwd, path)
    : normalizePosixPath(path.startsWith('/') ? path : `${cwd}/${path}`)
}

/** Convert a normalized repository-relative Git path to host display form. */
export function gitPathToHostPath(path: string): string {
  return __WIN32__ ? path.replaceAll('/', String.fromCharCode(92)) : path
}

/** Return the parent directory of a host path for user-interface prefilling. */
export function hostPathParentDirectory(
  path: string,
  platform: PathBasenamePlatform = __WIN32__ ? 'win32' : 'posix'
): string {
  if (path.length === 0) {
    return '.'
  }
  const separator = (value: string) =>
    platform === 'posix'
      ? value === '/'
      : value === '/' || value === String.fromCharCode(92)
  let end = path.length
  while (end > 0 && separator(path[end - 1])) {
    end--
  }
  if (end === 0) {
    return path
  }
  let start = end
  while (start > 0 && !separator(path[start - 1])) {
    start--
  }
  if (start === 0) {
    if (platform === 'win32' && end >= 2 && /^[a-zA-Z]:/.test(path)) {
      return path.slice(0, 2)
    }
    return '.'
  }

  let rootLength = 0
  if (platform === 'posix') {
    rootLength = path.startsWith('/') ? 1 : 0
  } else if (/^[a-zA-Z]:[\\/]/.test(path)) {
    rootLength = 3
  } else if (separator(path[0] ?? '') && separator(path[1] ?? '')) {
    let index = 2
    while (index < path.length && !separator(path[index])) index++
    while (index < path.length && separator(path[index])) index++
    while (index < path.length && !separator(path[index])) index++
    if (index < path.length) rootLength = index + 1
  }

  let parentEnd = start
  while (parentEnd > rootLength && separator(path[parentEnd - 1])) {
    parentEnd--
  }
  return path.slice(0, parentEnd)
}

/**
 * Normalize separators in an absolute host path reported by Git.
 *
 * Git for Windows reports host paths with forward slashes. Worktree paths are
 * already absolute and normalized apart from that separator convention.
 */
export function normalizeGitReportedHostPath(path: string): string {
  return __WIN32__ ? path.replaceAll('/', String.fromCharCode(92)) : path
}
