use super::*;
use serde_json::json;

#[test]
fn renderer_proxy_validation_and_debug_protect_credentials() {
    let valid = RendererProxy {
        http: Some("http://user:proxy-secret@proxy.invalid:8080".into()),
        https: None,
    };
    valid.validate().unwrap();
    let debug = format!("{valid:?}");
    assert!(!debug.contains("proxy-secret"));
    assert!(!debug.contains("proxy.invalid"));
    for invalid in ["", "http://proxy.invalid/\nforge", &"x".repeat(4097)] {
        assert!(
            RendererProxy {
                http: Some(invalid.into()),
                https: None,
            }
            .validate()
            .is_err()
        );
    }

    let mut push: RendererPushRequest = serde_json::from_value(json!({
        "remote":"origin",
        "expected_url":"https://example.invalid/owner/repo",
        "local_branch":"main",
        "remote_branch":null,
        "tags":[],
        "force_with_lease":false,
        "no_verify":false,
        "report_progress":false,
        "require_hook_callbacks":false
    }))
    .unwrap();
    assert!(push.proxy.is_none());
    push.proxy = Some(valid);
    let debug = format!("{push:?}");
    assert!(!debug.contains("proxy-secret"));
    assert!(!debug.contains("proxy.invalid"));
}

#[test]
fn old_conflict_and_working_file_requests_keep_their_defaults() {
    let conflict: Operation =
        serde_json::from_value(json!({"method":"conflict_detail", "path":"file"})).unwrap();
    assert!(matches!(
        conflict,
        Operation::ConflictDetail {
            max_working_bytes: None,
            certificate_only: false,
            ..
        }
    ));
    let working: Operation =
        serde_json::from_value(json!({"method":"renderer_working_file", "path":"file"})).unwrap();
    assert!(matches!(
        working,
        Operation::RendererWorkingFile {
            max_bytes: None,
            sha256: false,
            ..
        }
    ));
}
