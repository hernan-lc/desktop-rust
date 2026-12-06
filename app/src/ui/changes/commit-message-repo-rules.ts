import { RepoRulesMetadataFailures } from '../../models/repo-rules'
import { ICommitMessageProps } from './commit-message-types'

export function getRepoRulesCommitAuthorFailures(
  props: ICommitMessageProps,
  prevProps?: ICommitMessageProps,
  forceUpdate?: boolean
): RepoRulesMetadataFailures | null {
  if (
    forceUpdate ||
    prevProps?.commitAuthor?.email !== props.commitAuthor?.email ||
    prevProps?.repoRulesInfo.commitAuthorEmailPatterns !==
      props.repoRulesInfo.commitAuthorEmailPatterns
  ) {
    const email = props.commitAuthor?.email
    let failures: RepoRulesMetadataFailures

    if (!email) {
      failures = new RepoRulesMetadataFailures()
    } else {
      failures =
        props.repoRulesInfo.commitAuthorEmailPatterns.getFailedRules(email)
    }

    return failures
  }

  return null
}

export function getRepoRulesBranchNameFailures(
  props: ICommitMessageProps,
  prevProps?: ICommitMessageProps,
  forceUpdate?: boolean
): RepoRulesMetadataFailures | null {
  if (
    forceUpdate ||
    prevProps?.branch !== props.branch ||
    prevProps?.repoRulesInfo.branchNamePatterns !==
      props.repoRulesInfo.branchNamePatterns
  ) {
    const branch = props.branch
    let failures: RepoRulesMetadataFailures

    if (!branch) {
      failures = new RepoRulesMetadataFailures()
    } else {
      failures = props.repoRulesInfo.branchNamePatterns.getFailedRules(branch)
    }

    return failures
  }

  return null
}
