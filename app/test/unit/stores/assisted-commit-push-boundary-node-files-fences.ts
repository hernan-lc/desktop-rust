import { join } from 'path'
import type { BoundaryNodeBackendDependencies } from './assisted-commit-push-boundary-node-deps'

export function createBoundaryBackendFilesFencesMethods(
  deps: BoundaryNodeBackendDependencies
) {
  return {
    repositorySafeFetchRemotes: async (path: string) => {
      const result = await deps.boundaryModules.actualExec(
        ['remote', '-v'],
        path
      )
      if (result.exitCode !== 0) return null
      const remotes = new Map<string, string>()
      for (const line of result.stdout.split('\n')) {
        const match = /^([^\s]+)\s+([^\s]+) \(fetch\)$/.exec(line)
        if (match !== null) remotes.set(match[1], match[2])
      }
      return [...remotes].map(([name, url]) => ({ name, url }))
    },
    repositoryAssistedCommitRealpath: async (_repo: string, path: string) => {
      const fs = await deps.hostPromises()
      try {
        return await fs.realpath(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return null
        }
        throw error
      }
    },
    repositoryAssistedCommitStat: async (_repo: string, path: string) => {
      const fs = await deps.hostPromises()
      try {
        const meta = await fs.lstat(path, { bigint: true })
        return {
          dev: Number(meta.dev),
          ino: Number(meta.ino),
          mode: Number(meta.mode),
          size: Number(meta.size),
          nlink: Number(meta.nlink),
          mtimeMs: Number(meta.mtimeNs / 1_000_000n),
          ctimeMs: Number(meta.ctimeNs / 1_000_000n),
          isFile: meta.isFile(),
          isDirectory: meta.isDirectory(),
          isSymlink: meta.isSymbolicLink(),
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return null
        }
        throw error
      }
    },
    repositoryAssistedCommitReadFile: async (
      _repo: string,
      path: string,
      maxBytes: number
    ) => {
      const fs = await deps.hostPromises()
      let handle: Awaited<ReturnType<typeof fs.open>>
      try {
        handle = await fs.open(path, 'r')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return null
        }
        throw error
      }
      try {
        const meta = await handle.stat()
        if (!meta.isFile()) {
          throw new Error('not a regular file')
        }
        if (meta.size > maxBytes) {
          throw new Error('file exceeds read limit')
        }
        const buffer = Buffer.alloc(meta.size)
        await handle.read(buffer, 0, meta.size, 0)
        return buffer
      } finally {
        await handle.close()
      }
    },
    repositoryAssistedCommitReadLink: async (_repo: string, path: string) => {
      const fs = await deps.hostPromises()
      try {
        return Buffer.from(await fs.readlink(path), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return null
        }
        throw error
      }
    },
    repositoryAssistedCommitVerifiedRead: async (
      _repo: string,
      path: string,
      maxBytes: number
    ) => deps.hostVerifiedRead(path, maxBytes),
    repositoryAssistedCommitVerifiedReadMany: async (
      _repo: string,
      paths: ReadonlyArray<string>,
      maxBytes: number
    ) => {
      const results = []
      for (const path of paths) {
        results.push(await deps.hostVerifiedRead(path, maxBytes))
      }
      return results
    },
    repositoryAssistedCommitWorkspaceCreate: async () => {
      const fs = await deps.hostPromises()
      const os = await import('os')
      const pathMod = await import('path')
      const dir = await fs.mkdtemp(
        pathMod.join(os.tmpdir(), 'desktop-assisted-commit-')
      )
      const meta = await fs.lstat(dir, { bigint: true })
      return {
        path: dir,
        stat: {
          dev: Number(meta.dev),
          ino: Number(meta.ino),
          mode: Number(meta.mode),
          size: Number(meta.size),
          nlink: Number(meta.nlink),
          mtimeMs: Number(meta.mtimeNs / 1_000_000n),
          ctimeMs: Number(meta.ctimeNs / 1_000_000n),
          isFile: meta.isFile(),
          isDirectory: meta.isDirectory(),
          isSymlink: meta.isSymbolicLink(),
        },
      }
    },
    repositoryAssistedCommitWorkspaceRemove: async (
      _repo: string,
      path: string,
      dev: number,
      ino: number
    ) => {
      const fs = await deps.hostPromises()
      let meta
      try {
        meta = await fs.lstat(path, { bigint: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return
        }
        throw error
      }
      if (
        !meta.isDirectory() ||
        Number(meta.dev) !== dev ||
        Number(meta.ino) !== ino
      ) {
        throw new Error(
          'Private snapshot directory ownership cannot be verified'
        )
      }
      await fs.rm(path, { recursive: true, force: true })
    },
    repositoryAssistedCommitRename: async (
      _repo: string,
      from: string,
      to: string
    ) => {
      const fs = await deps.hostPromises()
      await fs.rename(from, to)
    },
    repositoryAssistedCommitUnlink: async (_repo: string, path: string) => {
      const fs = await deps.hostPromises()
      try {
        await fs.unlink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return
        }
        throw error
      }
    },
    repositoryAssistedCommitReadDir: async (_repo: string, path: string) => {
      const fs = await deps.hostPromises()
      try {
        const entries = await fs.readdir(path)
        return [...entries].sort()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return null
        }
        throw error
      }
    },
    repositoryAssistedCommitPushParentsVerify: async (
      _repo: string,
      paths: ReadonlyArray<string>
    ) => {
      const fs = await deps.hostPromises()
      for (const path of paths) {
        let meta
        try {
          meta = await fs.lstat(path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            continue
          }
          throw error
        }
        if (!meta.isDirectory() || meta.isSymbolicLink()) {
          return { kind: 'unsafe', path }
        }
      }
      return { kind: 'ok' }
    },
    repositoryAssistedCommitPushDirectoryScan: async (
      _repo: string,
      path: string
    ) => {
      const fs = await deps.hostPromises()
      const pending = [path]
      let inspected = 0
      while (pending.length > 0) {
        const current = pending.pop()!
        inspected += 1
        if (inspected > 100_000) {
          return { kind: 'mismatch', path: current }
        }
        let meta
        try {
          meta = await fs.lstat(current)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            continue
          }
          return { kind: 'mismatch', path: current }
        }
        if (!meta.isDirectory() || meta.isSymbolicLink()) {
          return { kind: 'mismatch', path: current }
        }
        let children
        try {
          children = await fs.readdir(current)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            continue
          }
          return { kind: 'mismatch', path: current }
        }
        for (const child of children) {
          inspected += 1
          if (inspected > 100_000) {
            return { kind: 'mismatch', path: current }
          }
          pending.push(join(current, child))
        }
      }
      return { kind: 'ok' }
    },
    repositoryAssistedCommitSelectedFileState: async (
      repo: string,
      path: string
    ) => {
      const fs = await deps.hostPromises()
      const relative = path
      const parts = relative.split('/')
      if (
        parts.length === 0 ||
        relative.startsWith('/') ||
        relative.includes('\0') ||
        parts.some(
          part =>
            part === '' ||
            part === '.' ||
            part === '..' ||
            part.toLowerCase() === '.git'
        )
      ) {
        return {
          kind: 'unsafe',
          message: 'Unsafe repository-relative selected path',
        }
      }
      let parent = repo
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part)
        let meta
        try {
          meta = await fs.lstat(parent)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { kind: 'missing' }
          }
          throw error
        }
        if (!meta.isDirectory() || meta.isSymbolicLink()) {
          return {
            kind: 'unsafe',
            message: 'Selected path has a non-directory or symlink ancestor',
          }
        }
      }
      const absolute = join(repo, relative)
      let before
      try {
        before = await fs.lstat(absolute, { bigint: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { kind: 'missing' }
        }
        throw error
      }
      const execMode = Number(before.mode & 0o111n)
      if (before.isDirectory()) {
        return { kind: 'directory', mode: execMode }
      }
      const isSymlink = before.isSymbolicLink()
      if (!before.isFile() && !isSymlink) {
        return {
          kind: 'unsafe',
          message: 'Selected path is not a regular file or symlink',
        }
      }
      let bytes: Buffer
      if (isSymlink) {
        bytes = Buffer.from(await fs.readlink(absolute), 'utf8')
      } else {
        try {
          bytes = await fs.readFile(absolute)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { kind: 'missing' }
          }
          throw error
        }
      }
      let after
      try {
        after = await fs.lstat(absolute, { bigint: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { kind: 'missing' }
        }
        throw error
      }
      const identitySame =
        after.dev === before.dev &&
        after.ino === before.ino &&
        after.mode === before.mode &&
        after.size === before.size &&
        after.mtimeNs === before.mtimeNs &&
        after.ctimeNs === before.ctimeNs
      if (!identitySame) {
        return {
          kind: 'changed',
          message: 'Selected file changed while being captured',
        }
      }
      return {
        kind: isSymlink ? 'symlink' : 'file',
        mode: execMode,
        bytesBase64: bytes.toString('base64'),
        dev: Number(before.dev),
        ino: Number(before.ino),
        mtimeMs: Number(before.mtimeNs / 1_000_000n),
        ctimeMs: Number(before.ctimeNs / 1_000_000n),
      }
    },
    repositoryAssistedCommitSelectedFilesVerify: async (
      repo: string,
      files: ReadonlyArray<{
        readonly path: string
        readonly expected: {
          readonly kind: string
          readonly mode: number
          readonly dev: number
          readonly ino: number
          readonly mtimeMs: number
          readonly ctimeMs: number
        }
      }>
    ) => {
      const fs = await deps.hostPromises()
      for (const file of files) {
        const relative = file.path
        const parts = relative.split('/')
        if (
          parts.length === 0 ||
          relative.startsWith('/') ||
          relative.includes('\0') ||
          parts.some(
            part =>
              part === '' ||
              part === '.' ||
              part === '..' ||
              part.toLowerCase() === '.git'
          )
        ) {
          return { kind: 'unsafe', path: relative }
        }
        const absolute = join(repo, relative)
        let current
        try {
          current = await fs.lstat(absolute, { bigint: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            if (file.expected.kind === 'missing') {
              continue
            }
            return { kind: 'mismatch', path: relative }
          }
          throw error
        }
        const execMode = Number(current.mode & 0o111n)
        const matches =
          file.expected.kind === 'missing'
            ? false
            : file.expected.kind === 'directory'
              ? current.isDirectory() &&
                !current.isSymbolicLink() &&
                execMode === file.expected.mode
              : file.expected.kind === 'file' ||
                  file.expected.kind === 'symlink'
                ? (file.expected.kind === 'symlink'
                    ? current.isSymbolicLink()
                    : current.isFile() && !current.isSymbolicLink()) &&
                  execMode === file.expected.mode &&
                  Number(current.dev) === file.expected.dev &&
                  Number(current.ino) === file.expected.ino &&
                  Number(current.mtimeNs / 1_000_000n) ===
                    file.expected.mtimeMs &&
                  Number(current.ctimeNs / 1_000_000n) === file.expected.ctimeMs
                : false
        if (!matches) {
          return { kind: 'mismatch', path: relative }
        }
      }
      return { kind: 'ok' }
    },
  }
}
