import { join } from 'path'
import {
  assistedCommitFences,
  fenceCapture,
  fenceVerify,
} from './assisted-commit-push-boundary-fences'
import type { BoundaryNodeBackendDependencies } from './assisted-commit-push-boundary-node-deps'

export function createBoundaryBackendPrivateIndexMethods(
  deps: BoundaryNodeBackendDependencies
) {
  return {
    repositoryAssistedCommitFenceCapture: async (
      repo: string,
      paths: ReadonlyArray<string>,
      mode: 'versions' | 'mutable_file' | 'mutable_tree' | 'object_tree',
      budget = 4096
    ) => fenceCapture(repo, paths, mode, budget),
    repositoryAssistedCommitFenceVerify: async (
      repo: string,
      fenceId: string
    ) => {
      const fence = assistedCommitFences.get(fenceId)
      if (fence === undefined || fence.repository !== repo) {
        throw new Error('Unknown or released fence')
      }
      try {
        await fenceVerify(fence)
        return null
      } catch (error) {
        if (
          (error as { fenceMismatchPath?: string }).fenceMismatchPath !==
          undefined
        ) {
          return (error as { fenceMismatchPath: string }).fenceMismatchPath
        }
        throw error
      }
    },
    repositoryAssistedCommitFenceVerifyMany: async (
      repo: string,
      fenceIds: ReadonlyArray<string>
    ) => {
      if (fenceIds.length > 65536) {
        throw new Error('Too many fence preconditions')
      }
      const fences = fenceIds.map(id => {
        const fence = assistedCommitFences.get(id)
        if (fence === undefined || fence.repository !== repo) {
          throw new Error('Unknown or released fence')
        }
        return fence
      })
      for (const fence of fences) {
        try {
          await fenceVerify(fence)
        } catch (error) {
          const mismatch = (error as { fenceMismatchPath?: string })
            .fenceMismatchPath
          if (mismatch !== undefined) {
            return mismatch
          }
          throw error
        }
      }
      return null
    },
    repositoryAssistedCommitFenceRelease: async (
      repo: string,
      fenceId: string
    ) => {
      const fence = assistedCommitFences.get(fenceId)
      if (fence !== undefined) {
        if (fence.repository !== repo) {
          throw new Error('Fence belongs to another repository')
        }
        assistedCommitFences.delete(fenceId)
      }
    },
    repositoryAssistedCommitLockAcquire: async (
      _repo: string,
      path: string,
      mode?: number,
      createParent = false
    ) => {
      const fs = await deps.hostPromises()
      if (createParent) {
        const parent = path.slice(0, path.lastIndexOf('/'))
        if (parent !== '') {
          await fs.mkdir(parent, { recursive: true })
        }
      }
      const handle = await fs.open(path, 'wx', mode ?? 0o666)
      try {
        const meta = await handle.stat()
        const dev = meta.dev
        const ino = meta.ino
        const lockId = deps.allocateLockId()
        deps.assistedCommitLocks.set(lockId, {
          path,
          dev,
          ino,
          handle,
          consumed: false,
        })
        return { lockId, dev, ino, mode: meta.mode & 0o777 }
      } catch (error) {
        await handle.close()
        await fs.unlink(path).catch(() => {})
        throw error
      }
    },
    repositoryAssistedCommitLockRelease: async (
      _repo: string,
      lockId: number,
      closeOnly = false
    ) => {
      const entry = deps.lockEntry(lockId)
      const handle = entry.handle
      entry.handle = null
      await handle?.close()
      if (closeOnly) {
        return
      }
      if (entry.consumed) {
        deps.assistedCommitLocks.delete(lockId)
        return
      }
      const identity = await deps.lockStatIdentity(entry.path)
      if (identity === null) {
        entry.consumed = true
        deps.assistedCommitLocks.delete(lockId)
        throw new Error(
          `ENOENT: no such file or directory, lstat '${entry.path}'`
        )
      }
      if (identity.dev !== entry.dev || identity.ino !== entry.ino) {
        entry.consumed = true
        deps.assistedCommitLocks.delete(lockId)
        throw new Error(`Owned file lock was replaced: ${entry.path}`)
      }
      const fs = await deps.hostPromises()
      // A failed unlink retains the registry entry so a later retry can
      // finish the release, matching the pre-host lock behavior.
      await fs.unlink(entry.path)
      entry.consumed = true
      deps.assistedCommitLocks.delete(lockId)
    },
    repositoryAssistedCommitLockConsume: async (
      _repo: string,
      lockId: number
    ) => {
      const entry = deps.lockEntry(lockId)
      entry.consumed = true
      if (entry.handle === null) {
        deps.assistedCommitLocks.delete(lockId)
      }
    },
    repositoryAssistedCommitLockWrite: async (
      _repo: string,
      lockId: number,
      write: {
        readonly data?: Uint8Array
        readonly chmod?: number
        readonly atimeMs?: number
        readonly mtimeMs?: number
        readonly sync?: boolean
      }
    ) => {
      const entry = deps.lockEntry(lockId)
      const handle = entry.handle
      if (handle === null || handle === undefined) {
        throw new Error('EBADF: lock descriptor is closed')
      }
      if (write.data !== undefined) {
        await handle.write(write.data)
      }
      if (write.chmod !== undefined) {
        await handle.chmod(write.chmod)
      }
      if (write.atimeMs !== undefined || write.mtimeMs !== undefined) {
        if (
          write.atimeMs === undefined ||
          write.mtimeMs === undefined ||
          !Number.isFinite(write.atimeMs) ||
          !Number.isFinite(write.mtimeMs)
        ) {
          throw new Error('lock timestamps require both atime_ms and mtime_ms')
        }
        await handle.utimes(write.atimeMs / 1000, write.mtimeMs / 1000)
      }
      if (write.sync === true) {
        await handle.sync()
      }
    },
    repositoryAssistedCommitInstallFile: async (
      _repo: string,
      lockId: number,
      targetPath: string,
      expectedPreState: 'unchanged' | 'may_exist' | 'missing'
    ) => {
      const entry = deps.lockEntry(lockId)
      const fs = await deps.hostPromises()
      const identity = await deps.lockStatIdentity(entry.path)
      if (identity === null) {
        entry.consumed = true
        throw new Error(
          `ENOENT: no such file or directory, lstat '${entry.path}'`
        )
      }
      if (identity.dev !== entry.dev || identity.ino !== entry.ino) {
        entry.consumed = true
        throw new Error(`Owned file lock was replaced: ${entry.path}`)
      }
      if (expectedPreState === 'unchanged') {
        await fs.lstat(targetPath)
      } else if (expectedPreState === 'missing') {
        let exists = true
        try {
          await fs.lstat(targetPath)
        } catch (error) {
          if (deps.hostCode(error) === 'ENOENT') {
            exists = false
          } else {
            throw error
          }
        }
        if (exists) {
          throw new Error(
            `EEXIST: install target already exists: ${targetPath}`
          )
        }
      }
      const handle = entry.handle
      entry.handle = null
      await handle?.close()
      await fs.rename(entry.path, targetPath)
      entry.consumed = true
      deps.assistedCommitLocks.delete(lockId)
    },
    repositoryAssistedCommitInitializePrivate: async (
      repo: string,
      input: {
        readonly directory: string
        readonly workTree: string
        readonly headBase64: string
        readonly indexPath: string
        readonly passthrough?: Record<string, string | undefined>
        readonly externalAttributesBase64?: string
      }
    ) => {
      // Without renderer-resolved attribute bytes the host resolves them
      // through `git var`; keep that path on the real backend.
      if (input.externalAttributesBase64 === undefined) {
        return deps.boundaryModules.rustClient.repositoryAssistedCommitInitializePrivate(
          repo,
          input
        )
      }
      const fs = await deps.hostPromises()
      const pathMod = await import('path')
      const invalid = (message: string) => ({
        kind: 'invalid' as const,
        message,
      })
      const directory = input.directory
      if (
        directory.length === 0 ||
        directory.length > 65536 ||
        directory.includes('\0') ||
        !pathMod.isAbsolute(directory)
      ) {
        return invalid('invalid private directory')
      }
      let dirStat
      try {
        dirStat = await fs.stat(directory)
      } catch {
        return invalid('private directory must exist')
      }
      if (!dirStat.isDirectory()) {
        return invalid('private directory must exist')
      }
      if ((await fs.readdir(directory)).length !== 0) {
        return invalid('private directory must be empty')
      }
      const workTree = input.workTree
      if (
        workTree.length === 0 ||
        workTree.length > 65536 ||
        workTree.includes('\0') ||
        !pathMod.isAbsolute(workTree)
      ) {
        return invalid('invalid work tree')
      }
      const [canonicalWorkTree, canonicalRepo] = await Promise.all([
        fs.realpath(workTree),
        fs.realpath(repo),
      ])
      if (canonicalWorkTree !== canonicalRepo) {
        return invalid('work tree does not match the repository')
      }
      const indexPath = input.indexPath
      if (
        indexPath.length === 0 ||
        indexPath.length > 65536 ||
        indexPath.includes('\0') ||
        !pathMod.isAbsolute(indexPath) ||
        pathMod.dirname(indexPath) !== directory
      ) {
        return invalid(
          'private index path must live inside the private directory'
        )
      }
      const head = Buffer.from(input.headBase64, 'base64')
      if (head.length > 1024 * 1024) {
        return invalid('private HEAD exceeds the size limit')
      }
      const PASSTHROUGH_KEYS = new Set([
        'GIT_AUTHOR_NAME',
        'GIT_AUTHOR_EMAIL',
        'GIT_AUTHOR_DATE',
        'GIT_COMMITTER_NAME',
        'GIT_COMMITTER_EMAIL',
        'GIT_COMMITTER_DATE',
        'GIT_SHALLOW_FILE',
      ])
      const passthrough = input.passthrough ?? {}
      for (const [key, value] of Object.entries(passthrough)) {
        if (!PASSTHROUGH_KEYS.has(key)) {
          return invalid('unsupported private environment key')
        }
        if (
          value !== undefined &&
          (value.length > 65536 || value.includes('\0'))
        ) {
          return invalid('invalid private environment value')
        }
      }
      const quoteConfig = (value: string) =>
        value
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\n/g, '\\n')
          .replace(/\t/g, '\\t')
      const entryText = (
        entries: ReadonlyArray<{
          section: string
          subsection: string | null
          name: string
          value: string | null
        }>
      ) => {
        let text = ''
        for (const entry of entries) {
          text += `[${entry.section}`
          if (entry.subsection !== null) {
            text += ` "${quoteConfig(entry.subsection)}"`
          }
          text += `]\n\t${entry.name}`
          if (entry.value !== null) {
            text += ` = "${quoteConfig(entry.value)}"`
          }
          text += '\n'
        }
        return text
      }
      const writePrivateFile = async (path: string, bytes: Buffer | string) => {
        const handle = await fs.open(path, 'w', 0o600)
        try {
          await handle.write(
            Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
          )
        } finally {
          await handle.close()
        }
      }
      const readOptionalFile = async (path: string) => {
        let meta
        try {
          meta = await fs.stat(path)
        } catch (error) {
          if (deps.hostCode(error) === 'ENOENT') {
            return null
          }
          throw error
        }
        if (!meta.isFile() || meta.size > 16 * 1024 * 1024) {
          return null
        }
        return fs.readFile(path)
      }
      const active = deps.backend()
      const [
        entries,
        refEntries,
        objects,
        attributesPath,
        hooksPath,
        defaultShallow,
      ] = await Promise.all([
        active.repositoryAssistedCommitConfig(repo),
        active.repositoryAssistedCommitRefs(repo),
        active.repositoryAssistedCommitGitPath(repo, 'objects'),
        active.repositoryAssistedCommitGitPath(repo, 'info/attributes'),
        active.repositoryAssistedCommitGitPath(repo, 'hooks'),
        active.repositoryAssistedCommitGitPath(repo, 'shallow'),
      ])
      const shallowSourceValue = passthrough['GIT_SHALLOW_FILE']
      const shallowSource =
        shallowSourceValue !== undefined && shallowSourceValue !== ''
          ? pathMod.isAbsolute(shallowSourceValue)
            ? shallowSourceValue
            : join(repo, shallowSourceValue)
          : defaultShallow
      const [attributes, shallow] = await Promise.all([
        readOptionalFile(attributesPath),
        readOptionalFile(shallowSource),
      ])
      let text =
        entryText(entries) +
        '[core]\n\tbare = false\n\tsplitIndex = false\n\tfsmonitor = false\n\tuntrackedCache = false\n' +
        '[extensions]\n\tworktreeConfig = false\n' +
        '[gc]\n\tauto = 0\n\tautoDetach = false\n[maintenance]\n\tauto = false\n' +
        `[core]\n\thooksPath = "${quoteConfig(hooksPath)}"\n`
      await fs.mkdir(join(directory, 'refs'), { recursive: true })
      await fs.mkdir(join(directory, 'info'), { recursive: true })
      await writePrivateFile(join(directory, 'config'), text)
      await writePrivateFile(join(directory, 'HEAD'), head)
      let packedRefs = ''
      for (const entry of refEntries) {
        const sha = entry.objectId
        const name = entry.name
        const target = entry.target
        const perWorktree = [
          'refs/bisect/',
          'refs/worktree/',
          'refs/rewritten/',
        ].some(prefix => name.startsWith(prefix))
        if (target === null && !perWorktree) {
          packedRefs += `${sha} ${name}\n`
        } else {
          const refPath = name
            .split('/')
            .reduce((p, part) => join(p, part), directory)
          await fs.mkdir(pathMod.dirname(refPath), { recursive: true })
          await writePrivateFile(
            refPath,
            target === null ? `${sha}\n` : `ref: ${target}\n`
          )
        }
      }
      await writePrivateFile(join(directory, 'packed-refs'), packedRefs)
      await writePrivateFile(join(directory, 'empty-config'), '')
      if (attributes !== null) {
        await writePrivateFile(
          join(directory, 'info', 'attributes'),
          attributes
        )
      }
      if (shallow !== null) {
        await writePrivateFile(join(directory, 'shallow'), shallow)
      }
      const emptyConfig = join(directory, 'empty-config')
      const environment: Record<string, string | undefined> = {
        GIT_DIR: directory,
        GIT_COMMON_DIR: directory,
        GIT_WORK_TREE: workTree,
        GIT_INDEX_FILE: indexPath,
        GIT_OBJECT_DIRECTORY: objects,
        GIT_CONFIG_GLOBAL: emptyConfig,
        GIT_CONFIG_SYSTEM: emptyConfig,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG: undefined,
        GIT_CONFIG_COUNT: '0',
        GIT_CONFIG_PARAMETERS: '',
        GIT_AUTHOR_NAME: passthrough['GIT_AUTHOR_NAME'],
        GIT_AUTHOR_EMAIL: passthrough['GIT_AUTHOR_EMAIL'],
        GIT_AUTHOR_DATE: passthrough['GIT_AUTHOR_DATE'],
        GIT_COMMITTER_NAME: passthrough['GIT_COMMITTER_NAME'],
        GIT_COMMITTER_EMAIL: passthrough['GIT_COMMITTER_EMAIL'],
        GIT_COMMITTER_DATE: passthrough['GIT_COMMITTER_DATE'],
        GIT_LITERAL_PATHSPECS: '1',
        GIT_SHALLOW_FILE: join(directory, 'shallow'),
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_GRAFT_FILE: join(directory, 'info', 'grafts'),
      }
      const externalAttributes = Buffer.from(
        input.externalAttributesBase64,
        'base64'
      )
      if (externalAttributes.length > 64 * 1024 * 1024) {
        return invalid('external attributes exceed the size limit')
      }
      const externalAttributesPath = join(directory, 'external-attributes')
      await writePrivateFile(externalAttributesPath, externalAttributes)
      text += `[core]\n\tattributesFile = "${quoteConfig(externalAttributesPath)}"\n`
      await writePrivateFile(join(directory, 'config'), text)
      environment['GIT_ATTR_NOSYSTEM'] = '1'
      return { kind: 'ok' as const, environment }
    },
  }
}
