//! Verified upstream setup integration tests.
#![cfg(unix)]
mod upstream_setup_support;
use upstream_setup_support::*;

#[test]
fn delayed_refresh_fences_remote_and_preserves_concurrent_preference() {
    for kind in ["remote", "preference"] {
        let s = fixture();
        let repo = verified_missing(&s, kind, &[]);
        let record = repo.join(".git/desktop-repository.json");
        let before = fs::read(&record).unwrap();
        fs::write(s.root.join("gh-gate"), "on").unwrap();
        let mut child = s
            .command(env!("CARGO_BIN_EXE_desktop-rs"))
            .args([
                "-C",
                repo.to_str().unwrap(),
                "repository-context",
                "--refresh",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        wait_for_file(&s.root.join("gh-started"), &mut child);
        if kind == "remote" {
            s.git(
                &repo,
                [
                    "remote",
                    "set-url",
                    "origin",
                    "https://github.example/new/repo.git",
                ],
                false,
            );
        } else {
            let ctx = s.rpc(&repo, "repository_context", json!({}));
            s.rpc(
                &repo,
                "set_fork_contribution_target",
                json!({"target":"self","basis":ctx["basis"]}),
            );
        }
        fs::write(s.root.join("gh-release"), "release").unwrap();
        let out = wait_child(child);
        if kind == "remote" {
            assert!(!out.status.success());
            assert!(
                String::from_utf8_lossy(&out.stderr).contains("changed"),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(fs::read(&record).unwrap(), before);
        } else {
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            let value: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(value["status"], "verified");
            assert_eq!(value["fork_contribution_target"], "self");
            assert_eq!(
                s.rpc(&repo, "repository_context", json!({}))["fork_contribution_target"],
                "self"
            );
        }
    }
}
#[test]
fn cancellation_while_waiting_for_context_lock_preserves_record() {
    let s = fixture();
    let repo = verified_missing(&s, "lock-cancel", &[]);
    let record = repo.join(".git/desktop-repository.json");
    let before = fs::read(&record).unwrap();
    let lock = repo.join(".git/desktop-repository.lock");
    let marker = s.root.join("lock-ready");
    let mut guard = s
        .command("flock")
        .args([
            "-x",
            lock.to_str().unwrap(),
            "sh",
            "-c",
            "printf ready > \"$LOCK_MARKER\"; exec cat",
        ])
        .env("LOCK_MARKER", &marker)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_for_file(&marker, &mut guard);
    let mut child = s
        .command(env!("CARGO_BIN_EXE_desktop-rs"))
        .args([
            "-C",
            repo.to_str().unwrap(),
            "repository-context",
            "--target",
            "self",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    thread::sleep(Duration::from_millis(200));
    assert!(child.try_wait().unwrap().is_none());
    s.run("kill", ["-INT", &child.id().to_string()], None, false);
    let output = wait_child(child);
    assert_eq!(output.status.code(), Some(130));
    assert_eq!(fs::read(&record).unwrap(), before);
    drop(guard.stdin.take());
    assert!(guard.wait().unwrap().success());
    assert_eq!(
        s.rpc(
            &repo,
            "set_fork_contribution_target",
            json!({"target":"self"})
        )["fork_contribution_target"],
        "self"
    );
}
