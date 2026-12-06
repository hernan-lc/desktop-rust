import { join } from 'path'
import { BackendError } from '../../../src/backend/client'

/** The `fs/promises` module as registered by `vi.doMock` (fault hooks live there). */
const hostPromises = () => import('fs/promises')

const hostCode = (error: unknown) =>
  (error as NodeJS.ErrnoException | undefined)?.code

// --- Assisted-commit file-version fence registry (port of file_version_fence.rs) ---

type FenceStat = {
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: bigint
  readonly size: bigint
  readonly nlink: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymlink: boolean
}

const fenceStat = async (path: string): Promise<FenceStat | null> => {
  const fs = await hostPromises()
  // Plain lstat first so fs-mock hooks observe the stat; bigint lstat supplies
  // the nanosecond identity the Rust fence compares.
  try {
    await fs.lstat(path)
  } catch (error) {
    if (hostCode(error) === 'ENOENT') {
      return null
    }
    if (hostCode(error) === 'ENOTDIR' || hostCode(error) === 'ELOOP') {
      throw fenceTopologyMismatch(path, error)
    }
    throw error
  }
  try {
    const meta = await fs.lstat(path, { bigint: true })
    return {
      dev: meta.dev,
      ino: meta.ino,
      mode: meta.mode,
      size: meta.size,
      nlink: meta.nlink,
      mtimeNs: meta.mtimeNs,
      ctimeNs: meta.ctimeNs,
      isFile: meta.isFile(),
      isDirectory: meta.isDirectory(),
      isSymlink: meta.isSymbolicLink(),
    }
  } catch (error) {
    if (hostCode(error) === 'ENOENT') {
      return null
    }
    if (hostCode(error) === 'ENOTDIR' || hostCode(error) === 'ELOOP') {
      throw fenceTopologyMismatch(path, error)
    }
    throw error
  }
}

const fenceVersion = (meta: FenceStat) => ({
  dev: meta.dev,
  ino: meta.ino,
  mode: meta.mode,
  contents: meta.isDirectory
    ? null
    : ([meta.size, meta.mtimeNs, meta.ctimeNs] as const),
})

type FenceCertificate = {
  readonly version: ReturnType<typeof fenceVersion> | null
  readonly physical: string | null
  readonly target: ReturnType<typeof fenceVersion> | null
}

const fenceMismatch = (path: string) =>
  Object.assign(new Error(`ASSISTED_COMMIT_FENCE_MISMATCH: ${path}`), {
    fenceMismatchPath: path,
  })

// Topology failures keep their errno code for cause-chain assertions, but
// deliberately omit `syscall` so they are not mistaken for raw errno exceptions.
const fenceTopologyMismatch = (path: string, error: unknown) =>
  Object.assign(fenceMismatch(path), { code: hostCode(error) })

const fenceTopologyError = (error: unknown) =>
  hostCode(error) === 'ENOTDIR' || hostCode(error) === 'ELOOP'

const fenceCertificate = async (path: string): Promise<FenceCertificate> => {
  const meta = await fenceStat(path)
  if (meta === null) {
    return { version: null, physical: null, target: null }
  }
  const fs = await hostPromises()
  let physical: string
  try {
    physical = await fs.realpath(path)
  } catch (error) {
    if (hostCode(error) === 'ENOENT' || fenceTopologyError(error)) {
      throw fenceMismatch(path)
    }
    throw error
  }
  const targetMeta = await fenceStat(physical)
  return {
    version: fenceVersion(meta),
    physical,
    target: targetMeta === null ? null : fenceVersion(targetMeta),
  }
}

const fenceCertificatesEqual = (
  a: FenceCertificate,
  b: FenceCertificate
): boolean => {
  const versionEqual = (
    x: FenceCertificate['version'],
    y: FenceCertificate['version']
  ) =>
    x === null || y === null
      ? x === y
      : x.dev === y.dev &&
        x.ino === y.ino &&
        x.mode === y.mode &&
        (x.contents === null || y.contents === null
          ? x.contents === y.contents
          : x.contents[0] === y.contents[0] &&
            x.contents[1] === y.contents[1] &&
            x.contents[2] === y.contents[2])
  return (
    versionEqual(a.version, b.version) &&
    a.physical === b.physical &&
    versionEqual(a.target, b.target)
  )
}

type AssistedCommitFence = {
  readonly repository: string
  readonly paths: ReadonlyArray<string>
  readonly mode: string
  readonly budget: number
  readonly versions: ReadonlyArray<readonly [string, FenceCertificate]>
  readonly mutableFiles: ReadonlyArray<readonly [string, string]>
}

export const assistedCommitFences = new Map<string, AssistedCommitFence>()

export const fenceVerify = async (
  fence: AssistedCommitFence
): Promise<void> => {
  for (const [path, expected] of fence.versions) {
    const current = await fenceCertificate(path)
    if (!fenceCertificatesEqual(current, expected)) {
      throw fenceMismatch(path)
    }
  }
  const fs = await hostPromises()
  for (const [path, physical] of fence.mutableFiles) {
    const meta = await fenceStat(path)
    if (meta !== null) {
      if (
        !meta.isFile ||
        meta.isSymlink ||
        meta.nlink !== 1n ||
        (await fs.realpath(path)) !== physical
      ) {
        throw fenceMismatch(path)
      }
    }
  }
  if (fence.mode === 'mutable_tree' || fence.mode === 'object_tree') {
    const allowHardLinks = fence.mode === 'object_tree'
    const budget = allowHardLinks ? Math.min(fence.budget, 4096) : fence.budget
    const pending = [...fence.paths]
    let inspected = pending.length
    while (pending.length > 0) {
      const path = pending.pop()!
      if (inspected > budget) {
        throw fenceMismatch(path)
      }
      const meta = await fenceStat(path)
      if (meta === null) {
        continue
      }
      if (
        meta.isSymlink ||
        (!meta.isDirectory &&
          (!meta.isFile || (!allowHardLinks && meta.nlink !== 1n)))
      ) {
        throw fenceMismatch(path)
      }
      if (meta.isDirectory) {
        let children: string[]
        try {
          children = await fs.readdir(path)
        } catch (error) {
          if (hostCode(error) === 'ENOENT') {
            continue
          }
          if (fenceTopologyError(error)) {
            throw fenceMismatch(path)
          }
          throw error
        }
        for (const child of children) {
          inspected += 1
          if (inspected > budget) {
            throw fenceMismatch(path)
          }
          pending.push(join(path, child))
        }
      }
    }
  }
}

const fenceParent = (path: string) => {
  const index = path.lastIndexOf('/')
  return index <= 0 ? path : path.slice(0, index)
}

export const fenceCapture = async (
  repository: string,
  paths: ReadonlyArray<string>,
  mode: string,
  budget: number
): Promise<string> => {
  if (paths.length > 65536) {
    throw new Error('Too many fence paths')
  }
  if (budget <= 0 || budget > 1_000_000) {
    throw new Error('Invalid fence budget')
  }
  const seen = new Set<string>()
  const unique = paths.filter(path => {
    if (path.includes('\0') || path.length > 65536 || !path.startsWith('/')) {
      throw new Error('Invalid fence path')
    }
    if (seen.has(path)) {
      return false
    }
    seen.add(path)
    return true
  })
  const versionPaths =
    mode === 'versions' ? unique : unique.map(p => fenceParent(p))
  const versions: Array<readonly [string, FenceCertificate]> = []
  try {
    for (const path of versionPaths) {
      versions.push([path, await fenceCertificate(path)] as const)
    }
    const mutableFiles: Array<readonly [string, string]> = []
    if (mode === 'mutable_file') {
      const fs = await hostPromises()
      for (const path of unique) {
        const index = path.lastIndexOf('/')
        const name = index === -1 ? path : path.slice(index + 1)
        if (name === '') {
          throw new Error('Fence file has no name')
        }
        const parentPhysical = await fs.realpath(fenceParent(path))
        mutableFiles.push([path, join(parentPhysical, name)] as const)
      }
    }
    const fence: AssistedCommitFence = {
      repository,
      paths: unique,
      mode,
      budget,
      versions,
      mutableFiles,
    }
    await fenceVerify(fence)
    const id = crypto.randomUUID()
    assistedCommitFences.set(id, fence)
    return id
  } catch (error) {
    const mismatch = (error as { fenceMismatchPath?: string }).fenceMismatchPath
    if (mismatch !== undefined) {
      throw new BackendError({
        code: 'assisted_commit_file_version_mismatch',
        message: `Repository metadata changed before push entry: ${mismatch}`,
        retryable: false,
        details: { path: mismatch },
      })
    }
    throw error
  }
}
