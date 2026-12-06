//! End-to-end typed Git workflows in isolated repositories.
use serde_json::{Value, json};
#[cfg(unix)]
use std::process::Command;
use std::{fs, path::PathBuf};

use support::*;

mod support;

#[test]
fn status_context_reads_worktree_markers_and_rebase_metadata() {
    let f = Fixture::new();
    f.write("file", "base\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base"]);
    let clean = f.rpc(json!({"method":"status_context"}));
    assert_eq!(
        clean,
        json!({"mergeHeadFound":false,"squashMsgFound":false,"isCherryPickingHeadFound":false,"rebaseInternalState":null})
    );
    let gitdir = f.repo.join(".git");
    fs::write(gitdir.join("MERGE_HEAD"), b"merge\n").unwrap();
    fs::write(gitdir.join("SQUASH_MSG"), b"squash\n").unwrap();
    fs::write(gitdir.join("CHERRY_PICK_HEAD"), b"pick\n").unwrap();
    fs::write(
        gitdir.join("REBASE_HEAD"),
        b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
    )
    .unwrap();
    let rebase = gitdir.join("rebase-merge");
    fs::create_dir(&rebase).unwrap();
    fs::write(
        rebase.join("orig-head"),
        b"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n",
    )
    .unwrap();
    fs::write(rebase.join("head-name"), b"refs/heads/topic\n").unwrap();
    fs::write(
        rebase.join("onto"),
        b"cccccccccccccccccccccccccccccccccccccccc\n",
    )
    .unwrap();
    let context = f.rpc(json!({"method":"status_context"}));
    assert_eq!(
        context,
        json!({"mergeHeadFound":true,"squashMsgFound":true,"isCherryPickingHeadFound":true,"rebaseInternalState":{"originalBranchTip":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","targetBranch":"topic","baseBranchTip":"cccccccccccccccccccccccccccccccccccccccc"}})
    );
    #[cfg(unix)]
    {
        fs::remove_file(rebase.join("onto")).unwrap();
        assert!(
            Command::new("mkfifo")
                .arg(rebase.join("onto"))
                .status()
                .unwrap()
                .success()
        );
        assert!(f.rpc(json!({"method":"status_context"}))["rebaseInternalState"].is_null());
        fs::remove_file(rebase.join("onto")).unwrap();
    }
    fs::write(rebase.join("onto"), vec![b'x'; 8193]).unwrap();
    assert!(f.rpc(json!({"method":"status_context"}))["rebaseInternalState"].is_null());
    for marker in [
        "MERGE_HEAD",
        "SQUASH_MSG",
        "CHERRY_PICK_HEAD",
        "REBASE_HEAD",
    ] {
        fs::remove_file(gitdir.join(marker)).unwrap();
    }
    fs::remove_dir_all(rebase).unwrap();
    let linked = f.root.join("linked-context");
    f.git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
    let linked_gitdir = f.git_text(&[
        "-C",
        linked.to_str().unwrap(),
        "rev-parse",
        "--absolute-git-dir",
    ]);
    fs::write(
        PathBuf::from(linked_gitdir).join("SQUASH_MSG"),
        b"linked only\n",
    )
    .unwrap();
    assert_eq!(
        f.rpc(json!({"method":"status_context"}))["squashMsgFound"],
        false
    );
    let output = f
        .command(env!("CARGO_BIN_EXE_desktop-rs"))
        .arg("-C")
        .arg(&linked)
        .args(["repo", r#"{"method":"status_context"}"#])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["squashMsgFound"],
        true
    );
}
