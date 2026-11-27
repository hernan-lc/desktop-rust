import * as Darwin from './darwin'
import * as Win32 from './win32'
import * as Linux from './linux'
import { ShellError } from './error'
import {
  parseCustomIntegrationArgumentsForRuntime,
  type ICustomIntegration,
} from '../custom-integration'
import { backend } from '../../backend/client'

export type Shell = Darwin.Shell | Win32.Shell | Linux.Shell

export type FoundShell<T extends Shell> = {
  readonly shell: T
  readonly path: string
  readonly extraArgs?: ReadonlyArray<string>
} & (T extends Darwin.Shell
  ? {
      readonly bundleID: string
    }
  : {})

type AnyFoundShell = FoundShell<Shell>

/** The default shell. */
export const Default = (() => {
  if (__DARWIN__) {
    return Darwin.Default
  } else if (__WIN32__) {
    return Win32.Default
  } else {
    return Linux.Default
  }
})()

let shellCache: ReadonlyArray<AnyFoundShell> | null = null

/** Parse the label into the specified shell type. */
export function parse(label: string): Shell {
  if (__DARWIN__) {
    return Darwin.parse(label)
  } else if (__WIN32__) {
    return Win32.parse(label)
  } else if (__LINUX__) {
    return Linux.parse(label)
  }

  throw new Error(
    `Platform not currently supported for resolving shells: ${process.platform}`
  )
}

/** Get the shells available for the user. */
export async function getAvailableShells(): Promise<
  ReadonlyArray<AnyFoundShell>
> {
  if (__LINUX__) {
    const terminals = await backend().availableRustTerminals()
    return terminals.flatMap(terminal => {
      const shell = Object.values(Linux.Shell).find(
        value => value === terminal.name
      )
      return shell === undefined ? [] : [{ shell, path: terminal.path }]
    })
  }
  if (shellCache) {
    return shellCache
  }

  if (__DARWIN__) {
    const terminals = await backend().availableRustTerminals()
    shellCache = terminals.flatMap(terminal => {
      const shell = Object.values(Darwin.Shell).find(
        value => value === terminal.name
      )
      return shell === undefined || terminal.bundleID === undefined
        ? []
        : [
            {
              shell,
              path: terminal.path,
              bundleID: terminal.bundleID,
            },
          ]
    })
    return shellCache
  } else if (__WIN32__) {
    const terminals = await backend().availableRustTerminals()
    shellCache = terminals.flatMap(terminal => {
      const shell = Object.values(Win32.Shell).find(
        value => value === terminal.name
      )
      return shell === undefined ? [] : [{ shell, path: terminal.path }]
    })
    return shellCache
  }

  return Promise.reject(
    `Platform not currently supported for resolving shells: ${process.platform}`
  )
}

/** Find the given shell or the default if the given shell can't be found. */
export async function findShellOrDefault(shell: Shell): Promise<AnyFoundShell> {
  const available = await getAvailableShells()
  const found = available.find(s => s.shell === shell)
  if (found) {
    return found
  } else {
    const fallback = available.find(s => s.shell === Default) ?? available[0]
    if (fallback === undefined) {
      throw new ShellError(
        'No supported terminal is available. Install a terminal and try again.'
      )
    }
    return fallback
  }
}

/** Launch a custom shell at a directory confined to its repository. */
export async function launchCustomShell(
  customShell: ICustomIntegration,
  repositoryPath: string,
  path: string
): Promise<void> {
  const args = await parseCustomIntegrationArgumentsForRuntime(
    customShell.arguments
  )
  await backend().openCustomRepositoryTerminal(repositoryPath, path, {
    program: customShell.path,
    args,
    bundleID: customShell.bundleID,
  })
}
