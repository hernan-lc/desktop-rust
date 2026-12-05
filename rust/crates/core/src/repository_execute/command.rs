use crate::*;

impl Repository {
    pub(crate) async fn command(&self, operation: Operation) -> Result<Vec<OsString>> {
        use Operation::*;
        let command = match operation {
            RenameBranch { .. }
            | RenameBranchPreview { .. }
            | BranchRenameHistory
            | AcknowledgeBranchRename { .. } => unreachable!("handled by execute"),
            TrackBranch { name, upstream } => {
                self.validate_branch(&name).await?;
                self.resolve_commit(&upstream).await?;
                let full = self
                    .run(&args(&[
                        "rev-parse",
                        "--symbolic-full-name",
                        "--verify",
                        "--end-of-options",
                        &upstream,
                    ]))
                    .await?;
                let reference = String::from_utf8(full.stdout)?.trim().to_owned();
                if full.code != 0 || !reference.starts_with("refs/") {
                    bail!("upstream must name a branch ref");
                }
                args(&[
                    "branch",
                    &format!("--set-upstream-to={reference}"),
                    "--",
                    &name,
                ])
            }
            Detach { commit } => {
                args(&["switch", "--detach", &self.resolve_commit(&commit).await?])
            }
            Recover { kind, action } => {
                let expected = match kind {
                    RecoveryKind::Merge => "merge",
                    RecoveryKind::Rebase => "rebase",
                    RecoveryKind::CherryPick => "cherry_pick",
                    RecoveryKind::Revert => "revert",
                    RecoveryKind::Am => "am",
                };
                if self
                    .operation_state()
                    .await?
                    .is_none_or(|state| state.kind != expected)
                {
                    bail!("the requested Git operation is not in progress");
                }
                if matches!(kind, RecoveryKind::Merge) && matches!(action, RecoveryAction::Skip) {
                    bail!("merge has no skip action");
                }
                let command = if expected == "cherry_pick" {
                    "cherry-pick"
                } else {
                    expected
                };
                let flag = match action {
                    RecoveryAction::Continue => "--continue",
                    RecoveryAction::Abort => "--abort",
                    RecoveryAction::Skip => "--skip",
                    RecoveryAction::Quit => "--quit",
                };
                args(&[command, flag])
            }
            WorktreePrune { dry_run } => {
                let mut command = args(&["worktree", "prune", "--verbose"]);
                if dry_run {
                    command.push("--dry-run".into());
                }
                command
            }
            GitSettings { .. }
            | GitIdentityValue { .. }
            | GitEffectiveIdentity { .. }
            | GitDescription
            | IndexChanges
            | RendererCommit { .. }
            | RendererAuthors { .. }
            | RendererCompareChanges { .. }
            | RendererResolutionBegin
            | RendererResolutionAppend { .. }
            | RendererResolutionDiff { .. }
            | RendererHistory { .. }
            | RendererRecentBranches
            | RendererBranchCheckouts { .. }
            | RendererStashLog
            | RendererTagRefs
            | RendererCommitChanges { .. }
            | RefLockContext { .. }
            | AssistedCommitHead { .. }
            | AssistedCommitSafety
            | AssistedCommitConfig
            | AssistedCommitPushConfig { .. }
            | AssistedCommitConfigValues { .. }
            | AssistedCommitRemotePushUrls { .. }
            | AssistedCommitConfigPath { .. }
            | AssistedCommitStagedConfigValues { .. }
            | AssistedCommitRefFormat { .. }
            | AssistedCommitRefs
            | AssistedCommitIndexEntries
            | AssistedCommitIndexState { .. }
            | AssistedCommitRealpath { .. }
            | AssistedCommitStat { .. }
            | AssistedCommitReadFile { .. }
            | AssistedCommitReadLink { .. }
            | AssistedCommitVerifiedRead { .. }
            | AssistedCommitVerifiedReadMany { .. }
            | AssistedCommitWorkspaceCreate
            | AssistedCommitWorkspaceRemove { .. }
            | AssistedCommitRename { .. }
            | AssistedCommitUnlink { .. }
            | AssistedCommitSelectedFileState { .. }
            | AssistedCommitReadDir { .. }
            | AssistedCommitPushParentsVerify { .. }
            | AssistedCommitSelectedFilesVerify { .. }
            | AssistedCommitPushDirectoryScan { .. }
            | AssistedCommitGitPath { .. }
            | AssistedCommitFenceCapture { .. }
            | AssistedCommitFenceVerify { .. }
            | AssistedCommitFenceVerifyMany { .. }
            | AssistedCommitFenceRelease { .. }
            | AssistedCommitLockAcquire { .. }
            | AssistedCommitLockRelease { .. }
            | AssistedCommitLockConsume { .. }
            | AssistedCommitLockWrite { .. }
            | AssistedCommitInstallFile { .. }
            | AssistedCommitInitializePrivate { .. }
            | AssistedCommitAttributeSource { .. }
            | AssistedCommitTreeEntry { .. }
            | AssistedCommitBlob { .. }
            | AssistedCommitHashBlob { .. }
            | AssistedCommitVerifyCreatedCommit { .. }
            | AssistedCommitValidateMessages { .. }
            | AssistedCommitPrivateTip { .. }
            | AssistedCommitFrozenDiff { .. }
            | AssistedCommitCertifyDiff { .. }
            | AssistedCommitNativeFullConversion { .. }
            | AssistedCommitCreate { .. }
            | AssistedCommitDiffDriver { .. }
            | AssistedCommitCaptureConfig { .. }
            | AssistedCommitIndexTree { .. }
            | AssistedCommitTreeRevision { .. }
            | RendererHooks { .. }
            | RendererCredential { .. }
            | AssistedCommitPushPaths { .. }
            | MergeBase { .. }
            | MergeTreePreview { .. }
            | InterpretTrailers { .. }
            | RendererCommitDiff { .. }
            | RendererCompareDiff { .. }
            | RendererCompareDiffChunk { .. }
            | RendererCompareDiffRelease { .. }
            | RendererStagedDiff { .. }
            | RendererWorkingDiff { .. }
            | RendererWorkingFile { .. }
            | RendererWorkingFileMetadata { .. }
            | RendererWriteWorkingFile { .. }
            | RendererBlobPrefix { .. }
            | RendererBlobSnapshot { .. }
            | RendererBlobChunk { .. }
            | SafeFetchRemotes
            | ManageRemote { .. }
            | SetGitDescription { .. }
            | WriteCreationFile { .. }
            | GitIgnore { .. }
            | GitReadSetting { .. }
            | SetGitSetting { .. }
            | Worktrees
            | WorktreeAdd { .. }
            | RendererWorktreePreview { .. }
            | RendererWorktreeApply { .. }
            | WorktreeRemove { .. }
            | WorktreeMove { .. }
            | WorktreeLock { .. } => unreachable!("handled by execute"),
            Submodules
            | RendererCheckoutIndex { .. }
            | RendererCheckoutHeadPaths { .. }
            | RendererResetIndex { .. }
            | RendererUpdateIndex { .. }
            | RendererUnstageAll
            | RendererRemoveIndexAll
            | RendererDeleteInitialHead { .. }
            | RendererUpdateRefTransaction { .. }
            | VerifySelectedIndex { .. }
            | RendererSubmoduleStatus
            | RendererResetSubmodules { .. }
            | RendererUpdateSubmodules { .. }
            | SubmoduleDisplayUrl { .. }
            | SubmoduleUpdate { .. }
            | SubmoduleSync { .. }
            | SubmoduleDeinit { .. }
            | SubmoduleAdd { .. } => unreachable!("handled by execute"),
            Status => args(&[
                "status",
                "--porcelain=v1",
                "--branch",
                "--untracked-files=normal",
            ]),
            LfsTransfer { .. }
            | LfsCheckout { .. }
            | LfsTrack { .. }
            | LfsUntrack { .. }
            | LfsToolStatus
            | LfsStatus { .. }
            | LfsFileTracking { .. }
            | LfsInstall { .. } => unreachable!("handled by execute"),
            Snapshot
            | StatusDetailed { .. }
            | Github { .. }
            | DiffDetail { .. }
            | SelectDiff { .. }
            | SelectRenamedDiff { .. }
            | DiscardPreview { .. }
            | DiscardBatchPreview { .. }
            | DiscardBatch { .. }
            | Discard { .. }
            | ListDiscards
            | ForgetDiscard { .. }
            | UndoDiscard { .. }
            | History { .. }
            | CommitFiles { .. }
            | CommitDiff { .. }
            | BranchList
            | StatusContext
            | RendererLastFetch
            | RendererCherryPickState
            | RendererRebaseState
            | StatusConflictDetails { .. }
            | BranchEnumeration { .. }
            | BranchMerged { .. }
            | BranchPointsAt { .. }
            | AheadBehind { .. }
            | RevisionList { .. }
            | HasMergeCommits { .. }
            | BranchPolicy
            | BranchNameRules { .. }
            | RepositoryContext
            | PublishContext { .. }
            | PublishPreview { .. }
            | PublishCreate { .. }
            | PublishContinuePreview { .. }
            | PublishContinue { .. }
            | PublishHistory {}
            | AcknowledgePublish { .. }
            | PublishOrganizations { .. }
            | RepositoryAccount
            | RepositoryAccountCatalog
            | RepositoryAccountPreview { .. }
            | SetRepositoryAccount { .. }
            | UpstreamSetupPreview
            | SetupUpstream { .. }
            | RefreshRepositoryContext
            | SetForkContributionTarget { .. }
            | ConflictDetail { .. }
            | StageConflict { .. }
            | ResolveConflict { .. } => {
                unreachable!("handled by execute")
            }
            Log => args(&[
                "log",
                "-30",
                "--oneline",
                "--decorate",
                "--no-show-signature",
            ]),
            Branches => args(&["branch", "--list", "--no-color"]),
            Diff { staged, path } => {
                let mut command = args(&["diff", "--no-ext-diff", "--no-textconv", "--no-color"]);
                if staged {
                    command.push("--cached".into());
                }
                command.push("--".into());
                if let Some(path) = path {
                    command.push(validate_path(path)?);
                }
                command
            }
            Stage { paths } => path_command(&["add", "--"], paths)?,
            Unstage { paths } => {
                // reset HEAD does not work before the first commit.
                let head = self.run(&args(&["rev-parse", "--verify", "HEAD"])).await?;
                if head.code == 0 {
                    path_command(&["reset", "--quiet", "HEAD", "--"], paths)?
                } else {
                    path_command(&["rm", "--cached", "--force", "--quiet", "--"], paths)?
                }
            }
            Commit { .. }
            | CommitPreview
            | SelectedCommitPreview { .. }
            | PrepareSelectedCommit { .. }
            | PublishSelectedCommit { .. }
            | ListCommitCheckpoints
            | InspectCommitCheckpoint { .. }
            | RevalidateCommitCheckpoint { .. }
            | RecoverPublishedCommitCheckpoint { .. }
            | CloseUnchangedCommitCheckpoint { .. }
            | ForgetCommitCheckpoint { .. }
            | InitialCommit { .. }
            | RendererFinishMergeCommit
            | RendererAbortSquash { .. } => {
                unreachable!("handled by execute")
            }
            Checkout { .. }
            | CheckoutPreview { .. }
            | RendererCheckoutDirect { .. }
            | RendererDetachPreview { .. }
            | RendererDetach { .. }
            | RendererRevertPreview { .. }
            | RendererRevert { .. }
            | RendererCherryPickContinuePreview { .. }
            | RendererCherryPickStartPreview { .. }
            | RendererCherryPickStart { .. }
            | RendererCherryPickContinue { .. }
            | RendererRebaseContinuePreview { .. }
            | RendererRebaseStartPreview { .. }
            | RendererMergeStartPreview { .. }
            | RendererMixedResetPreview { .. }
            | RendererResetPreview { .. }
            | RendererReset { .. }
            | RendererFastForwardPreview { .. }
            | RendererFetchPreview { .. }
            | RendererFetch { .. }
            | RendererPullPreview { .. }
            | RendererPull { .. }
            | RendererPushPreview { .. }
            | RendererPush { .. }
            | RendererRemoteHeadPreview { .. }
            | RendererRemoteHead { .. }
            | RendererFastForward { .. }
            | RendererMixedReset { .. }
            | RendererMergeStart { .. }
            | RendererRebaseStart { .. }
            | RendererRebaseInteractive { .. }
            | RendererRebaseContinue { .. }
            | CheckoutHistory
            | AcknowledgeCheckout { .. } => unreachable!("handled by execute"),
            CreateBranch { .. } | CreateBranchPreview { .. } => unreachable!("handled by execute"),
            RemoteDeletionTargets
            | RemoteBranchDeletePreview { .. }
            | DeleteRemoteBranch { .. }
            | RemoteDeletionHistory
            | RestoreRemoteTip { .. }
            | ForgetRemoteDeletion { .. } => unreachable!("handled by execute"),
            DeleteBranch { .. }
            | DeleteBranchPreview { .. }
            | DeletedBranches
            | RestoreDeletedBranch { .. }
            | ForgetDeletedBranch { .. } => unreachable!("handled by execute"),
            Fetch { remote } => {
                validate_remote(&remote)?;
                args(&["fetch", "--", &remote])
            }
            Pull { remote, branch } => {
                validate_remote(&remote)?;
                self.validate_branch(&branch).await?;
                args(&["pull", "--ff-only", "--", &remote, &branch])
            }
            Push {
                remote,
                branch,
                set_upstream,
            } => {
                validate_remote(&remote)?;
                self.validate_branch(&branch).await?;
                let mut command = args(&["push"]);
                if set_upstream {
                    command.push("--set-upstream".into());
                }
                command.extend(args(&[
                    "--",
                    &remote,
                    &format!("refs/heads/{branch}:refs/heads/{branch}"),
                ]));
                command
            }
            Merge { branch } => args(&["merge", "--no-edit", &self.resolve_commit(&branch).await?]),
            MergeAbort => args(&["merge", "--abort"]),
            Rebase { branch } => args(&["rebase", &self.resolve_commit(&branch).await?]),
            RebaseAbort => args(&["rebase", "--abort"]),
            RebaseContinue => args(&["rebase", "--continue"]),
            CherryPick { commit, mainline } => {
                self.replay_command("cherry-pick", &commit, mainline)
                    .await?
            }
            Revert { commit, mainline } => self.replay_command("revert", &commit, mainline).await?,
            StashSave { .. }
            | StashList
            | RendererStashChanges { .. }
            | RendererStashSave { .. }
            | RendererStashPop { .. }
            | RendererStashDrop { .. }
            | StashFiles { .. }
            | StashApply { .. }
            | StashDrop { .. }
            | StashMove { .. } => unreachable!("handled by execute"),
            Tags => args(&["tag", "--list"]),
            TagCreate { name, target } => {
                self.validate_tag(&name).await?;
                let target = self
                    .resolve_commit(target.as_deref().unwrap_or("HEAD"))
                    .await?;
                args(&["tag", "--", &name, &target])
            }
            TagCreateAnnotated { name, target } => {
                self.validate_tag(&name).await?;
                anyhow::ensure!(
                    !target.is_empty() && target.len() <= 4096 && !target.contains('\0'),
                    "invalid target commit"
                );
                let target = self.resolve_commit(&target).await?;
                args(&["tag", "-a", "-m", "", "--", &name, &target])
            }
            TagDelete { name } => {
                self.validate_tag(&name).await?;
                args(&["tag", "-d", "--", &name])
            }
            Remotes => args(&["remote", "-v"]),
            AddRemote { name, url } => {
                validate_remote(&name)?;
                if url.is_empty()
                    || url.starts_with('-')
                    || url.contains(['\0', '\n', '\r'])
                    || url.starts_with("ext::")
                {
                    bail!("invalid remote URL");
                }
                args(&["remote", "add", "--", &name, &url])
            }
            RemoveRemote { name } => {
                validate_remote(&name)?;
                args(&["remote", "remove", "--", &name])
            }
            CopilotProbe { .. }
            | CopilotCreateSession { .. }
            | CopilotSendMessage { .. }
            | CopilotCloseSession { .. }
            | CopilotCommitDiffDetail { .. }
            | CopilotGenerateCommitMessage { .. } => {
                unreachable!("handled by execute")
            }
        };
        Ok(command)
    }
}
