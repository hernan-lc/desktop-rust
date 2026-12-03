import { describe, it, vi, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert'

const replies: Array<{ promptId: string; secret: string | null }> = []
const popups: Array<{
  keyPath: string
  onSubmit: (
    passphrase: string | undefined,
    storePassphrase: boolean
  ) => void
}> = []
const hostKeyPopups: Array<{
  host: string
  fingerprint: string
  onSubmit: (addHost: boolean) => void
}> = []

let registeredHandler:
  | ((prompt: {
      requestId: number | undefined
      promptId: string
      prompt: string
    }) => void)
  | null = null

vi.mock('../../src/backend/client', () => ({
  backend: () => ({
    setAskpassPromptHandler: (handler: typeof registeredHandler) => {
      registeredHandler = handler
    },
    sendAskpassReply: (
      _requestId: number | undefined,
      promptId: string,
      secret: string | null
    ) => {
      replies.push({ promptId, secret })
    },
  }),
}))

const storedPassphrases = new Map<string, string>()
vi.mock('../../src/lib/ssh/ssh-key-passphrase', () => ({
  getSSHKeyPassphrase: async (keyPath: string) =>
    storedPassphrases.get(keyPath) ?? null,
  storeSSHKeyPassphrase: async (keyPath: string, passphrase: string) => {
    storedPassphrases.set(keyPath, passphrase)
  },
  deleteSSHKeyPassphrase: async (keyPath: string) => {
    storedPassphrases.delete(keyPath)
  },
}))

import { installAskpassHandler } from '../../src/lib/ssh/askpass-handler'
import { PopupType } from '../../src/models/popup'

const dispatcher = {
  showPopup: (
    popup:
      | {
          type: PopupType.SSHKeyPassphrase
          keyPath: string
          onSubmit: (
            passphrase: string | undefined,
            storePassphrase: boolean
          ) => void
        }
      | {
          type: PopupType.AddSSHHost
          host: string
          ip: string
          keyType: string
          fingerprint: string
          onSubmit: (addHost: boolean) => void
        }
  ) => {
    if (popup.type === PopupType.AddSSHHost) {
      hostKeyPopups.push({
        host: popup.host,
        fingerprint: popup.fingerprint,
        onSubmit: popup.onSubmit,
      })
    } else {
      popups.push({ keyPath: popup.keyPath, onSubmit: popup.onSubmit })
    }
  },
}

describe('SSH askpass handler', () => {
  beforeEach(() => {
    replies.length = 0
    popups.length = 0
    hostKeyPopups.length = 0
    storedPassphrases.clear()
    installAskpassHandler(dispatcher)
  })
  afterEach(() => {
    registeredHandler = null
  })

  const prompt = (
    text: string,
    promptId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    requestId: number | undefined = 42
  ) => {
    assert.ok(registeredHandler, 'handler registered')
    registeredHandler!({ requestId, promptId, prompt: text })
  }

  it('answers passphrase prompts with the stored passphrase without UI', async () => {
    storedPassphrases.set('/home/user/.ssh/id_ed25519', 'stored-secret')
    prompt("Enter passphrase for key '/home/user/.ssh/id_ed25519':")
    await vi.waitFor(() => assert.equal(replies.length, 1))
    assert.equal(replies[0].secret, 'stored-secret')
    assert.equal(popups.length, 0)
  })

  it('opens the dialog when no passphrase is stored', async () => {
    prompt("Enter passphrase for key '/home/user/.ssh/id_ed25519':")
    await vi.waitFor(() => assert.equal(popups.length, 1))
    assert.equal(popups[0].keyPath, '/home/user/.ssh/id_ed25519')
    assert.equal(replies.length, 0)
    popups[0].onSubmit('typed-secret', false)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].secret, 'typed-secret')
    assert.equal(storedPassphrases.size, 0)
  })

  it('persists the passphrase when the user asks to remember it', async () => {
    prompt("Enter passphrase for key '/home/user/.ssh/id_rsa':")
    await vi.waitFor(() => assert.equal(popups.length, 1))
    popups[0].onSubmit('typed-secret', true)
    assert.equal(replies[0].secret, 'typed-secret')
    await vi.waitFor(() =>
      assert.equal(storedPassphrases.get('/home/user/.ssh/id_rsa'), 'typed-secret')
    )
  })

  it('refuses the prompt when the user cancels the dialog', async () => {
    prompt("Enter passphrase for key '/home/user/.ssh/id_rsa':")
    await vi.waitFor(() => assert.equal(popups.length, 1))
    popups[0].onSubmit(undefined, false)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].secret, null)
  })

  it('drops a stored passphrase that ssh rejects and asks the user', async () => {
    storedPassphrases.set('/home/user/.ssh/id_ed25519', 'wrong-secret')
    // First prompt: the stored secret is supplied.
    prompt(
      "Enter passphrase for key '/home/user/.ssh/id_ed25519':",
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    )
    await vi.waitFor(() => assert.equal(replies.length, 1))
    assert.equal(replies[0].secret, 'wrong-secret')
    // ssh re-prompts within the same operation: the stored secret failed.
    prompt(
      "Enter passphrase for key '/home/user/.ssh/id_ed25519':",
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    )
    await vi.waitFor(() => assert.equal(popups.length, 1))
    assert.equal(
      storedPassphrases.has('/home/user/.ssh/id_ed25519'),
      false,
      'wrong stored passphrase is deleted'
    )
  })

  it('asks the user about unknown host keys and honors acceptance', async () => {
    prompt(
      "The authenticity of host 'git.example.com (192.0.2.1)' can't be established.\nED25519 key fingerprint is SHA256:abc123.\n"
    )
    await vi.waitFor(() => assert.equal(hostKeyPopups.length, 1))
    assert.equal(hostKeyPopups[0].host, 'git.example.com')
    assert.equal(replies.length, 0)
    hostKeyPopups[0].onSubmit(true)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].secret, 'yes')
  })

  it('refuses host-key confirmation when the user declines', async () => {
    prompt(
      "The authenticity of host 'git.example.com (192.0.2.1)' can't be established.\nRSA key fingerprint is SHA256:abc123.\n"
    )
    await vi.waitFor(() => assert.equal(hostKeyPopups.length, 1))
    hostKeyPopups[0].onSubmit(false)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].secret, null)
  })

  it('refuses malformed and password prompts', async () => {
    prompt("user@github.com's password:")
    await vi.waitFor(() => assert.equal(replies.length, 1))
    assert.equal(replies[0].secret, null)
  })

  it('treats key paths with control characters as unparseable', async () => {
    prompt("Enter passphrase for key '/home/user/.ssh/id\ninjected':")
    await vi.waitFor(() => assert.equal(replies.length, 1))
    assert.equal(replies[0].secret, null)
    assert.equal(popups.length, 0)
  })
})
