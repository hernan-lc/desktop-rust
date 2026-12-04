use super::*;

impl Backend {
    pub fn admit(&self, args: Vec<Value>) -> Result<ReadJob> {
        let [value]: [Value; 1] = args
            .try_into()
            .map_err(|_| AppError::BadArgs("backend read requires exactly one request".into()))?;
        let request: ReadRequest = serde_json::from_value(value)?;
        let maximum = if matches!(&request.method, ReadMethod::AssistedCommitCreate) {
            3_600_000
        } else {
            60_000
        };
        if !matches!(&request.method, ReadMethod::RendererAuthors) && request.revisions.is_some() {
            return Err(AppError::BadArgs(
                "revisions only apply to author reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererBranchCheckouts)
            && request.after_date.is_some()
        {
            return Err(AppError::BadArgs(
                "after_date only applies to checkout history".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererHistory)
            && (request.limit.is_some()
                || request.skip.is_some()
                || request.first_parent.is_some()
                || request.exclude_remotes.is_some())
        {
            return Err(AppError::BadArgs(
                "history options only apply to history reads".into(),
            ));
        }
        if !Path::new(&request.repository_path).is_absolute() {
            return Err(AppError::BadArgs("repository path must be absolute".into()));
        }
        if !matches!(
            &request.method,
            ReadMethod::AheadBehind | ReadMethod::RevisionList | ReadMethod::HasMergeCommits
        ) && request.range.is_some()
        {
            return Err(AppError::BadArgs(
                "range only applies to revision reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::StatusConflictDetails) && request.kind.is_some() {
            return Err(AppError::BadArgs(
                "kind only applies to conflict detail reads".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::GitIdentityValue | ReadMethod::GitReadSetting
        ) && (request.key.is_some() || request.only_local.is_some())
        {
            return Err(AppError::BadArgs(
                "identity options only apply to Git identity reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::GitReadSetting)
            && request.canonical_bool.is_some()
        {
            return Err(AppError::BadArgs(
                "boolean parsing only applies to Git setting reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitGitPath)
            && request.git_path.is_some()
        {
            return Err(AppError::BadArgs(
                "git_path only applies to assisted-commit Git path reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererHooks) && request.filter.is_some() {
            return Err(AppError::BadArgs(
                "filter only applies to renderer hook discovery".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitTreeEntry
                | ReadMethod::AssistedCommitVerifyCreatedCommit
                | ReadMethod::AssistedCommitFrozenDiff
        ) && request.tree.is_some()
        {
            return Err(AppError::BadArgs(
                "tree only applies to assisted tree entry reads and commit verification".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitBlob | ReadMethod::AssistedCommitVerifyCreatedCommit
        ) && request.sha.is_some()
        {
            return Err(AppError::BadArgs(
                "sha only applies to assisted blob reads and commit verification".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitAttributeSource)
            && request.variable.is_some()
        {
            return Err(AppError::BadArgs(
                "variable only applies to assisted attribute source reads".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitTreeRevision | ReadMethod::AssistedCommitNativeFullConversion
        ) && request.revision.is_some()
        {
            return Err(AppError::BadArgs(
                "revision only applies to assisted tree revision and native conversion reads"
                    .into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitIndexTree
                | ReadMethod::AssistedCommitFrozenDiff
                | ReadMethod::AssistedCommitCertifyDiff
                | ReadMethod::AssistedCommitNativeFullConversion
        ) && request.base.is_some()
        {
            return Err(AppError::BadArgs(
                "base only applies to assisted index tree and frozen diff reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitIndexTree) {
            if request.entries.is_some() {
                return Err(AppError::BadArgs(
                    "entries only apply to assisted index tree reads".into(),
                ));
            }
            if request.index_entries_base64.is_some() {
                return Err(AppError::BadArgs(
                    "index_entries_base64 only applies to assisted index tree reads".into(),
                ));
            }
            if request.include_index.is_some() {
                return Err(AppError::BadArgs(
                    "include_index only applies to assisted index tree reads".into(),
                ));
            }
            if request.use_environment_index.is_some() {
                return Err(AppError::BadArgs(
                    "use_environment_index only applies to assisted index tree reads".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitTreeEntry
                | ReadMethod::AssistedCommitDiffDriver
                | ReadMethod::AssistedCommitHashBlob
                | ReadMethod::AssistedCommitCertifyDiff
                | ReadMethod::AssistedCommitNativeFullConversion
        ) && request.path.is_some()
        {
            return Err(AppError::BadArgs(
                "path only applies to assisted tree entry and diff driver reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitCreate) {
            if request.message_base64.is_some() {
                return Err(AppError::BadArgs(
                    "message_base64 only applies to assisted commit creation".into(),
                ));
            }
            if request.skip_hooks.is_some() {
                return Err(AppError::BadArgs(
                    "skip_hooks only applies to assisted commit creation".into(),
                ));
            }
            if request.allow_empty.is_some() {
                return Err(AppError::BadArgs(
                    "allow_empty only applies to assisted commit creation".into(),
                ));
            }
            if request.interactive_hook_decision.is_some() {
                return Err(AppError::BadArgs(
                    "interactive_hook_decision only applies to assisted commit creation".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitValidateMessages | ReadMethod::AssistedCommitCreate
        ) && request.sign_off.is_some()
        {
            return Err(AppError::BadArgs(
                "sign_off only applies to assisted commit creation or message validation".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitValidateMessages) {
            if request.initial_sha.is_some() {
                return Err(AppError::BadArgs(
                    "initial_sha only applies to assisted message validation".into(),
                ));
            }
            if request.trees.is_some() {
                return Err(AppError::BadArgs(
                    "trees only applies to assisted message validation".into(),
                ));
            }
            if request.messages.is_some() {
                return Err(AppError::BadArgs(
                    "messages only applies to assisted message validation".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitVerifyCreatedCommit
        ) && request.parent.is_some()
        {
            return Err(AppError::BadArgs(
                "parent only applies to assisted commit verification".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitHashBlob | ReadMethod::AssistedCommitNativeFullConversion
        ) {
            if request.bytes_base64.is_some() {
                return Err(AppError::BadArgs(
                    "bytes_base64 only applies to assisted blob writes and native conversion"
                        .into(),
                ));
            }
            if request.snapshot_id.is_some() || request.size.is_some() {
                return Err(AppError::BadArgs(
                    "snapshot input only applies to assisted blob writes and native conversion"
                        .into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitNativeFullConversion
        ) {
            if request.mode.is_some() {
                return Err(AppError::BadArgs(
                    "mode only applies to assisted native conversion".into(),
                ));
            }
            if request.filter_output.is_some() {
                return Err(AppError::BadArgs(
                    "filter_output only applies to assisted native conversion".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::LfsFileTracking | ReadMethod::AssistedCommitFrozenDiff
        ) && request.paths.is_some()
        {
            return Err(AppError::BadArgs(
                "paths only apply to file-tracking and frozen diff reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererCredential) {
            if request.command.is_some() {
                return Err(AppError::BadArgs(
                    "command only applies to renderer credentials".into(),
                ));
            }
            if request.input_base64.is_some() {
                return Err(AppError::BadArgs(
                    "input_base64 only applies to renderer credentials".into(),
                ));
            }
            if request.interactive.is_some() {
                return Err(AppError::BadArgs(
                    "interactive only applies to renderer credentials".into(),
                ));
            }
            if request.software_rendering.is_some() {
                return Err(AppError::BadArgs(
                    "software_rendering only applies to renderer credentials".into(),
                ));
            }
        }
        if !matches!(&request.method, ReadMethod::SubmoduleDisplayUrl)
            && request.submodule_path.is_some()
        {
            return Err(AppError::BadArgs(
                "submodule_path only applies to submodule URL reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::SafeRemoteUrl) && request.remote_name.is_some() {
            return Err(AppError::BadArgs(
                "remote_name only applies to remote URL reads".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::SymbolicRef | ReadMethod::RefLockContext
        ) && request.reference.is_some()
        {
            return Err(AppError::BadArgs(
                "reference only applies to symbolic or locked ref reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RefLockContext)
            && request.expected_value.is_some()
        {
            return Err(AppError::BadArgs(
                "expected_value only applies to locked ref reads".into(),
            ));
        }
        let repository_path = request.repository_path.clone();
        let request_id = request.request_id;
        let deadline_ms = request.deadline_ms;
        let operation = read_operation::backend_operation_for_read_request(request)?;
        let duration = deadline_ms.unwrap_or(maximum);
        if !(1..=maximum).contains(&duration) {
            return Err(AppError::BadArgs(format!(
                "deadline_ms must be between 1 and {maximum}"
            )));
        }
        let token = Cancellation::default();
        if let Some(id) = request_id {
            let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if jobs.len() >= self.capacity || jobs.contains_key(&id) {
                return Err(AppError::Coded {
                    code: "EBUSY".into(),
                    message: "backend read queue is full or request ID is already active".into(),
                });
            }
            jobs.insert(id, token.clone());
        }
        Ok(ReadJob {
            path: repository_path,
            operation,
            token,
            id: request_id,
            jobs: self.jobs.clone(),
            deadline: Instant::now() + Duration::from_millis(duration),
        })
    }
}
