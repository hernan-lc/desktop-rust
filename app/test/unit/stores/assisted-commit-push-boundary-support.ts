/* eslint-disable no-sync */
import { beforeAll as before, type TestContext } from 'vitest'
import { vi } from 'vitest'
import {
  AssistedCommitPathLayoutError,
  backend,
  overrideBackendForTests,
} from '../../../src/backend/client'
import * as Dugite from '../../helpers/host-git-exec'
import * as FileSystem from 'fs/promises'
import * as FileSystemSync from 'fs'
import type { PathLike } from 'fs'
import { basename } from 'path'
import { getNodeHostBridgeLstatHook } from '../../helpers/node-host-bridge'
export { backend }
import { createBoundaryBackendBasicMethods } from './assisted-commit-push-boundary-node-basic'
import { createBoundaryBackendCommitDiffMethods } from './assisted-commit-push-boundary-node-commit-diff'
import { createBoundaryBackendCommitConfigMethods } from './assisted-commit-push-boundary-node-commit-config'
import { createBoundaryBackendPushConfigMethods } from './assisted-commit-push-boundary-node-push-config'
import { createBoundaryBackendFilesFencesMethods } from './assisted-commit-push-boundary-node-files-fences'
import { createBoundaryBackendPrivateIndexMethods } from './assisted-commit-push-boundary-node-private-index'
import { createBoundaryBackendRendererRefsMethods } from './assisted-commit-push-boundary-node-renderer-refs'

let harness: typeof import('../../helpers/assisted-commit-run')
let fixtures: typeof import('../../helpers/assisted-commit')
let remotes: typeof import('../../helpers/assisted-commit-push')
let errors: typeof import('../../../src/lib/assisted-commit-run')
let repositories: typeof import('../../../src/models/repository')
let temporary: typeof import('../../helpers/temp')
let diffs: typeof import('../../../src/models/diff')
let selectionStates: typeof import('../../../src/lib/app-state')
let operations: typeof import('../../../src/lib/git/repository-operation')
let actualExec: typeof Dugite.exec
let capturePushes = false
const pushArguments: Array<ReadonlyArray<string>> = []
const allArguments: Array<ReadonlyArray<string>> = []
const allExecutions: Array<{
  readonly path: string
  readonly args: ReadonlyArray<string>
}> = []
let reportPushFailure: Error | undefined
let beforePush: ((path: string) => Promise<void>) | undefined
let afterPush: ((path: string) => Promise<void>) | undefined
let afterFollowUpFetch: (() => Promise<void>) | undefined
let afterHistoryRead: (() => Promise<void>) | undefined
let beforeImageRead: (() => Promise<void>) | undefined
let beforeAliasFenceCapture: (() => Promise<void>) | undefined

/** Harness hooks run inside lease continuations, where production semantics
 * reject their unscoped operations busy. That rejection is a harness artifact
 * — the hook is test apparatus, not production code — so busy admissions are
 * tolerated here while every other failure propagates. Where a hook models
 * foreign interference through Git operations, probe-mode runs may exercise
 * reduced certification; full certification still runs in the normal realm.
 */
export const fireHarnessHook = async <A extends ReadonlyArray<unknown>>(
  hook: ((...args: A) => Promise<void>) | undefined,
  ...args: A
): Promise<void> => {
  if (hook === undefined) {
    return
  }
  try {
    await hook(...args)
  } catch (error) {
    const busy =
      error instanceof Error &&
      'code' in error &&
      (error as { code?: string }).code === 'busy'
    if (!busy) {
      throw error
    }
  }
}
let aliasResolutionPath: string | undefined
let beforePublicationConfig: ((path: string) => Promise<void>) | undefined
let afterConfigurationRead: ((path: string) => Promise<void>) | undefined
let afterPinnedLookup: ((path: string) => Promise<void>) | undefined
let denySyncStat: ((path: PathLike) => boolean) | undefined
let syncFailure: Error | undefined
let statusFailure: Error | undefined
let historyFailure: Error | undefined
let configurationReadFailure:
  | { readonly path: string; readonly error: Error }
  | undefined
let directoryStatFailure: Error | undefined
let retainDirectoryStatFailure = false
let failedDirectory: string | undefined
let markerOpenFailure: Error | undefined
let stagingDirectoryCreations = 0
let afterStagingDirectoryCreation: ((path: string) => Promise<void>) | undefined
let afterMarkerUnlink: ((path: string) => Promise<void>) | undefined
let afterPublicationLockClose: ((path: string) => Promise<void>) | undefined
let afterModeStat: ((path: PathLike) => Promise<void>) | undefined
let afterFinalPublicationLockStat: ((path: string) => void) | undefined
let verifiedReadDescriptorHook:
  | ((path: string) => void | Promise<void>)
  | undefined
const publicationLockVerifiedReads: string[] = []
let afterPublicationTrackingProbe: ((path: string) => Promise<void>) | undefined
let afterAlternateRoutingRead: ((path: string) => Promise<void>) | undefined
let denyUnlink: ((path: PathLike) => Promise<boolean>) | undefined
let denyRemove: ((path: PathLike) => Promise<boolean>) | undefined
let denyConfigKey: string | undefined
let duringConfigWrite:
  | ((args: ReadonlyArray<string>, path: string) => Promise<void>)
  | undefined

type InterceptedGitExec = (
  args: string[],
  path: string,
  options?: Dugite.IGitExecutionOptions
) => Promise<unknown>

/** The `fs/promises` module as registered by `vi.doMock` (fault hooks live there). */
export const hostPromises = () => import('fs/promises')

export const hostCode = (error: unknown) =>
  (error as NodeJS.ErrnoException | undefined)?.code

const unsafeRead = () =>
  new AssistedCommitPathLayoutError('Verified read target changed or is unsafe')

/** Node port of the host `assisted_commit_verified_read` operation. */
export const hostVerifiedRead = async (path: string, maxBytes: number) => {
  const fs = await hostPromises()
  const missing = { physical: null, bytes: null }
  // Plain lstat first so fs-mock hooks observe the read target; ENOENT falls
  // through to the stat-based missing-parent walk below.
  try {
    await fs.lstat(path)
  } catch (error) {
    if (hostCode(error) === 'ENOTDIR' || hostCode(error) === 'ELOOP') {
      throw unsafeRead()
    }
    if (hostCode(error) !== 'ENOENT') {
      throw error
    }
  }
  let meta: Awaited<ReturnType<typeof fs.stat>>
  try {
    meta = await fs.stat(path)
  } catch (error) {
    if (hostCode(error) !== 'ENOENT') {
      if (hostCode(error) === 'ENOTDIR' || hostCode(error) === 'ELOOP') {
        throw unsafeRead()
      }
      throw error
    }
    let parent = path.slice(0, path.lastIndexOf('/'))
    for (;;) {
      if (parent === '' || parent === path) {
        return missing
      }
      try {
        const ancestor = await fs.stat(parent)
        if (ancestor.isDirectory()) {
          return missing
        }
        throw unsafeRead()
      } catch (ancestorError) {
        if (
          hostCode(ancestorError) === 'ENOTDIR' ||
          hostCode(ancestorError) === 'ELOOP'
        ) {
          throw unsafeRead()
        }
        if (hostCode(ancestorError) !== 'ENOENT') {
          throw ancestorError
        }
        const next = parent.slice(0, parent.lastIndexOf('/'))
        if (next === parent) {
          return missing
        }
        parent = next
      }
    }
  }
  if (!meta.isFile()) {
    throw unsafeRead()
  }
  let handle: Awaited<ReturnType<typeof fs.open>>
  try {
    handle = await fs.open(path, 'r')
  } catch (error) {
    if (hostCode(error) === 'ENOENT') {
      return missing
    }
    if (hostCode(error) === 'ENOTDIR' || hostCode(error) === 'ELOOP') {
      throw unsafeRead()
    }
    throw error
  }
  try {
    const held = await handle.stat()
    if (!held.isFile() || held.size > maxBytes) {
      throw unsafeRead()
    }
    if (typeof path === 'string' && basename(path) === 'config.lock') {
      publicationLockVerifiedReads.push(path)
    }
    await verifiedReadDescriptorHook?.(path)
    let physical: string
    try {
      physical = await fs.realpath(path)
    } catch (error) {
      if (
        hostCode(error) === 'ENOENT' ||
        hostCode(error) === 'ENOTDIR' ||
        hostCode(error) === 'ELOOP'
      ) {
        throw unsafeRead()
      }
      throw error
    }
    const buffer = Buffer.alloc(held.size)
    await handle.read(buffer, 0, held.size, 0)
    const current = await fs.lstat(physical)
    if (
      !current.isFile() ||
      current.dev !== held.dev ||
      current.ino !== held.ino
    ) {
      throw unsafeRead()
    }
    return { physical, bytes: buffer }
  } finally {
    await handle.close()
  }
}

// --- Assisted-commit owned file locks (port of owned_lock.rs) ---

type OwnedLock = {
  readonly path: string
  readonly dev: number
  readonly ino: number
  handle: Awaited<ReturnType<typeof import('fs/promises').open>> | null
  consumed: boolean
}

export const assistedCommitLocks = new Map<number, OwnedLock>()
let nextLockId = 1

export function allocateLockId(): number {
  return nextLockId++
}

export const lockEntry = (lockId: number): OwnedLock => {
  const entry = assistedCommitLocks.get(lockId)
  if (entry === undefined) {
    throw new Error(`EBADF: unknown lock id ${lockId}`)
  }
  return entry
}

export const lockStatIdentity = async (path: string) => {
  const fs = await hostPromises()
  try {
    // Plain lstat keeps fs-mock hooks (e.g. configurationReadFailure) live.
    await fs.lstat(path)
  } catch (error) {
    if (hostCode(error) !== 'ENOENT') {
      throw error
    }
    return null
  }
  const meta = await fs.lstat(path, { bigint: true })
  return {
    dev: Number(meta.dev),
    ino: Number(meta.ino),
    isFile: meta.isFile() && !meta.isSymbolicLink(),
  }
}

/** Apply command-boundary faults to whichever host-backed Git executor is active. */
export const interceptingGitExec = (
  execute: InterceptedGitExec
): InterceptedGitExec => {
  return async (args, path, options) => {
    if (
      historyFailure !== undefined &&
      pushArguments.length > 0 &&
      args.includes('log')
    ) {
      const failure = historyFailure
      historyFailure = undefined
      throw failure
    }
    if (
      statusFailure !== undefined &&
      pushArguments.length > 0 &&
      args.includes('status')
    ) {
      const failure = statusFailure
      statusFailure = undefined
      historyFailure = undefined
      throw failure
    }
    if (
      beforePublicationConfig !== undefined &&
      pushArguments.length > 0 &&
      args[0] === 'rev-parse' &&
      args.includes('--git-path') &&
      args.at(-1) === 'config'
    ) {
      await beforePublicationConfig(path)
    }
    if (
      duringConfigWrite !== undefined &&
      args[0] === 'config' &&
      (args.includes('--file') || args.includes('--local')) &&
      args.includes('--') &&
      (args.length > args.indexOf('--') + 2 ||
        (args.includes('--get-all') &&
          args[args.indexOf('--file') + 1] === '-'))
    ) {
      await duringConfigWrite(args, path)
    }
    if (capturePushes) {
      allArguments.push([...args])
      allExecutions.push({ path, args: [...args] })
    }
    if (
      denyConfigKey !== undefined &&
      args[0] === 'config' &&
      args.includes('--file') &&
      args[args.indexOf('--') + 1] === denyConfigKey
    ) {
      throw new Error('Synthetic publication metadata write failure')
    }
    if (capturePushes && args[0] === 'push') {
      pushArguments.push([...args])
      await beforePush?.(path)
      const result = await execute(args, path, options)
      await fireHarnessHook(afterPush, path)
      if (reportPushFailure !== undefined) {
        const failure = reportPushFailure
        reportPushFailure = undefined
        throw failure
      }
      return result
    }
    const result = await execute(args, path, options)
    if (
      afterPublicationTrackingProbe !== undefined &&
      pushArguments.length > 0 &&
      args[0] === 'config' &&
      args.includes('--get-all') &&
      args.at(-1)?.endsWith('.merge')
    ) {
      const mutate = afterPublicationTrackingProbe
      afterPublicationTrackingProbe = undefined
      await mutate(path)
    }
    if (
      afterHistoryRead !== undefined &&
      pushArguments.length > 0 &&
      args.includes('log') &&
      args.includes('--numstat')
    ) {
      await fireHarnessHook(afterHistoryRead)
    }
    if (
      afterFollowUpFetch !== undefined &&
      pushArguments.length > 0 &&
      args[0] === 'fetch' &&
      args.includes('--') &&
      args.at(-1) === 'origin'
    ) {
      await fireHarnessHook(afterFollowUpFetch)
    }
    if (
      afterConfigurationRead !== undefined &&
      args[0] === 'config' &&
      args.includes('--list') &&
      args.includes('--show-origin')
    ) {
      await fireHarnessHook(afterConfigurationRead, path)
    }
    if (
      afterPinnedLookup !== undefined &&
      args[0] === 'remote' &&
      args[1] === 'get-url' &&
      args.includes('--push') &&
      args.includes('--all') &&
      options?.env?.GIT_CONFIG_PARAMETERS?.includes('remote.origin.url=')
    ) {
      await fireHarnessHook(afterPinnedLookup, path)
    }
    return result
  }
}

before(async () => {
  rustClient = backend()
  actualExec = Dugite.exec
  const unlink = FileSystem.unlink
  const remove = FileSystem.rm
  const stat = FileSystem.lstat
  const open = FileSystem.open
  const mkdtemp = FileSystem.mkdtemp
  const resolvePath = FileSystem.realpath
  const readFile = FileSystem.readFile
  const lstatSync = FileSystemSync.lstatSync
  const syncExports = {
    ...Object.fromEntries(
      Object.entries(FileSystemSync).filter(([name]) => name !== 'default')
    ),
    lstatSync: (...args: Parameters<typeof FileSystemSync.lstatSync>) => {
      if (denySyncStat?.(args[0])) {
        denySyncStat = undefined
        throw syncFailure ?? new Error('Synthetic metadata read failure')
      }
      const result = lstatSync(...args)
      if (
        typeof args[0] === 'string' &&
        basename(args[0]) === 'config.lock' &&
        afterFinalPublicationLockStat !== undefined
      ) {
        const mutate = afterFinalPublicationLockStat
        afterFinalPublicationLockStat = undefined
        mutate(args[0])
      }
      return result
    },
  }
  vi.doMock('fs', async () => ({
    default: syncExports,
    ...syncExports,
  }))
  vi.doMock('../../helpers/host-git-exec.ts', async () => {
    const actual = await vi.importActual<
      typeof import('../../helpers/host-git-exec')
    >('../../helpers/host-git-exec.ts')
    return {
      ...actual,
      exec: interceptingGitExec(actual.exec as InterceptedGitExec),
    }
  })
  vi.doMock('fs/promises', async () => ({
    ...FileSystem,
    stat: async (...args: Parameters<typeof FileSystem.stat>) => {
      if (denySyncStat?.(args[0])) {
        denySyncStat = undefined
        throw syncFailure ?? new Error('Synthetic metadata read failure')
      }
      return FileSystem.stat(...args)
    },
    realpath: async (...args: Parameters<typeof FileSystem.realpath>) => {
      if (denySyncStat?.(args[0])) {
        denySyncStat = undefined
        throw syncFailure ?? new Error('Synthetic metadata read failure')
      }
      const result = await resolvePath(...args)
      if (args[0] === aliasResolutionPath) {
        await beforeAliasFenceCapture?.()
      }
      return result
    },
    readFile: async (...args: Parameters<typeof FileSystem.readFile>) => {
      if (typeof args[0] === 'string' && basename(args[0]) === 'image.png') {
        await beforeImageRead?.()
      }
      return readFile(...args)
    },
    open: async (...args: Parameters<typeof FileSystem.open>) => {
      if (
        markerOpenFailure !== undefined &&
        typeof args[0] === 'string' &&
        basename(args[0]) === '.desktop-publication-owner'
      ) {
        const error = markerOpenFailure
        markerOpenFailure = undefined
        throw error
      }
      const handle = await open(...args)
      if (
        afterAlternateRoutingRead !== undefined &&
        typeof args[0] === 'string' &&
        basename(args[0]) === 'alternates'
      ) {
        const path = args[0]
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await close()
          await fireHarnessHook(afterAlternateRoutingRead, path)
        }
      }
      if (
        afterPublicationLockClose !== undefined &&
        typeof args[0] === 'string' &&
        basename(args[0]) === 'config.lock' &&
        pushArguments.length > 0
      ) {
        const path = args[0]
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await close()
          await fireHarnessHook(afterPublicationLockClose, path)
        }
      }
      return handle
    },
    mkdtemp: async (...args: Parameters<typeof FileSystem.mkdtemp>) => {
      const directory = await mkdtemp(...args)
      if (
        typeof directory === 'string' &&
        basename(directory).startsWith('desktop-publication-')
      ) {
        stagingDirectoryCreations++
        await fireHarnessHook(afterStagingDirectoryCreation, directory)
      }
      return directory
    },
    unlink: async (path: PathLike) => {
      if (await denyUnlink?.(path)) {
        throw Object.assign(
          new Error('Synthetic owned HEAD lock unlink failure'),
          {
            code: 'EACCES',
            errno: -13,
            syscall: 'unlink',
          }
        )
      }
      await unlink(path)
      if (
        typeof path === 'string' &&
        basename(path) === '.desktop-publication-owner'
      ) {
        await fireHarnessHook(afterMarkerUnlink, path)
      }
    },
    rm: async (...args: Parameters<typeof FileSystem.rm>) => {
      if (await denyRemove?.(args[0])) {
        throw Object.assign(
          new Error('Synthetic publication directory cleanup EIO'),
          { code: 'EIO' }
        )
      }
      return remove(...args)
    },
    lstat: async (...args: Parameters<typeof FileSystem.lstat>) => {
      if (denySyncStat?.(args[0])) {
        denySyncStat = undefined
        throw syncFailure ?? new Error('Synthetic metadata read failure')
      }
      if (args[0] === configurationReadFailure?.path) {
        throw configurationReadFailure.error
      }
      if (
        directoryStatFailure !== undefined &&
        typeof args[0] === 'string' &&
        basename(args[0]).startsWith('desktop-publication-')
      ) {
        failedDirectory = args[0]
        const failure = directoryStatFailure
        if (!retainDirectoryStatFailure) {
          directoryStatFailure = undefined
        }
        throw failure
      }
      const result = await stat(...args)
      if (afterModeStat !== undefined && args[1] === undefined) {
        await fireHarnessHook(afterModeStat, args[0])
      }
      if (typeof args[0] === 'string') {
        await getNodeHostBridgeLstatHook()?.(args[0])
      }
      return result
    },
  }))
  ;[
    harness,
    fixtures,
    remotes,
    errors,
    repositories,
    temporary,
    diffs,
    selectionStates,
    operations,
  ] = await Promise.all([
    import('../../helpers/assisted-commit-run'),
    import('../../helpers/assisted-commit'),
    import('../../helpers/assisted-commit-push'),
    import('../../../src/lib/assisted-commit-run'),
    import('../../../src/models/repository'),
    import('../../helpers/temp'),
    import('../../../src/models/diff'),
    import('../../../src/lib/app-state'),
    import('../../../src/lib/git/repository-operation'),
  ])
})

export function reset() {
  capturePushes = false
  pushArguments.length = 0
  allArguments.length = 0
  allExecutions.length = 0
  reportPushFailure = undefined
  beforePush = undefined
  afterPush = undefined
  afterFollowUpFetch = undefined
  afterHistoryRead = undefined
  beforeImageRead = undefined
  beforeAliasFenceCapture = undefined
  aliasResolutionPath = undefined
  beforePublicationConfig = undefined
  afterConfigurationRead = undefined
  afterPinnedLookup = undefined
  denySyncStat = undefined
  syncFailure = undefined
  statusFailure = undefined
  configurationReadFailure = undefined
  directoryStatFailure = undefined
  retainDirectoryStatFailure = false
  failedDirectory = undefined
  markerOpenFailure = undefined
  stagingDirectoryCreations = 0
  afterStagingDirectoryCreation = undefined
  afterMarkerUnlink = undefined
  afterPublicationLockClose = undefined
  afterModeStat = undefined
  afterFinalPublicationLockStat = undefined
  verifiedReadDescriptorHook = undefined
  publicationLockVerifiedReads.length = 0
  afterPublicationTrackingProbe = undefined
  afterAlternateRoutingRead = undefined
  denyUnlink = undefined
  denyRemove = undefined
  denyConfigKey = undefined
  duringConfigWrite = undefined
}

let rustClient: ReturnType<typeof backend>

export function throwPendingHistoryFailure() {
  if (historyFailure !== undefined && pushArguments.length > 0) {
    const failure = historyFailure
    statusFailure = undefined
    historyFailure = undefined
    throw failure
  }
}

export function parseDetailedStatusOutput(output: string) {
  const records = output.split('\0')
  const result: unknown[] = []
  const raw = (value: string) => ({ bytes: [...Buffer.from(value)] })
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (record.length === 0) continue
    if (record.startsWith('# ')) {
      result.push({ kind: 'header', value: raw(record.slice(2)) })
      continue
    }
    if (record.startsWith('? ')) {
      result.push({
        kind: 'entry',
        entry_kind: '?',
        status_code: '??',
        submodule_status_code: '????',
        path: raw(record.slice(2)),
        old_path: null,
        rename_or_copy_score: null,
      })
      continue
    }
    if (record.startsWith('! ')) continue
    const kind = record[0]
    const fields = kind === '1' ? 9 : kind === '2' ? 10 : 11
    const split = record.split(' ')
    const parts = [
      ...split.slice(0, fields - 1),
      split.slice(fields - 1).join(' '),
    ]
    const score = kind === '2' ? Number(parts[8].slice(1)) : null
    result.push({
      kind: 'entry',
      entry_kind: kind,
      status_code: parts[1],
      submodule_status_code: parts[2],
      path: raw(parts[fields - 1]),
      old_path: kind === '2' ? raw(records[++index]) : null,
      rename_or_copy_score: score,
    })
  }
  return result
}

/**
 * These cases inject filesystem, command-boundary, module-object, or Git env
 * faults that the separate Rust process cannot observe. Run only them through the renderer Node
 * path; the rest of the suite exercises the real Rust backend.
 */
export function nodeBackend(t: TestContext) {
  const deps = {
    boundaryState,
    boundaryModules,
    backend,
    assistedCommitLocks,
    allocateLockId,
    fireHarnessHook,
    hostPromises,
    hostCode,
    hostVerifiedRead,
    lockEntry,
    lockStatIdentity,
    interceptingGitExec,
    throwPendingHistoryFailure,
    parseDetailedStatusOutput,
  }
  overrideBackendForTests(
    new Proxy(
      {
        ...createBoundaryBackendBasicMethods(deps),
        ...createBoundaryBackendCommitDiffMethods(deps),
        ...createBoundaryBackendCommitConfigMethods(deps),
        ...createBoundaryBackendPushConfigMethods(deps),
        ...createBoundaryBackendFilesFencesMethods(deps),
        ...createBoundaryBackendPrivateIndexMethods(deps),
        ...createBoundaryBackendRendererRefsMethods(deps),
      },
      {
        get(target, prop) {
          if (prop in target) return (target as any)[prop]
          const fallback = (rustClient as any)[prop]
          if (typeof fallback === 'function') {
            return fallback.bind(rustClient)
          }
          return (...args: unknown[]) => {
            console.error(
              'MISSING BACKEND METHOD',
              String(prop),
              JSON.stringify(args).slice(0, 200)
            )
            throw new Error(`missing backend method ${String(prop)}`)
          }
        },
      }
    ) as unknown as ReturnType<typeof backend>
  )
  t.onTestFinished(() => overrideBackendForTests(rustClient))
}

/** Live harness state shared by the split boundary suites. */
export const boundaryState = {
  pushArguments,
  allArguments,
  allExecutions,
  publicationLockVerifiedReads,
  get capturePushes() {
    return capturePushes
  },
  set capturePushes(value: typeof capturePushes) {
    capturePushes = value
  },
  get reportPushFailure() {
    return reportPushFailure
  },
  set reportPushFailure(value: typeof reportPushFailure) {
    reportPushFailure = value
  },
  get beforePush() {
    return beforePush
  },
  set beforePush(value: typeof beforePush) {
    beforePush = value
  },
  get afterPush() {
    return afterPush
  },
  set afterPush(value: typeof afterPush) {
    afterPush = value
  },
  get afterFollowUpFetch() {
    return afterFollowUpFetch
  },
  set afterFollowUpFetch(value: typeof afterFollowUpFetch) {
    afterFollowUpFetch = value
  },
  get afterHistoryRead() {
    return afterHistoryRead
  },
  set afterHistoryRead(value: typeof afterHistoryRead) {
    afterHistoryRead = value
  },
  get beforeImageRead() {
    return beforeImageRead
  },
  set beforeImageRead(value: typeof beforeImageRead) {
    beforeImageRead = value
  },
  get beforeAliasFenceCapture() {
    return beforeAliasFenceCapture
  },
  set beforeAliasFenceCapture(value: typeof beforeAliasFenceCapture) {
    beforeAliasFenceCapture = value
  },
  get aliasResolutionPath() {
    return aliasResolutionPath
  },
  set aliasResolutionPath(value: typeof aliasResolutionPath) {
    aliasResolutionPath = value
  },
  get beforePublicationConfig() {
    return beforePublicationConfig
  },
  set beforePublicationConfig(value: typeof beforePublicationConfig) {
    beforePublicationConfig = value
  },
  get afterConfigurationRead() {
    return afterConfigurationRead
  },
  set afterConfigurationRead(value: typeof afterConfigurationRead) {
    afterConfigurationRead = value
  },
  get afterPinnedLookup() {
    return afterPinnedLookup
  },
  set afterPinnedLookup(value: typeof afterPinnedLookup) {
    afterPinnedLookup = value
  },
  get denySyncStat() {
    return denySyncStat
  },
  set denySyncStat(value: typeof denySyncStat) {
    denySyncStat = value
  },
  get syncFailure() {
    return syncFailure
  },
  set syncFailure(value: typeof syncFailure) {
    syncFailure = value
  },
  get statusFailure() {
    return statusFailure
  },
  set statusFailure(value: typeof statusFailure) {
    statusFailure = value
  },
  get historyFailure() {
    return historyFailure
  },
  set historyFailure(value: typeof historyFailure) {
    historyFailure = value
  },
  get configurationReadFailure() {
    return configurationReadFailure
  },
  set configurationReadFailure(value: typeof configurationReadFailure) {
    configurationReadFailure = value
  },
  get directoryStatFailure() {
    return directoryStatFailure
  },
  set directoryStatFailure(value: typeof directoryStatFailure) {
    directoryStatFailure = value
  },
  get retainDirectoryStatFailure() {
    return retainDirectoryStatFailure
  },
  set retainDirectoryStatFailure(value: typeof retainDirectoryStatFailure) {
    retainDirectoryStatFailure = value
  },
  get failedDirectory() {
    return failedDirectory
  },
  set failedDirectory(value: typeof failedDirectory) {
    failedDirectory = value
  },
  get markerOpenFailure() {
    return markerOpenFailure
  },
  set markerOpenFailure(value: typeof markerOpenFailure) {
    markerOpenFailure = value
  },
  get stagingDirectoryCreations() {
    return stagingDirectoryCreations
  },
  set stagingDirectoryCreations(value: typeof stagingDirectoryCreations) {
    stagingDirectoryCreations = value
  },
  get afterStagingDirectoryCreation() {
    return afterStagingDirectoryCreation
  },
  set afterStagingDirectoryCreation(value: typeof afterStagingDirectoryCreation) {
    afterStagingDirectoryCreation = value
  },
  get afterMarkerUnlink() {
    return afterMarkerUnlink
  },
  set afterMarkerUnlink(value: typeof afterMarkerUnlink) {
    afterMarkerUnlink = value
  },
  get afterPublicationLockClose() {
    return afterPublicationLockClose
  },
  set afterPublicationLockClose(value: typeof afterPublicationLockClose) {
    afterPublicationLockClose = value
  },
  get afterModeStat() {
    return afterModeStat
  },
  set afterModeStat(value: typeof afterModeStat) {
    afterModeStat = value
  },
  get afterFinalPublicationLockStat() {
    return afterFinalPublicationLockStat
  },
  set afterFinalPublicationLockStat(value: typeof afterFinalPublicationLockStat) {
    afterFinalPublicationLockStat = value
  },
  get verifiedReadDescriptorHook() {
    return verifiedReadDescriptorHook
  },
  set verifiedReadDescriptorHook(value: typeof verifiedReadDescriptorHook) {
    verifiedReadDescriptorHook = value
  },
  get afterPublicationTrackingProbe() {
    return afterPublicationTrackingProbe
  },
  set afterPublicationTrackingProbe(value: typeof afterPublicationTrackingProbe) {
    afterPublicationTrackingProbe = value
  },
  get afterAlternateRoutingRead() {
    return afterAlternateRoutingRead
  },
  set afterAlternateRoutingRead(value: typeof afterAlternateRoutingRead) {
    afterAlternateRoutingRead = value
  },
  get denyUnlink() {
    return denyUnlink
  },
  set denyUnlink(value: typeof denyUnlink) {
    denyUnlink = value
  },
  get denyRemove() {
    return denyRemove
  },
  set denyRemove(value: typeof denyRemove) {
    denyRemove = value
  },
  get denyConfigKey() {
    return denyConfigKey
  },
  set denyConfigKey(value: typeof denyConfigKey) {
    denyConfigKey = value
  },
  get duringConfigWrite() {
    return duringConfigWrite
  },
  set duringConfigWrite(value: typeof duringConfigWrite) {
    duringConfigWrite = value
  },
}

/** Lazily initialized modules shared by the split boundary suites. */
export const boundaryModules = {
  get harness() {
    return harness
  },
  get fixtures() {
    return fixtures
  },
  get remotes() {
    return remotes
  },
  get errors() {
    return errors
  },
  get repositories() {
    return repositories
  },
  get temporary() {
    return temporary
  },
  get diffs() {
    return diffs
  },
  get selectionStates() {
    return selectionStates
  },
  get operations() {
    return operations
  },
  get actualExec() {
    return actualExec
  },
  get rustClient() {
    return rustClient
  },
}
