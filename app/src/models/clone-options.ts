import { IAccountIdentity } from './account'

/** Additional arguments to provide when cloning a repository */
export type CloneOptions = {
  /** The branch to checkout after the clone has completed. */
  readonly branch?: string
  /** The default branch name in case we're cloning an empty repository. */
  readonly defaultBranch?: string
  /**
   * The account to authenticate with, since the repository being cloned
   * can't be resolved to an account assignment yet. The endpoint must match
   * the one being cloned from.
   */
  readonly fallbackAccount?: IAccountIdentity

  /**
   * A verified account whose stored credentials the host may use for this
   * clone's HTTPS transport. When present it replaces renderer trampoline
   * credentials entirely.
   */
  readonly account?: {
    readonly endpoint: string
    readonly login: string
    readonly id: number
  }
}

/** Options for cloning a repository through the app. */
export type CloneRepositoryOptions = {
  /** The branch to checkout after the clone has completed. */
  readonly branch?: string
  /** The default branch name in case we're cloning an empty repository. */
  readonly defaultBranch?: string
  /**
   * The account the user explicitly chose to clone with. Only this account
   * is considered: if it can't access the repository the clone fails rather
   * than using another account that happens to have access.
   */
  readonly account?: IAccountIdentity
}
