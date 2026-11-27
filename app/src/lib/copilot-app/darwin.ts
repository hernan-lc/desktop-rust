import { backend } from '../../backend/client'
import { hostHomeDirectory } from '../host-environment'
import {
  isHostPathAbsolute,
  joinPosixPath,
  normalizePosixPath,
} from '../path-basename'

const bundleIdentifier = 'com.github.githubapp'
const appName = 'GitHub Copilot.app'

/** Resolve a configured app bundle to its GitHub CLI executable. */
export function getCopilotAppExecutable(path: string): string | null {
  if (!isHostPathAbsolute(path, 'posix') || path.includes('\0')) {
    return null
  }

  const normalized = normalizePosixPath(path)
  if (normalized.endsWith('.app')) {
    return joinPosixPath(normalized, 'Contents', 'MacOS', 'github')
  }

  return normalized.endsWith('.app/Contents/MacOS/github') ? normalized : null
}

/** Return macOS installation candidates from discovered and standard paths. */
export function getCopilotAppCandidates(
  found: string | null,
  homeDirectory: string
): ReadonlyArray<string> {
  return [
    ...(found === null ? [] : [found]),
    joinPosixPath('/Applications', appName),
    joinPosixPath(homeDirectory, 'Applications', appName),
  ]
}

/** Return known macOS installation candidates for GitHub Copilot. */
export async function findCopilotAppCandidates(): Promise<
  ReadonlyArray<string>
> {
  const found = await backend()
    .resolveMacOSAppPath(bundleIdentifier)
    .catch(error => {
      log.debug('Could not locate GitHub Copilot using Launch Services', error)
      return null
    })

  return getCopilotAppCandidates(found, hostHomeDirectory())
}
