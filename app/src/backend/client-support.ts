/**
 * Support layer for the backend client: shared wire types, transport
 * implementations, validation helpers, and error mapping.
 */

import { isRecord } from '../lib/is-record'
import { invalidResponse } from './client-support-types'

export {
  AssistedCommitPathLayoutError,
  validateRemoteProxy,
  cloneCancellationGraceMs,
  isFetchProgressChunk,
  deliverFetchProgress,
  isCommitCheckpointState,
  isLowercaseGitObjectId,
  isBackendGitPath,
  isCopilotCommitDiff,
  copilotDeadline,
  BackendError,
  backendFailure,
  invalidResponse,
  FetchPreviewUnsupported,
  NativePushHooksUnsupported,
  fetchErrorKinds,
  pushErrorKinds,
  toBackendError,
  uncertainSideEffectCodes,
  rewriteUncertainSideEffectError,
  pendingLimitFromHealth,
} from './client-support-types'
export type {
  IHostFileStat,
  BackendRequestOptions,
  FetchProgressChunk,
  AssistedCommitHeadResult,
  AssistedCommitConfigEntry,
  AssistedCommitRef,
  RemoteProxy,
  INativeCloneAccount,
  INativeCloneRequest,
  INativeCloneRecoveryRecord,
  INativeCloneCompletion,
  INativeCloneRecoveryResult,
  BackendGitPath,
  ICustomEditorCommand,
  IRemoteBranchDeletionReview,
  IRemoteBranchDeletionResult,
  ISelectedCommitReview,
  SelectedCommitSelection,
  CommitCheckpointState,
  CommitCheckpoint,
  IPublishedSelectedCommit,
  ICommitHookProgress,
  CommitCheckpointInspection,
  BackendReadableGitSetting,
  ICopilotAccount,
  ICopilotCommitOptions,
  ICopilotCommitDiff,
  IDiscardRecoveryRecord,
  FetchErrorKind,
  FetchFailure,
  PullFailure,
  PushErrorKind,
  PushFailure,
} from './client-support-types'

export {
  routeAskpassPrompt,
  registerAskpassPromptHandler,
} from './client-askpass'
export type { AskpassPromptHandler } from './client-askpass'
export { WryTransport } from './client-wry-transport'
export type { WryBridge } from './client-wry-transport'
export {
  bridgeToken,
  disconnectedError,
  disconnectedInFlightError,
  WebSocketTransport,
} from './client-websocket-transport'

export function serializeGitEnvironment(
  environment: Record<string, string | undefined> | undefined
): Record<string, string | null> | undefined {
  if (environment === undefined) {
    return undefined
  }
  return Object.fromEntries(
    Object.entries(environment).map(([key, value]) => [key, value ?? null])
  )
}

export function hostPathResult(
  value: unknown,
  what: string
): { kind: string; [key: string]: unknown } {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    throw invalidResponse(`Invalid ${what} response`)
  }
  return value as { kind: string; [key: string]: unknown }
}
