use super::*;

#[test]
fn text_path_keeps_the_existing_git_path_shape() {
    assert_eq!(
        retained_staging_path_value(std::path::Path::new("/tmp/stage")),
        json!("/tmp/stage")
    );
}

#[test]
fn hook_decision_event_preserves_optional_hook_identity() {
    let decision_id = "decision".to_owned();
    for hook_name in [None, Some("pre-push")] {
        let event = commit_event_value(
            42,
            desktop_core::hook_progress::CommitEvent::HookDecision {
                decision_id: decision_id.clone(),
                output: String::new(),
                hook_name,
            },
        );
        assert_eq!(event["request_id"], 42);
        assert_eq!(
            event.get("hook_name").and_then(serde_json::Value::as_str),
            hook_name
        );
        assert_eq!(event.get("hook_name").is_some(), hook_name.is_some());
    }
}

#[cfg(unix)]
#[test]
fn non_utf8_path_round_trips_without_losing_bytes() {
    use std::os::unix::ffi::OsStringExt;
    let bytes = b"/tmp/clone-\xff".to_vec();
    let path = std::path::PathBuf::from(std::ffi::OsString::from_vec(bytes.clone()));
    let value = retained_staging_path_value(&path);
    assert_eq!(value, json!({"bytes": bytes}));
    let decoded: desktop_core::GitPath = serde_json::from_value(value).unwrap();
    assert_eq!(desktop_core::directory_path(decoded).unwrap(), path);
}
