import {
  GitError,
  getDescriptionForError,
  type TerminalOutput,
  type IGitExecutionOptions as ITypedGitExecutionOptions,
  type IGitResult,
  type IGitStringResult,
  type IGitBufferResult,
} from '../../src/lib/git/core'
import {
  exec,
  parseError,
  ExecError,
  type IGitExecutionOptions as DugiteExecutionOptions,
} from './host-git-exec'
import * as GitPerf from '../../src/ui/lib/git-perf'
import { isErrnoException } from '../../src/lib/errno-exception'
import { withTrampolineEnv } from '../../src/lib/trampoline/trampoline-environment'
import { withHooksEnv } from './legacy-hooks/with-hooks-env'
import { coerceToString } from '../../src/lib/git/coerce-to-string'
import { GitErrorKind as DugiteError } from '../../src/lib/git/error-kind'
import { pushTerminalChunk } from '../../src/lib/git/push-terminal-chunk'
import { IAccountIdentity } from '../../src/models/account'
import {
  getRepositoryGitReadEnvironment,
  getRepositoryGitOperationPath,
  isReadOnlyGitCommand,
  withRepositoryGitOperation,
  withoutRepositoryGitAccess,
  verifyRepositoryGitSpawnFence,
  type IRepositoryGitScope,
} from '../../src/lib/git/repository-operation'

const maxStringLength = 536870888

export const isMaxBufferExceededError = (
  error: unknown
): error is ExecError & { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' } => {
  return (
    error instanceof ExecError &&
    error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  )
}

/**
 * An extension of the execution options in dugite that
 * allows us to piggy-back our own configuration options in the
 * same object.
 */
export interface IGitExecutionOptions
  extends ITypedGitExecutionOptions,
    DugiteExecutionOptions {
  /**
   * The exit codes which indicate success to the
   * caller. Unexpected exit codes will be logged and an
   * error thrown. Defaults to 0 if undefined.
   */
  readonly successExitCodes?: ReadonlySet<number>

  /**
   * The git errors which are expected by the caller. Unexpected errors will
   * be logged and an error thrown.
   */
  readonly expectedErrors?: ReadonlySet<DugiteError>

  /**
   * Whether the command about to run is part of a background task or not.
   * This affects error handling and UI such as credential prompts.
   */
  readonly isBackgroundTask?: boolean

  /**
   * The account to authenticate with when the credential helper can't resolve
   * an account from the repository at the operation's path. This is only
   * meant for edge cases where the repository hasn't been added to Desktop
   * yet, such as when cloning or pushing a newly created tutorial repository.
   *
   * Don't provide this merely because an account is available. Operations on
   * repositories known to Desktop must use the repository's assigned account,
   * which the credential helper always prefers over this one.
   *
   * The account is only used when its endpoint matches the endpoint Git is
   * requesting credentials for, and only while it's still signed in. It's
   * identified by endpoint and login rather than an `Account` so that no
   * token is carried along; the signed-in account's current token is used.
   */
  readonly fallbackAccount?: IAccountIdentity

  /**
   * Prepare a trusted ownership fence after hooks and credentials are ready.
   *
   * The returned synchronous check runs immediately before invoking native Git.
   * Unlike observers, this callback retains the admitted operation context.
   */
  readonly prepareForSpawn?: () => Promise<() => void>

  /**
   * The repository operation scope admitting this command, required when
   * executing inside lease-held operations in propagation-free realms.
   */
  readonly scope?: IRepositoryGitScope
}

export interface IGitStringExecutionOptions extends IGitExecutionOptions {
  readonly encoding?: BufferEncoding
}

export interface IGitBufferExecutionOptions extends IGitExecutionOptions {
  readonly encoding: 'buffer'
}

/**
 * Shell out to git with the given arguments, at the given path.
 *
 * @param args             The arguments to pass to `git`.
 *
 * @param path             The working directory path for the execution of the
 *                         command.
 *
 * @param name             The name for the command based on its caller's
 *                         context. This will be used for performance
 *                         measurements and debugging.
 *
 * @param options          Configuration options for the execution of git,
 *                         see IGitExecutionOptions for more information.
 *
 * Returns the result. If the command exits with a code not in
 * `successExitCodes` or an error not in `expectedErrors`, a `GitError` will be
 * thrown.
 */
export async function git(
  args: string[],
  path: string,
  name: string,
  options?: IGitStringExecutionOptions
): Promise<IGitStringResult>
export async function git(
  args: string[],
  path: string,
  name: string,
  options?: IGitBufferExecutionOptions
): Promise<IGitBufferResult>
export async function git(
  args: string[],
  path: string,
  name: string,
  options?: IGitExecutionOptions
): Promise<IGitResult> {
  const defaultOptions: IGitExecutionOptions = {
    successExitCodes: new Set([0]),
    expectedErrors: new Set(),
    maxBuffer: options?.encoding === 'buffer' ? Infinity : maxStringLength,
  }

  const opts = { ...defaultOptions, ...options }

  // The combined contents of stdout and stderr with some light processing
  // applied to remove redundant lines caused by Git's use of `\r` to "erase"
  // the current line while writing progress output. See createTerminalOutput.
  //
  // Note: The output is capped at a maximum of 256kb and the sole intent of
  // this property is to provide "terminal-like" output to the user when a Git
  // command fails.
  const terminalChunks: string[] = []
  const terminalCapacity = 256 * 1024

  // Keep at most 256kb of combined stderr and stdout output. This is used
  // to provide more context in error messages.
  opts.processCallback = process => {
    options?.onTerminalOutputAvailable?.(function (cb) {
      const listener = (chunk: TerminalOutput) =>
        withoutRepositoryGitAccess(() => cb(chunk))
      terminalChunks.forEach(listener)

      process.stdout?.on('data', listener)
      process.stderr?.on('data', listener)

      return {
        unsubscribe: () => {
          process.stdout?.off('data', listener)
          process.stderr?.off('data', listener)
        },
      }
    })

    const push = (chunk: Buffer | string) => {
      pushTerminalChunk(terminalChunks, terminalCapacity, chunk)
    }

    process.stdout?.on('data', push)
    process.stderr?.on('data', push)

    withoutRepositoryGitAccess(() => options?.processCallback?.(process))
  }

  const execute = () =>
    withHooksEnv(
      hooksEnv =>
        withTrampolineEnv(
          async env => {
            const commandName = `${name}: git ${args.join(' ')}`
            const enter =
              opts.prepareForSpawn === undefined
                ? undefined
                : await opts.prepareForSpawn()

            const result = await GitPerf.measure(commandName, () => {
              verifyRepositoryGitSpawnFence()
              enter?.()
              return exec(args, path, {
                ...opts,
                env: {
                  // Explicitly set TERM to 'dumb' so that if Desktop was launched
                  // from a terminal or if the system environment variables
                  // have TERM set Git won't consider us as a smart terminal.
                  // See https://github.com/git/git/blob/a7312d1a2/editor.c#L11-L15
                  TERM: 'dumb',
                  ...opts.env,
                  ...getRepositoryGitReadEnvironment(),
                  ...hooksEnv,
                  ...env,
                },
              })
            }).catch(err => {
              // If this is an exception thrown by Node.js (as opposed to
              // dugite) let's keep the salient details but include the name of
              // the operation.
              if (isErrnoException(err)) {
                throw new Error(`Failed to execute ${name}: ${err.code}`, {
                  cause: err,
                })
              }

              if (isMaxBufferExceededError(err)) {
                throw new ExecError(
                  `${err.message} for ${name}`,
                  err.stdout,
                  err.stderr,
                  // Dugite stores the original Node error in the cause property, by
                  // passing that along we ensure that all we're doing here is
                  // changing the error message (and capping the stack but that's
                  // okay since we know exactly where this error is coming from).
                  // The null coalescing here is a safety net in case dugite's
                  // behavior changes from underneath us.
                  err.cause ?? err
                )
              }

              throw err
            })

            const exitCode = result.exitCode

            let gitError: DugiteError | null = null
            const acceptableExitCode = opts.successExitCodes
              ? opts.successExitCodes.has(exitCode)
              : false
            if (!acceptableExitCode) {
              gitError = parseError(
                coerceToString(result.stderr)
              ) as DugiteError | null
              if (gitError === null) {
                gitError = parseError(
                  coerceToString(result.stdout)
                ) as DugiteError | null
              }
            }

            const gitErrorDescription =
              gitError !== null
                ? getDescriptionForError(
                    gitError,
                    coerceToString(result.stderr)
                  )
                : null
            const gitResult = {
              ...result,
              gitError,
              gitErrorDescription,
              path,
            }

            let acceptableError = true
            if (gitError !== null && opts.expectedErrors) {
              acceptableError = opts.expectedErrors.has(gitError)
            }

            if ((gitError !== null && acceptableError) || acceptableExitCode) {
              return gitResult
            }

            // The caller should either handle this error, or expect that exit code.
            const errorMessage = new Array<string>()
            errorMessage.push(
              `\`git ${args.join(
                ' '
              )}\` exited with an unexpected code: ${exitCode}.`
            )

            const terminalOutput = terminalChunks.join('')

            if (terminalOutput.length > 0) {
              // Leave even less of the combined output in the log
              errorMessage.push(terminalOutput.slice(-1024))
            }

            if (gitError !== null) {
              errorMessage.push(
                `(The error was parsed as ${gitError}: ${gitErrorDescription})`
              )
            }

            log.error(errorMessage.join('\n'))

            throw new GitError(gitResult, args, terminalOutput)
          },
          path,
          options?.isBackgroundTask ?? false,
          hooksEnv,
          options?.fallbackAccount
        ),
      path,
      options
    )
  const operationPath = getRepositoryGitOperationPath(args, path)
  return operationPath === undefined
    ? execute()
    : withRepositoryGitOperation(
        operationPath,
        isReadOnlyGitCommand(args) ? 'read' : 'mutation',
        execute,
        true,
        undefined,
        options?.scope
      )
}
