//! End-to-end typed Git workflows in isolated repositories.
use serde_json::{Value, json};
#[cfg(unix)]
use std::ffi::OsStr;
use std::fs;

use support::*;

mod support;

#[test]
fn checkout_handles_git_storage_variants_and_non_branch_sources() {
    for kind in ["sha256", "split", "linked", "reftable"] {
        let options: &[&str] = match kind {
            "sha256" => &["--object-format=sha256"],
            "reftable" => &["--ref-format=reftable"],
            _ => &[],
        };
        let mut f = checkout_fixture_with_options(true, options);
        if kind == "split" {
            f.git(&["update-index", "--split-index"]);
        }
        if kind == "linked" {
            let linked = f.root.join("linked source");
            f.git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
            f.repo = linked;
        }
        f.write("file", "saved branch data");
        let result = reviewed_checkout(&f, "other", "StashOnCurrentBranch", json!({}), true);
        assert!(
            result["saved_oid"]
                .as_str()
                .is_some_and(|id| !id.is_empty()),
            "{kind}"
        );
        assert!(
            !f.rpc(json!({"method":"checkout_history"}))[0]["saved_stashes"]
                .as_array()
                .unwrap()
                .is_empty(),
            "{kind}"
        );
    }
    let f = checkout_fixture(true);
    f.git(&["switch", "--detach", "-q"]);
    f.write("only-new", "carry detached");
    assert_eq!(
        f.rpc(json!({"method":"checkout_preview", "branch":"other"}))["can_leave"],
        false
    );
    reviewed_checkout(&f, "other", "StashOnCurrentBranch", json!({}), true);
    assert_eq!(
        fs::read(f.repo.join("only-new")).unwrap(),
        b"carry detached"
    );
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let f = checkout_fixture(true);
    f.git(&["switch", "--orphan", "unborn", "-q"]);
    f.write("new", "carry unborn");
    assert_eq!(
        f.rpc(json!({"method":"checkout_preview", "branch":"other"}))["can_leave"],
        false
    );
    reviewed_checkout(&f, "other", "StashOnCurrentBranch", json!({}), true);
    assert_eq!(fs::read(f.repo.join("new")).unwrap(), b"carry unborn");
}

#[test]
fn checkout_rejects_stale_reviews_and_selects_occupied_worktrees() {
    let f = checkout_fixture(true);
    let file = f.repo.join("file");
    fs::write(&file, b"change a\n").unwrap();
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    let metadata = fs::metadata(&file).unwrap();
    fs::write(&file, b"change b\n").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&file)
        .unwrap()
        .set_times(
            fs::FileTimes::new()
                .set_accessed(metadata.accessed().unwrap())
                .set_modified(metadata.modified().unwrap()),
        )
        .unwrap();
    f.fails(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(fs::read(&file).unwrap(), b"change b\n");
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    f.git(&["config", "filter.example.clean", "cat"]);
    f.fails(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    let target = f.git_text(&["commit-tree", "other^{tree}", "-m", "changed target"]);
    f.git(&["update-ref", "refs/heads/other", &target]);
    f.fails(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    f.git(&["branch", "same-head"]);
    f.git(&["symbolic-ref", "HEAD", "refs/heads/same-head"]);
    f.fails(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    assert!(!f.repo.join(".git/desktop-checkout").exists());

    let f = checkout_fixture(true);
    f.git(&[
        "remote",
        "add",
        "origin",
        f.root.join("not-contacted").to_str().unwrap(),
    ]);
    let tip = f.git_text(&["rev-parse", "other"]);
    f.git(&["update-ref", "refs/remotes/origin/topic", &tip]);
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"refs/remotes/origin/topic"}));
    assert_eq!(plan["target"]["remote"], true);
    assert_eq!(plan["target"]["branch"], "topic");
    reviewed_checkout(
        &f,
        "refs/remotes/origin/topic",
        "MoveToNewBranch",
        json!({}),
        true,
    );
    assert_eq!(f.git_text(&["rev-parse", "HEAD"]), tip);
    assert_eq!(f.git_text(&["config", "branch.topic.remote"]), "origin");
    assert_eq!(
        f.git_text(&["config", "branch.topic.merge"]),
        "refs/heads/topic"
    );

    let f = checkout_fixture(true);
    let held = f.root.join("held worktree");
    f.git(&["worktree", "add", "-q", held.to_str().unwrap(), "other"]);
    f.write("file", "keep source");
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    assert_eq!(plan["occupied_worktree"]["display_path"], path_text(&held));
    let blocked = f.request(
        json!({"method":"checkout", "branch":"other", "strategy":"StashOnCurrentBranch"}),
        false,
    );
    assert_eq!(blocked["requires_worktree"], true);
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let registry = f.root.join("registry.json");
    let result = f
        .command(env!("CARGO_BIN_EXE_desktop-rs"))
        .arg("-C")
        .arg(&f.repo)
        .arg("--config")
        .arg(&registry)
        .args(["checkout", "other", "--open-worktree"])
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(
        String::from_utf8_lossy(&result.stdout)
            .replace('\\', "/")
            .contains(&path_text(&held))
    );
    let saved: Value = serde_json::from_slice(&fs::read(registry).unwrap()).unwrap();
    assert_eq!(
        saved["selected"].as_str().unwrap().replace('\\', "/"),
        path_text(&held)
    );
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"keep source");
}

#[cfg(unix)]
#[test]
fn checkout_leave_requires_consent_and_restores_index_and_raw_paths() {
    use std::os::unix::ffi::OsStrExt;
    let f = checkout_fixture(true);
    assert_eq!(f.rpc(json!({"method":"checkout_history"})), json!([]));
    assert!(!f.repo.join(".git/desktop-checkout").exists());
    f.git(&["switch", "-q", "other"]);
    f.write("file", "saved destination\n");
    let destination = f.rpc(json!({"method":"stash_save", "desktop":true}))["oid"]
        .as_str()
        .unwrap()
        .to_owned();
    f.git(&["switch", "-q", "main"]);
    f.write("file", "previous saved\n");
    let previous = f.rpc(json!({"method":"stash_save", "desktop":true}))["oid"]
        .as_str()
        .unwrap()
        .to_owned();
    f.write("file", "new index\n");
    f.git(&["add", "--", "file"]);
    f.write("file", "new working\n");
    let raw = f.repo.join(OsStr::from_bytes(if cfg!(target_os = "macos") {
        b"-raw-\n".as_slice()
    } else {
        b"-raw-\xff\n".as_slice()
    }));
    fs::write(&raw, b"untracked\n").unwrap();
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    assert_eq!(plan["dirty"], true);
    assert_eq!(plan["source_stash"]["oid"], previous);
    assert_eq!(plan["target_stash"]["oid"], destination);
    assert_eq!(
        f.request(json!({"method":"checkout", "branch":"other"}), false)["requires_confirmation"],
        true
    );
    assert_eq!(f.request(json!({"method":"checkout", "branch":"other", "strategy":"StashOnCurrentBranch", "basis":plan["basis"]}), false)["requires_confirmation"], true);
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"new working\n");
    let value = reviewed_checkout(
        &f,
        "other",
        "StashOnCurrentBranch",
        json!({"replace_stash":true}),
        true,
    );
    let saved = value["saved_oid"].as_str().unwrap();
    assert_eq!(f.git_text(&["symbolic-ref", "--short", "HEAD"]), "other");
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"target\n");
    assert!(!raw.exists());
    assert!(f.git(&["status", "--porcelain"]).stdout.is_empty());
    let list = f.rpc(json!({"method":"stash_list"}));
    let entries = list["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert!(entries.iter().any(|item| item["oid"] == destination));
    assert!(entries.iter().any(|item| item["oid"] == saved));
    assert_eq!(
        f.git(&["show", &format!("{saved}:file")]).stdout,
        b"new working\n"
    );
    let history = f.rpc(json!({"method":"checkout_history"}));
    assert_eq!(history[0]["receipt"]["phase"], "complete");
    assert_eq!(history[0]["receipt"]["replaced_oid"], previous);
    assert_eq!(history[0]["saved_stashes"][0]["oid"], saved);
    reviewed_checkout(&f, "main", "MoveToNewBranch", json!({}), true);
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"base\n");
    let list = f.rpc(json!({"method":"stash_list"}));
    assert!(
        list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["oid"] == saved)
    );
    f.rpc(json!({"method":"stash_apply", "oid":saved, "restore_index":true, "pop":true}));
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"new working\n");
    assert_eq!(f.git(&["show", ":file"]).stdout, b"new index\n");
    assert_eq!(fs::read(raw).unwrap(), b"untracked\n");
}

#[test]
fn checkout_bring_preserves_staged_changes_and_retains_conflict_recovery() {
    let f = checkout_fixture(true);
    f.write("new", "new staged");
    f.git(&["add", "--", "new"]);
    f.write("untracked", "keep");
    let result = reviewed_checkout(&f, "other", "MoveToNewBranch", json!({}), true);
    assert!(result["saved_oid"].is_null());
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(f.git(&["show", ":new"]).stdout, b"new staged");
    assert_eq!(fs::read(f.repo.join("untracked")).unwrap(), b"keep");

    let f = checkout_fixture(false);
    let base: String = (0..30).map(|n| format!("line {n}\n")).collect();
    f.write("file", &base);
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base changes"]);
    f.git(&["switch", "-q", "other"]);
    f.write("file", &base.replace("line 29\n", "target 29\n"));
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "target changes"]);
    f.git(&["switch", "-q", "main"]);
    let staged = base.replace("line 0\n", "staged 0\n");
    let working = staged.replace("line 14\n", "working 14\n");
    f.write("file", &staged);
    f.git(&["add", "--", "file"]);
    f.write("file", &working);
    f.write("new", "untracked");
    let result = reviewed_checkout(
        &f,
        "other",
        "MoveToNewBranch",
        json!({"restore_index":true}),
        true,
    );
    assert!(
        result["saved_oid"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
    );
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        fs::read_to_string(f.repo.join("file")).unwrap(),
        working.replace("line 29\n", "target 29\n")
    );
    assert_eq!(
        String::from_utf8(f.git(&["show", ":file"]).stdout).unwrap(),
        staged.replace("line 29\n", "target 29\n")
    );
    assert_eq!(fs::read(f.repo.join("new")).unwrap(), b"untracked");

    let f = checkout_fixture(true);
    f.write("file", "local competing\n");
    reviewed_checkout(&f, "other", "MoveToNewBranch", json!({}), false);
    let history = f.rpc(json!({"method":"checkout_history"}));
    let item = &history[0];
    assert_eq!(item["receipt"]["phase"], "applying");
    assert!(!item["receipt"]["error"].is_null());
    let stash = item["saved_stashes"][0]["oid"].as_str().unwrap();
    assert_eq!(f.git_text(&["symbolic-ref", "--short", "HEAD"]), "other");
    assert!(!f.git(&["ls-files", "-u"]).stdout.is_empty());
    assert_eq!(
        f.git(&["show", &format!("{stash}:file")]).stdout,
        b"local competing\n"
    );
    let before = f.git(&["ls-files", "--stage"]).stdout;
    f.rpc(json!({"method":"acknowledge_checkout", "receipt_id":item["receipt"]["id"]}));
    assert_eq!(f.rpc(json!({"method":"checkout_history"})), json!([]));
    assert_eq!(f.git(&["ls-files", "--stage"]).stdout, before);
    assert_eq!(
        f.rpc(json!({"method":"stash_list"}))["entries"][0]["oid"],
        stash
    );
}

#[test]
fn checkout_previews_reject_stale_inputs_and_handle_worktrees_and_remote_refs() {
    let f = Fixture::new();
    f.write("file", "base\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base"]);
    f.git(&["branch", "other"]);
    let held = f.root.join("missing-worktree");
    f.git(&["worktree", "add", "-q", held.to_str().unwrap(), "other"]);
    fs::remove_dir_all(&held).unwrap();
    f.write("file", "keep local work");
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    assert!(
        plan["occupied_worktree"]["prunable"]
            .as_str()
            .is_some_and(|reason| !reason.is_empty())
    );
    f.rpc(json!({"method":"worktree_remove", "path":held, "force":false}));
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    assert!(plan["occupied_worktree"].is_null());
    f.rpc(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"keep local work");
    assert_eq!(f.git_text(&["symbolic-ref", "--short", "HEAD"]), "other");

    let f = Fixture::new();
    f.write("file", "base\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base"]);
    f.git(&["branch", "other"]);
    f.write("file", "keep review data");
    let registry = f.root.join("registry.json");
    let preferences = f.root.join("registry.preferences.json");
    fs::write(&preferences, "{broken").unwrap();
    let run_preview = |extra: &[&str]| {
        f.command(env!("CARGO_BIN_EXE_desktop-rs"))
            .arg("-C")
            .arg(&f.repo)
            .arg("--config")
            .arg(&registry)
            .args(["checkout", "other", "--preview"])
            .args(extra)
            .output()
            .unwrap()
    };
    let preview = run_preview(&[]);
    assert!(
        preview.status.success(),
        "{}",
        String::from_utf8_lossy(&preview.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&preview.stdout).unwrap()["dirty"],
        true
    );
    assert_eq!(fs::read(&preferences).unwrap(), b"{broken");
    assert!(!registry.exists() && !f.repo.join(".git/desktop-checkout").exists());
    assert!(!run_preview(&["--open-worktree"]).status.success());
    assert!(!registry.exists());
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    f.git(&[
        "config",
        "core.hooksPath",
        f.root.join("hooks").to_str().unwrap(),
    ]);
    f.fails(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"keep review data");
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    fs::write(f.repo.join(".git/info/attributes"), "file review-flag\n").unwrap();
    f.fails(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"keep review data");

    let f = Fixture::new();
    f.write("file", "base\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base"]);
    f.git(&["branch", "other"]);
    f.git(&[
        "remote",
        "add",
        "origin",
        f.root.join("not-contacted").to_str().unwrap(),
    ]);
    let head = f.git_text(&["rev-parse", "HEAD"]);
    f.git(&["update-ref", "refs/remotes/origin/topic", &head]);
    f.git(&["branch", "refs/remotes/origin/topic"]);
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"refs/remotes/origin/topic"}));
    assert_eq!(plan["target"]["remote"], true);
    assert_eq!(plan["target"]["branch"], "topic");
    f.git(&[
        "update-ref",
        "refs/remotes/origin/refs/heads/missing",
        &head,
    ]);
    f.fails(json!({"method":"checkout_preview", "branch":"refs/heads/missing"}));
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":"refs/remotes/origin/topic"}));
    f.rpc(json!({"method":"checkout", "branch":"refs/remotes/origin/topic", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    assert_eq!(f.git_text(&["symbolic-ref", "--short", "HEAD"]), "topic");
    assert_eq!(f.git_text(&["config", "branch.topic.remote"]), "origin");
    assert_eq!(
        f.git_text(&["config", "branch.topic.merge"]),
        "refs/heads/topic"
    );
}
