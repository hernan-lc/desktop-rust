import { CommitIdentity } from '../../../models/commit-identity'
import {
  IAssistedCommitHead,
  IAssistedCommitSnapshot,
  IValidatedAssistedCommitPlan,
} from '../../../models/assisted-commit'
import { backend } from '../../../backend/client'
import { joinUserHostPath } from '../../path-basename'
import { formatCommitMessage } from '../../format-commit-message'
import { HookCallbackOptions, TerminalOutput } from '../core'
import { getAuthorIdentity, getCommitterIdentity } from '../var'
import { updateRefWithVerification, withRefLock } from '../update-ref'
import { IOwnedFileLease, releaseOwnedFileLock } from '../owned-file-lock'
import { AssistedCommitFileVersionMismatchError } from '../file-version-fence'
import {
  AssistedCommitError,
  checkAssistedCommitCancellation,
  IAssistedCommitRecovery,
  IAssistedCommitRecoveryToken,
} from './error'
import {
  assistedCommitGitRoutingEnvironment,
  ensureNoRepositoryOperation,
  gitPath,
  indexStatesEqual,
  installIndex,
  IOwnedIndexLock,
  lockIndex,
  objectReadEnvironment,
  readHead,
  readIndexState,
  releaseIndexLock,
  verifyHead,
  verifyIndex,
  verifySelectedFiles,
  verifySelectedFileVersions,
} from './git'
import { IAssistedCommitOperationOptions } from './progress'
import { disposeAssistedCommitSnapshot } from './snapshot'
import {
  disposedSnapshots,
  getSnapshotData,
  IAssistedCommitData,
  IIndexState,
  validatedPlans,
} from './state'

/** Hook interception and transaction controls, with no per-commit option overrides. */
export interface IAssistedCommitExecutionOptions
  extends IAssistedCommitOperationOptions,
    HookCallbackOptions {
  /** Check actual native commit messages/identities before publishing any created object. */
  readonly onVerifyCommit?: (
    commit: IAssistedCommitCreatedCommit
  ) => void | Promise<void>
}

/** Complete raw native message and identities, not display-truncated Commit fields. */
export interface IAssistedCommitCreatedCommit {
  readonly sha: string
  readonly message: string
  readonly author: CommitIdentity
  readonly committer: CommitIdentity
}

/** Frozen execution metadata, not live repository configuration or model authority. */
export interface IAssistedCommitExecutionMetadata {
  readonly author: CommitIdentity | null
  readonly committer: CommitIdentity | null
  readonly messages: ReadonlyArray<string>
}

/** Read exact snapshot-configured identities and messages for whole-plan rule validation. */
export async function getAssistedCommitExecutionMetadata(
  snapshot: IAssistedCommitSnapshot,
  validated: IValidatedAssistedCommitPlan,
  options: IAssistedCommitOperationOptions = {}
): Promise<IAssistedCommitExecutionMetadata> {
  const data = getSnapshotData(snapshot)
  if (validatedPlans.get(validated) !== data || data.phase !== 'captured') {
    throw new AssistedCommitError(
      'invalid-plan',
      'Execution metadata requires a captured snapshot and its checked plan'
    )
  }
  const configuration = { env: data.environment }
  data.phase = 'validating'
  try {
    checkAssistedCommitCancellation(options.signal)
    const author = await getAuthorIdentity(data.repository, configuration)
    const committer = await getCommitterIdentity(data.repository, configuration)
    const inputMessages: string[] = []
    for (const commit of validated.plan.commits) {
      checkAssistedCommitCancellation(options.signal)
      inputMessages.push(
        await formatCommitMessage(
          data.repository,
          {
            summary: commit.title,
            description: commit.description ?? '',
            trailers: data.request.trailers,
          },
          configuration,
          data.scope
        )
      )
    }
    const objects = await backend().repositoryAssistedCommitValidateMessages(
      data.repository.path,
      snapshot.originalHead.sha,
      validated.trees,
      inputMessages,
      data.request.signOffCommits,
      objectReadEnvironment(data.environment),
      options.signal
    )
    const messages: string[] = []
    for (const object of objects) {
      const stdout = object.toString('utf8')
      const separator = stdout.indexOf('\n\n')
      if (separator === -1) {
        throw new AssistedCommitError(
          'commit-failed',
          'Could not read complete native commit message'
        )
      }
      messages.push(stdout.slice(separator + 2))
      checkAssistedCommitCancellation(options.signal)
    }
    return { author, committer, messages }
  } finally {
    data.phase = 'captured'
  }
}

/** Completed local commits. Pushing is deliberately outside this engine. */
export interface IAssistedCommitResult {
  /** The disposed snapshot, retaining caller-owned selection/recovery information. */
  readonly snapshot: IAssistedCommitSnapshot
  /** Full commit object IDs in creation order. */
  readonly commits: ReadonlyArray<string>
  /** The final complete HEAD identity. */
  readonly head: IAssistedCommitHead
  /** The final tree, equal to the frozen selected tree. */
  readonly tree: string
}

interface ICompletedTransaction {
  readonly data: IAssistedCommitData
  readonly created: ReadonlyArray<string>
  readonly installedIndex: IIndexState | undefined
  readonly ownedLocks: IOwnedFileLease[]
  expectedTip: string | null
  recovering: boolean
}

type AssistedCommitRecoveryCapability =
  | IAssistedCommitResult
  | IAssistedCommitRecoveryToken

const completedTransactions = new WeakMap<
  AssistedCommitRecoveryCapability,
  ICompletedTransaction
>()
const finalizedTransactions = new WeakSet<AssistedCommitRecoveryCapability>()

async function cleanupOwnedLocks(
  locks: ReadonlyArray<IOwnedFileLease>
): Promise<ReadonlyArray<unknown>> {
  const errors: unknown[] = []
  for (const lock of locks) {
    try {
      await releaseOwnedFileLock(lock)
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

async function privateTip(data: IAssistedCommitData): Promise<string | null> {
  return backend().repositoryAssistedCommitPrivateTip(
    data.repository.path,
    objectReadEnvironment(data.environment)
  )
}

async function verifyCreatedCommit(
  data: IAssistedCommitData,
  sha: string,
  parent: string | null,
  tree: string
): Promise<IAssistedCommitCreatedCommit> {
  const verification =
    await backend().repositoryAssistedCommitVerifyCreatedCommit(
      data.repository.path,
      sha,
      parent,
      tree,
      objectReadEnvironment(data.environment)
    )
  if (verification.replacementOrGraft) {
    throw new AssistedCommitError(
      'commit-failed',
      'A hook introduced private replacement or grafted history'
    )
  }
  const stdout = verification.object.toString('utf8')
  const separator = stdout.indexOf('\n\n')
  const header = stdout.slice(0, separator).split('\n')
  const parents: string[] = []
  let parentEnd = 1
  while (header[parentEnd]?.startsWith('parent ')) {
    parents.push(header[parentEnd].slice(7))
    parentEnd++
  }
  const message = stdout.slice(separator + 2)
  if (
    separator === -1 ||
    header[0] !== `tree ${tree}` ||
    parents.length !== (parent === null ? 0 : 1) ||
    (parent !== null && parents[0] !== parent) ||
    header.slice(parentEnd).some(line => line.startsWith('parent ')) ||
    message.split('\n')[0].trim().length === 0
  ) {
    throw new AssistedCommitError(
      'commit-failed',
      `Git or a hook created unexpected commit content or history (${sha})`
    )
  }
  if (verification.hookIndexTree !== tree) {
    throw new AssistedCommitError(
      'commit-failed',
      'A hook staged content outside the planned cumulative tree'
    )
  }
  const author = header.find(line => line.startsWith('author '))
  const committer = header.find(line => line.startsWith('committer '))
  if (author === undefined || committer === undefined) {
    throw new AssistedCommitError(
      'commit-failed',
      'Created commit has no complete author or committer identity'
    )
  }
  return {
    sha,
    message,
    author: CommitIdentity.parseIdentity(author.slice(7)),
    committer: CommitIdentity.parseIdentity(committer.slice(10)),
  }
}

async function recover(
  data: IAssistedCommitData,
  created: ReadonlyArray<string>,
  expectedTip: string | null,
  installedIndex: IIndexState | undefined,
  lock: IOwnedIndexLock | undefined,
  options: IAssistedCommitExecutionOptions,
  ownedLocks: IOwnedFileLease[]
): Promise<IAssistedCommitRecovery> {
  const errors: unknown[] = []
  let history: IAssistedCommitRecovery['history'] = 'unchanged'
  let index: IAssistedCommitRecovery['index'] = 'unchanged'
  let attemptedIndexRestoration = false
  let observedHead: IAssistedCommitHead | null = null
  try {
    await options.onProgress?.({ kind: 'rolling-back' })
  } catch (error) {
    errors.push(error)
  }
  if (expectedTip !== data.snapshot.originalHead.sha && expectedTip !== null) {
    try {
      if (!created.includes(expectedTip)) {
        throw new AssistedCommitError(
          'recovery-failed',
          'Rollback tip is not owned by this run'
        )
      }
      const observed = await readHead(data.repository)
      const ownedTip =
        observed.ref === data.snapshot.originalHead.ref &&
        observed.sha !== null &&
        created.includes(observed.sha)
          ? observed.sha
          : expectedTip
      await updateRefWithVerification(
        data.repository,
        data.snapshot.originalHead.ref ?? 'HEAD',
        ownedTip,
        data.snapshot.originalHead.sha,
        'rollback: interrupted assisted commits',
        () => verifyHead(data, ownedTip),
        assistedCommitGitRoutingEnvironment(),
        data.scope
      )
      await verifyHead(data, data.snapshot.originalHead.sha)
      history = 'restored'
    } catch (error) {
      errors.push(error)
      try {
        await verifyHead(data, data.snapshot.originalHead.sha)
        history = 'restored'
      } catch (observationError) {
        history = 'interfered'
        errors.push(observationError)
      }
    }
  } else {
    try {
      await verifyHead(data, data.snapshot.originalHead.sha)
    } catch (error) {
      history = 'interfered'
      errors.push(error)
    }
  }
  try {
    const current = await readIndexState(data.repository, data.indexPath)
    if (!indexStatesEqual(current, data.originalIndex)) {
      if (history === 'interfered') {
        index = 'interfered'
        errors.push(
          new AssistedCommitError(
            'index-changed',
            'Recovery cannot restore the index while external history owns HEAD'
          )
        )
      } else if (
        installedIndex !== undefined &&
        indexStatesEqual(current, installedIndex)
      ) {
        const recoveryLock =
          lock === undefined || lock.consumed
            ? await lockIndex(data, owned => ownedLocks.push(owned))
            : lock
        try {
          await withRefLock(
            data.repository,
            data.snapshot.originalHead.ref ?? 'HEAD',
            data.snapshot.originalHead.sha ?? data.zeroId,
            async guard => {
              await verifyHead(data, data.snapshot.originalHead.sha)
              attemptedIndexRestoration = true
              await installIndex(
                data,
                recoveryLock,
                installedIndex,
                data.originalIndex,
                guard
              )
              index = 'restored'
            },
            owned => ownedLocks.push(owned)
          )
          await verifyHead(data, data.snapshot.originalHead.sha)
        } catch (error) {
          try {
            await verifyHead(data, data.snapshot.originalHead.sha)
          } catch (observationError) {
            history = 'interfered'
            errors.push(observationError)
          }
          throw error
        } finally {
          if (recoveryLock !== lock) {
            await releaseIndexLock(recoveryLock)
          }
        }
      } else {
        index = 'interfered'
        errors.push(
          new AssistedCommitError(
            'index-changed',
            'Recovery preserved an externally changed real index instead of overwriting it'
          )
        )
      }
    }
  } catch (error) {
    errors.push(error)
    try {
      const current = await readIndexState(data.repository, data.indexPath)
      index = indexStatesEqual(current, data.originalIndex)
        ? attemptedIndexRestoration
          ? 'restored'
          : 'unchanged'
        : 'interfered'
    } catch (observationError) {
      index = 'interfered'
      errors.push(observationError)
    }
  }
  try {
    observedHead = await readHead(data.repository)
  } catch (error) {
    errors.push(error)
  }
  return Object.freeze({
    snapshot: data.snapshot,
    createdCommits: Object.freeze([...created]),
    expectedTip,
    observedHead,
    history,
    index,
    errors: Object.freeze(errors),
  })
}

/**
 * Execute a fully validated plan using private HEAD/index metadata.
 *
 * Git owns hook execution, message formatting, sign-off, and commit objects.
 * Desktop verifies each resulting tree and parent before publishing it with a
 * guarded ref transaction. The real index stays untouched until final success.
 *
 * Cancellation waits for in-flight Git to settle, then recovers every published
 * run commit. Working-tree bytes are never restored, including hook edits.
 * This consumes/disposes the snapshot on either success or executor failure.
 */
export async function executeAssistedCommitPlan(
  snapshot: IAssistedCommitSnapshot,
  validated: IValidatedAssistedCommitPlan,
  options: IAssistedCommitExecutionOptions = {}
): Promise<IAssistedCommitResult> {
  const data = getSnapshotData(snapshot)
  if (data.phase !== 'captured') {
    throw new AssistedCommitError(
      'busy',
      'The assisted commit snapshot is already in use'
    )
  }
  if (validatedPlans.get(validated) !== data) {
    throw new AssistedCommitError(
      'invalid-plan',
      'Executor requires a Desktop-validated plan for this snapshot'
    )
  }
  data.phase = 'executing'
  const created: string[] = []
  let expectedTip = snapshot.originalHead.sha
  let lock: IOwnedIndexLock | undefined
  let installedIndex: IIndexState | undefined
  const ownedLocks: IOwnedFileLease[] = []
  const callbackErrors: unknown[] = []
  try {
    checkAssistedCommitCancellation(options.signal)
    await verifyHead(data, expectedTip)
    await verifyIndex(data)
    await verifySelectedFiles(data)
    await ensureNoRepositoryOperation(data.repository)
    const messages: string[] = []
    for (const commit of validated.plan.commits) {
      checkAssistedCommitCancellation(options.signal)
      messages.push(
        await formatCommitMessage(
          data.repository,
          {
            summary: commit.title,
            description: commit.description ?? '',
            trailers: data.request.trailers,
          },
          { env: data.environment },
          data.scope
        )
      )
    }
    checkAssistedCommitCancellation(options.signal)
    lock = await lockIndex(data, owned => ownedLocks.push(owned))
    await verifyIndex(data)
    for (const [index, commit] of validated.plan.commits.entries()) {
      const tree = validated.trees[index]
      await options.onProgress?.({
        kind: 'committing',
        index,
        total: messages.length,
        title: commit.title,
      })
      checkAssistedCommitCancellation(options.signal)
      await verifyHead(data, expectedTip)
      await verifyIndex(data)
      await verifySelectedFiles(data)
      await ensureNoRepositoryOperation(data.repository)
      if ((await privateTip(data)) !== expectedTip) {
        throw new AssistedCommitError(
          'commit-failed',
          'The private transaction HEAD changed unexpectedly'
        )
      }
      const prepared = await backend().repositoryAssistedCommitIndexTree(
        data.repository.path,
        tree,
        {
          useEnvironmentIndex: true,
          environment: objectReadEnvironment(data.environment),
        }
      )
      if (prepared.tree !== tree) {
        throw new AssistedCommitError(
          'commit-failed',
          'Could not prepare the planned cumulative commit tree'
        )
      }
      checkAssistedCommitCancellation(options.signal)
      let commitError: unknown
      const outputChunks: Buffer[] = []
      const outputListeners = new Set<(chunk: TerminalOutput) => void>()
      const notifyOutput = (bytes: Uint8Array) => {
        const chunk = Buffer.from(bytes)
        outputChunks.push(chunk)
        for (const listener of outputListeners) {
          try {
            listener(chunk)
          } catch {
            /* Output observers cannot terminate a commit. */
          }
        }
      }
      try {
        options.onTerminalOutputAvailable?.(listener => {
          for (const chunk of outputChunks) {
            try {
              listener(chunk)
            } catch {
              /* Output observers cannot terminate a commit. */
            }
          }
          outputListeners.add(listener)
          return { unsubscribe: () => outputListeners.delete(listener) }
        })
      } catch (error) {
        callbackErrors.push(error)
      }
      let hookAbortRequested = false
      let hookAborted = false
      const hookCancellation = new AbortController()
      let activeHook: object | undefined
      try {
        const result = await backend().repositoryAssistedCommitCreate(
          data.repository.path,
          messages[index],
          {
            skipHooks: data.request.skipCommitHooks,
            signOff: data.request.signOffCommits,
            allowEmpty:
              snapshot.analysis.changes.length === 0 &&
              data.request.allowEmptyCommit,
            environment: objectReadEnvironment(data.environment),
            signal: hookCancellation.signal,
            onHookProgress: progress => {
              const token = {}
              activeHook = progress.status === 'started' ? token : undefined
              try {
                options.onHookProgress?.(
                  progress.status === 'started'
                    ? {
                        hookName: progress.hookName,
                        status: 'started',
                        abort: () => {
                          if (activeHook !== token) return
                          hookAbortRequested = true
                          if (
                            progress.hookName === 'pre-commit' ||
                            progress.hookName === 'prepare-commit-msg' ||
                            progress.hookName === 'commit-msg'
                          ) {
                            hookCancellation.abort()
                          }
                        },
                      }
                    : { hookName: progress.hookName, status: progress.status }
                )
              } catch (error) {
                callbackErrors.push(error)
              }
            },
            ...(options.onHookFailure === undefined
              ? {}
              : {
                  onHookFailure: async (name: string, output: Uint8Array) => {
                    const cancelled = () =>
                      hookAbortRequested || options.signal?.aborted === true
                    if (cancelled()) {
                      return 'abort' as const
                    }
                    try {
                      const decision = await options.onHookFailure?.(
                        name,
                        Buffer.from(output)
                      )
                      if (cancelled()) {
                        return 'abort' as const
                      }
                      hookAborted = decision === 'abort'
                      return decision === 'ignore'
                        ? ('ignore' as const)
                        : ('abort' as const)
                    } catch (error) {
                      callbackErrors.push(error)
                      return 'abort' as const
                    }
                  },
                }),
            onOutput: output => notifyOutput(output.bytes),
          }
        )
        if (result.code !== 0) {
          commitError = new Error(
            result.stderr.toString('utf8') ||
              result.stdout.toString('utf8') ||
              `Unknown error (exit code ${result.code})`
          )
        }
      } catch (error) {
        commitError = error
      } finally {
        activeHook = undefined
      }
      // Even a failing command can have advanced its private ref. Always observe
      // it after Git settles; never infer ownership from commit's console output.
      const sha = await privateTip(data)
      if (sha !== null && sha !== expectedTip) {
        const createdCommit = await verifyCreatedCommit(
          data,
          sha,
          expectedTip,
          tree
        )
        created.push(sha)
        await options.onVerifyCommit?.(createdCommit)
      }
      checkAssistedCommitCancellation(options.signal)
      if (hookAbortRequested) {
        throw new AssistedCommitError('cancelled', 'Assisted commit cancelled')
      }
      if (
        commitError !== undefined ||
        callbackErrors.length > 0 ||
        sha === null ||
        sha === expectedTip
      ) {
        throw new AssistedCommitError(
          hookAborted ? 'hook-aborted' : 'commit-failed',
          hookAborted
            ? 'Commit hook failure was declined'
            : 'Git could not create the planned assisted commit',
          {
            cause:
              callbackErrors.length === 0
                ? commitError
                : new AggregateError([commitError, ...callbackErrors]),
          }
        )
      }
      await verifySelectedFiles(data)
      await verifyIndex(data)
      const previousTip = expectedTip
      expectedTip = sha
      try {
        await updateRefWithVerification(
          data.repository,
          snapshot.originalHead.ref ?? 'HEAD',
          previousTip ?? data.zeroId,
          sha,
          `commit: ${commit.title}`,
          async () => {
            await verifyHead(data, previousTip)
            await verifyIndex(data)
            await verifySelectedFiles(data)
            checkAssistedCommitCancellation(options.signal)
          },
          assistedCommitGitRoutingEnvironment(),
          data.scope
        )
      } catch (error) {
        try {
          const observed = await readHead(data.repository)
          if (
            observed.ref === snapshot.originalHead.ref &&
            observed.sha === previousTip
          ) {
            expectedTip = previousTip
          }
        } catch (observationError) {
          throw new AggregateError(
            [error, observationError],
            'Publication failed and its outcome could not be observed'
          )
        }
        throw error
      }
      await verifyHead(data, expectedTip)
      await verifyIndex(data)
      await verifySelectedFiles(data)
      await options.onProgress?.({
        kind: 'committed',
        index,
        total: messages.length,
        sha,
      })
      checkAssistedCommitCancellation(options.signal)
    }
    const finalIndexResult = await backend().repositoryAssistedCommitIndexTree(
      data.repository.path,
      snapshot.selectedTree,
      {
        includeIndex: true,
        environment: objectReadEnvironment(data.environment),
      }
    )
    if (
      finalIndexResult.tree !== snapshot.selectedTree ||
      finalIndexResult.index === null
    ) {
      throw new AssistedCommitError(
        'commit-failed',
        'A hook changed the final index synchronization tree'
      )
    }
    await verifyHead(data, expectedTip)
    await verifySelectedFiles(data)
    checkAssistedCommitCancellation(options.signal)
    installedIndex = {
      bytes: finalIndexResult.index,
      mode:
        data.originalIndex.bytes === null
          ? lock.stat.mode & 0o777
          : data.originalIndex.mode,
    }
    const finalLock = lock
    const finalIndex = installedIndex
    await withRefLock(
      data.repository,
      snapshot.originalHead.ref ?? 'HEAD',
      expectedTip ?? data.zeroId,
      async guard => {
        await verifyHead(data, expectedTip)
        await verifySelectedFiles(data)
        checkAssistedCommitCancellation(options.signal)
        await installIndex(
          data,
          finalLock,
          data.originalIndex,
          finalIndex,
          guard
        )
      },
      owned => ownedLocks.push(owned)
    )
    await verifyHead(data, expectedTip)
    await verifyIndex(data, installedIndex)
    await verifySelectedFiles(data)
    checkAssistedCommitCancellation(options.signal)
    await releaseIndexLock(lock)
    lock = undefined
    data.phase = 'captured'
    await disposeAssistedCommitSnapshot(snapshot)
    checkAssistedCommitCancellation(options.signal)
    const result = Object.freeze({
      snapshot,
      commits: Object.freeze(created),
      head: Object.freeze({ ref: snapshot.originalHead.ref, sha: expectedTip }),
      tree: snapshot.selectedTree,
    })
    completedTransactions.set(result, {
      data,
      created: result.commits,
      installedIndex,
      ownedLocks,
      expectedTip,
      recovering: false,
    })
    return result
  } catch (error) {
    const cleanupErrors: unknown[] = [
      ...(await cleanupOwnedLocks(ownedLocks.filter(owned => owned !== lock))),
    ]
    const recovery = await recover(
      data,
      created,
      expectedTip,
      installedIndex,
      lock,
      options,
      ownedLocks
    )
    cleanupErrors.push(...(await cleanupOwnedLocks(ownedLocks)))

    data.phase = 'captured'
    try {
      await disposeAssistedCommitSnapshot(snapshot)
    } catch (cleanup) {
      cleanupErrors.push(cleanup)
    }
    const allErrors = [...recovery.errors, ...cleanupErrors]
    const retryToken: IAssistedCommitRecoveryToken | undefined =
      allErrors.length === 0
        ? undefined
        : Object.freeze({ snapshotId: snapshot.id })
    if (retryToken !== undefined) {
      completedTransactions.set(retryToken, {
        data,
        created: Object.freeze([...created]),
        installedIndex,
        ownedLocks,
        expectedTip:
          recovery.history === 'restored'
            ? snapshot.originalHead.sha
            : expectedTip,
        recovering: false,
      })
    }
    const fullRecovery = Object.freeze({
      ...recovery,
      errors: Object.freeze(allErrors),
      ...(retryToken === undefined ? {} : { retryToken }),
    })
    throw new AssistedCommitError(
      allErrors.length > 0
        ? 'recovery-failed'
        : error instanceof AssistedCommitError
          ? error.code
          : 'commit-failed',
      allErrors.length > 0
        ? 'Assisted commit interrupted; external interference or cleanup failure prevented complete recovery'
        : error instanceof Error
          ? error.message
          : 'Assisted commit failed',
      { cause: error, recovery: fullRecovery }
    )
  }
}

/**
 * Roll back a completed local run that has not crossed the caller's push boundary.
 *
 * Successful execution leaves no private files. Recovery tokens also retain
 * failed owned-resource cleanup until retry succeeds. The original index backup
 * remains until recovery or explicit finalization.
 * Ref and index ownership are checked again; external edits are never overwritten.
 * Cancellation cannot interrupt recovery itself.
 */
export async function rollbackAssistedCommitTransaction(
  result: AssistedCommitRecoveryCapability,
  options: IAssistedCommitOperationOptions = {}
): Promise<IAssistedCommitRecovery> {
  const transaction = completedTransactions.get(result)
  if (transaction === undefined) {
    throw new AssistedCommitError(
      'disposed',
      'Assisted commit transaction was finalized or is not Desktop-owned'
    )
  }
  if (transaction.recovering) {
    throw new AssistedCommitError(
      'busy',
      'Assisted commit recovery is already in progress'
    )
  }
  transaction.recovering = true
  try {
    const cleanupErrors: unknown[] = [
      ...(await cleanupOwnedLocks(transaction.ownedLocks)),
    ]
    const recovery = await recover(
      transaction.data,
      transaction.created,
      transaction.expectedTip,
      transaction.installedIndex,
      undefined,
      options,
      transaction.ownedLocks
    )
    cleanupErrors.push(...(await cleanupOwnedLocks(transaction.ownedLocks)))
    if (!disposedSnapshots.has(transaction.data.snapshot)) {
      try {
        await disposeAssistedCommitSnapshot(transaction.data.snapshot)
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    const fullRecovery = Object.freeze({
      ...recovery,
      errors: Object.freeze([...recovery.errors, ...cleanupErrors]),
    })
    if (recovery.history === 'restored') {
      transaction.expectedTip = transaction.data.snapshot.originalHead.sha
    }
    if (fullRecovery.errors.length > 0) {
      throw new AssistedCommitError(
        'recovery-failed',
        'External interference or owned-resource cleanup failure prevented complete assisted commit recovery',
        {
          recovery: fullRecovery,
          cause: new AggregateError(fullRecovery.errors),
        }
      )
    }
    completedTransactions.delete(result)
    finalizedTransactions.add(result)
    return fullRecovery
  } finally {
    transaction.recovering = false
  }
}

/**
 * Verify retained local success at a caller-owned completion boundary.
 *
 * AppStore may await reconciliation after execution. Continue checking selected
 * bytes, full HEAD identity and the owned installed index until finalization;
 * verification itself never stages, rewrites history, or restores working files.
 */
export async function verifyAssistedCommitTransaction(
  result: IAssistedCommitResult,
  options: IAssistedCommitOperationOptions = {}
): Promise<void> {
  const transaction = completedTransactions.get(result)
  if (transaction === undefined) {
    throw new AssistedCommitError(
      'disposed',
      'Assisted commit transaction was finalized or is not Desktop-owned'
    )
  }
  if (transaction.recovering) {
    throw new AssistedCommitError(
      'busy',
      'Assisted commit recovery is in progress'
    )
  }
  checkAssistedCommitCancellation(options.signal)
  await verifySelectedFiles(transaction.data)
  await ensureNoRepositoryOperation(transaction.data.repository)
  await verifyHead(transaction.data, transaction.expectedTip)
  await verifyIndex(transaction.data, transaction.installedIndex)
  checkAssistedCommitCancellation(options.signal)
}

/**
 * Verify and finalize local acceptance under parent-owned HEAD/ref/index fences.
 *
 * The callback is synchronous: authorize the final boundary, not awaited work
 * or UI success. Cleanup failures reactivate retained recovery ownership.
 */
export async function acceptVerifiedAssistedCommitTransaction(
  result: IAssistedCommitResult,
  accept: () => void,
  options: IAssistedCommitOperationOptions = {}
): Promise<void> {
  const transaction = completedTransactions.get(result)
  if (transaction === undefined || transaction.recovering) {
    throw new AssistedCommitError(
      'disposed',
      'Assisted commit result is unavailable for final acceptance'
    )
  }
  const priorLocks = new Set(transaction.ownedLocks)
  let indexLock: IOwnedIndexLock | undefined
  let accepted = false
  try {
    indexLock = await lockIndex(transaction.data, owned =>
      transaction.ownedLocks.push(owned)
    )
    await withRefLock(
      transaction.data.repository,
      result.head.ref ?? 'HEAD',
      transaction.expectedTip ?? transaction.data.zeroId,
      async guard => {
        await ensureNoRepositoryOperation(transaction.data.repository)
        await verifyHead(transaction.data, transaction.expectedTip)
        await verifyIndex(transaction.data, transaction.installedIndex)
        await verifySelectedFiles(transaction.data)
        checkAssistedCommitCancellation(options.signal)
        guard.assertHeld()
        if ([...priorLocks].some(lock => !lock.closed || !lock.consumed)) {
          throw new AssistedCommitError(
            'cleanup-failed',
            'Prior transaction cleanup must finish before acceptance'
          )
        }
        accept()
        guard.assertHeld()
        completedTransactions.delete(result)
        finalizedTransactions.add(result)
        accepted = true
      },
      owned => transaction.ownedLocks.push(owned)
    )
    await releaseIndexLock(indexLock)
    indexLock = undefined
  } catch (error) {
    if (accepted) {
      finalizedTransactions.delete(result)
      completedTransactions.set(result, transaction)
    }
    throw error
  } finally {
    if (indexLock !== undefined) {
      try {
        await releaseIndexLock(indexLock)
      } catch (error) {
        finalizedTransactions.delete(result)
        completedTransactions.set(result, transaction)
        throw new AssistedCommitError(
          'cleanup-failed',
          'Could not release final acceptance index fence',
          { cause: error }
        )
      }
    }
  }
}

/**
 * Prepare push entry without accepting history or holding native locks over the network.
 *
 * Local and destination verification run under the real HEAD/ref/index fences.
 * Cleanup must succeed before the one-shot, non-yielding spawn callback can
 * finalize the retained backup. Cancellation through preparation stays reversible.
 */
export async function prepareAssistedCommitTransactionForPush(
  result: IAssistedCommitResult,
  verifyDestination: () => Promise<IPushEntryVerification>,
  options: IAssistedCommitOperationOptions = {}
): Promise<IPushEntryVerification> {
  const transaction = completedTransactions.get(result)
  if (transaction === undefined || transaction.recovering) {
    throw new AssistedCommitError(
      'disposed',
      'Assisted commit result is unavailable for push acceptance'
    )
  }
  const fenceIds: string[] = []
  const releaseFenceIds: string[] = []
  let indexLock: IOwnedIndexLock | undefined
  let verifyBacking: (() => Promise<void>) | undefined
  let remote: IPushEntryVerification | undefined
  let failed = false
  let failure: unknown
  try {
    checkAssistedCommitCancellation(options.signal)
    indexLock = await lockIndex(transaction.data, owned =>
      transaction.ownedLocks.push(owned)
    )
    await withRefLock(
      transaction.data.repository,
      result.head.ref ?? 'HEAD',
      transaction.expectedTip ?? transaction.data.zeroId,
      async guard => {
        const data = transaction.data
        const refPath = await gitPath(
          data.repository,
          result.head.ref ?? 'HEAD'
        )
        const packedRefs = await gitPath(data.repository, 'packed-refs')
        const backingFence =
          await backend().repositoryAssistedCommitFenceCapture(
            data.repository.path,
            [
              data.repository.path,
              joinUserHostPath(data.repository.path, '.git'),
              data.gitDirectory,
              joinUserHostPath(data.gitDirectory, 'HEAD'),
              joinUserHostPath(data.gitDirectory, 'commondir'),
              joinUserHostPath(data.gitDirectory, 'gitdir'),
              refPath,
              packedRefs,
              data.indexPath,
            ],
            'versions',
            4096
          )
        fenceIds.push(backingFence)
        releaseFenceIds.push(backingFence)
        verifyBacking = async () => {
          const mismatched =
            await backend().repositoryAssistedCommitFenceVerify(
              data.repository.path,
              backingFence
            )
          if (mismatched !== null) {
            throw new AssistedCommitFileVersionMismatchError(mismatched)
          }
        }
        remote = await verifyDestination()
        fenceIds.push(...remote.fenceIds)
        releaseFenceIds.push(...remote.releaseFenceIds)
        await ensureNoRepositoryOperation(data.repository)
        await verifyHead(data, transaction.expectedTip)
        await verifyIndex(data, transaction.installedIndex)
        await verifySelectedFiles(data)
        checkAssistedCommitCancellation(options.signal)
        guard.assertHeld()
        try {
          await verifyBacking()
        } catch (error) {
          throw new AssistedCommitError(
            'repository-changed',
            'Repository changed during pre-push verification',
            { cause: error }
          )
        }
        await remote.verify()
      },
      owned => transaction.ownedLocks.push(owned)
    )
    await releaseIndexLock(indexLock)
    indexLock = undefined
  } catch (error) {
    failed = true
    failure = error
    await Promise.all(
      releaseFenceIds.map(fenceId =>
        backend()
          .repositoryAssistedCommitFenceRelease(
            transaction.data.repository.path,
            fenceId
          )
          .catch(() => {})
      )
    )
    throw error
  } finally {
    if (indexLock !== undefined) {
      try {
        await releaseIndexLock(indexLock)
      } catch (error) {
        throw new AssistedCommitError(
          'cleanup-failed',
          'Could not release the pre-push index fence',
          { cause: failed ? new AggregateError([failure, error]) : error }
        )
      }
    }
  }
  const backing = verifyBacking
  const destination = remote
  if (backing === undefined || destination === undefined) {
    throw new AssistedCommitError(
      'disposed',
      'Push verification did not finish'
    )
  }
  let entered = false
  const enter = async () => {
    if (
      entered ||
      completedTransactions.get(result) !== transaction ||
      transaction.recovering
    ) {
      throw new AssistedCommitError(
        'disposed',
        'Push acceptance is no longer owned'
      )
    }
    checkAssistedCommitCancellation(options.signal)
    try {
      await backing()
    } catch (error) {
      throw new AssistedCommitError(
        'repository-changed',
        'Repository changed before push entry',
        { cause: error }
      )
    }
    await verifyAssistedPushParents(transaction.data)
    await verifySelectedFileVersions(transaction.data)
    await destination.verify()
    finalizeAssistedCommitTransaction(result)
    entered = true
  }
  return {
    verify: enter,
    fenceIds: [...new Set(fenceIds)],
    releaseFenceIds: [...new Set(releaseFenceIds)],
  }
}

/** A push-entry verification plus the host fence ids it certifies. */
export interface IPushEntryVerification {
  readonly verify: () => Promise<void>
  readonly fenceIds: ReadonlyArray<string>
  readonly releaseFenceIds: ReadonlyArray<string>
}

/** A matching leaf inode cannot authorize a newly substituted symlink ancestor. */
async function verifyAssistedPushParents(
  data: IAssistedCommitData
): Promise<void> {
  const parents = new Set(
    data.files.flatMap(({ file }) => {
      const parts = file.path.split('/')
      return parts
        .slice(0, -1)
        .map((_, index) =>
          joinUserHostPath(
            data.snapshot.repositoryPath,
            ...parts.slice(0, index + 1)
          )
        )
    })
  )
  const result = await backend().repositoryAssistedCommitPushParentsVerify(
    data.repository.path,
    [...parents]
  )
  if (result.kind === 'unsafe') {
    throw new AssistedCommitError(
      'unsafe-selection',
      `Selected path has an unsafe ancestor at push entry: ${result.path}`
    )
  }
}

/**
 * Accept completed local commits and release the in-memory rollback capability.
 *
 * Call when returning to ready state or immediately before starting a push, after
 * checking cancellation. This performs no Git operation and is safe to call twice.
 */
export function finalizeAssistedCommitTransaction(
  result: AssistedCommitRecoveryCapability
): void {
  const transaction = completedTransactions.get(result)
  if (transaction === undefined) {
    if (finalizedTransactions.has(result)) {
      return
    }
    throw new AssistedCommitError(
      'disposed',
      'Assisted commit result is not Desktop-owned'
    )
  }
  if (transaction.recovering) {
    throw new AssistedCommitError(
      'busy',
      'Cannot finalize an active assisted commit recovery'
    )
  }
  if (
    transaction.ownedLocks.some(lock => !lock.closed || !lock.consumed) ||
    !disposedSnapshots.has(transaction.data.snapshot)
  ) {
    throw new AssistedCommitError(
      'cleanup-failed',
      'Retry assisted commit recovery before finalizing unresolved owned resources'
    )
  }
  completedTransactions.delete(result)
  finalizedTransactions.add(result)
}
