import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '../../helpers/ui/render'
import assert from 'node:assert'
import { afterEach, vi } from 'vitest'
import * as React from 'react'
import { act } from '@testing-library/react'

import { Account } from '../../../src/models/account'
import { CommitMode } from '../../../src/models/commit-mode'
import { ICopilotAssistedCommitRequest } from '../../../src/models/copilot-assisted-commit'
import { DefaultCommitMessage } from '../../../src/models/commit-message'
import { Commit, ICommitContext } from '../../../src/models/commit'
import { Author } from '../../../src/models/author'
import { CommitIdentity } from '../../../src/models/commit-identity'
import { DiffSelection, DiffSelectionType } from '../../../src/models/diff'
import { GitHubRepository } from '../../../src/models/github-repository'
import { Owner } from '../../../src/models/owner'
import { RepoRulesInfo } from '../../../src/models/repo-rules'
import { Repository } from '../../../src/models/repository'
import { Popup, PopupType } from '../../../src/models/popup'
import { RepositorySettingsTab } from '../../../src/ui/repository-settings/repository-settings'
import {
  AppFileStatusKind,
  WorkingDirectoryFileChange,
} from '../../../src/models/status'
import { CommitMessage } from '../../../src/ui/changes/commit-message'
import {
  CoAuthorAutocompletionProvider,
  KnownUserHit,
  UserHit,
} from '../../../src/ui/autocompletion'
import { CommitOptions } from '../../../src/lib/app-state'
import { AssistedCommitRunState } from '../../../src/models/assisted-commit-run'
import { ErrorWithMetadata } from '../../../src/lib/error-with-metadata'
import {
  getCommitMode,
  storeCommitMode,
} from '../../../src/lib/stores/helpers/commit-mode-storage'
import {
  createTestGitHubUserStore,
  createTestRepositoryStateCache,
} from '../../helpers/app-store-test-harness'
import { mockMethod } from '../../helpers/mock-method'

export const PreviewFeaturesEnv = 'GITHUB_DESKTOP_PREVIEW_FEATURES'
const previousPreviewFeatures = process.env[PreviewFeaturesEnv]
export const AddCoAuthorsLabel = __DARWIN__
  ? 'Add Co-Authors'
  : 'Add co-authors'
export const SkipHooksLabel = __DARWIN__
  ? 'Bypass Commit Hooks'
  : 'Bypass Commit hooks'
export const SignOffLabel = __DARWIN__
  ? 'Add Signed-off-by Trailer'
  : 'Add Signed-off-by trailer'
export const AllowEmptyLabel = __DARWIN__
  ? 'Allow Empty Commit'
  : 'Allow empty commit'

export type CommitMessageProps = React.ComponentProps<typeof CommitMessage>
type CopilotButtonProps = {
  readonly ariaLabel?: string
  readonly disabled?: boolean
}

type CommitMessageTestInstance = {
  readonly renderCopilotButton: () => React.ReactElement | null
  readonly onCopilotButtonClick: (
    event: Pick<React.MouseEvent<HTMLButtonElement>, 'preventDefault'>
  ) => Promise<void>
}

export function createAccount() {
  return new Account(
    'mona',
    'https://api.github.com',
    'token',
    [],
    '',
    1,
    'Mona Lisa',
    'free',
    'https://copilot-proxy.githubusercontent.com',
    true,
    ['desktop_copilot_generate_commit_message']
  )
}

export function createRepository() {
  const owner = new Owner('octocat', 'https://api.github.com', 1)
  const gitHubRepository = new GitHubRepository(
    'desktop',
    owner,
    99,
    false,
    'https://github.com/octocat/desktop'
  )

  return new Repository('/tmp/desktop-fixture', 123, gitHubRepository, false)
}

export function createSelectedFile(path: string) {
  return new WorkingDirectoryFileChange(
    path,
    { kind: AppFileStatusKind.Modified },
    DiffSelection.fromInitialSelection(DiffSelectionType.All)
  )
}

export function createProps(
  overrides: Partial<CommitMessageProps> = {}
): CommitMessageProps {
  const account = createAccount()
  const repository = createRepository()
  const filesSelected = [createSelectedFile('src/index.ts')]

  return {
    onCreateCommit: async () => false,
    branch: 'main',
    commitAuthor: null,
    anyFilesSelected: true,
    filesToBeCommittedCount: filesSelected.length,
    showPromptForCommittingFileHiddenByFilter: false,
    isShowingModal: false,
    isShowingFoldout: false,
    anyFilesAvailable: true,
    filesSelected,
    focusCommitMessage: false,
    commitMessage: DefaultCommitMessage,
    repository,
    repositoryAccount: null,
    autocompletionProviders: [],
    isCommitting: false,
    hookProgress: null,
    onShowCommitProgress: undefined,
    isGeneratingCommitMessage: true,
    shouldShowGenerateCommitMessageCallOut: false,
    commitToAmend: null,
    placeholder: 'Summary',
    prepopulateCommitSummary: false,
    showBranchProtected: false,
    repoRulesInfo: new RepoRulesInfo(),
    aheadBehind: null,
    showNoWriteAccess: false,
    showCoAuthoredBy: false,
    showInputLabels: false,
    coAuthors: [],
    shouldNudge: false,
    commitSpellcheckEnabled: false,
    showCommitLengthWarning: false,
    mostRecentLocalCommit: null,
    onCoAuthorsUpdated: () => {},
    onShowCoAuthoredByChanged: () => {},
    onConfirmCommitWithUnknownCoAuthors: () => {},
    onGenerateCommitMessage: () => {},
    onCancelGenerateCommitMessage: () => {},
    onCommitMessageFocusSet: () => {},
    onRefreshAuthor: () => {},
    onShowPopup: () => {},
    onShowFoldout: () => {},
    onCommitSpellcheckEnabledChanged: () => {},
    onStopAmending: () => {},
    onShowCreateForkDialog: () => {},
    accounts: [account],
    skipCommitHooks: false,
    signOffCommits: false,
    allowEmptyCommit: false,
    showAllowEmptyCommitOption: true,
    onUpdateCommitOptions: () => {},
    ...overrides,
  }
}

export function toTestInstance(
  component: CommitMessage
): CommitMessageTestInstance {
  return component as unknown as CommitMessageTestInstance
}

function isElementWithCopilotButtonProps(
  node: React.ReactNode
): node is React.ReactElement<
  CopilotButtonProps & { readonly className?: string }
> {
  return (
    React.isValidElement(node) &&
    (node.props as { className?: unknown }).className === 'copilot-button'
  )
}

export function getCopilotButtonProps(
  component: CommitMessageTestInstance
): CopilotButtonProps {
  const button = component.renderCopilotButton()
  if (button === null) {
    throw new Error('Expected Copilot button to render')
  }

  const buttonElement = React.Children.toArray(
    (button.props as { children?: React.ReactNode }).children
  ).find(isElementWithCopilotButtonProps)
  if (buttonElement === undefined) {
    throw new Error('Expected Copilot button element to render')
  }

  return buttonElement.props
}

export async function clickCopilotButton(component: CommitMessageTestInstance) {
  await component.onCopilotButtonClick({
    preventDefault: () => {},
  })
}

/**
 * Rendering the component reads the repository's Git config, so it must
 * point to an existing Git repository. The working directory of the test
 * runner is the Desktop repository itself, which is only read from.
 */
export function createMountableRepository() {
  const { gitHubRepository } = createRepository()
  return new Repository(process.cwd(), 123, gitHubRepository, false)
}

export function renderWithCommitModes(
  overrides: Partial<CommitMessageProps> = {},
  cache = createTestRepositoryStateCache()
) {
  process.env[PreviewFeaturesEnv] = '1'
  const requests = new Array<ICopilotAssistedCommitRequest>()
  const props = createProps({
    isGeneratingCommitMessage: false,
    onCreateCopilotAssistedCommits: request => requests.push(request),
    repository: createMountableRepository(),
    ...overrides,
  })

  function Harness(componentProps: CommitMessageProps) {
    const [commitMode, setCommitMode] = React.useState(
      cache.get(componentProps.repository).changesState.commitMode
    )
    const onCommitModeChanged = (mode: CommitMode) => {
      storeCommitMode(componentProps.repository, mode)
      cache.updateChangesState(componentProps.repository, () => ({
        commitMode: mode,
      }))
      setCommitMode(mode)
      componentProps.onCommitModeChanged?.(mode)
    }
    return (
      <CommitMessage
        {...componentProps}
        commitMode={componentProps.commitMode ?? commitMode}
        onCommitModeChanged={onCommitModeChanged}
      />
    )
  }

  const view = render(<Harness {...props} />)
  return {
    view,
    props,
    requests,
    cache,
    rerender: (nextProps: Partial<CommitMessageProps>) =>
      view.rerender(<Harness {...props} {...nextProps} />),
  }
}

export function createCommit() {
  const author = new CommitIdentity('Mona Lisa', 'mona@example.com', new Date())
  return new Commit(
    'abc1234',
    'abc1234',
    'Summary',
    '',
    author,
    author,
    [],
    [],
    []
  )
}

export function getManualFields(container: HTMLElement) {
  const fields = container.querySelector('.manual-commit-fields')
  assert.ok(fields)
  return fields
}

export function switchToCopilotMode() {
  fireEvent.click(screen.getByRole('button', { name: 'Choose how to commit' }))
  fireEvent.click(screen.getByText('Commit with Copilot'))
}

export function switchToManualMode() {
  fireEvent.click(screen.getByRole('button', { name: 'Choose how to commit' }))
  fireEvent.click(screen.getByText('Commit', { selector: '.option-title' }))
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()

  if (previousPreviewFeatures === undefined) {
    delete process.env[PreviewFeaturesEnv]
  } else {
    process.env[PreviewFeaturesEnv] = previousPreviewFeatures
  }
})

export {
  act,
  render,
  CommitMessage,
  assert,
  fireEvent,
  screen,
  waitFor,
  within,
  React,
  Account,
  CommitMode,
  DefaultCommitMessage,
  Commit,
  Author,
  CommitIdentity,
  DiffSelection,
  DiffSelectionType,
  GitHubRepository,
  Owner,
  RepoRulesInfo,
  Repository,
  Popup,
  PopupType,
  RepositorySettingsTab,
  AppFileStatusKind,
  WorkingDirectoryFileChange,
  CoAuthorAutocompletionProvider,
  KnownUserHit,
  UserHit,
  CommitOptions,
  AssistedCommitRunState,
  ErrorWithMetadata,
  getCommitMode,
  storeCommitMode,
  createTestGitHubUserStore,
  createTestRepositoryStateCache,
  mockMethod,
  vi,
}
export type { ICommitContext, ICopilotAssistedCommitRequest }
export type { TestContext } from 'vitest'
