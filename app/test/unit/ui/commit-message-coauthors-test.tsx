import { describe, it, type TestContext } from 'vitest'
import {
  createAccount,
  createProps,
  createMountableRepository,
  renderWithCommitModes,
  render,
  CommitMessage,
  switchToCopilotMode,
  act,
  assert,
  fireEvent,
  screen,
  waitFor,
  within,
  React,
  Author,
  CommitIdentity,
  RepoRulesInfo,
  Repository,
  Popup,
  PopupType,
  RepositorySettingsTab,
  CoAuthorAutocompletionProvider,
  KnownUserHit,
  UserHit,
  createTestGitHubUserStore,
  mockMethod,
  type ICommitContext,
} from './commit-message-test-support'

describe('CommitMessage', () => {
  describe('commit modes', () => {
    it('accepts newer generated messages without overwriting a newer manually edited draft', () => {
      const { rerender } = renderWithCommitModes({
        onCreateCopilotAssistedCommits: undefined,
        commitMessage: {
          summary: 'Initial title',
          description: 'Initial body',
          timestamp: 1,
        },
      })
      rerender({
        commitMessage: {
          summary: 'Generated title',
          description: 'Generated body',
          timestamp: 2,
          generatedByCopilot: true,
        },
      })
      const summary = screen.getByRole('combobox', { name: 'Commit summary' })
      const description = screen.getByRole('combobox', {
        name: 'Commit description',
      })
      assert.ok(summary instanceof HTMLInputElement)
      assert.ok(description instanceof HTMLTextAreaElement)
      assert.strictEqual(summary.value, 'Generated title')
      assert.strictEqual(description.value, 'Generated body')

      fireEvent.change(summary, { target: { value: 'Edited title' } })
      rerender({
        commitMessage: {
          summary: 'Stale title',
          description: 'Stale body',
          timestamp: 3,
        },
      })
      assert.strictEqual(summary.value, 'Edited title')
      assert.strictEqual(description.value, 'Generated body')
    })

    function renderWithPendingCoAuthors(
      t: TestContext,
      deferAuthorProps = false
    ) {
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const provider = new CoAuthorAutocompletionProvider(
        createTestGitHubUserStore(),
        repository.gitHubRepository
      )
      mockMethod(provider, 'getAutocompletionItems', async () => [])
      const lookups = new Array<{
        readonly username: string
        readonly resolve: (hit: UserHit | null) => void
      }>()
      mockMethod(
        provider,
        'exactMatch',
        (username: string) =>
          new Promise<UserHit | null>(resolve =>
            lookups.push({ username, resolve })
          )
      )
      const commits = new Array<ICommitContext>()
      const emissions = new Array<ReadonlyArray<Author>>()
      let queuedAuthors: ReadonlyArray<Author> | null = null
      let flushQueuedAuthors: () => void = () => {
        throw new Error('Author form has not mounted')
      }
      const props = createProps({
        repository,
        isGeneratingCommitMessage: false,
        autocompletionProviders: [provider],
        showCoAuthoredBy: true,
        commitMessage: {
          summary: 'Manual title',
          description: '',
          timestamp: 1,
        },
        onCreateCommit: async context => {
          commits.push(context)
          return false
        },
      })

      function Form({ busy }: { readonly busy: boolean }) {
        const [authors, setAuthors] = React.useState<ReadonlyArray<Author>>([])
        flushQueuedAuthors = () => {
          if (queuedAuthors !== null) {
            setAuthors(queuedAuthors)
            queuedAuthors = null
          }
        }
        const onAuthorsUpdated = (nextAuthors: ReadonlyArray<Author>) => {
          emissions.push(nextAuthors)
          if (deferAuthorProps) {
            queuedAuthors = nextAuthors
          } else {
            setAuthors(nextAuthors)
          }
        }
        return (
          <CommitMessage
            {...props}
            coAuthors={authors}
            onCoAuthorsUpdated={onAuthorsUpdated}
            isGeneratingCommitMessage={busy}
          />
        )
      }
      const view = render(<Form busy={false} />)
      return {
        view,
        lookups,
        commits,
        emissions,
        flushAuthorProps: () => act(flushQueuedAuthors),
        setBusy: (busy: boolean) => view.rerender(<Form busy={busy} />),
      }
    }

    function addUncachedCoAuthor(username: string) {
      const input = screen.getByRole('combobox', { name: /Co-Authors/ })
      assert.ok(input instanceof HTMLInputElement)
      fireEvent.change(input, { target: { value: username } })
      input.setSelectionRange(username.length, username.length)
      fireEvent.keyDown(input, { key: ' ' })
    }

    function createResolvedCoAuthor(
      username: string,
      name: string
    ): KnownUserHit {
      return {
        kind: 'known-user',
        username,
        name,
        email: `${username}@example.com`,
        endpoint: 'https://api.github.com',
      }
    }

    it('retains successful co-author lookups completed during manual message generation', async t => {
      const { lookups, commits, setBusy } = renderWithPendingCoAuthors(t)
      addUncachedCoAuthor('uncached')
      assert.strictEqual(lookups.length, 1)
      setBusy(true)
      lookups[0].resolve(
        createResolvedCoAuthor('uncached', 'Resolved Coauthor')
      )
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.ok(screen.getByRole('option', { name: /uncached, searching/ }))

      setBusy(false)
      await waitFor(() =>
        assert.ok(screen.getByRole('option', { name: /Resolved Coauthor/ }))
      )
      fireEvent.click(
        screen.getByRole('button', { name: 'Commit 1 file to main' })
      )
      assert.deepStrictEqual(commits[0].trailers, [
        {
          token: 'Co-Authored-By',
          value: 'Resolved Coauthor <uncached@example.com>',
        },
      ])
    })

    it('retains every concurrent co-author resolution while busy', async t => {
      const { lookups, commits, setBusy } = renderWithPendingCoAuthors(t)
      addUncachedCoAuthor('first')
      addUncachedCoAuthor('second')
      assert.strictEqual(lookups.length, 2)
      setBusy(true)
      lookups[0].resolve(createResolvedCoAuthor('first', 'First Author'))
      lookups[1].resolve(createResolvedCoAuthor('second', 'Second Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.ok(screen.getByRole('option', { name: /first, searching/ }))
      assert.ok(screen.getByRole('option', { name: /second, searching/ }))

      setBusy(false)
      await waitFor(() => {
        assert.ok(screen.getByRole('option', { name: /First Author/ }))
        assert.ok(screen.getByRole('option', { name: /Second Author/ }))
      })
      fireEvent.click(
        screen.getByRole('button', { name: 'Commit 1 file to main' })
      )
      assert.deepStrictEqual(commits[0].trailers, [
        { token: 'Co-Authored-By', value: 'First Author <first@example.com>' },
        {
          token: 'Co-Authored-By',
          value: 'Second Author <second@example.com>',
        },
      ])
      assert.strictEqual(lookups.length, 2)
    })

    it('retains earlier co-author results until the store acknowledges a frame-batched update', async t => {
      const { lookups, commits, setBusy, flushAuthorProps, emissions } =
        renderWithPendingCoAuthors(t, true)
      addUncachedCoAuthor('first')
      flushAuthorProps()
      addUncachedCoAuthor('second')
      flushAuthorProps()
      setBusy(true)

      lookups[0].resolve(createResolvedCoAuthor('first', 'First Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      setBusy(false)
      const beforeSecondResult = emissions.length
      setBusy(false)
      assert.strictEqual(emissions.length, beforeSecondResult)

      lookups[1].resolve(createResolvedCoAuthor('second', 'Second Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      flushAuthorProps()
      assert.ok(screen.getByRole('option', { name: /First Author/ }))
      assert.ok(screen.getByRole('option', { name: /Second Author/ }))
      fireEvent.click(
        screen.getByRole('button', { name: 'Commit 1 file to main' })
      )
      assert.deepStrictEqual(commits[0].trailers, [
        { token: 'Co-Authored-By', value: 'First Author <first@example.com>' },
        {
          token: 'Co-Authored-By',
          value: 'Second Author <second@example.com>',
        },
      ])
      assert.strictEqual(lookups.length, 2)
    })

    it('preserves a co-author removal while resolved author props are awaiting acknowledgment', async t => {
      const { lookups, commits, setBusy, flushAuthorProps } =
        renderWithPendingCoAuthors(t, true)
      addUncachedCoAuthor('first')
      flushAuthorProps()
      addUncachedCoAuthor('second')
      flushAuthorProps()
      setBusy(true)
      lookups[0].resolve(createResolvedCoAuthor('first', 'First Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      setBusy(false)

      fireEvent.click(
        within(
          screen.getByRole('option', {
            name: /first, searching/,
          })
        ).getByRole('button')
      )
      lookups[1].resolve(createResolvedCoAuthor('second', 'Second Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      flushAuthorProps()
      assert.strictEqual(
        screen.queryByRole('option', { name: /First Author|first, searching/ }),
        null
      )
      assert.ok(screen.getByRole('option', { name: /Second Author/ }))
      fireEvent.click(
        screen.getByRole('button', { name: 'Commit 1 file to main' })
      )
      assert.deepStrictEqual(commits[0].trailers, [
        {
          token: 'Co-Authored-By',
          value: 'Second Author <second@example.com>',
        },
      ])
      assert.strictEqual(lookups.length, 2)
    })

    it('preserves a newly added co-author while earlier lookup results await a frame acknowledgment', async t => {
      const { lookups, commits, setBusy, flushAuthorProps } =
        renderWithPendingCoAuthors(t, true)
      addUncachedCoAuthor('first')
      flushAuthorProps()
      addUncachedCoAuthor('second')
      flushAuthorProps()
      setBusy(true)
      lookups[0].resolve(createResolvedCoAuthor('first', 'First Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      setBusy(false)

      addUncachedCoAuthor('third')
      lookups[1].resolve(createResolvedCoAuthor('second', 'Second Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      flushAuthorProps()
      assert.ok(screen.getByRole('option', { name: /First Author/ }))
      assert.ok(screen.getByRole('option', { name: /Second Author/ }))
      assert.ok(screen.getByRole('option', { name: /third, searching/ }))
      lookups[2].resolve(createResolvedCoAuthor('third', 'Third Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      flushAuthorProps()
      fireEvent.click(
        screen.getByRole('button', { name: 'Commit 1 file to main' })
      )
      assert.deepStrictEqual(commits[0].trailers, [
        { token: 'Co-Authored-By', value: 'First Author <first@example.com>' },
        {
          token: 'Co-Authored-By',
          value: 'Second Author <second@example.com>',
        },
        { token: 'Co-Authored-By', value: 'Third Author <third@example.com>' },
      ])
      assert.strictEqual(lookups.length, 3)
    })

    it('retains failed co-author lookup results until busy ends without retry loops', async t => {
      const { lookups, setBusy } = renderWithPendingCoAuthors(t)
      addUncachedCoAuthor('missing')
      setBusy(true)
      lookups[0].resolve(null)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.ok(screen.getByRole('option', { name: /missing, searching/ }))

      setBusy(false)
      await waitFor(() =>
        assert.ok(
          screen.getByRole('option', { name: /missing, user not found/ })
        )
      )
      assert.strictEqual(lookups.length, 1)
    })

    it('ignores author lookup results after the repository form unmounts', async t => {
      const errors = mockMethod(console, 'error', () => {})
      const { view, lookups } = renderWithPendingCoAuthors(t)
      addUncachedCoAuthor('uncached')
      view.unmount()
      lookups[0].resolve(createResolvedCoAuthor('uncached', 'Late Author'))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.ok(
        !errors.mock.calls.some(call =>
          call.some(
            (argument: unknown) =>
              typeof argument === 'string' &&
              argument.includes('unmounted component')
          )
        )
      )
    })

    it('does not resolve a newly added co-author using an earlier removed author lookup', async t => {
      const { lookups } = renderWithPendingCoAuthors(t)
      addUncachedCoAuthor('uncached')
      fireEvent.click(
        within(
          screen.getByRole('option', { name: /uncached, searching/ })
        ).getByRole('button')
      )
      addUncachedCoAuthor('uncached')
      assert.strictEqual(lookups.length, 2)

      lookups[0].resolve(createResolvedCoAuthor('uncached', 'Stale Resolution'))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.strictEqual(
        screen.queryByRole('option', { name: /Stale Resolution/ }),
        null
      )
      assert.ok(screen.getByRole('option', { name: /uncached, searching/ }))

      lookups[1].resolve(
        createResolvedCoAuthor('uncached', 'Current Resolution')
      )
      await waitFor(() =>
        assert.ok(screen.getByRole('option', { name: /Current Resolution/ }))
      )
    })

    it('does not apply a co-author lookup from an earlier repository context', async t => {
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const provider = new CoAuthorAutocompletionProvider(
        createTestGitHubUserStore(),
        repository.gitHubRepository
      )
      mockMethod(provider, 'getAutocompletionItems', async () => [])
      const lookups = new Array<(hit: UserHit | null) => void>()
      mockMethod(
        provider,
        'exactMatch',
        () => new Promise<UserHit | null>(resolve => lookups.push(resolve))
      )
      const props = createProps({
        repository,
        isGeneratingCommitMessage: false,
        autocompletionProviders: [provider],
        showCoAuthoredBy: true,
      })

      function Form({ repo }: { readonly repo: Repository }) {
        const [authors, setAuthors] = React.useState<ReadonlyArray<Author>>([])
        return (
          <CommitMessage
            {...props}
            repository={repo}
            coAuthors={authors}
            onCoAuthorsUpdated={setAuthors}
          />
        )
      }
      const view = render(<Form repo={repository} />)
      addUncachedCoAuthor('uncached')
      const second = new Repository(
        repository.path,
        124,
        repository.gitHubRepository,
        false
      )
      view.rerender(<Form repo={second} />)
      assert.strictEqual(lookups.length, 2)

      lookups[0](createResolvedCoAuthor('uncached', 'Previous Repository'))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.strictEqual(
        screen.queryByRole('option', {
          name: /Previous Repository/,
        }),
        null
      )
      lookups[1](createResolvedCoAuthor('uncached', 'Current Repository'))
      await waitFor(() =>
        assert.ok(
          screen.getByRole('option', {
            name: /Current Repository/,
          })
        )
      )
    })

    it('explains an enforced author email blocker and exposes settings in assisted mode', async () => {
      const rules = new RepoRulesInfo()
      rules.commitAuthorEmailPatterns.push({
        enforced: true,
        matcher: email => email.endsWith('@company.example'),
        humanDescription: 'must end with "@company.example"',
        rulesetId: 1,
      })
      const popups = new Array<Popup>()
      const { props, requests, rerender } = renderWithCommitModes({
        repoRulesInfo: rules,
        repositoryAccount: createAccount(),
        commitAuthor: new CommitIdentity(
          'Mona Lisa',
          'personal@example.com',
          new Date()
        ),
        onShowPopup: popup => popups.push(popup),
      })
      await waitFor(() =>
        assert.ok(
          screen.getByRole('button', {
            name: 'Email address is disallowed. View warning.',
          })
        )
      )
      switchToCopilotMode()
      assert.ok(
        screen.getByText(
          "Your commit author email does not meet this repository's rules."
        )
      )
      const settings = screen.getByRole('button', {
        name: 'Update author email',
      })
      assert.strictEqual(settings.closest('[inert]'), null)
      const commit = screen.getByRole('button', {
        name: 'Commit 1 file to main with Copilot',
      })
      assert.strictEqual(commit.getAttribute('aria-disabled'), 'true')
      assert.strictEqual(
        commit.getAttribute('aria-describedby'),
        screen.getByRole('alert').id
      )
      fireEvent.click(commit)
      assert.strictEqual(requests.length, 0)
      fireEvent.click(settings)
      assert.deepStrictEqual(popups, [
        {
          type: PopupType.RepositorySettings,
          repository: props.repository,
          initialSelectedTab: RepositorySettingsTab.GitConfig,
        },
      ])

      rerender({ isCreatingCopilotAssistedCommits: true })
      assert.strictEqual(settings.getAttribute('aria-disabled'), 'true')
      fireEvent.click(settings)
      assert.strictEqual(popups.length, 1)

      rerender({
        commitAuthor: new CommitIdentity(
          'Mona Lisa',
          'mona@company.example',
          new Date()
        ),
        isCreatingCopilotAssistedCommits: false,
      })
      await waitFor(() =>
        assert.strictEqual(commit.getAttribute('aria-disabled'), null)
      )
      assert.strictEqual(
        screen.queryByRole('button', { name: 'Update author email' }),
        null
      )
      fireEvent.click(commit)
      assert.strictEqual(requests.length, 1)
    })

    it('keeps bypassable author rules visible without blocking assisted execution', async () => {
      const rules = new RepoRulesInfo()
      rules.commitAuthorEmailPatterns.push({
        enforced: 'bypass',
        matcher: email => email.endsWith('@company.example'),
        humanDescription: 'must end with "@company.example"',
        rulesetId: 1,
      })
      const { requests } = renderWithCommitModes({
        commitMode: 'copilot',
        repoRulesInfo: rules,
        repositoryAccount: createAccount(),
        commitAuthor: new CommitIdentity(
          'Mona Lisa',
          'personal@example.com',
          new Date()
        ),
      })
      await waitFor(() =>
        assert.ok(screen.getByText(/You can bypass these rules/))
      )
      const commit = screen.getByRole('button', {
        name: 'Commit 1 file to main with Copilot',
      })
      assert.strictEqual(commit.getAttribute('aria-disabled'), null)
      fireEvent.click(commit)
      assert.strictEqual(requests.length, 1)
    })

    it('does not insert an open co-author completion while assisted execution is busy', async t => {
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const provider = new CoAuthorAutocompletionProvider(
        createTestGitHubUserStore(),
        repository.gitHubRepository
      )
      mockMethod(provider, 'getAutocompletionItems', async (text: string) =>
        text.startsWith('mo')
          ? [createResolvedCoAuthor('mona', 'Mona Lisa')]
          : []
      )
      const authors = new Array<ReadonlyArray<Author>>()
      let requests = 0
      const { rerender } = renderWithCommitModes({
        repository,
        commitMode: 'copilot',
        autocompletionProviders: [provider],
        showCoAuthoredBy: true,
        onCoAuthorsUpdated: updated => authors.push(updated),
        onCreateCopilotAssistedCommits: () => {
          requests++
          rerender({ isCreatingCopilotAssistedCommits: true })
        },
      })
      const input = screen.getByRole('combobox', { name: /Co-Authors/ })
      assert.ok(input instanceof HTMLInputElement)
      fireEvent.change(input, { target: { value: 'mo' } })
      await waitFor(() =>
        assert.strictEqual(input.getAttribute('aria-expanded'), 'true')
      )
      fireEvent.keyDown(window, {
        key: 'Enter',
        metaKey: __DARWIN__,
        ctrlKey: !__DARWIN__,
      })
      assert.strictEqual(requests, 1)
      assert.strictEqual(input.readOnly, true)
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      fireEvent.keyDown(input, { key: 'Tab' })
      assert.strictEqual(input.value, 'mo')
      assert.deepStrictEqual(authors, [])
      assert.strictEqual(input.getAttribute('aria-expanded'), 'false')

      rerender({ isCreatingCopilotAssistedCommits: false })
      fireEvent.change(input, { target: { value: 'mon' } })
      await waitFor(() =>
        assert.strictEqual(input.getAttribute('aria-expanded'), 'true')
      )
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      fireEvent.keyDown(input, { key: 'Tab' })
      assert.deepStrictEqual(authors, [
        [
          {
            kind: 'known',
            username: 'mona',
            name: 'Mona Lisa',
            email: 'mona@example.com',
          },
        ],
      ])
      assert.strictEqual(input.value, '')
    })

    it('invalidates pending co-author suggestions when read-only begins', async t => {
      const repository = createMountableRepository()
      assert.ok(repository.gitHubRepository)
      const provider = new CoAuthorAutocompletionProvider(
        createTestGitHubUserStore(),
        repository.gitHubRepository
      )
      let complete: ((items: ReadonlyArray<UserHit>) => void) | null = null
      mockMethod(provider, 'getAutocompletionItems', (text: string) =>
        text === 'mo'
          ? new Promise<ReadonlyArray<UserHit>>(resolve => {
              complete = resolve
            })
          : Promise.resolve([])
      )
      const { rerender } = renderWithCommitModes({
        repository,
        commitMode: 'copilot',
        autocompletionProviders: [provider],
        showCoAuthoredBy: true,
      })
      const input = screen.getByRole('combobox', { name: /Co-Authors/ })
      assert.ok(input instanceof HTMLInputElement)
      fireEvent.change(input, { target: { value: 'mo' } })
      assert.ok(complete)
      const completeRequest: (items: ReadonlyArray<UserHit>) => void = complete
      rerender({ isCreatingCopilotAssistedCommits: true })
      completeRequest([createResolvedCoAuthor('mona', 'Mona Lisa')])
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.strictEqual(input.getAttribute('aria-expanded'), 'false')
      assert.strictEqual(input.value, 'mo')
      rerender({ isCreatingCopilotAssistedCommits: false })
      assert.strictEqual(input.getAttribute('aria-expanded'), 'false')
      assert.strictEqual(input.value, 'mo')
    })
  })
})
