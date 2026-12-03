/**
 * Host-mediated GitHub API operations. The bearer token never enters the
 * renderer: the host resolves the account credential from its secure store
 * and performs the request itself, returning only response data.
 *
 * Wire shape of the host `ApiIdentity` — serde renames preserve the GitHub
 * API snake_case keys (`avatar_url`, `type`, `html_url`, `email`, `name`).
 */
export interface IHostApiIdentity {
  readonly login: string
  readonly id: number
  readonly avatar_url?: string
  readonly type?: string
  readonly html_url?: string
  readonly email?: string | null
  readonly name?: string | null
}

/**
 * Fetch a public user profile by login, authenticated host-side as `account`
 * so rate limits and visibility match the signed-in identity.
 *
 * `desktop.fetch-user` resolves the credential from the account login alone;
 * the renderer never sees the token.
 */
export function fetchHostUserByLogin(
  account: { readonly login: string },
  login: string
): Promise<IHostApiIdentity> {
  return (globalThis as any).__desktop.invoke('desktop.fetch-user', {
    login: account.login,
    user: login,
  })
}
