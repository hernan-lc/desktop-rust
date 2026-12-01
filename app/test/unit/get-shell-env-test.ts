import { afterEach, beforeAll, beforeEach, describe, it } from 'vitest'
import assert from 'node:assert'
import { getShellEnv } from '../helpers/legacy-hooks/get-shell-env'
import { SupportedHooksEnvShell } from '../../src/lib/hooks/config'
import { buildPrintenvz, getPrintenvzPath } from '../../../script/printenvz'
import {
  installNodeHostBridge,
  uninstallNodeHostBridge,
} from '../helpers/node-host-bridge'

describe.skipIf(!__WIN32__)('getShellEnv', () => {
  beforeAll(() => buildPrintenvz(), 120_000)
  beforeEach(() => installNodeHostBridge())
  afterEach(() => uninstallNodeHostBridge())

  const shellKinds: readonly SupportedHooksEnvShell[] = [
    'git-bash',
    'pwsh',
    'powershell',
    'cmd',
  ]

  for (const shellKind of shellKinds) {
    it(`returns an env containing PATH (${shellKind})`, async () => {
      const result = await getShellEnv(undefined, shellKind, getPrintenvzPath())

      assert.equal(result.kind, 'success')

      if (result.kind !== 'success') {
        return
      }

      const pathKey = Object.keys(result.env).find(
        k => k.toLowerCase() === 'path'
      )

      assert.notEqual(
        pathKey,
        undefined,
        `Expected env to contain a PATH key but got keys: ${Object.keys(
          result.env
        ).join(', ')}`
      )
    })
  }
})
