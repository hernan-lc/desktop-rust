import { spawn } from '../../web/child_process'
import { backend } from '../../backend/client'
import { assertNever } from '../fatal-error'
import { enableWSLDetection } from '../feature-flag'
import { findGitOnPath } from '../is-git-on-path'
import { parseEnumValue } from '../enum'
import { pathExists } from '../path-exists'
import { joinWindowsHostPath } from '../path-basename'
import type { FoundShell } from './shared'
import type { IChildProcess } from '../process/child-process'

type RegistryMetadata = {
  readonly powerShell: string | null
  readonly powerShellCore: string | null
  readonly hyperCommand: string | null
  readonly gitInstallPath: string | null
  readonly cygwinRootdir: string | null
  readonly cygwin32Rootdir: string | null
  readonly warpInstallationPath: string | null
  readonly warpKeyExists: boolean
  readonly alacrittyIcon: string | null
}

const spawnShell = (...args: Parameters<typeof spawn>) =>
  spawn(...args) as unknown as IChildProcess
export enum Shell {
  Cmd = 'Command Prompt',
  PowerShell = 'PowerShell',
  PowerShellCore = 'PowerShell Core',
  Hyper = 'Hyper',
  GitBash = 'Git Bash',
  Cygwin = 'Cygwin',
  WSL = 'WSL',
  WindowsTerminal = 'Windows Terminal',
  FluentTerminal = 'Fluent Terminal',
  Alacritty = 'Alacritty',
  Warp = 'Warp',
}

export const Default = Shell.Cmd

export function parse(label: string): Shell {
  return parseEnumValue(Shell, label) ?? Default
}

export async function getAvailableShells(): Promise<
  ReadonlyArray<FoundShell<Shell>>
> {
  const gitPath = await findGitOnPath()
  const registry = await backend().windowsShellRegistryMetadata()
  const rootDir = process.env.WINDIR || 'C:\\Windows'
  const dosKeyExePath = `"${rootDir}\\system32\\doskey.exe git=^"${gitPath}^" $*"`
  const shells: FoundShell<Shell>[] = [
    {
      shell: Shell.Cmd,
      path: process.env.comspec || 'C:\\Windows\\System32\\cmd.exe',
      extraArgs: gitPath ? ['/K', dosKeyExePath] : [],
    },
  ]

  const powerShellPath = await findPowerShell(registry)
  if (powerShellPath != null) {
    shells.push({
      shell: Shell.PowerShell,
      path: powerShellPath,
    })
  }

  const powerShellCorePath = await findPowerShellCore(registry)
  if (powerShellCorePath != null) {
    shells.push({
      shell: Shell.PowerShellCore,
      path: powerShellCorePath,
    })
  }

  const hyperPath = await findHyper(registry)
  if (hyperPath != null) {
    shells.push({
      shell: Shell.Hyper,
      path: hyperPath,
    })
  }

  const gitBashPath = await findGitBash(registry)
  if (gitBashPath != null) {
    shells.push({
      shell: Shell.GitBash,
      path: gitBashPath,
    })
  }

  const cygwinPath = await findCygwin(registry)
  if (cygwinPath != null) {
    shells.push({
      shell: Shell.Cygwin,
      path: cygwinPath,
    })
  }

  const warpPath = await findWarp(registry)
  if (warpPath != null) {
    shells.push({
      shell: Shell.Warp,
      path: warpPath,
    })
  }

  if (enableWSLDetection()) {
    const wslPath = await findWSL()
    if (wslPath != null) {
      shells.push({
        shell: Shell.WSL,
        path: wslPath,
      })
    }
  }

  const alacrittyPath = await findAlacritty(registry)
  if (alacrittyPath != null) {
    shells.push({
      shell: Shell.Alacritty,
      path: alacrittyPath,
    })
  }

  const windowsTerminal = await findWindowsTerminal()
  if (windowsTerminal != null) {
    shells.push({
      shell: Shell.WindowsTerminal,
      path: windowsTerminal,
    })
  }

  const fluentTerminal = await findFluentTerminal()
  if (fluentTerminal != null) {
    shells.push({
      shell: Shell.FluentTerminal,
      path: fluentTerminal,
    })
  }
  return shells
}

async function findPowerShell(
  registry: RegistryMetadata
): Promise<string | null> {
  if (registry.powerShell === null) {
    return null
  }

  // NOTE:
  // on Windows 7 these are both REG_SZ, which technically isn't supposed
  // to contain unexpanded references to environment variables. But given
  // it's also %SystemRoot% and we do the expanding here I think this is
  // a fine workaround to do to support the maximum number of setups.
  const path = registry.powerShell.replace(
    /^%SystemRoot%/i,
    process.env.SystemRoot || 'C:\\Windows'
  )

  if (await pathExists(path)) {
    return path
  }
  log.debug(`[PowerShell] registry entry found but does not exist at '${path}'`)
  return null
}

async function findPowerShellCore(
  registry: RegistryMetadata
): Promise<string | null> {
  if (registry.powerShellCore === null) {
    return null
  }

  const path = registry.powerShellCore
  if (await pathExists(path)) {
    return path
  }
  log.debug(
    `[PowerShellCore] registry entry found but does not exist at '${path}'`
  )
  return null
}

async function findHyper(registry: RegistryMetadata): Promise<string | null> {
  if (registry.hyperCommand === null) {
    return null
  }

  // Registry key is structured as "{installationPath}\app-x.x.x\Hyper.exe" "%V"
  const commandPieces = registry.hyperCommand.match(/(["'])(.*?)\1/)
  const localAppData = process.env.LocalAppData
  const path = commandPieces
    ? commandPieces[2]
    : localAppData != null
      ? localAppData.concat('\\hyper\\Hyper.exe')
      : null

  if (path == null) {
    log.debug(
      `[Hyper] LOCALAPPDATA environment variable is unset, aborting fallback behavior`
    )
  } else if (await pathExists(path)) {
    return path
  } else {
    log.debug(`[Hyper] registry entry found but does not exist at '${path}'`)
  }
  return null
}

export async function findGitBash(
  registry?: RegistryMetadata
): Promise<string | null> {
  const installPath =
    registry?.gitInstallPath ??
    (await backend().windowsShellRegistryMetadata()).gitInstallPath
  if (installPath === null) {
    return null
  }

  const path = joinWindowsHostPath(installPath, 'git-bash.exe')
  if (await pathExists(path)) {
    return path
  }
  log.debug(`[Git Bash] registry entry found but does not exist at '${path}'`)
  return null
}

async function findCygwin(registry: RegistryMetadata): Promise<string | null> {
  if (registry.cygwinRootdir !== null) {
    const path = joinWindowsHostPath(registry.cygwinRootdir, 'bin\\mintty.exe')
    if (await pathExists(path)) {
      return path
    }
    if (registry.cygwin32Rootdir !== null) {
      const path32 = joinWindowsHostPath(
        registry.cygwin32Rootdir,
        'bin\\mintty.exe'
      )
      if (await pathExists(path32)) {
        return path32
      }
    }
    log.debug(`[Cygwin] registry entry found but does not exist at '${path}'`)
  }
  return null
}

async function findOldWarp(warpKeyExists: boolean): Promise<string | null> {
  if (!warpKeyExists) {
    return null
  }

  const localAppData = process.env.LocalAppData
  const programFiles = process.env.ProgramFiles
  const programFilesx86 = process.env['ProgramFiles(x86)']

  // If all environment variables are unset, return null
  if (!localAppData && !programFiles && !programFilesx86) {
    return null
  }

  const warpPathLocalAppData = localAppData
    ? joinWindowsHostPath(localAppData, 'warp', 'Warp', 'warp.exe')
    : null
  const warpPathProgramFiles = programFiles
    ? joinWindowsHostPath(programFiles, 'Warp', 'warp.exe')
    : null
  const warpPathProgramFilesx86 = programFilesx86
    ? joinWindowsHostPath(programFilesx86, 'Warp', 'warp.exe')
    : null

  // If any of the paths exist, return it
  if (warpPathLocalAppData && (await pathExists(warpPathLocalAppData))) {
    return warpPathLocalAppData
  } else if (warpPathProgramFiles && (await pathExists(warpPathProgramFiles))) {
    return warpPathProgramFiles
  } else if (
    warpPathProgramFilesx86 &&
    (await pathExists(warpPathProgramFilesx86))
  ) {
    return warpPathProgramFilesx86
  } else {
    log.debug(`[Warp] no installation path found, aborting fallback behavior`)
  }

  return null
}

async function findWarp(registry: RegistryMetadata): Promise<string | null> {
  if (!registry.warpKeyExists) {
    return null
  }
  if (
    registry.warpInstallationPath !== null &&
    (await pathExists(registry.warpInstallationPath))
  ) {
    return registry.warpInstallationPath
  }
  return await findOldWarp(registry.warpKeyExists)
}

async function findWSL(): Promise<string | null> {
  const system32 = joinWindowsHostPath(
    process.env.SystemRoot || 'C:\\Windows',
    'System32'
  )
  const wslPath = joinWindowsHostPath(system32, 'wsl.exe')
  const wslConfigPath = joinWindowsHostPath(system32, 'wslconfig.exe')

  if (!(await pathExists(wslPath))) {
    log.debug(`[WSL] wsl.exe does not exist at '${wslPath}'`)
    return null
  }
  if (!(await pathExists(wslConfigPath))) {
    log.debug(
      `[WSL] found wsl.exe, but wslconfig.exe does not exist at '${wslConfigPath}'`
    )
    return null
  }
  const exitCode = new Promise<number>((resolve, reject) => {
    const wslDistros = spawn(wslConfigPath, ['/list'])
    wslDistros.on('error', reject)
    wslDistros.on('exit', resolve)
  })

  try {
    const result = await exitCode
    if (result !== 0) {
      log.debug(
        `[WSL] found wsl.exe and wslconfig.exe, but no distros are installed. Error Code: ${result}`
      )
      return null
    }
    return wslPath
  } catch (err) {
    log.error(`[WSL] unhandled error when invoking 'wsl /list'`, err)
  }
  return null
}

async function findAlacritty(
  registry: RegistryMetadata
): Promise<string | null> {
  if (registry.alacrittyIcon === null) {
    return null
  }

  const path = registry.alacrittyIcon
  if (await pathExists(path)) {
    return path
  }
  log.debug(`[Alacritty] registry entry found but does not exist at '${path}'`)
  return null
}

async function findWindowsTerminal(): Promise<string | null> {
  // Windows Terminal has a link at
  // C:\Users\<User>\AppData\Local\Microsoft\WindowsApps\wt.exe
  const localAppData = process.env.LocalAppData
  if (localAppData != null) {
    const windowsTerminalpath = joinWindowsHostPath(
      localAppData,
      '\\Microsoft\\WindowsApps\\wt.exe'
    )
    if (await pathExists(windowsTerminalpath)) {
      return windowsTerminalpath
    } else {
      log.debug(
        `[Windows Terminal] wt.exe doest not exist at '${windowsTerminalpath}'`
      )
    }
  }
  return null
}

async function findFluentTerminal(): Promise<string | null> {
  // Fluent Terminal has a link at
  // C:\Users\<User>\AppData\Local\Microsoft\WindowsApps\flute.exe
  const localAppData = process.env.LocalAppData
  if (localAppData != null) {
    const fluentTerminalpath = joinWindowsHostPath(
      localAppData,
      '\\Microsoft\\WindowsApps\\flute.exe'
    )
    if (await pathExists(fluentTerminalpath)) {
      return fluentTerminalpath
    } else {
      log.debug(
        `[Fluent Terminal] flute.exe doest not exist at '${fluentTerminalpath}'`
      )
    }
  }
  return null
}

export function launch(
  foundShell: FoundShell<Shell>,
  path: string
): IChildProcess {
  const shell = foundShell.shell

  switch (shell) {
    case Shell.PowerShell:
      return spawnShell('START', ['"PowerShell"', `"${foundShell.path}"`], {
        shell: true,
        cwd: path,
      })
    case Shell.PowerShellCore:
      return spawnShell(
        'START',
        [
          '"PowerShell Core"',
          `"${foundShell.path}"`,
          '-WorkingDirectory',
          `"${path}"`,
        ],
        {
          shell: true,
          cwd: path,
        }
      )
    case Shell.Hyper: {
      const hyperPath = `"${foundShell.path}"`
      log.info(`launching ${shell} at path: ${hyperPath}`)
      return spawnShell(hyperPath, [`"${path}"`], {
        shell: true,
        cwd: path,
      })
    }
    case Shell.Alacritty: {
      const alacrittyPath = `"${foundShell.path}"`
      log.info(`launching ${shell} at path: ${alacrittyPath}`)
      return spawnShell(alacrittyPath, [`--working-directory "${path}"`], {
        shell: true,
        cwd: path,
      })
    }
    case Shell.GitBash: {
      const gitBashPath = `"${foundShell.path}"`
      log.info(`launching ${shell} at path: ${gitBashPath}`)
      return spawnShell(gitBashPath, [`--cd="${path}"`], {
        shell: true,
        cwd: path,
      })
    }
    case Shell.Cygwin: {
      const cygwinPath = foundShell.path
      log.info(`launching ${shell} at path: ${cygwinPath}`)
      // Pass the path through the environment so shell metacharacters in
      // directory names remain literal instead of becoming part of the script.
      return spawnShell(
        cygwinPath,
        [
          '/bin/sh',
          '-lc',
          'cd -- "$(cygpath -- "$GITHUB_DESKTOP_CYGWIN_OPEN_PATH")" && exec bash',
        ],
        {
          cwd: path,
          env: { ...process.env, GITHUB_DESKTOP_CYGWIN_OPEN_PATH: path },
        }
      )
    }
    case Shell.Warp: {
      const warpPath = `"${foundShell.path}"`
      log.info(`launching ${shell} at path: ${warpPath}`)
      return spawnShell(warpPath, [`warp://action/new_tab?path="${path}"`], {
        shell: true,
        cwd: path,
      })
    }
    case Shell.WSL:
      return spawnShell('START', ['"WSL"', `"${foundShell.path}"`], {
        shell: true,
        cwd: path,
      })
    case Shell.Cmd:
      return spawnShell(
        'START',
        ['"Command Prompt"', `"${foundShell.path}"`, ...foundShell.extraArgs!],
        {
          shell: true,
          cwd: path,
        }
      )
    case Shell.WindowsTerminal: {
      const windowsTerminalPath = `"${foundShell.path}"`
      log.info(`launching ${shell} at path: ${windowsTerminalPath}`)
      return spawnShell(windowsTerminalPath, ['-d .'], {
        shell: true,
        cwd: path,
      })
    }
    case Shell.FluentTerminal: {
      const fluentTerminalPath = `"${foundShell.path}"`
      log.info(`launching ${shell} at path: ${fluentTerminalPath}`)
      return spawnShell(fluentTerminalPath, ['new'], { shell: true, cwd: path })
    }
    default:
      return assertNever(shell, `Unknown shell: ${shell}`)
  }
}
