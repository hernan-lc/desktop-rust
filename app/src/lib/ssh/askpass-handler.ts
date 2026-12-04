import { PopupType } from '../../models/popup'
import { backend } from '../../backend/client'
import { parseAddSSHHostPrompt } from './ssh'
import {
  getSSHKeyPassphrase,
  storeSSHKeyPassphrase,
  deleteSSHKeyPassphrase,
} from './ssh-key-passphrase'
import {
  getSSHUserPassword,
  storeSSHUserPassword,
  deleteSSHUserPassword,
} from './ssh-user-password'

/**
 * Interactive SSH askpass flow.
 *
 * The host broker forwards ssh passphrase prompts to the owning renderer
 * request. This module answers them: stored passphrases are supplied
 * silently, anything else opens the passphrase dialog. Wrong stored
 * passphrases self-correct — when ssh re-prompts for the same key within one
 * operation the previous answer failed, so it is dropped and the user is
 * asked instead of looping on the stored secret.
 *
 * Host-key confirmation prompts reach the user through the existing
 * AddSSHHost dialog unless the host broker already recognized a binary-pinned
 * GitHub fingerprint — pins never involve renderer-controlled code in the
 * silent-acceptance path. Password-authentication prompts follow the same
 * stored-or-asked flow as passphrases through the existing SSHUserPassword
 * dialog. Unrecognized prompt shapes are refused: ssh then fails exactly
 * as it did before the broker existed, never with a silently weakened
 * policy.
 */

/** Minimal surface the handler needs from the popup dispatcher. */
export interface IAskpassPopupDispatcher {
  readonly showPopup: (
    popup:
      | {
          readonly type: PopupType.SSHKeyPassphrase
          readonly keyPath: string
          readonly onSubmit: (
            passphrase: string | undefined,
            storePassphrase: boolean
          ) => void
        }
      | {
          readonly type: PopupType.AddSSHHost
          readonly host: string
          readonly ip: string
          readonly keyType: string
          readonly fingerprint: string
          readonly onSubmit: (addHost: boolean) => void
        }
      | {
          readonly type: PopupType.SSHUserPassword
          readonly username: string
          readonly onSubmit: (
            password: string | undefined,
            storePassword: boolean
          ) => void
        }
  ) => void
}

const passphrasePrompt = /^Enter passphrase for key '([^']{1,4096})':\s*$/

function parsePassphraseKeyPath(prompt: string): string | null {
  const match = passphrasePrompt.exec(prompt)
  if (match === null) {
    return null
  }
  const keyPath = match[1]
  // Control characters never appear in real key paths and would only serve
  // terminal-injection attempts through the dialog label.
  if (/[\r\n\0]/.test(keyPath)) {
    return null
  }
  return keyPath
}

// OpenSSH password-authentication askpass prompt: `user@host's password: `.
// The user@host part never contains quotes in practice; control characters
// would only serve terminal-injection through the dialog label.
const passwordPrompt = /^([^'\r\n\0]{1,1024})'s password:\s*$/

function parsePasswordPromptUser(prompt: string): string | null {
  const match = passwordPrompt.exec(prompt)
  return match === null ? null : match[1]
}

export function installAskpassHandler(dispatcher: IAskpassPopupDispatcher) {
  // Answers supplied per operation+key, so a repeated prompt means the last
  // answer was wrong. Bounded defensively; entries die with their operations
  // and the map never outlives a renderer session.
  const answers = new Map<string, number>()

  backend().setAskpassPromptHandler(({ requestId, promptId, prompt }) => {
    const reply = (secret: string | null) =>
      backend().sendAskpassReply(requestId, promptId, secret)

    void handlePrompt(prompt, requestId, reply, dispatcher, answers).catch(
      error => {
        log.error('Askpass prompt handling failed:', error)
        reply(null)
      }
    )
  })
}

async function handlePrompt(
  prompt: string,
  requestId: number | undefined,
  reply: (secret: string | null) => void,
  dispatcher: IAskpassPopupDispatcher,
  answers: Map<string, number>
): Promise<void> {
  const keyPath = parsePassphraseKeyPath(prompt)
  if (keyPath === null) {
    const hostKey = parseAddSSHHostPrompt(prompt)
    if (hostKey === null) {
      const user = parsePasswordPromptUser(prompt)
      if (user === null) {
        // Unrecognized prompt shapes stay refused: ssh then fails exactly
        // as it did before the broker existed.
        reply(null)
        return
      }
      await handlePasswordPrompt(user, requestId, reply, dispatcher, answers)
      return
    }
    // GitHub's pinned fingerprints never reach the renderer: the host broker
    // answers them itself. Everything here is an unknown or non-GitHub host,
    // so the user — and only the user — decides whether to trust it.
    dispatcher.showPopup({
      type: PopupType.AddSSHHost,
      host: hostKey.host,
      ip: hostKey.ip,
      keyType: hostKey.keyType,
      fingerprint: hostKey.fingerprint,
      onSubmit: addHost => reply(addHost ? 'yes' : null),
    })
    return
  }

  const operationKey = `${requestId ?? 'wry'}`
  const answerKey = `${operationKey}:${keyPath}`
  if (answers.size >= 4096) {
    answers.clear()
  }
  const attempt = answers.get(answerKey) ?? 0

  if (attempt === 0) {
    const stored = await getSSHKeyPassphrase(keyPath)
    if (stored !== null && stored !== undefined) {
      answers.set(answerKey, 1)
      reply(stored)
      return
    }
  } else {
    // ssh re-prompted for a key already answered in this operation: the
    // answer was wrong. Drop it so the user — not the stale secret — answers.
    await deleteSSHKeyPassphrase(keyPath)
  }

  dispatcher.showPopup({
    type: PopupType.SSHKeyPassphrase,
    keyPath,
    onSubmit: (passphrase, storePassphrase) => {
      if (passphrase === undefined) {
        reply(null)
        return
      }
      answers.set(answerKey, attempt + 1)
      if (storePassphrase) {
        void storeSSHKeyPassphrase(keyPath, passphrase)
      }
      reply(passphrase)
    },
  })
}

async function handlePasswordPrompt(
  user: string,
  requestId: number | undefined,
  reply: (secret: string | null) => void,
  dispatcher: IAskpassPopupDispatcher,
  answers: Map<string, number>
): Promise<void> {
  const operationKey = `${requestId ?? 'wry'}`
  const answerKey = `${operationKey}:password:${user}`
  if (answers.size >= 4096) {
    answers.clear()
  }
  const attempt = answers.get(answerKey) ?? 0

  if (attempt === 0) {
    const stored = await getSSHUserPassword(user)
    if (stored !== null && stored !== undefined) {
      answers.set(answerKey, 1)
      reply(stored)
      return
    }
  } else {
    // ssh re-prompted for a user already answered in this operation: the
    // answer was wrong. Drop it so the user — not the stale secret — answers.
    await deleteSSHUserPassword(user)
  }

  dispatcher.showPopup({
    type: PopupType.SSHUserPassword,
    username: user,
    onSubmit: (password, storePassword) => {
      if (password === undefined) {
        reply(null)
        return
      }
      answers.set(answerKey, attempt + 1)
      if (storePassword) {
        void storeSSHUserPassword(user, password)
      }
      reply(password)
    },
  })
}
