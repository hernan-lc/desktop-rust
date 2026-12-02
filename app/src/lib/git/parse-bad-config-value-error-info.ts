/**
 * Extract the rejected value and config key from git's bad-config error.
 *
 * This is the renderer-local copy of dugite's
 * `parse-bad-config-value-error-info`: the pattern is the single
 * `GitError.BadConfigValue` entry from dugite's error table, frozen here so
 * production code no longer imports the package.
 */
const badConfigValueErrorPattern =
  /fatal: bad (?:numeric|boolean) config value '(.+)' for '(.+)'/

export function parseBadConfigValueErrorInfo(
  stderr: string
): { readonly key: string; readonly value: string } | null {
  const match = stderr.match(badConfigValueErrorPattern)
  if (match === null || !match[1] || !match[2]) {
    return null
  }
  return { key: match[2], value: match[1] }
}
