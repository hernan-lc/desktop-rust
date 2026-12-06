import * as React from 'react'
import { ICommitMessageProps } from './commit-message-types'

export function getButtonVerb(props: ICommitMessageProps) {
  const { commitToAmend } = props
  const isCommitting =
    props.isCommitting || props.isCreatingCopilotAssistedCommits

  const amendVerb = isCommitting ? 'Amending' : 'Amend'
  const commitVerb = isCommitting ? 'Committing' : 'Commit'
  const isAmending = commitToAmend !== null

  return isAmending ? amendVerb : commitVerb
}

export function getCommittingButtonText(props: ICommitMessageProps) {
  const { branch } = props
  const verb = getButtonVerb(props)

  if (branch === null) {
    return verb
  }

  /** N.B. For screen reader users, this string literal is important! This was
   * moved into a string literal because when it was JSX it was interpreted
   * as three separate strings "Verb" and "Count" and "to" and even tho
   * visually it was correctly adding spacings, for screen reader users it was
   * not and putting them all to together as one word. */
  const action = `${verb} ${getFilesToBeCommittedButtonText(props)}to `

  return (
    <>
      {action}
      <strong>{branch}</strong>
    </>
  )
}

export function getFilesToBeCommittedButtonText(props: ICommitMessageProps) {
  const { filesToBeCommittedCount } = props

  if (filesToBeCommittedCount === undefined || filesToBeCommittedCount === 0) {
    return ''
  }

  const pluralizedFile = filesToBeCommittedCount > 1 ? 'files' : 'file'

  return `${filesToBeCommittedCount} ${pluralizedFile} `
}

export function getCommittingButtonTitle(props: ICommitMessageProps) {
  const { branch } = props
  const verb = getButtonVerb(props)

  if (branch === null) {
    return verb
  }

  return `${verb} to ${branch}`
}

export function getButtonText(props: ICommitMessageProps) {
  const { commitToAmend, commitButtonText } = props

  if (commitButtonText) {
    return commitButtonText
  }

  const isAmending = commitToAmend !== null
  return isAmending ? getButtonTitle(props) : getCommittingButtonText(props)
}

export function getButtonTitle(props: ICommitMessageProps): string {
  const { commitToAmend, commitButtonText } = props

  if (commitButtonText) {
    return commitButtonText
  }

  const isAmending = commitToAmend !== null
  return isAmending
    ? `${getButtonVerb(props)} last commit`
    : getCommittingButtonTitle(props)
}
