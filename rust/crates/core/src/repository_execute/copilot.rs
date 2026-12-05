use crate::*;

impl Repository {
    pub(crate) fn handles_copilot_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::CopilotProbe { .. }
                | Operation::CopilotCreateSession { .. }
                | Operation::CopilotSendMessage { .. }
                | Operation::CopilotCloseSession { .. }
                | Operation::CopilotCommitDiffDetail { .. }
                | Operation::CopilotGenerateCommitMessage { .. }
        )
    }

    pub(crate) async fn execute_copilot_operation(&self, operation: Operation) -> Result<Value> {
        match operation {
            Operation::CopilotProbe { runtime_root } => {
                return self.copilot_probe(runtime_root.as_deref()).await;
            }
            Operation::CopilotCreateSession {
                model,
                reasoning_effort,
                system_message,
                account,
                provider,
            } => {
                return self
                    .copilot_create_session(
                        model,
                        reasoning_effort,
                        system_message,
                        account,
                        provider,
                    )
                    .await;
            }
            Operation::CopilotSendMessage {
                session_id,
                message,
                timeout_ms,
            } => {
                return self
                    .copilot_send_message(&session_id, &message, timeout_ms)
                    .await;
            }
            Operation::CopilotCloseSession { session_id } => {
                return self.copilot_close_session(&session_id).await;
            }
            Operation::CopilotCommitDiffDetail {
                path,
                original_path,
            } => {
                return self.copilot_commit_diff_detail(path, original_path).await;
            }
            Operation::CopilotGenerateCommitMessage {
                paths,
                remove_paths,
                system_prompt,
                source,
                partial_selections,
                amend_head,
                rule_descriptions,
                account,
                model,
                reasoning_effort,
                timeout_ms,
                provider,
                expected_head,
            } => {
                return self
                    .copilot_generate_commit(
                        paths,
                        system_prompt,
                        source,
                        partial_selections,
                        amend_head,
                        copilot_bridge::CopilotCommitOptions {
                            remove_paths,
                            provider: provider.map(|value| *value),
                            expected_head: expected_head.map(|value| *value),
                            model,
                            reasoning_effort,
                            timeout_ms,
                            rule_descriptions,
                            account: account.map(|value| *value),
                        },
                    )
                    .await;
            }
            _ => unreachable!("operation is not part of the Copilot operations dispatch group"),
        }
    }
}
