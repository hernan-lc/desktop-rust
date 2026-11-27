import { parseEnumValue } from '../enum'
import type { IChildProcess } from '../process/child-process'
import {
  expandTargetPathArgument,
  type ICustomIntegration,
  parseCustomIntegrationArguments,
  spawnCustomIntegration,
} from '../custom-integration'

export enum Shell {
  Terminal = 'Terminal',
  Hyper = 'Hyper',
  iTerm2 = 'iTerm2',
  PowerShellCore = 'PowerShell Core',
  Kitty = 'Kitty',
  Alacritty = 'Alacritty',
  Tabby = 'Tabby',
  WezTerm = 'WezTerm',
  Warp = 'Warp',
  Ghostty = 'Ghostty',
}

export const Default = Shell.Terminal

export function parse(label: string): Shell {
  return parseEnumValue(Shell, label) ?? Default
}

export function launchCustomShell(
  customShell: ICustomIntegration,
  path: string
): IChildProcess {
  const argv = parseCustomIntegrationArguments(customShell.arguments)
  const args = expandTargetPathArgument(argv, path)

  return customShell.bundleID
    ? spawnCustomIntegration('open', ['-b', customShell.bundleID, ...args])
    : spawnCustomIntegration(customShell.path, args)
}
