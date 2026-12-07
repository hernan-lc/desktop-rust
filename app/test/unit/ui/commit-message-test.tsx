import { describe, it } from 'vitest'
import { act } from 'react'
import {
  PreviewFeaturesEnv,
  createAccount,
  createRepository,
  createProps,
  CommitMessage,
  toTestInstance,
  getCopilotButtonProps,
  clickCopilotButton,
  createMountableRepository,
  renderWithCommitModes,
  createCommit,
  getManualFields,
  switchToCopilotMode,
  switchToManualMode,
  assert,
  fireEvent,
  screen,
  Account,
  DefaultCommitMessage,
  Repository,
  WorkingDirectoryFileChange,
  CoAuthorAutocompletionProvider,
  getCommitMode,
  storeCommitMode,
  createTestGitHubUserStore,
  mockMethod,
} from './commit-message-test-support'

describe('CommitMessage', () => {
  it('does not allow cancelling commit message generation when the Copilot SDK is disabled', async () => {
    delete process.env[PreviewFeaturesEnv]

    let cancelCount = 0
    const component = toTestInstance(
      new CommitMessage(
        createProps({
          onCancelGenerateCommitMessage: () => {
            cancelCount++
          },
        })
      )
    )

    const buttonProps = getCopilotButtonProps(component)

    assert.equal(buttonProps.ariaLabel, 'Generating commit details…')
    assert.equal(buttonProps.disabled, true)

    await clickCopilotButton(component)

    assert.equal(cancelCount, 0)
  })

  it('allows cancelling commit message generation when the Copilot SDK is enabled', async () => {
    process.env[PreviewFeaturesEnv] = '1'

    let cancelCount = 0
    const component = toTestInstance(
      new CommitMessage(
        createProps({
          onCancelGenerateCommitMessage: () => {
            cancelCount++
          },
        })
      )
    )

    const buttonProps = getCopilotButtonProps(component)

    assert.equal(buttonProps.ariaLabel, 'Cancel generating commit details')
    assert.equal(buttonProps.disabled, false)

    await clickCopilotButton(component)

    assert.equal(cancelCount, 1)
  })

  describe('commit modes', () => {
    it('does not offer commit modes when Copilot-assisted commits are unavailable', () => {
      storeCommitMode(createMountableRepository(), 'copilot')
      const { requests, props } = renderWithCommitModes({
        onCreateCopilotAssistedCommits: undefined,
      })

      assert.equal(
        screen.queryByRole('button', { name: 'Choose how to commit' }),
        null
      )
      assert.ok(screen.getByRole('combobox', { name: 'Commit summary' }))
      assert.strictEqual(getCommitMode(props.repository), 'copilot')
      assert.strictEqual(requests.length, 0)
    })

    it('does not offer commit modes when the feature is disabled', () => {
      const { rerender } = renderWithCommitModes()
      switchToCopilotMode()
      delete process.env[PreviewFeaturesEnv]

      rerender({})

      assert.equal(
        screen.queryByRole('button', { name: 'Choose how to commit' }),
        null
      )
    })

    it('does not offer commit modes when amending', () => {
      renderWithCommitModes({
        commitToAmend: createCommit(),
      })

      assert.equal(
        screen.queryByRole('button', { name: 'Choose how to commit' }),
        null
      )
    })

    it('defaults to the manual commit mode', () => {
      const { view } = renderWithCommitModes()

      assert.ok(screen.getByRole('button', { name: 'Choose how to commit' }))
      assert.equal(
        getManualFields(view.container).getAttribute('aria-hidden'),
        null
      )
      assert.equal(view.container.querySelector('.copilot-commit-panel'), null)
    })

    it('replaces the commit message fields with Copilot when switching to the Copilot mode', () => {
      const { view, props } = renderWithCommitModes()

      switchToCopilotMode()

      const root = view.container.querySelector('.commit-message-component')
      assert.ok(root?.classList.contains('copilot-commit-mode'))
      assert.equal(
        getManualFields(view.container).getAttribute('aria-hidden'),
        'true'
      )
      assert.ok(view.container.querySelector('.copilot-commit-panel'))
      assert.ok(screen.getByText('Let Copilot write your commits'))
      assert.strictEqual(getCommitMode(props.repository), 'copilot')
      assert.strictEqual(localStorage.getItem('commit-mode'), null)
    })

    it('lets Copilot commit the selected files', () => {
      const { requests, props } = renderWithCommitModes()

      switchToCopilotMode()
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Commit 1 file to main with Copilot',
        })
      )

      assert.equal(requests.length, 1)
      assert.deepStrictEqual(requests[0], {
        files: props.filesSelected,
        trailers: [],
        skipCommitHooks: false,
        signOffCommits: false,
        allowEmptyCommit: false,
      })
    })

    it('does not need a commit summary to commit with Copilot', () => {
      renderWithCommitModes()

      const button = screen.getByRole('button', {
        name: 'Commit 1 file to main',
      })
      assert.equal(button.getAttribute('aria-disabled'), 'true')

      switchToCopilotMode()

      const copilotButton = screen.getByRole('button', {
        name: 'Commit 1 file to main with Copilot',
      })
      assert.equal(copilotButton.getAttribute('aria-disabled'), null)
    })

    it('needs selected files to commit with Copilot', () => {
      storeCommitMode(createMountableRepository(), 'copilot')
      renderWithCommitModes({
        anyFilesSelected: false,
        filesSelected: [],
        filesToBeCommittedCount: 0,
      })

      const button = screen.getByRole('button', {
        name: 'Commit to main with Copilot',
      })
      assert.equal(button.getAttribute('aria-disabled'), 'true')
    })

    it('remembers the commit mode', () => {
      storeCommitMode(createMountableRepository(), 'copilot')
      const { view } = renderWithCommitModes()

      assert.equal(
        getManualFields(view.container).getAttribute('aria-hidden'),
        'true'
      )
      assert.ok(view.container.querySelector('.copilot-commit-panel'))
    })

    it('does not share the chosen commit mode with another repository', () => {
      const first = renderWithCommitModes()
      switchToCopilotMode()
      first.view.unmount()

      const second = renderWithCommitModes({
        repository: new Repository(
          `${process.cwd()}/app`,
          124,
          createRepository().gitHubRepository,
          false
        ),
      })

      assert.strictEqual(
        getManualFields(second.view.container).getAttribute('aria-hidden'),
        null
      )
      assert.strictEqual(
        second.view.container.querySelector('.copilot-commit-panel'),
        null
      )
    })

    it('does not inherit the unreleased global commit mode preference', () => {
      localStorage.setItem('commit-mode', 'copilot')
      const { view } = renderWithCommitModes()

      assert.strictEqual(
        getManualFields(view.container).getAttribute('aria-hidden'),
        null
      )
    })

    it('immediately removes manual fields from keyboard navigation in assisted mode', () => {
      const { view } = renderWithCommitModes()
      switchToCopilotMode()

      assert.ok(getManualFields(view.container).hasAttribute('inert'))
      assert.strictEqual(
        screen.queryByRole('combobox', { name: 'Commit summary' }),
        null
      )
      assert.strictEqual(
        screen.queryByRole('combobox', { name: 'Commit description' }),
        null
      )
    })

    it('does not commit through the keyboard shortcut while busy', () => {
      let commits = 0
      renderWithCommitModes({
        isCommitting: true,
        commitMessage: {
          summary: 'Draft',
          description: 'Keep this draft',
          timestamp: Date.now(),
        },
        onCreateCommit: async () => {
          commits++
          return false
        },
      })

      fireEvent.keyDown(window, {
        key: 'Enter',
        metaKey: __DARWIN__,
        ctrlKey: !__DARWIN__,
      })

      assert.strictEqual(commits, 0)
    })

    it('restores the chosen mode after switching repositories and reconstructing the state cache', () => {
      const first = renderWithCommitModes()
      switchToCopilotMode()
      const firstRepository = first.props.repository
      first.view.unmount()

      const second = renderWithCommitModes({
        repository: new Repository(`${process.cwd()}/app`, 124, null, false),
      })
      assert.ok(screen.getByRole('combobox', { name: 'Commit summary' }))
      second.view.unmount()

      const restored = renderWithCommitModes({
        repository: firstRepository,
      })
      assert.ok(screen.getByText('Let Copilot write your commits'))
      assert.strictEqual(
        screen.queryByRole('combobox', { name: 'Commit summary' }),
        null
      )
      assert.strictEqual(
        restored.cache.get(firstRepository).changesState.commitMode,
        'copilot'
      )
    })

    it('retains the typed manual draft and options when switching modes', () => {
      let persisted = DefaultCommitMessage
      const { view, requests } = renderWithCommitModes({
        allowEmptyCommit: true,
        signOffCommits: true,
        skipCommitHooks: true,
        onPersistCommitMessage: message => {
          persisted = message
        },
      })

      fireEvent.change(
        screen.getByRole('combobox', { name: 'Commit summary' }),
        { target: { value: 'My manual title' } }
      )
      fireEvent.change(
        screen.getByRole('combobox', { name: 'Commit description' }),
        { target: { value: 'My manual description' } }
      )

      switchToCopilotMode()
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Commit 1 file to main with Copilot',
        })
      )
      switchToManualMode()

      const summary = screen.getByRole('combobox', { name: 'Commit summary' })
      assert.ok(summary instanceof HTMLInputElement)
      assert.strictEqual(summary.value, 'My manual title')
      const description = screen.getByRole('combobox', {
        name: 'Commit description',
      })
      assert.ok(description instanceof HTMLTextAreaElement)
      assert.strictEqual(description.value, 'My manual description')
      assert.ok(!getManualFields(view.container).hasAttribute('inert'))
      const exitingPanel = view.container.querySelector(
        '.copilot-commit-panel-container'
      )
      assert.strictEqual(exitingPanel?.getAttribute('aria-hidden'), 'true')
      assert.ok(exitingPanel?.hasAttribute('inert'))
      assert.strictEqual(
        screen
          .queryByText('Let Copilot write your commits')
          ?.closest('[aria-hidden="true"]'),
        exitingPanel
      )
      assert.strictEqual(requests[0].allowEmptyCommit, true)
      assert.strictEqual(requests[0].signOffCommits, true)
      assert.strictEqual(requests[0].skipCommitHooks, true)

      view.unmount()
      assert.strictEqual(persisted.summary, 'My manual title')
      assert.strictEqual(persisted.description, 'My manual description')
    })

    it('uses the repository-owned mode when it changes outside the component', () => {
      const { rerender } = renderWithCommitModes()

      rerender({ commitMode: 'copilot' })
      assert.ok(screen.getByText('Let Copilot write your commits'))
      fireEvent.click(
        screen.getByRole('button', { name: 'Choose how to commit' })
      )
      assert.strictEqual(
        screen
          .getByRole('menuitemradio', { name: /Commit with Copilot/ })
          .getAttribute('aria-checked'),
        'true'
      )

      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
      rerender({ commitMode: 'manual' })
      assert.ok(screen.getByRole('combobox', { name: 'Commit summary' }))
    })

    it('moves focus out of manual fields when the effective mode changes', () => {
      const { rerender } = renderWithCommitModes()
      screen.getByRole('combobox', { name: 'Commit description' }).focus()

      rerender({ commitMode: 'copilot' })

      assert.strictEqual(
        document.activeElement,
        screen.getByRole('button', {
          name: 'Commit 1 file to main with Copilot',
        })
      )
    })

    it('focuses the assisted action instead of a hidden summary for focus requests', () => {
      let focusHandled = 0
      const { rerender } = renderWithCommitModes({
        onCommitMessageFocusSet: () => focusHandled++,
      })
      switchToCopilotMode()
      rerender({ focusCommitMessage: true })

      assert.strictEqual(
        document.activeElement,
        screen.getByRole('button', {
          name: 'Commit 1 file to main with Copilot',
        })
      )
      assert.strictEqual(focusHandled, 1)
    })

    it('supports choosing a mode by keyboard even when the primary action is disabled', () => {
      renderWithCommitModes()
      const dropdown = screen.getByRole('button', {
        name: 'Choose how to commit',
      })
      dropdown.focus()
      fireEvent.keyDown(dropdown, { key: 'ArrowUp' })
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Enter' })

      assert.ok(screen.getByText('Let Copilot write your commits'))
      assert.strictEqual(document.activeElement, dropdown)
      assert.strictEqual(dropdown.getAttribute('aria-expanded'), 'false')
    })

    it('invokes the assisted callback, not manual commits, for the commit shortcut', () => {
      let commits = 0
      const { requests } = renderWithCommitModes({
        onCreateCommit: async () => {
          commits++
          return false
        },
      })
      switchToCopilotMode()
      fireEvent.keyDown(window, {
        key: 'Enter',
        metaKey: __DARWIN__,
        ctrlKey: !__DARWIN__,
      })
      assert.strictEqual(requests.length, 1)
      assert.strictEqual(commits, 0)
    })

    it('keeps the commit shortcut working when the mode dropdown retains focus', () => {
      const { requests } = renderWithCommitModes()
      switchToCopilotMode()
      const dropdown = screen.getByRole('button', {
        name: 'Choose how to commit',
      })
      assert.strictEqual(document.activeElement, dropdown)
      fireEvent.keyDown(dropdown, {
        key: 'Enter',
        metaKey: __DARWIN__,
        ctrlKey: !__DARWIN__,
      })
      assert.strictEqual(requests.length, 1)
      assert.strictEqual(screen.queryByRole('menu'), null)
    })

    it('unmounts the author popover when manual fields become inactive', t => {
      const rectangle = new window.DOMRect(0, 0, 100, 100)
      mockMethod(HTMLElement.prototype, 'getClientRects', () => ({
        0: rectangle,
        length: 1,
        item: (index: number) => (index === 0 ? rectangle : null),
        [Symbol.iterator]: function* () {
          yield rectangle
        },
      }))
      const { view, rerender } = renderWithCommitModes()
      fireEvent.click(
        screen.getByRole('button', {
          name: 'View commit author information',
        })
      )
      assert.ok(view.container.querySelector('.popover-component'))

      rerender({ commitMode: 'copilot' })
      assert.strictEqual(
        view.container.querySelector('.popover-component'),
        null
      )
      rerender({ commitMode: 'manual' })
      assert.strictEqual(
        view.container.querySelector('.popover-component'),
        null
      )
    })

    it('keeps co-author keyboard focus tracking active after an author popover is closed by a mode change', t => {
      const frames = new Map<number, FrameRequestCallback>()
      let frameID = 0
      mockMethod(
        globalThis,
        'requestAnimationFrame',
        (callback: FrameRequestCallback) => {
          frames.set(++frameID, callback)
          return frameID
        }
      )
      mockMethod(globalThis, 'cancelAnimationFrame', (id: number) => {
        frames.delete(id)
      })
      const rectangle = new window.DOMRect(0, 0, 100, 100)
      mockMethod(HTMLElement.prototype, 'getClientRects', () => ({
        0: rectangle,
        length: 1,
        item: (index: number) => (index === 0 ? rectangle : null),
        [Symbol.iterator]: function* () {
          yield rectangle
        },
      }))
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const provider = new CoAuthorAutocompletionProvider(
        createTestGitHubUserStore(),
        repository.gitHubRepository
      )
      mockMethod(provider, 'getAutocompletionItems', async () => [])
      const { view, rerender } = renderWithCommitModes({
        repository,
        autocompletionProviders: [provider],
        showCoAuthoredBy: true,
        coAuthors: [
          {
            kind: 'known',
            name: 'First Author',
            email: 'first@example.com',
            username: 'first',
          },
          {
            kind: 'known',
            name: 'Second Author',
            email: 'second@example.com',
            username: 'second',
          },
        ],
      })
      fireEvent.click(
        screen.getByRole('button', { name: 'View commit author information' })
      )
      assert.ok(view.container.querySelector('.popover-component'))
      rerender({ commitMode: 'copilot' })

      const input = screen.getByRole('combobox', { name: /Co-Authors/ })
      act(() => input.focus())
      const container = input.closest('.focus-container')
      assert.ok(container?.classList.contains('focus-within'))
      const pendingFrames = [...frames.values()]
      frames.clear()
      for (const callback of pendingFrames) {
        callback(performance.now())
      }
      fireEvent.keyDown(input, { key: 'ArrowLeft' })
      assert.strictEqual(
        document.activeElement,
        screen.getByRole('option', { name: /Second Author/ })
      )
    })

    it('keeps an assisted preference but falls back to manual when amending', () => {
      const { props, rerender, requests } = renderWithCommitModes()
      switchToCopilotMode()
      rerender({ commitToAmend: createCommit() })

      assert.ok(screen.getByRole('combobox', { name: 'Commit summary' }))
      assert.strictEqual(
        screen.queryByRole('button', { name: 'Choose how to commit' }),
        null
      )
      assert.strictEqual(getCommitMode(props.repository), 'copilot')
      assert.strictEqual(requests.length, 0)

      rerender({ commitToAmend: null })
      assert.ok(screen.getByText('Let Copilot write your commits'))
    })

    it('keeps tutorials manual even if an assisted callback is provided', () => {
      const repository = new Repository(
        process.cwd(),
        123,
        null,
        false,
        null,
        {},
        true
      )
      storeCommitMode(repository, 'copilot')
      renderWithCommitModes({ repository })

      assert.ok(screen.getByRole('combobox', { name: 'Commit summary' }))
      assert.strictEqual(
        screen.queryByRole('button', { name: 'Choose how to commit' }),
        null
      )
    })

    it('does not offer assisted commits without Copilot access or authentication', () => {
      const account = createAccount()
      const unavailableAccounts = [
        [],
        [Account.anonymous()],
        [account.withToken('')],
        [
          new Account(
            account.login,
            account.endpoint,
            account.token,
            [],
            '',
            account.id,
            account.name,
            'free',
            account.copilotEndpoint,
            false,
            account.features
          ),
        ],
        [
          new Account(
            account.login,
            account.endpoint,
            account.token,
            [],
            '',
            account.id,
            account.name,
            'free',
            account.copilotEndpoint,
            true,
            []
          ),
        ],
      ]
      for (const accounts of unavailableAccounts) {
        const { view } = renderWithCommitModes({
          commitMode: 'copilot',
          accounts,
        })
        assert.ok(screen.getByRole('combobox', { name: 'Commit summary' }))
        assert.strictEqual(
          screen.queryByRole('button', { name: 'Choose how to commit' }),
          null
        )
        view.unmount()
      }
    })

    it('does not mistake manual message generation for assisted progress', () => {
      const { rerender } = renderWithCommitModes({ commitMode: 'copilot' })

      rerender({ isGeneratingCommitMessage: true })
      assert.strictEqual(screen.queryByText('Copilot is on it…'), null)
      assert.ok(screen.getByText('Let Copilot write your commits'))

      rerender({ isCreatingCopilotAssistedCommits: true })
      assert.ok(screen.getByText('Copilot is on it…'))
    })

    for (const busyState of [
      { isCommitting: true },
      { isGeneratingCommitMessage: true },
      { isCreatingCopilotAssistedCommits: true },
    ]) {
      it(`locks mode, options and execution while ${
        Object.keys(busyState)[0]
      }`, () => {
        const { rerender, requests } = renderWithCommitModes({
          commitMode: 'copilot',
        })
        const dropdown = screen.getByRole('button', {
          name: 'Choose how to commit',
        })
        fireEvent.click(dropdown)
        assert.ok(screen.getByRole('menu'))

        rerender(busyState)
        assert.strictEqual(screen.queryByRole('menu'), null)
        assert.strictEqual(dropdown.getAttribute('aria-disabled'), 'true')
        fireEvent.keyDown(dropdown, { key: 'ArrowDown' })
        fireEvent.click(dropdown)
        assert.strictEqual(screen.queryByRole('menu'), null)

        const optionsButton = screen.getByRole('button', {
          name: 'Configure commit options',
        })
        assert.ok(optionsButton.closest('.copilot-commit-panel'))
        assert.strictEqual(optionsButton.getAttribute('aria-disabled'), 'true')
        fireEvent.click(
          screen.getByRole('button', {
            name: /(?:Commit|Committing) 1 file to main with Copilot/,
          })
        )
        fireEvent.keyDown(window, {
          key: 'Enter',
          metaKey: __DARWIN__,
          ctrlKey: !__DARWIN__,
        })
        assert.strictEqual(requests.length, 0)
      })
    }

    it('dispatches one empty-commit request without selected files', () => {
      const { requests } = renderWithCommitModes({
        commitMode: 'copilot',
        anyFilesSelected: false,
        filesSelected: [],
        filesToBeCommittedCount: 0,
        allowEmptyCommit: true,
      })
      assert.ok(screen.getByText('Create an empty commit'))
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Commit to main with Copilot',
        })
      )
      assert.strictEqual(requests.length, 1)
      assert.deepStrictEqual(requests[0].files, [])
      assert.strictEqual(requests[0].allowEmptyCommit, true)
    })

    it('keeps ordinary manual commit-message generation available without assisted execution', () => {
      const generated = new Array<{
        readonly files: ReadonlyArray<WorkingDirectoryFileChange>
        readonly override: boolean
      }>()
      const { props } = renderWithCommitModes({
        onCreateCopilotAssistedCommits: undefined,
        onGenerateCommitMessage: (files, override) =>
          generated.push({ files, override }),
      })
      fireEvent.change(
        screen.getByRole('combobox', { name: 'Commit summary' }),
        { target: { value: 'Manual title' } }
      )
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Generate commit message with Copilot',
        })
      )
      assert.deepStrictEqual(generated, [
        {
          files: props.filesSelected,
          override: true,
        },
      ])
      assert.strictEqual(
        screen.queryByRole('button', { name: 'Choose how to commit' }),
        null
      )
    })
  })
})
