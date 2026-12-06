import { describe, it, vi, type TestContext } from 'vitest'
import {
  AddCoAuthorsLabel,
  AllowEmptyLabel,
  SignOffLabel,
  SkipHooksLabel,
  createMountableRepository,
  renderWithCommitModes,
  createCommit,
  switchToCopilotMode,
  switchToManualMode,
  assert,
  fireEvent,
  screen,
  waitFor,
  within,
  DefaultCommitMessage,
  Repository,
  CoAuthorAutocompletionProvider,
  CommitOptions,
  AssistedCommitRunState,
  ErrorWithMetadata,
  getCommitMode,
  storeCommitMode,
  createTestGitHubUserStore,
  mockMethod,
} from './commit-message-test-support'
import { IMenuItem } from '../../../src/lib/menu-item'

const contextMenuMock = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('../../../src/ui/lib/browser-context-menu', () => ({
  showBrowserContextMenu: (items: ReadonlyArray<IMenuItem>) =>
    contextMenuMock.invoke(items),
}))

describe('CommitMessage', () => {
  describe('commit modes', () => {
    function captureOptionsMenu(t: TestContext) {
      const menus = new Array<ReadonlyArray<IMenuItem>>()
      let selectedLabel: string | null = null
      mockMethod(
        contextMenuMock,
        'invoke',
        async (items: ReadonlyArray<IMenuItem>) => {
          menus.push(items)
          const index = items.findIndex(item => item.label === selectedLabel)
          return index < 0 ? null : [index]
        }
      )
      return {
        menus,
        select: (label: string) => {
          selectedLabel = label
          fireEvent.click(
            screen.getByRole('button', {
              name: 'Configure commit options',
            })
          )
        },
      }
    }

    it('places the single assisted options control inside the Copilot panel', () => {
      const { view } = renderWithCommitModes({ commitMode: 'copilot' })
      const button = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      const panel = view.container.querySelector('.copilot-commit-panel')
      assert.ok(panel)
      assert.ok(panel.contains(button))
      assert.strictEqual(button.getAttribute('aria-haspopup'), 'menu')
      assert.strictEqual(
        screen.getAllByRole('button', {
          name: 'Configure commit options',
        }).length,
        1
      )
      assert.strictEqual(
        view.container.querySelector(
          '.commit-message-component > .assisted-commit-options'
        ),
        null
      )
    })

    const panelRunCases: ReadonlyArray<
      readonly [AssistedCommitRunState, boolean, boolean, string, boolean]
    > = [
      [
        { kind: 'analyzing', runId: 'run', cancelRequested: false },
        true,
        true,
        'Cancel',
        false,
      ],
      [
        {
          kind: 'committing',
          runId: 'run',
          index: 1,
          total: 3,
          title: 'Exact generated title',
          cancelRequested: false,
        },
        true,
        true,
        'Cancel',
        false,
      ],
      [{ kind: 'rolling-back', runId: 'run' }, true, true, 'Cancel', true],
      [
        {
          kind: 'preparing-push',
          runId: 'run',
          cancelRequested: false,
          canCancel: true,
        },
        true,
        true,
        'Cancel',
        false,
      ],
      ...([false, true] as const).map(
        settling =>
          [
            {
              kind: 'push-error',
              runId: 'push-run',
              attempted: true,
              settling,
              error: new ErrorWithMetadata(
                new Error('Actual push rejection'),
                {}
              ),
            },
            false,
            settling,
            'Retry push',
            settling,
          ] as const
      ),
      ...(['recovery', 'refresh', null] as const).map(
        retry =>
          [
            {
              kind: 'error',
              runId: 'run',
              retry,
              settling: false,
              selectionNeedsReview: true,
              error: new ErrorWithMetadata(
                new Error('Selected changes need attention'),
                {}
              ),
            },
            false,
            retry !== null,
            retry === null
              ? 'Dismiss'
              : retry === 'recovery'
                ? 'Retry rollback'
                : 'Retry refresh',
            false,
          ] as const
      ),
    ]

    for (const [
      state,
      working,
      gearDisabled,
      action,
      actionDisabled,
    ] of panelRunCases) {
      it(`keeps the panel gear and ${action} wired during ${state.kind}${
        state.kind === 'error' ? `/${state.retry}` : ''
      }`, t => {
        let acted = 0
        const menu = mockMethod(contextMenuMock, 'invoke', async () => null)
        const { view } = renderWithCommitModes({
          commitMode: 'copilot',
          isCreatingCopilotAssistedCommits: working,
          assistedCommitState: state,
          onCancelCopilotAssistedCommits: () => acted++,
          onRetryCopilotAssistedCommitRecovery: () => acted++,
          onRetryCopilotAssistedCommitPush: () => acted++,
          onDismissCopilotAssistedCommitError: () => acted++,
          onAssistedCommitErrorDetails: () => {},
        })
        const gear = screen.getByRole('button', {
          name: 'Configure commit options',
        })
        const panel = view.container.querySelector(
          '.copilot-commit-panel.with-options'
        )
        assert.ok(panel !== null && panel.contains(gear))
        assert.strictEqual(gear.closest('[aria-hidden="true"]'), null)
        assert.strictEqual(
          view.container.querySelector(
            '.commit-message-component > .assisted-commit-options'
          ),
          null
        )
        assert.strictEqual(
          gear.getAttribute('aria-disabled') === 'true',
          gearDisabled
        )
        fireEvent.click(gear)
        assert.strictEqual(menu.mock.calls.length, gearDisabled ? 0 : 1)
        const runAction = screen.getByRole('button', {
          name: action,
          exact: true,
        })
        assert.ok(panel.contains(runAction))
        assert.strictEqual(
          runAction.getAttribute('aria-disabled') === 'true',
          actionDisabled
        )
        fireEvent.click(runAction)
        assert.strictEqual(acted, actionDisabled ? 0 : 1)
        assert.strictEqual(
          screen.queryByRole('combobox', { name: 'Commit summary' }),
          null
        )
        if (state.kind === 'committing') {
          assert.ok(
            screen.getByText('Exact generated title', {
              selector: '.commit-title',
            })
          )
        }
        if (state.kind === 'error' || state.kind === 'push-error') {
          assert.ok(panel.contains(screen.getByRole('alert')))
          assert.ok(screen.getByRole('button', { name: 'Details' }))
        }
      })
    }

    it('keeps the panel gear disabled during pushing without exposing rollback Cancel', t => {
      const menu = mockMethod(contextMenuMock, 'invoke', async () => null)
      const { view } = renderWithCommitModes({
        commitMode: 'copilot',
        isCreatingCopilotAssistedCommits: true,
        assistedCommitState: {
          kind: 'pushing',
          runId: 'push-run',
          phase: 'push',
          progress: null,
        },
      })
      const gear = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      const panel = view.container.querySelector(
        '.copilot-commit-panel.with-options'
      )
      assert.ok(panel?.contains(gear))
      assert.strictEqual(gear.getAttribute('aria-disabled'), 'true')
      fireEvent.click(gear)
      assert.strictEqual(menu.mock.calls.length, 0)
      assert.strictEqual(screen.queryByRole('button', { name: 'Cancel' }), null)
      assert.ok(screen.getByText('Pushing commits…', { selector: '.title' }))
    })

    it('restores summary focus when leaving the focused panel options control', () => {
      const { rerender } = renderWithCommitModes({ commitMode: 'copilot' })
      const button = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      button.focus()
      rerender({ commitMode: 'manual' })
      assert.strictEqual(
        document.activeElement,
        screen.getByRole('combobox', { name: 'Commit summary' })
      )
      assert.ok(button.closest('[inert][aria-hidden="true"]'))
      const manual = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      assert.ok(manual.closest('.manual-commit-fields .action-bar'))
      assert.notStrictEqual(manual, button)
    })

    it('restores manual focus when assisted execution becomes unavailable while options are focused', () => {
      const { rerender } = renderWithCommitModes({ commitMode: 'copilot' })
      screen.getByRole('button', { name: 'Configure commit options' }).focus()
      rerender({ onCreateCopilotAssistedCommits: undefined })
      const summary = screen.getByRole('combobox', { name: 'Commit summary' })
      assert.strictEqual(document.activeElement, summary)
      const options = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      assert.ok(options.closest('.manual-commit-fields .action-bar'))
      assert.strictEqual(options.closest('[inert]'), null)
    })

    it('keeps panel options inert and hidden to assistive technology while exiting', () => {
      const { view, rerender } = renderWithCommitModes({
        commitMode: 'copilot',
      })
      rerender({ commitMode: 'manual' })
      const panel = view.container.querySelector('.copilot-commit-panel')
      assert.ok(panel)
      const exitingOptions = panel.querySelector('.commit-options-button')
      assert.ok(exitingOptions)
      assert.ok(exitingOptions.closest('[inert][aria-hidden="true"]'))
      const visible = screen.getAllByRole('button', {
        name: 'Configure commit options',
      })
      assert.strictEqual(visible.length, 1)
      assert.ok(visible[0].closest('.manual-commit-fields .action-bar'))
    })

    it('exposes co-authors and every existing option through the compact assisted options control', async t => {
      const { menus, select } = captureOptionsMenu(t)
      const updates = new Array<Partial<CommitOptions>>()
      const coAuthorToggles = new Array<boolean>()
      const { props } = renderWithCommitModes({
        commitMode: 'copilot',
        onUpdateCommitOptions: (repository, options) => {
          assert.strictEqual(repository, props.repository)
          updates.push(options)
        },
        onShowCoAuthoredByChanged: show => coAuthorToggles.push(show),
      })
      assert.ok(
        screen
          .getByRole('button', {
            name: 'Configure commit options',
          })
          .closest('.copilot-commit-panel')
      )
      select(AddCoAuthorsLabel)
      await waitFor(() => assert.deepStrictEqual(coAuthorToggles, [true]))
      assert.deepStrictEqual(
        menus[0]
          .filter(item => item.type !== 'separator')
          .map(item => item.label),
        [AddCoAuthorsLabel, SkipHooksLabel, SignOffLabel, AllowEmptyLabel]
      )

      for (const label of [SkipHooksLabel, SignOffLabel, AllowEmptyLabel]) {
        select(label)
      }
      await waitFor(() =>
        assert.deepStrictEqual(updates, [
          { skipCommitHooks: true },
          { signOffCommits: true },
          { allowEmptyCommit: true },
        ])
      )
      assert.strictEqual(
        screen.queryByRole('button', {
          name: 'Generate commit message with Copilot',
        }),
        null
      )
    })

    it('preserves checked options and manual action-bar behavior when moving the gear into the panel', async t => {
      const { menus, select } = captureOptionsMenu(t)
      const updates = new Array<Partial<CommitOptions>>()
      renderWithCommitModes({
        skipCommitHooks: true,
        signOffCommits: true,
        allowEmptyCommit: true,
        onUpdateCommitOptions: (_repository, options) => updates.push(options),
      })
      const manual = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      assert.ok(manual.closest('.manual-commit-fields .action-bar'))
      select(SignOffLabel)
      await waitFor(() =>
        assert.deepStrictEqual(updates, [{ signOffCommits: false }])
      )
      assert.deepStrictEqual(
        menus[0].map(item => ({ label: item.label, checked: item.checked })),
        [SkipHooksLabel, SignOffLabel, AllowEmptyLabel].map(label => ({
          label,
          checked: true,
        }))
      )
      switchToCopilotMode()
      const assisted = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      assert.ok(assisted.closest('.copilot-commit-panel'))
      assert.strictEqual(assisted.childElementCount, 1)
      assert.strictEqual(
        assisted.firstElementChild?.tagName.toLowerCase(),
        'svg'
      )
      select(SignOffLabel)
      await waitFor(() => assert.strictEqual(menus.length, 2))
      assert.deepStrictEqual(
        menus[1]
          .filter(
            item =>
              item.type === 'checkbox' && item.label !== 'Push after committing'
          )
          .map(item => ({ label: item.label, checked: item.checked })),
        [SkipHooksLabel, SignOffLabel, AllowEmptyLabel].map(label => ({
          label,
          checked: true,
        }))
      )
      switchToManualMode()
      assert.strictEqual(
        screen.getByRole('button', { name: 'Configure commit options' }),
        manual
      )
    })

    it('uses joined form styling only while the co-author input is actually rendered', () => {
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const provider = new CoAuthorAutocompletionProvider(
        createTestGitHubUserStore(),
        repository.gitHubRepository
      )
      const { view, rerender } = renderWithCommitModes({
        repository,
        commitMode: 'copilot',
        autocompletionProviders: [provider],
      })
      const form = view.container.querySelector('.commit-message-component')
      assert.ok(form)
      assert.strictEqual(form.classList.contains('with-co-authors'), false)
      assert.strictEqual(
        screen.queryByRole('combobox', { name: /Co-Authors/ }),
        null
      )

      rerender({ showCoAuthoredBy: true })
      assert.strictEqual(form.classList.contains('with-co-authors'), true)
      assert.ok(screen.getByRole('combobox', { name: /Co-Authors/ }))

      rerender({ showCoAuthoredBy: true, autocompletionProviders: [] })
      assert.strictEqual(
        screen.queryByRole('combobox', { name: /Co-Authors/ }),
        null
      )
      assert.strictEqual(form.classList.contains('with-co-authors'), false)

      rerender({ showCoAuthoredBy: false })
      assert.strictEqual(form.classList.contains('with-co-authors'), false)
      assert.strictEqual(
        screen.queryByRole('combobox', { name: /Co-Authors/ }),
        null
      )

      rerender({
        showCoAuthoredBy: true,
        repository: new Repository(repository.path, repository.id, null, false),
      })
      assert.strictEqual(form.classList.contains('with-co-authors'), false)
      assert.strictEqual(
        screen.queryByRole('combobox', { name: /Co-Authors/ }),
        null
      )
    })

    it('exposes the repository push choice as an assisted-only checkbox and freezes it while busy', async t => {
      const { menus, select } = captureOptionsMenu(t)
      const choices: boolean[] = []
      const { view, rerender } = renderWithCommitModes({
        commitMode: 'copilot',
        pushAfterAssistedCommit: true,
        onPushAfterAssistedCommitChanged: enabled => choices.push(enabled),
      })
      select('Push after committing')
      await waitFor(() => assert.deepStrictEqual(choices, [false]))
      const item = menus[0].find(item => item.label === 'Push after committing')
      assert.ok(item)
      assert.strictEqual(item.type, 'checkbox')
      assert.strictEqual(item.checked, true)
      assert.ok(
        view.container
          .querySelector('.copilot-commit-panel.with-options')
          ?.contains(
            screen.getByRole('button', { name: 'Configure commit options' })
          )
      )
      rerender({ isCreatingCopilotAssistedCommits: true })
      const button = screen.getByRole('button', {
        name: 'Configure commit options',
      })
      assert.strictEqual(button.getAttribute('aria-disabled'), 'true')
      fireEvent.click(button)
      assert.strictEqual(menus.length, 1)
      rerender({
        commitMode: 'manual',
        isCreatingCopilotAssistedCommits: false,
      })
      select('Push after committing')
      await waitFor(() => assert.strictEqual(menus.length, 2))
      assert.strictEqual(
        menus[1].some(item => item.label === 'Push after committing'),
        false
      )
      assert.deepStrictEqual(choices, [false])
    })

    it('keeps push retry reachable with no selection, manual preference, and no AI account', async () => {
      let retried = 0
      let generated = 0
      renderWithCommitModes({
        commitMode: 'manual',
        accounts: [],
        repositoryAccount: null,
        anyFilesSelected: false,
        filesSelected: [],
        assistedCommitState: {
          kind: 'push-error',
          runId: 'push-run',
          error: new ErrorWithMetadata(new Error('Actual push rejection'), {}),
          attempted: true,
          settling: false,
        },
        onRetryCopilotAssistedCommitPush: () => retried++,
        onCreateCopilotAssistedCommits: () => generated++,
      })
      assert.ok(screen.getByRole('alert'))
      assert.strictEqual(screen.queryByText('Actual push rejection'), null)
      assert.ok(
        screen.getByText('All commits from this run were kept locally.')
      )
      fireEvent.click(screen.getByRole('button', { name: 'Retry push' }))
      assert.strictEqual(retried, 1)
      assert.strictEqual(generated, 0)
      assert.strictEqual(
        screen.queryByRole('button', { name: 'Retry rollback' }),
        null
      )
    })

    it('keeps acknowledged push errors and Dismiss visible without changing Manual preference or requiring AI', () => {
      const repository = createMountableRepository()
      storeCommitMode(repository, 'manual')
      let dismissed = 0
      let details = 0
      const { rerender } = renderWithCommitModes({
        repository,
        commitMode: 'manual',
        accounts: [],
        repositoryAccount: null,
        anyFilesSelected: false,
        filesSelected: [],
        assistedCommitState: {
          kind: 'error',
          runId: 'acknowledged-push',
          error: new ErrorWithMetadata(
            new Error('Actual stale refresh refusal'),
            {}
          ),
          pushed: true,
          retry: null,
          selectionNeedsReview: false,
          settling: false,
        },
        onDismissCopilotAssistedCommitError: () => dismissed++,
        onAssistedCommitErrorDetails: () => details++,
      })
      assert.ok(screen.getByRole('alert'))
      assert.strictEqual(
        screen.queryByText('Actual stale refresh refusal'),
        null
      )
      assert.ok(screen.getByText('Commits pushed'))
      fireEvent.click(screen.getByRole('button', { name: 'Details' }))
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      assert.strictEqual(details, 1)
      assert.strictEqual(dismissed, 1)
      assert.strictEqual(getCommitMode(repository), 'manual')
      rerender({ assistedCommitState: { kind: 'idle' } })
      assert.ok(screen.getByRole('combobox', { name: 'Commit summary' }))
      assert.strictEqual(getCommitMode(repository), 'manual')
    })

    it('keeps co-author editing reachable and includes trailers and options in assisted requests', () => {
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const provider = new CoAuthorAutocompletionProvider(
        createTestGitHubUserStore(),
        repository.gitHubRepository
      )
      const { rerender, requests } = renderWithCommitModes({
        repository,
        autocompletionProviders: [provider],
        showCoAuthoredBy: true,
        coAuthors: [
          {
            kind: 'known',
            name: 'Mona Lisa',
            email: 'mona@example.com',
            username: 'mona',
          },
        ],
        skipCommitHooks: true,
        signOffCommits: true,
      })
      const coAuthorsInput = screen.getByRole('combobox', {
        name: /Co-Authors/,
      })
      switchToCopilotMode()
      assert.strictEqual(
        screen.getByRole('combobox', { name: /Co-Authors/ }),
        coAuthorsInput
      )
      assert.strictEqual(coAuthorsInput.closest('.copilot-commit-panel'), null)
      const panel =
        coAuthorsInput.parentElement?.parentElement?.parentElement?.querySelector(
          '.copilot-commit-panel'
        )
      assert.ok(panel)
      assert.ok(
        panel.compareDocumentPosition(coAuthorsInput) &
          Node.DOCUMENT_POSITION_FOLLOWING
      )
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Commit 1 file to main with Copilot',
        })
      )
      assert.deepStrictEqual(requests[0].trailers, [
        {
          token: 'Co-Authored-By',
          value: 'Mona Lisa <mona@example.com>',
        },
      ])
      assert.strictEqual(requests[0].skipCommitHooks, true)
      assert.strictEqual(requests[0].signOffCommits, true)

      rerender({ isCreatingCopilotAssistedCommits: true })
      assert.ok(coAuthorsInput instanceof HTMLInputElement)
      assert.strictEqual(coAuthorsInput.readOnly, true)
    })

    it('preserves option availability for local repositories and contexts without empty commits', async t => {
      const { menus, select } = captureOptionsMenu(t)
      renderWithCommitModes({
        repository: new Repository(process.cwd(), 123, null, false),
        commitMode: 'copilot',
        showAllowEmptyCommitOption: false,
      })
      select(AddCoAuthorsLabel)
      await waitFor(() => assert.strictEqual(menus.length, 1))
      assert.strictEqual(menus[0][0].enabled, false)
      assert.strictEqual(
        menus[0].some(item => item.label === AllowEmptyLabel),
        false
      )
    })

    it('rejects an option selection if the operation becomes busy while the native menu is open', async t => {
      let resolveSelection:
        | ((indices: ReadonlyArray<number> | null) => void)
        | null = null
      const selection = new Promise<ReadonlyArray<number> | null>(resolve => {
        resolveSelection = resolve
      })
      const updates = new Array<Partial<CommitOptions>>()
      let signOffIndex = -1
      mockMethod(
        contextMenuMock,
        'invoke',
        (items: ReadonlyArray<IMenuItem>) => {
          signOffIndex = items.findIndex(item => item.label === SignOffLabel)
          return selection
        }
      )
      const { rerender } = renderWithCommitModes({
        commitMode: 'copilot',
        onUpdateCommitOptions: (_repository, options) => updates.push(options),
      })
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Configure commit options',
        })
      )
      assert.ok(signOffIndex >= 0)
      rerender({ isCreatingCopilotAssistedCommits: true })
      assert.ok(resolveSelection)
      const finishSelection: (indices: ReadonlyArray<number> | null) => void =
        resolveSelection
      finishSelection([signOffIndex])
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepStrictEqual(updates, [])
    })

    it('disables co-author removal by mouse and keyboard while assisted commits are busy', () => {
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const authorUpdates = new Array<ReadonlyArray<unknown>>()
      const { rerender } = renderWithCommitModes({
        repository,
        commitMode: 'copilot',
        autocompletionProviders: [
          new CoAuthorAutocompletionProvider(
            createTestGitHubUserStore(),
            repository.gitHubRepository
          ),
        ],
        showCoAuthoredBy: true,
        coAuthors: [
          {
            kind: 'known',
            name: 'Mona Lisa',
            email: 'mona@example.com',
            username: 'mona',
          },
        ],
        onCoAuthorsUpdated: authors => authorUpdates.push(authors),
      })
      rerender({ isCreatingCopilotAssistedCommits: true })
      const author = screen.getByRole('option', { name: /Mona Lisa/ })
      const remove = within(author).getByRole('button')
      assert.ok(remove instanceof HTMLButtonElement)
      assert.strictEqual(remove.disabled, true)
      fireEvent.click(remove)
      author.focus()
      fireEvent.keyDown(author, { key: 'Delete' })
      assert.deepStrictEqual(authorUpdates, [])
      assert.strictEqual(screen.queryByText(/^Removed mona/), null)
      assert.ok(screen.getByRole('option', { name: /Mona Lisa/ }))
    })

    it('cancels a queued description scroll check on unmount', t => {
      let lastFrameID = 0
      const frames = mockMethod(
        globalThis,
        'requestAnimationFrame',
        () => ++lastFrameID
      )
      const cancel = mockMethod(globalThis, 'cancelAnimationFrame', () => {})
      const { view } = renderWithCommitModes()
      const beforeScroll = frames.mock.calls.length
      fireEvent.scroll(
        screen.getByRole('combobox', {
          name: 'Commit description',
        })
      )
      assert.strictEqual(frames.mock.calls.length, beforeScroll + 1)
      const pendingFrameID = lastFrameID
      view.unmount()
      assert.ok(cancel.mock.calls.some(call => call[0] === pendingFrameID))
    })

    it('announces a successful manual commit after switching from a settled assisted error', async t => {
      const state: AssistedCommitRunState = {
        kind: 'error',
        runId: 'stopped-run',
        retry: null,
        settling: false,
        selectionNeedsReview: false,
        error: new ErrorWithMetadata(new Error('Planning stopped'), {}),
      }
      const onCreateCommit = vi.fn(async () => true)
      const harness = renderWithCommitModes({
        commitMode: 'copilot',
        assistedCommitState: state,
        commitMessage: {
          ...DefaultCommitMessage,
          summary: 'Manual commit after planning stopped',
        },
        onCreateCommit,
      })
      harness.rerender({ commitMode: 'manual' })
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Commit 1 file to main',
          exact: true,
        })
      )
      await waitFor(() =>
        assert.strictEqual(onCreateCommit.mock.calls.length, 1)
      )
      const commit = createCommit()
      harness.rerender({
        commitMode: 'manual',
        assistedCommitState: state,
        mostRecentLocalCommit: commit,
      })
      await waitFor(() => {
        const live = harness.view.container.querySelector(
          'span[aria-live="polite"][aria-atomic="true"]'
        )
        assert.ok(live)
        assert.strictEqual(
          live.textContent,
          `Committed Just now - ${commit.summary} (Sha: ${commit.shortSha})`
        )
      })
    })

    for (const previous of [
      { kind: 'analyzing', runId: 'run', cancelRequested: false },
      {
        kind: 'error',
        runId: 'run',
        retry: 'recovery',
        settling: false,
        selectionNeedsReview: false,
        error: new ErrorWithMetadata(new Error('Rollback needed'), {}),
      },
      {
        kind: 'error',
        runId: 'run',
        retry: 'refresh',
        settling: false,
        selectionNeedsReview: false,
        error: new ErrorWithMetadata(new Error('Refresh needed'), {}),
      },
      {
        kind: 'error',
        runId: 'run',
        retry: null,
        settling: true,
        selectionNeedsReview: false,
        error: new ErrorWithMetadata(new Error('Still settling'), {}),
      },
    ] as const) {
      it(`does not announce an earlier ${previous.kind}${
        previous.kind === 'error' ? `/${previous.retry}` : ''
      } commit as manual success`, async () => {
        const harness = renderWithCommitModes({
          commitMode: 'manual',
          assistedCommitState: previous,
        })
        harness.rerender({
          commitMode: 'manual',
          assistedCommitState: { kind: 'idle' },
          mostRecentLocalCommit: createCommit(),
        })
        const live = harness.view.container.querySelector(
          'span[aria-live="polite"][aria-atomic="true"]'
        )
        assert.ok(live)
        assert.ok(!live.textContent?.includes('Committed Just now'))
      })
    }

    it('never announces transient assisted commits as completed before acceptance', async () => {
      const commit = createCommit()
      const harness = renderWithCommitModes({
        commitMode: 'copilot',
        isCreatingCopilotAssistedCommits: true,
        assistedCommitState: {
          kind: 'finishing',
          runId: 'run',
          cancelRequested: false,
        },
        mostRecentLocalCommit: null,
      })
      harness.rerender({ mostRecentLocalCommit: commit })
      await waitFor(() => {
        const live = harness.view.container.querySelector(
          'span[aria-live="polite"][aria-atomic="true"]'
        )
        assert.ok(live)
        assert.ok(!live.textContent?.includes('Committed Just now'))
      })
    })

    it('honors both unknown-coauthor and hidden-file confirmations before dispatch', () => {
      let confirmAuthors: (() => void) | null = null
      let confirmFiles: (() => void) | null = null
      const { requests } = renderWithCommitModes({
        commitMode: 'copilot',
        coAuthors: [{ kind: 'unknown', username: 'missing', state: 'error' }],
        showPromptForCommittingFileHiddenByFilter: true,
        onConfirmCommitWithUnknownCoAuthors: (_authors, proceed) => {
          confirmAuthors = proceed
        },
        onFilesToCommitNotVisible: proceed => {
          confirmFiles = proceed
        },
      })
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Commit 1 file to main with Copilot',
        })
      )
      assert.strictEqual(requests.length, 0)
      assert.ok(confirmAuthors)
      const acceptAuthors: () => void = confirmAuthors
      acceptAuthors()
      assert.strictEqual(requests.length, 0)
      assert.ok(confirmFiles)
      const acceptFiles: () => void = confirmFiles
      acceptFiles()
      assert.strictEqual(requests.length, 1)
      assert.deepStrictEqual(requests[0].trailers, [])
    })
  })
})
