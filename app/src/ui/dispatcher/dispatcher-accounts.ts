import { getDotComAPIEndpoint } from '../../lib/api'
import {
  setGenericPassword,
  setGenericUsername,
} from '../../lib/generic-git-auth'
import { Account, IAccountIdentity } from '../../models/account'
import { PopupType } from '../../models/popup'
import { Repository } from '../../models/repository'
import { SignInResult } from '../../lib/stores/sign-in-store'
import { DispatcherSettings } from './dispatcher-settings'

/** Account, sign-in, and credential dispatch actions. */
export abstract class DispatcherAccounts extends DispatcherSettings {
  /** Remove the given account from the app. */
  public removeAccount(account: Account): Promise<void> {
    return this.appStore._signOutAccount(account)
  }

  /** Explicitly change the account assigned to a local repository. */
  public updateRepositoryAccount(repository: Repository, login: string | null) {
    return this.appStore._updateRepositoryAccount(repository, login)
  }

  /** Resolve an account, prompting only for a user-initiated operation. */
  public ensureRepositoryAccount(repository: Repository) {
    return this.appStore._ensureRepositoryAccount(repository)
  }

  /**
   * Associate a repository without a GitHub association with the endpoint Git
   * is asking credentials for, if its default remote is on that endpoint.
   */
  public associateRepositoryWithEndpoint(
    repository: Repository,
    endpoint: string
  ) {
    return this.appStore._associateRepositoryWithEndpoint(repository, endpoint)
  }

  /** Sign back into a specific account without replacing other accounts. */
  public async showAccountSignInDialog(
    endpoint: string,
    login: string,
    resultCallback?: (result: SignInResult) => void
  ): Promise<void> {
    this.appStore._beginSignInForAccount(endpoint, login, resultCallback)
    await this.appStore._showPopup({ type: PopupType.SignIn })
  }

  /**
   * Clear any in-flight sign in state and return to the
   * initial (no sign-in) state.
   */
  public resetSignInState() {
    return this.appStore._resetSignInState()
  }

  /**
   * Initiate a sign in flow for a GitHub Enterprise instance. This will
   * put the store in the EndpointEntry step ready to receive the url
   * to the enterprise instance.
   */
  public beginEnterpriseSignIn(
    resultCallback?: (result: SignInResult) => void
  ) {
    this.appStore._beginEnterpriseSignIn(resultCallback)
  }

  /**
   * Select an endpoint from the entry or existing-account step.
   *
   * Set isEndpointFromGit for endpoints supplied by Git so that browser
   * authentication explains how to verify unfamiliar servers.
   */
  public setSignInEndpoint(
    url: string,
    isEndpointFromGit = false
  ): Promise<void> {
    return this.appStore._setSignInEndpoint(url, isEndpointFromGit)
  }

  public beginDotComSignIn(resultCallback: (result: SignInResult) => void) {
    this.appStore._beginDotComSignIn(resultCallback)
  }

  public beginBrowserBasedSignIn(
    endpoint: string,
    resultCallback?: (result: SignInResult) => void
  ) {
    if (
      endpoint === getDotComAPIEndpoint() ||
      new URL(endpoint).hostname === 'github.com'
    ) {
      this.appStore._beginDotComSignIn(resultCallback)
      this.requestBrowserAuthentication()
    } else {
      this.appStore._beginEnterpriseSignIn(resultCallback)
      this.appStore
        ._setSignInEndpoint(endpoint)
        .then(() => this.requestBrowserAuthentication())
        .catch(e => log.error(`Error setting sign in endpoint`, e))
    }
  }

  /**
   * Initiate an OAuth sign in using the system configured browser.
   * This method must only be called when the store is in the authentication
   * step or an error will be thrown.
   *
   * The promise returned will only resolve once the user has successfully
   * authenticated. If the user terminates the sign-in process by closing
   * their browser before the protocol handler is invoked, by denying the
   * protocol handler to execute or by providing the wrong credentials
   * this promise will never complete.
   */
  public requestBrowserAuthentication() {
    this.appStore._requestBrowserAuthentication()
  }

  /**
   * Initiate an OAuth sign in using the system configured browser to GitHub.com.
   *
   * The promise returned will only resolve once the user has successfully
   * authenticated. If the user terminates the sign-in process by closing
   * their browser before the protocol handler is invoked, by denying the
   * protocol handler to execute or by providing the wrong credentials
   * this promise will never complete.
   */
  public requestBrowserAuthenticationToDotcom(
    resultCallback?: (result: SignInResult) => void
  ) {
    this.appStore._beginDotComSignIn(resultCallback)
    this.requestBrowserAuthentication()
  }

  /**
   * Launch a sign in dialog for authenticating a user with
   * GitHub.com.
   */
  public async showDotComSignInDialog(
    resultCallback?: (result: SignInResult) => void
  ): Promise<void> {
    this.appStore._beginDotComSignIn(resultCallback)
    this.appStore._showPopup({ type: PopupType.SignIn })
  }

  /**
   * Launch a sign in dialog for authenticating a user with
   * a GitHub Enterprise instance.
   * Optionally, you can provide an endpoint URL.
   */
  public async showEnterpriseSignInDialog(
    endpoint?: string,
    resultCallback?: (result: SignInResult) => void
  ): Promise<void> {
    this.appStore._beginEnterpriseSignIn(resultCallback)

    if (endpoint !== undefined) {
      this.appStore._setSignInEndpoint(endpoint)
    }

    this.appStore._showPopup({ type: PopupType.SignIn })
  }

  /** Save the generic git credentials. */
  public async saveGenericGitCredentials(
    hostname: string,
    username: string,
    password: string
  ): Promise<void> {
    log.info(`storing generic credentials for '${hostname}' and '${username}'`)
    setGenericUsername(hostname, username)

    try {
      await setGenericPassword(hostname, username, password)
    } catch (e) {
      log.error(
        `Error saving generic git credentials: ${username}@${hostname}`,
        e
      )

      this.postError(e)
    }
  }

  /** Remember the account picked in the GitHub tab of Clone Repository. */
  public changeCloneRepositoriesAccount(account: IAccountIdentity): void {
    this.appStore._changeCloneRepositoriesAccount(account)
  }

  /**
   * Request a refresh of the list of repositories that
   * the provided account has explicit permissions to access.
   * See ApiRepositoriesStore for more details.
   */
  public refreshApiRepositories(account: Account) {
    return this.appStore._refreshApiRepositories(account)
  }

  /** Read the current account's token-expiration metadata for the test dialog. */
  public getAccountTokenExpirationForTesting(account: Account) {
    return this.appStore._getAccountTokenExpirationForTesting(account)
  }

  /** Change local token expiry for testing, or reset it by passing undefined. */
  public setAccountTokenExpirationForTesting(
    account: Account,
    expiresAt: number | undefined
  ) {
    return this.appStore._setAccountTokenExpirationForTesting(
      account,
      expiresAt
    )
  }
}
