import { afterEach, describe, expect, it, vi } from 'vitest'

const client = vi.hoisted(() => ({
  transportKind: 'wry',
  parseWindowsIntegrationArguments: vi.fn(),
  validateCustomIntegrationPath: vi.fn(),
  openCustomRepositoryTerminal: vi.fn(),
}))
vi.mock('../../src/backend/client', () => ({ backend: () => client }))

import { launchCustomShell } from '../../src/lib/shells/shared'
import {
  parseCustomIntegrationArgumentsForInput,
  parseCustomIntegrationArgumentsForRuntime,
  validateCustomIntegrationPath,
} from '../../src/lib/custom-integration'

describe('native custom integration settings', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('checks Windows input synchronously and parses it on the host before use', async () => {
    vi.stubGlobal('__WIN32__', true)
    client.parseWindowsIntegrationArguments.mockResolvedValueOnce([
      'a b',
      '%TARGET_PATH%',
    ])
    const raw = '"a b" %TARGET_PATH%'
    expect(parseCustomIntegrationArgumentsForInput(raw)).toEqual([raw])
    expect(client.parseWindowsIntegrationArguments).not.toHaveBeenCalled()
    expect(await parseCustomIntegrationArgumentsForRuntime(raw)).toEqual([
      'a b',
      '%TARGET_PATH%',
    ])
    expect(client.parseWindowsIntegrationArguments).toHaveBeenCalledWith(raw)
    expect(() =>
      parseCustomIntegrationArgumentsForInput('bad\0input')
    ).toThrow()
    expect(() =>
      parseCustomIntegrationArgumentsForInput('é'.repeat(32769))
    ).toThrow()
  })

  it('validates the selected executable on the host', async () => {
    client.validateCustomIntegrationPath.mockResolvedValueOnce({
      isValid: true,
      bundleID: 'test.bundle',
    })
    expect(await validateCustomIntegrationPath('/path/app')).toEqual({
      isValid: true,
      bundleID: 'test.bundle',
    })
    expect(client.validateCustomIntegrationPath).toHaveBeenCalledWith(
      '/path/app'
    )
  })

  it('passes parsed Windows custom shell arguments to the host before launch', async () => {
    vi.stubGlobal('__WIN32__', true)
    client.parseWindowsIntegrationArguments.mockResolvedValueOnce([
      '--open',
      '%TARGET_PATH%',
    ])

    await launchCustomShell(
      { path: 'C:\tools\shell.exe', arguments: '--open %TARGET_PATH%' },
      'C:\work\repo',
      'C:\work\repo\nested'
    )

    expect(client.parseWindowsIntegrationArguments).toHaveBeenCalledWith(
      '--open %TARGET_PATH%'
    )
    expect(client.openCustomRepositoryTerminal).toHaveBeenCalledWith(
      'C:\work\repo',
      'C:\work\repo\nested',
      {
        program: 'C:\tools\shell.exe',
        args: ['--open', '%TARGET_PATH%'],
        bundleID: undefined,
      }
    )
  })

  it('passes macOS bundle identifiers to the host terminal launcher', async () => {
    vi.stubGlobal('__WIN32__', false)
    await launchCustomShell(
      {
        path: '/Applications/Custom.app',
        arguments: '--open %TARGET_PATH%',
        bundleID: 'com.example.terminal',
      },
      '/work/repo',
      '/work/repo/nested'
    )

    expect(client.openCustomRepositoryTerminal).toHaveBeenCalledWith(
      '/work/repo',
      '/work/repo/nested',
      {
        program: '/Applications/Custom.app',
        args: ['--open', '%TARGET_PATH%'],
        bundleID: 'com.example.terminal',
      }
    )
  })
})
