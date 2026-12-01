import { cp, mkdtemp, rm } from '../../web/fs-promises'
import { hostTemporaryDirectory } from '../host-environment'
import { joinUserHostPath } from '../path-basename'
import { createProxyProcessServer, getProxyCommandPath } from 'process-proxy'
import type { IGitExecutionOptions } from '../git/core'
import { discoverRepoHooks } from './get-repo-hooks'
import { createHooksProxy } from './hooks-proxy'
import { getShellEnv } from './get-shell-env'
import { quoteGitConfigParameter } from './git-config-parameters'
import { memoizeOne } from '../memoize-one'
import {
  getCacheHooksEnv,
  getGitHookEnvShell,
  getHooksEnvEnabled,
  type SupportedHooksEnvShell,
} from './config'

const memoizedGetShellEnv = memoizeOne(
  async (shellKind: SupportedHooksEnvShell, cwd: string, cacheKey: string) => {
    const shellEnvStartTime = Date.now()
    const shellEnv = await getShellEnv(cwd, shellKind)
    log.debug(
      `hooks: loaded shell environment in ${Date.now() - shellEnvStartTime}ms`
    )
    return shellEnv
  }
)

export type RendererHookEnvironment = {
  readonly config_parameters: string
  readonly process_proxy_port: number
  readonly process_proxy_token: string
}

/** Convert the ephemeral process-proxy environment into the typed host contract. */
export function rendererHookEnvironment(
  environment: Record<string, string | undefined> | undefined
): RendererHookEnvironment | undefined {
  const token = environment?.PROCESS_PROXY_TOKEN
  const rawPort = environment?.PROCESS_PROXY_PORT
  if (token === undefined && rawPort === undefined) {
    return undefined
  }
  const port = Number(rawPort)
  if (
    token === undefined ||
    token.length === 0 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new TypeError('Invalid hook interception environment')
  }
  return {
    config_parameters: environment?.GIT_CONFIG_PARAMETERS ?? '',
    process_proxy_port: port,
    process_proxy_token: token,
  }
}

export async function withHooksEnv<T>(
  fn: (env: Record<string, string | undefined> | undefined) => Promise<T>,
  path: string,
  opts: IGitExecutionOptions | undefined
): Promise<T> {
  if (!opts?.interceptHooks || !getHooksEnvEnabled()) {
    return fn(opts?.env)
  }

  const { hooks, path: originalHooksPath } = await discoverRepoHooks(
    path,
    opts.interceptHooks,
    opts.env
  )

  if (hooks.length === 0) {
    return fn(opts?.env)
  }

  const token = crypto.randomUUID()
  let tmpHooksDir: string | undefined
  let hooksProxy: ReturnType<typeof createHooksProxy> | undefined
  const server = createProxyProcessServer(
    conn => {
      if (hooksProxy === undefined) {
        conn.exit(1).catch(() => {})
        return
      }
      hooksProxy(conn).catch(err => {
        log.error(`hooks proxy failed:`, err)
        conn.exit(1).catch(() => {})
      })
    },
    { validateConnection: async receivedToken => receivedToken === token }
  )
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (typeof address !== 'object' || address === null || address.port === 0) {
      // Wry cannot host a TCP listener in the renderer. Leave Git's hooks in place.
      return await fn(opts.env)
    }
    const ext = __WIN32__ ? '.exe' : ''
    const processProxyPath = getProxyCommandPath()
    tmpHooksDir = await mkdtemp(
      joinUserHostPath(hostTemporaryDirectory(), 'desktop-git-hooks-')
    )
    hooksProxy = createHooksProxy(
      cwd =>
        memoizedGetShellEnv(
          getGitHookEnvShell(),
          cwd,
          // We always cache environment per token (i.e. per operation, e.g commit, apply, etc)
          // but we can optionally cache it over multiple operations in the same repository if the user
          // has enabled that setting.
          getCacheHooksEnv() ? 'global' : token
        ),
      tmpHooksDir,
      opts.onHookProgress,
      opts.onHookFailure,
      opts.env?.GIT_CONFIG_PARAMETERS,
      originalHooksPath
    )
    const { port } = address
    for (const hook of hooks) {
      await cp(processProxyPath, joinUserHostPath(tmpHooksDir, `${hook}${ext}`))
    }

    const existingGitEnvConfig =
      opts?.env?.['GIT_CONFIG_PARAMETERS'] ??
      process.env['GIT_CONFIG_PARAMETERS'] ??
      ''

    const gitEnvConfigPrefix =
      existingGitEnvConfig.length > 0 ? `${existingGitEnvConfig} ` : ''

    return await fn({
      GIT_CONFIG_PARAMETERS: `${gitEnvConfigPrefix}${quoteGitConfigParameter(`core.hooksPath=${tmpHooksDir}`)}`,
      PROCESS_PROXY_PORT: `${port}`,
      PROCESS_PROXY_TOKEN: token,
    })
  } finally {
    server.close()
    if (tmpHooksDir !== undefined) {
      // Clean up the temporary directory
      await rm(tmpHooksDir, { recursive: true, force: true }).catch(() => {
        // Ignore errors
      })
    }
  }
}
