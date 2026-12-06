export type BoundaryNodeBackendDependencies = Pick<
  typeof import('./assisted-commit-push-boundary-support'),
  | 'boundaryState'
  | 'boundaryModules'
  | 'backend'
  | 'assistedCommitLocks'
  | 'allocateLockId'
  | 'fireHarnessHook'
  | 'hostPromises'
  | 'hostCode'
  | 'hostVerifiedRead'
  | 'lockEntry'
  | 'lockStatIdentity'
  | 'interceptingGitExec'
  | 'throwPendingHistoryFailure'
  | 'parseDetailedStatusOutput'
>
