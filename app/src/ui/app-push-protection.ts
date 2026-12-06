import { assertNever } from '../lib/fatal-error'
import { PopupType } from '../models/popup'
import { ISecretScanResult } from './secret-scanning/push-protection-error-dialog'
import { IAPICreatePushProtectionBypassResponse } from '../lib/api'
import {
  BypassReason,
  BypassReasonType,
} from './secret-scanning/bypass-push-protection-dialog'
import type { IAppActionHost } from './app-types'

export function openBypassPushProtection(
  app: IAppActionHost,
  secret: ISecretScanResult
) {
  return new Promise<IAPICreatePushProtectionBypassResponse | null>(resolve => {
    app.props.dispatcher.showPopup({
      type: PopupType.BypassPushProtection,
      secret,
      bypassPushProtection: (
        secret: ISecretScanResult,
        reason: BypassReasonType
      ) => {
        bypassPushProtection(app, secret, reason)
          .then(response => {
            recordSecretBypassStats(app, reason)
            resolve(response)
          })
          .catch(error => {
            resolve(null)
            app.props.dispatcher.postError(error)
          })
          .finally(() => {
            app.props.dispatcher.closePopup(PopupType.BypassPushProtection)
          })
      },
      onDismissed: () => {
        resolve(null)
      },
    })
  })
}

export function recordSecretBypassStats(
  app: IAppActionHost,
  reason: BypassReasonType
) {
  app.props.dispatcher.incrementMetric('secretsDetectedOnPushBypassedCount')
  switch (reason) {
    case BypassReason.FalsePositive:
      app.props.dispatcher.incrementMetric(
        'secretsDetectedOnPushBypassedAsFalsePositiveCount'
      )
      break
    case BypassReason.UsedInTests:
      app.props.dispatcher.incrementMetric(
        'secretsDetectedOnPushBypassedAsUsedInTestCount'
      )
      break
    case BypassReason.WillFixLater:
      app.props.dispatcher.incrementMetric(
        'secretsDetectedOnPushBypassedAsWillFixLaterCount'
      )
      break
    default:
      return assertNever(reason, `Unknown Bypass reason: ${reason}`)
  }
}

export function bypassPushProtection(
  app: IAppActionHost,
  secret: ISecretScanResult,
  reason: BypassReasonType
): Promise<IAPICreatePushProtectionBypassResponse | null> {
  return app.props.dispatcher.createPushProtectionBypass(
    reason,
    secret.id,
    secret.bypassURL
  )
}
