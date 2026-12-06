import * as React from 'react'
import { Button } from '../lib/button'
import { LinkButton } from '../lib/link-button'
import { RepoRuleEnforced } from '../../models/repo-rules'
import { RepoRulesetsForBranchLink } from '../repository-rules/repo-rulesets-for-branch-link'
import { RepoRulesMetadataFailureList } from '../repository-rules/repo-rules-failure-list'
import { CommitWarning, CommitWarningIcon } from './commit-warning'
import {
  ICommitMessageProps,
  ICommitMessageState,
} from './commit-message-types'

export function renderBranchProtectionsRepoRulesCommitWarning(
  props: ICommitMessageProps,
  state: ICommitMessageState,
  onSwitchBranch: () => void
) {
  const {
    showNoWriteAccess,
    showBranchProtected,
    repoRulesInfo,
    aheadBehind,
    repository,
    branch,
  } = props

  const { repoRuleBranchNameFailures, repoRulesEnabled } = state

  // if one of these is not bypassable, then that failure message needs to be shown rather than
  // just displaying the first one in the if statement below
  type WarningToDisplay = 'publish' | 'commitSigning' | 'basic' | null
  const ruleEnforcementStatuses = new Map<
    Exclude<WarningToDisplay, null>,
    RepoRuleEnforced
  >()

  let repoRuleWarningToDisplay: WarningToDisplay = null

  if (repoRulesEnabled) {
    // has the current branch has been published?
    if (aheadBehind === null && branch !== null) {
      if (
        repoRulesInfo.creationRestricted === true ||
        repoRuleBranchNameFailures.status === 'fail'
      ) {
        ruleEnforcementStatuses.set('publish', true)
      } else if (
        repoRulesInfo.creationRestricted === 'bypass' ||
        repoRuleBranchNameFailures.status === 'bypass'
      ) {
        ruleEnforcementStatuses.set('publish', 'bypass')
      } else {
        ruleEnforcementStatuses.set('publish', false)
      }
    }

    ruleEnforcementStatuses.set(
      'commitSigning',
      repoRulesInfo.signedCommitsRequired
    )
    ruleEnforcementStatuses.set('basic', repoRulesInfo.basicCommitWarning)

    // grab the first error to display
    for (const status of ruleEnforcementStatuses) {
      if (status[1] === true) {
        repoRuleWarningToDisplay = status[0]
        break
      }
    }

    // if none errored, display the first bypassed
    if (repoRuleWarningToDisplay === null) {
      for (const status of ruleEnforcementStatuses) {
        if (status[1] === 'bypass') {
          repoRuleWarningToDisplay = status[0]
          break
        }
      }
    }
  }

  if (showNoWriteAccess) {
    return (
      <CommitWarning icon={CommitWarningIcon.Warning}>
        You don't have write access to <strong>{repository.name}</strong>. Want
        to{' '}
        <LinkButton onClick={props.onShowCreateForkDialog}>
          create a fork
        </LinkButton>
        ?
      </CommitWarning>
    )
  } else if (showBranchProtected) {
    if (branch === null) {
      // If the branch is null that means we haven't loaded the tip yet or
      // we're on a detached head. We shouldn't ever end up here with
      // showBranchProtected being true without a branch but who knows
      // what fun and exciting edge cases the future might hold
      return null
    }

    return (
      <CommitWarning icon={CommitWarningIcon.Warning}>
        <strong>{branch}</strong> is a protected branch. Want to{' '}
        <LinkButton onClick={onSwitchBranch}>switch branches</LinkButton>?
      </CommitWarning>
    )
  } else if (repoRuleWarningToDisplay === 'publish') {
    const canBypass = ruleEnforcementStatuses.get('publish') === 'bypass'

    return (
      <CommitWarning
        icon={canBypass ? CommitWarningIcon.Warning : CommitWarningIcon.Error}
      >
        The branch name <strong>{branch}</strong> fails{' '}
        <RepoRulesetsForBranchLink
          repository={repository.gitHubRepository}
          branch={branch}
        >
          one or more rules
        </RepoRulesetsForBranchLink>{' '}
        that {canBypass ? 'would' : 'will'} prevent it from being published
        {canBypass && ', but you can bypass them. Proceed with caution!'}
        {!canBypass && (
          <>
            . Want to{' '}
            <LinkButton onClick={onSwitchBranch}>switch branches</LinkButton>?
          </>
        )}
      </CommitWarning>
    )
  } else if (repoRuleWarningToDisplay === 'commitSigning') {
    const canBypass = repoRulesInfo.signedCommitsRequired === 'bypass'

    return (
      <CommitWarning
        icon={canBypass ? CommitWarningIcon.Warning : CommitWarningIcon.Error}
      >
        <RepoRulesetsForBranchLink
          repository={repository.gitHubRepository}
          branch={branch}
        >
          One or more rules
        </RepoRulesetsForBranchLink>{' '}
        apply to the branch <strong>{branch}</strong> that require signed
        commits
        {canBypass && ', but you can bypass them. Proceed with caution!'}
        {!canBypass && '.'}{' '}
        <LinkButton uri="https://docs.github.com/authentication/managing-commit-signature-verification/signing-commits">
          Learn more about commit signing.
        </LinkButton>
      </CommitWarning>
    )
  } else if (repoRuleWarningToDisplay === 'basic') {
    const canBypass = repoRulesInfo.basicCommitWarning === 'bypass'

    return (
      <CommitWarning
        icon={canBypass ? CommitWarningIcon.Warning : CommitWarningIcon.Error}
      >
        <RepoRulesetsForBranchLink
          repository={repository.gitHubRepository}
          branch={branch}
        >
          One or more rules
        </RepoRulesetsForBranchLink>{' '}
        apply to the branch <strong>{branch}</strong> that{' '}
        {canBypass ? 'would' : 'will'} prevent pushing
        {canBypass && ', but you can bypass them. Proceed with caution!'}
        {!canBypass && (
          <>
            . Want to{' '}
            <LinkButton onClick={onSwitchBranch}>switch branches</LinkButton>?
          </>
        )}
      </CommitWarning>
    )
  } else {
    return null
  }
}

export function renderAmendCommitNotice(props: ICommitMessageProps) {
  const { commitToAmend } = props

  if (commitToAmend !== null) {
    return (
      <CommitWarning icon={CommitWarningIcon.Information}>
        Your changes will modify your <strong>most recent commit</strong>.{' '}
        <LinkButton onClick={props.onStopAmending}>Stop amending</LinkButton> to
        make these changes as a new commit.
      </CommitWarning>
    )
  } else {
    return null
  }
}

export function renderAssistedAuthorRuleWarning(
  props: ICommitMessageProps,
  state: ICommitMessageState,
  options: {
    readonly isCopilotCommitMode: boolean
    readonly warningID: string
    readonly isBusy: boolean
    readonly onOpenRepositorySettings: () => void
  }
) {
  const { repoRulesEnabled, repoRuleCommitAuthorFailures } = state
  if (
    !options.isCopilotCommitMode ||
    !repoRulesEnabled ||
    repoRuleCommitAuthorFailures.status === 'pass'
  ) {
    return null
  }

  const { repository, branch } = props
  const canBypass = repoRuleCommitAuthorFailures.status === 'bypass'
  return (
    <CommitWarning
      icon={canBypass ? CommitWarningIcon.Warning : CommitWarningIcon.Error}
    >
      <div id={options.warningID} role="alert">
        <p>
          Your commit author email does not meet this repository's rules.
          {canBypass && ' You can bypass these rules.'}
        </p>
        {repository.gitHubRepository !== null && branch !== null && (
          <RepoRulesMetadataFailureList
            repository={repository.gitHubRepository}
            branch={branch}
            failures={repoRuleCommitAuthorFailures}
            leadingText="The commit author email"
          />
        )}
      </div>
      <Button
        size="small"
        onClick={options.onOpenRepositorySettings}
        disabled={options.isBusy}
      >
        Update author email
      </Button>
    </CommitWarning>
  )
}
