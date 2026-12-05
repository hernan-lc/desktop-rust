const dotComAPIEndpointOverride =
  process.env['DESKTOP_GITHUB_DOTCOM_API_ENDPOINT']
export const dotComHTMLURLOverride =
  process.env['DESKTOP_GITHUB_DOTCOM_HTML_URL']
const envAdditionalCookies =
  process.env['DESKTOP_GITHUB_DOTCOM_ADDITIONAL_COOKIES']

if (envAdditionalCookies !== undefined) {
  document.cookie += '; ' + envAdditionalCookies
}

export const clientID = process.env.TEST_ENV ? '' : __OAUTH_CLIENT_ID__
export const clientSecret = process.env.TEST_ENV ? '' : __OAUTH_SECRET__

if (!clientID || !clientID.length || !clientSecret || !clientSecret.length) {
  log.warn(
    `DESKTOP_OAUTH_CLIENT_ID and/or DESKTOP_OAUTH_CLIENT_SECRET is undefined. You won't be able to authenticate new users.`
  )
}

/** Get github.com's API endpoint. */
export function getDotComAPIEndpoint(): string {
  // NOTE:
  // `DESKTOP_GITHUB_DOTCOM_API_ENDPOINT` only needs to be set if you are
  // developing against a local version of GitHub the Website, and need to debug
  // the server-side interaction. For all other cases you should leave this
  // unset.
  if (dotComAPIEndpointOverride && dotComAPIEndpointOverride.length > 0) {
    return dotComAPIEndpointOverride
  }

  return 'https://api.github.com'
}

export function hasDotComAPIEndpointOverride(): boolean {
  return (
    dotComAPIEndpointOverride !== undefined &&
    dotComAPIEndpointOverride.length > 0
  )
}
