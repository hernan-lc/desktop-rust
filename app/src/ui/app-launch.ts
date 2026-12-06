import { updateStore } from './lib/update-store'
import { getVersion } from './lib/app-proxy'
import { getOS } from '../lib/get-os'
import { Account, isDotComAccount } from '../models/account'
import { isInApplicationFolder } from './main-process-proxy'
import { PopupType } from '../models/popup'
import { Banner, BannerType } from '../models/banner'
import {
  getUserContributions,
  hasUserAlreadyBeenCheckedOrThanked,
  updateLastThankYou,
} from '../lib/thank-you'
import { ReleaseNote } from '../models/release-notes'
import type { IAppActionHost } from './app-types'
import { SendStatsInterval, UpdateCheckInterval } from './app-constants'

export async function performDeferredLaunchActions(app: IAppActionHost) {
  // Loading emoji is super important but maybe less important that loading
  // the app. So defer it until we have some breathing space.
  app.props.appStore.loadEmoji()

  app.props.dispatcher.reportStats()
  setInterval(() => app.props.dispatcher.reportStats(), SendStatsInterval)

  app.props.dispatcher.installGlobalLFSFilters(false)

  // We only want to automatically check for updates on beta and prod
  if (__RELEASE_CHANNEL__ !== 'development' && __RELEASE_CHANNEL__ !== 'test') {
    setInterval(() => checkForUpdates(true), UpdateCheckInterval)
    checkForUpdates(true)
  } else if (await updateStore.isUpdateShowcase()) {
    // The only purpose of this call is so we can see the showcase on dev/test
    // env. Prod and beta environment will trigger this during automatic check
    // for updates.
    app.props.dispatcher.setUpdateShowCaseVisibility(true)
  }

  log.info(`launching: ${getVersion()} (${getOS()})`)
  log.info(`execPath: '${process.execPath}'`)

  // Only show the popup in beta/production releases and mac machines
  if (
    __DEV__ === false &&
    app.state.askToMoveToApplicationsFolderSetting &&
    __DARWIN__ &&
    (await isInApplicationFolder()) === false
  ) {
    app.props.dispatcher.showPopup({ type: PopupType.MoveToApplicationsFolder })
  }

  setOnOpenBanner(app)
}

/**
 * This method sets the app banner on opening the app. The last banner set in
 * this method will be the one shown as only one banner is shown at a time.
 * The only exception is the update available banner is always
 * prioritized over other banners.
 *
 * Priority:
 * 1. Accessibility Settings Banner
 * 2. Thank you banner
 */
export function setOnOpenBanner(app: IAppActionHost) {
  checkIfThankYouIsInOrder(app)
}

export function checkForUpdates(
  inBackground: boolean,
  skipGuidCheck: boolean = false
) {
  if (__LINUX__ || __RELEASE_CHANNEL__ === 'development') {
    return
  }

  updateStore.checkForUpdates(inBackground, skipGuidCheck)
}

/**
 * Check if the user signed into their dotCom account has been tagged in
 * our release notes or if they already have received a thank you card.
 *
 * Notes: A user signed into a GHE account should not be contributing to
 * Desktop as that account should be used for GHE repos. Tho, technically it
 * is possible through commit misattribution and we are intentionally ignoring
 * this scenario as it would be expected any misattributed commit would not
 * be able to be detected.
 */
export async function checkIfThankYouIsInOrder(
  app: IAppActionHost
): Promise<void> {
  const dotComAccount = app.state.accounts.find(isDotComAccount)
  if (!dotComAccount) {
    // The user is not signed in or is a GHE user who should not have any.
    return
  }

  const { lastThankYou } = app.state
  const { login } = dotComAccount
  if (hasUserAlreadyBeenCheckedOrThanked(lastThankYou, login, getVersion())) {
    return
  }

  const isOnlyLastRelease =
    lastThankYou !== undefined && lastThankYou.checkedUsers.includes(login)
  const userContributions = await getUserContributions(isOnlyLastRelease, login)
  if (userContributions === null) {
    // This will prevent unnecessary release note retrieval on every time the
    // app is opened for a non-contributor.
    updateLastThankYou(app.props.dispatcher, lastThankYou, login, getVersion())
    return
  }

  // If this is the first time user has seen the card, we want to thank them
  // for all previous versions. Thus, only specify current version if they
  // have been thanked before.
  const displayVersion = isOnlyLastRelease ? getVersion() : null
  const banner: Banner = {
    type: BannerType.OpenThankYouCard,
    // Grab emoji's by reference because we could still be loading emoji's
    emoji: app.state.emoji,
    onOpenCard: () =>
      openThankYouCard(app, userContributions, displayVersion, dotComAccount),
    onThrowCardAway: () => {
      updateLastThankYou(
        app.props.dispatcher,
        lastThankYou,
        login,
        getVersion()
      )
    },
  }
  app.props.dispatcher.setBanner(banner)
}

export function openThankYouCard(
  app: IAppActionHost,
  userContributions: ReadonlyArray<ReleaseNote>,
  latestVersion: string | null = null,
  account: Account
) {
  const { friendlyName } = account

  app.props.dispatcher.showPopup({
    type: PopupType.ThankYou,
    userContributions,
    friendlyName,
    latestVersion,
  })
}
