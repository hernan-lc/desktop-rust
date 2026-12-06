/**
 * Generated forwarding for BackendClient methods that only delegate to an
 * extracted domain backend. Each listed method keeps the delegate's exact
 * signature and forwards its arguments and `this` unchanged.
 */

import type { BlobBackend } from './client-blob'
import type { BranchBackend } from './client-branch'
import type { CheckoutBackend } from './client-checkout'
import type { CloneBackend } from './client-clone'
import type { CommitBackend } from './client-commit'
import type { ConflictResolutionBackend } from './client-conflict-resolution'
import type { CopilotBackend } from './client-copilot'
import type { DiscardRecoveryBackend } from './client-discard-recovery'
import type { HostIntegrationBackend } from './client-host-integration'
import type { IndexBackend } from './client-index'
import type { MergeBackend } from './client-merge'
import type { OperationStateBackend } from './client-operation-state'
import type { RebaseBackend } from './client-rebase'
import type { RefMutationBackend } from './client-ref-mutations'
import type { RemoteBackend } from './client-remote'
import type { RendererBackend } from './client-renderer'
import type { RepositoryInfoBackend } from './client-repository-info'
import type { RepositoryLifecycleBackend } from './client-repository-lifecycle'
import type { RepositoryMutationBackend } from './client-repository-mutations'
import type { RepositoryPathBackend } from './client-repository-paths'
import type { RepositoryRefsBackend } from './client-repository-refs'
import type { StashBackend } from './client-stash'

/**
 * Define non-enumerable prototype methods that forward to a delegate, matching
 * class-method semantics. Refuses to replace a method the class defines.
 */
export function forwardMethods<
  TClient extends object,
  TTarget extends object,
  TName extends keyof TTarget & string,
>(
  prototype: TClient,
  target: (client: TClient) => TTarget,
  names: ReadonlyArray<TName>
): void {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(prototype, name)) {
      throw new Error(`BackendClient already defines ${name}`)
    }
    const method = {
      [name](this: TClient, ...args: unknown[]): unknown {
        const delegate = target(this)
        const fn = delegate[name] as (...args: unknown[]) => unknown
        return fn.apply(delegate, args)
      },
    }[name]
    Object.defineProperty(prototype, name, {
      value: method,
      writable: true,
      enumerable: false,
      configurable: true,
    })
  }
}

export const hostIntegrationBackendMethods = [
  'availableRustTerminals',
  'openRepositoryTerminal',
  'openCustomRepositoryTerminal',
  'availableRustEditors',
  'openNamedRepositoryEditor',
  'validateCustomIntegrationPath',
  'resolveMacOSAppPath',
  'parseWindowsIntegrationArguments',
  'openCustomRepositoryEditor',
  'openCustomGlobalGitConfigEditor',
  'openGlobalGitConfigEditor',
  'shellEnvironment',
  'resolveExecutable',
  'gitForWindowsInstallPath',
  'windowsCopilotInstallMetadata',
  'openCopilotApp',
  'gitVersion',
  'globalGitSettingValue',
  'setGlobalGitSetting',
] as const satisfies ReadonlyArray<keyof HostIntegrationBackend>

export const repositoryInfoBackendMethods = [
  'globalGitConfigPath',
  'lfsAvailable',
  'installGlobalLfsFilters',
  'installRepositoryLfsHooks',
  'repositoryUsesLfs',
  'repositoryLfsFileTracking',
  'repositoryGitReadSetting',
  'repositoryGitDescription',
  'repositorySubmoduleDisplayUrl',
  'setRepositoryGitDescription',
  'repositoryGitIgnore',
  'writeRepositoryCreationFile',
] as const satisfies ReadonlyArray<keyof RepositoryInfoBackend>

export const commitBackendMethods = [
  'createInitialCommit',
  'repositoryAssistedCommitConfig',
  'repositoryAssistedCommitPushConfiguration',
  'repositoryAssistedCommitConfigValues',
  'repositoryAssistedCommitAttributeSource',
  'repositoryAssistedCommitConfigPath',
  'repositoryAssistedCommitRefFormat',
  'repositoryAssistedCommitStagedConfigValues',
  'repositoryAssistedCommitRefs',
  'repositoryAssistedCommitIndexEntries',
  'repositoryAssistedCommitIndexState',
  'repositoryAssistedCommitRealpath',
  'repositoryAssistedCommitStat',
  'repositoryAssistedCommitReadFile',
  'repositoryAssistedCommitReadLink',
  'repositoryAssistedCommitVerifiedRead',
  'repositoryAssistedCommitVerifiedReadMany',
  'repositoryAssistedCommitWorkspaceCreate',
  'repositoryAssistedCommitWorkspaceRemove',
  'repositoryAssistedCommitRename',
  'repositoryAssistedCommitUnlink',
  'repositoryAssistedCommitSelectedFileState',
  'repositoryAssistedCommitReadDir',
  'repositoryAssistedCommitPushParentsVerify',
  'repositoryAssistedCommitSelectedFilesVerify',
  'repositoryAssistedCommitPushDirectoryScan',
  'repositoryAssistedCommitTreeEntry',
  'repositoryAssistedCommitTreeRevision',
  'repositoryAssistedCommitCaptureConfig',
  'repositoryAssistedCommitIndexTree',
  'repositoryAssistedCommitDiffDriver',
  'repositoryAssistedCommitBlob',
  'repositoryAssistedCommitHashBlob',
  'repositoryAssistedCommitVerifyCreatedCommit',
  'repositoryAssistedCommitValidateMessages',
  'repositoryAssistedCommitPrivateTip',
  'repositoryAssistedCommitFrozenDiff',
  'repositoryAssistedCommitCertifyDiff',
  'repositoryAssistedCommitNativeFullConversion',
  'repositoryAssistedCommitCreate',
  'repositoryAssistedCommitGitPath',
  'repositoryAssistedCommitPushPaths',
  'repositoryAssistedCommitSafety',
  'repositoryAssistedCommitHead',
  'repositoryAssistedCommitFenceCapture',
  'repositoryAssistedCommitFenceVerify',
  'repositoryAssistedCommitFenceVerifyMany',
  'repositoryAssistedCommitFenceRelease',
  'repositoryAssistedCommitLockAcquire',
  'repositoryAssistedCommitLockRelease',
  'repositoryAssistedCommitLockConsume',
  'repositoryAssistedCommitLockWrite',
  'repositoryAssistedCommitInstallFile',
  'repositoryAssistedCommitInitializePrivate',
  'repositoryHasMergeCommits',
  'repositoryRendererCommit',
  'repositoryRendererCommitChanges',
  'repositoryRendererCommitDiff',
  'repositorySelectedCommitPreview',
  'prepareSelectedCommit',
  'publishSelectedCommit',
  'listCommitCheckpoints',
  'forgetCommitCheckpoint',
  'inspectCommitCheckpoint',
  'recoverPublishedCommitCheckpoint',
  'closeUnchangedCommitCheckpoint',
  'revalidateCommitCheckpoint',
  'revertReviewedCommit',
] as const satisfies ReadonlyArray<keyof CommitBackend>

export const checkoutBackendMethods = [
  'checkoutDetachedCommit',
  'repositoryBranchCheckouts',
  'repositoryCheckoutIndex',
  'repositoryCheckoutHeadPaths',
  'reviewBranchCheckout',
  'checkoutReviewedBranch',
  'checkoutDirectBranch',
] as const satisfies ReadonlyArray<keyof CheckoutBackend>

export const repositoryLifecycleBackendMethods = [
  'initializeDesktopRepository',
  'repositoryEffectiveGitIdentity',
  'repositoryWorktrees',
] as const satisfies ReadonlyArray<keyof RepositoryLifecycleBackend>

export const remoteBackendMethods = [
  'repositorySafeFetchRemotes',
  'repositorySafeRemoteUrl',
  'manageRepositoryRemote',
  'repositoryAssistedCommitRemotePushUrls',
  'refreshRepositoryRemoteHead',
] as const satisfies ReadonlyArray<keyof RemoteBackend>

export const rendererBackendMethods = [
  'repositoryRendererHooks',
  'repositoryRendererCredential',
  'repositoryRendererHistory',
  'repositoryRendererReflog',
  'repositoryRendererTagRefs',
  'repositoryRendererCompareDiff',
  'repositoryRendererCompareChanges',
  'repositoryRendererWorkingDiff',
] as const satisfies ReadonlyArray<keyof RendererBackend>

export const repositoryRefsBackendMethods = [
  'repositoryRefLockContext',
  'repositorySymbolicRef',
  'repositoryGitIdentityValue',
  'setRepositoryGitIdentityValue',
  'repositoryBranches',
  'mergedRepositoryBranches',
  'branchesPointingAt',
  'repositoryAheadBehind',
  'repositoryRevisionList',
  'repositoryAuthors',
] as const satisfies ReadonlyArray<keyof RepositoryRefsBackend>

export const repositoryPathBackendMethods = [
  'repositoryType',
  'directoryExists',
  'pathExists',
  'canonicalMutationPath',
  'trustRepository',
  'repositoryIndexChanges',
  'repositoryProtectedResources',
] as const satisfies ReadonlyArray<keyof RepositoryPathBackend>

export const cloneBackendMethods = [
  'cloneDestinationStatus',
  'listNativeCloneRecoveries',
  'cloneRepository',
  'cloneSelectedRepository',
  'recoverNativeClone',
] as const satisfies ReadonlyArray<keyof CloneBackend>

export const refMutationBackendMethods = [
  'mutateRepositoryWorktree',
  'mutateRepositoryTag',
  'resetRepository',
  'mixedResetRepository',
] as const satisfies ReadonlyArray<keyof RefMutationBackend>

export const conflictResolutionBackendMethods = [
  'repositoryWorkingFileMetadataVersions',
  'repositoryWriteWorkingFile',
  'repositoryCopilotConflictBasis',
  'repositoryResolveManualConflict',
  'repositoryReadSnapshot',
  'repositoryResolutionDiff',
  'verifySelectedIndex',
  'repositoryInterpretTrailers',
] as const satisfies ReadonlyArray<keyof ConflictResolutionBackend>

export const indexBackendMethods = [
  'repositoryResetIndex',
  'repositoryUpdateIndex',
  'repositoryUnstageAll',
  'repositoryResetSubmodules',
  'repositoryDiscardBatchPreview',
  'repositoryDiscardBatch',
  'repositoryDiscardHistory',
  'repositoryStageSelectedLines',
  'repositoryStageRenamedLines',
  'repositoryDiscardSelection',
] as const satisfies ReadonlyArray<keyof IndexBackend>

export const repositoryMutationBackendMethods = [
  'repositoryDeleteInitialHead',
  'repositorySubmoduleStatus',
  'repositoryUpdateSubmodules',
] as const satisfies ReadonlyArray<keyof RepositoryMutationBackend>

export const mergeBackendMethods = [
  'repositoryMergeBase',
  'repositoryMergeTreePreview',
  'finishRepositoryMergeCommit',
  'abortRepositorySquashMerge',
  'fastForwardRepositoryBranches',
  'startRepositoryMerge',
] as const satisfies ReadonlyArray<keyof MergeBackend>

export const branchBackendMethods = [
  'createRepositoryBranch',
  'previewRemoteBranchDeletion',
  'previewCombinedBranchDeletion',
  'applyRemoteBranchDeletion',
  'remoteBranchDeletionHistory',
  'restoreRemoteBranchTip',
  'deleteRepositoryBranch',
  'renameRepositoryBranch',
] as const satisfies ReadonlyArray<keyof BranchBackend>

export const stashBackendMethods = [
  'repositoryStashChanges',
  'saveDesktopStash',
  'mutateDesktopStash',
] as const satisfies ReadonlyArray<keyof StashBackend>

export const blobBackendMethods = [
  'repositoryBlobSnapshot',
  'repositoryBlobPrefix',
  'repositoryBlobChunk',
] as const satisfies ReadonlyArray<keyof BlobBackend>

export const discardRecoveryBackendMethods = [
  'repositoryWorkingDiff',
  'undoRepositoryDiscard',
  'forgetRepositoryDiscard',
] as const satisfies ReadonlyArray<keyof DiscardRecoveryBackend>

export const rebaseBackendMethods = [
  'repositoryRebaseInteractive',
  'startRepositoryRebase',
  'continueRepositoryRebase',
  'repositoryRebaseState',
] as const satisfies ReadonlyArray<keyof RebaseBackend>

export const operationStateBackendMethods = [
  'startRepositoryCherryPick',
  'continueRepositoryCherryPick',
  'abortRepositoryGitOperation',
  'repositoryCherryPickState',
  'repositoryLastFetch',
  'repositoryStatusContext',
  'repositoryConflictDetails',
  'detailedRepositoryStatus',
] as const satisfies ReadonlyArray<keyof OperationStateBackend>

export const copilotBackendMethods = [
  'copilotProbe',
  'copilotListModels',
  'copilotQuotaSnapshots',
  'copilotCreateSession',
  'copilotSendMessage',
  'copilotCloseSession',
  'copilotCommitDiffDetail',
  'copilotCommitDiffForRepository',
  'copilotGenerateForRepository',
  'copilotGenerateCommitMessage',
] as const satisfies ReadonlyArray<keyof CopilotBackend>

/** Public BackendClient methods supplied by `forwardMethods`. */
export type ForwardedBackendMethods = Pick<
  HostIntegrationBackend,
  (typeof hostIntegrationBackendMethods)[number]
> &
  Pick<RepositoryInfoBackend, (typeof repositoryInfoBackendMethods)[number]> &
  Pick<CommitBackend, (typeof commitBackendMethods)[number]> &
  Pick<CheckoutBackend, (typeof checkoutBackendMethods)[number]> &
  Pick<
    RepositoryLifecycleBackend,
    (typeof repositoryLifecycleBackendMethods)[number]
  > &
  Pick<RemoteBackend, (typeof remoteBackendMethods)[number]> &
  Pick<RendererBackend, (typeof rendererBackendMethods)[number]> &
  Pick<RepositoryRefsBackend, (typeof repositoryRefsBackendMethods)[number]> &
  Pick<RepositoryPathBackend, (typeof repositoryPathBackendMethods)[number]> &
  Pick<CloneBackend, (typeof cloneBackendMethods)[number]> &
  Pick<RefMutationBackend, (typeof refMutationBackendMethods)[number]> &
  Pick<
    ConflictResolutionBackend,
    (typeof conflictResolutionBackendMethods)[number]
  > &
  Pick<IndexBackend, (typeof indexBackendMethods)[number]> &
  Pick<
    RepositoryMutationBackend,
    (typeof repositoryMutationBackendMethods)[number]
  > &
  Pick<MergeBackend, (typeof mergeBackendMethods)[number]> &
  Pick<BranchBackend, (typeof branchBackendMethods)[number]> &
  Pick<StashBackend, (typeof stashBackendMethods)[number]> &
  Pick<BlobBackend, (typeof blobBackendMethods)[number]> &
  Pick<DiscardRecoveryBackend, (typeof discardRecoveryBackendMethods)[number]> &
  Pick<RebaseBackend, (typeof rebaseBackendMethods)[number]> &
  Pick<OperationStateBackend, (typeof operationStateBackendMethods)[number]> &
  Pick<CopilotBackend, (typeof copilotBackendMethods)[number]>
