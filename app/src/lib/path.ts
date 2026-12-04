import { backend } from '../backend/client'
import { joinUserHostPath, resolveHostPath } from './path-basename'
import { pathToFileURL } from './file-url'

/**
 * Resolve and encode the path information into a URL.
 *
 * @param pathSegments array of path segments to resolve
 */
export const encodePathAsUrl = (...pathSegments: string[]) =>
  pathToFileURL(
    pathSegments
      .slice(1)
      .reduce(
        (resolved, segment) => resolveHostPath(resolved, segment),
        pathSegments[0] ?? process.cwd()
      )
  ).toString()

/** Compare canonical paths using path-component boundaries. */
export function isPathWithin(
  root: string,
  candidate: string,
  path: {
    sep: string
  } = { sep: __WIN32__ ? String.fromCharCode(92) : '/' }
): boolean {
  const windows = path.sep === String.fromCharCode(92)
  const normalize = (value: string) => {
    const normalized = windows ? value.replaceAll('/', path.sep) : value
    return windows ? normalized.toLowerCase() : normalized
  }
  const normalizedRoot = normalize(root)
  const normalizedCandidate = normalize(candidate)
  const rootPrefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(rootPrefix)
  )
}

/**
 * Resolve one or more path sequences into an absolute path underneath
 * or at the given root path.
 *
 * The path segments are expected to be relative paths although
 * providing an absolute path is also supported. In the case of an
 * absolute path segment this method will essentially only verify
 * that the absolute path is equal to or deeper in the directory
 * tree than the root path.
 *
 * If the fully resolved path does not reside underneath the root path
 * this method will return null.
 *
 * @param rootPath     The path to the root path. The resolved path
 *                     is guaranteed to reside at, or underneath this
 *                     path.
 * @param pathSegments One or more paths to join with the root path
 * @param options      A subset of the Path module. Requires the join,
 *                     resolve, and normalize path functions. Defaults
 *                     to the platform specific path functions but can
 *                     be overridden by providing either Path.win32 or
 *                     Path.posix
 */
async function _resolveWithin(
  rootPath: string,
  pathSegments: string[],
  options: {
    sep: string
  } = { sep: __WIN32__ ? String.fromCharCode(92) : '/' }
) {
  // An empty root path would let all relative
  // paths through.
  if (rootPath.length === 0) {
    return null
  }

  const normalizedRoot = resolveHostPath(process.cwd(), rootPath)
  const [firstSegment, ...remainingSegments] = pathSegments
  const normalizedRelative =
    firstSegment === undefined
      ? '.'
      : joinUserHostPath(firstSegment, ...remainingSegments)

  // Null bytes has no place in paths.
  if (
    normalizedRoot.indexOf('\0') !== -1 ||
    normalizedRelative.indexOf('\0') !== -1
  ) {
    return null
  }

  // Resolve to an absolute path. Note that this will not contain
  // any directory traversal segments.
  const resolved = resolveHostPath(normalizedRoot, normalizedRelative)

  const realRoot = await backend().canonicalMutationPath(normalizedRoot)
  const realResolved = await backend().canonicalMutationPath(resolved)

  // This verifies the observed paths; later symlink replacement can race use.
  return isPathWithin(realRoot, realResolved, options) ? resolved : null
}

/**
 * Resolve one or more path sequences into an absolute path underneath
 * or at the given root path.
 *
 * The path segments are expected to be relative paths although
 * providing an absolute path is also supported. In the case of an
 * absolute path segment this method will essentially only verify
 * that the absolute path is equal to or deeper in the directory
 * tree than the root path.
 *
 * If the fully resolved path does not reside underneath the root path
 * this method will return null.
 *
 * This method will resolve paths using the current platform path
 * structure.
 *
 * @param rootPath     The path to the root path. The resolved path
 *                     is guaranteed to reside at, or underneath this
 *                     path.
 * @param pathSegments One or more paths to join with the root path
 */
export function resolveWithin(
  rootPath: string,
  ...pathSegments: string[]
): Promise<string | null> {
  return _resolveWithin(rootPath, pathSegments)
}
