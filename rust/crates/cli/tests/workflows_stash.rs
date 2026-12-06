//! End-to-end typed Git workflows in isolated repositories.
use serde_json::json;
#[cfg(unix)]
use std::ffi::OsStr;
use std::fs;

use support::*;

mod support;

#[cfg(unix)]
#[test]
fn stash_conflicts_and_storage_variants_preserve_saved_content() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    f.write("file", "one\ntwo\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base"]);
    f.write("file", "stashed version\n");
    let saved = f.rpc(json!({"method":"stash_save","message":"saved"}));
    f.write("file", "committed other version\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "other"]);
    let mut request = selected_stash_request("stash_apply", &stash_selection(&f, 0));
    request["pop"] = json!(true);
    let failed = f.request(request, false);
    assert_eq!(failed["retained"], true);
    assert!(!f.git(&["ls-files", "-u"]).stdout.is_empty());
    assert_eq!(stash_selection(&f, 0)["oid"], saved["oid"]);
    f.write("file", "resolved conflict\n");
    let review = f.rpc(json!({"method":"conflict_detail", "path":"file"}));
    f.rpc(json!({"method":"stage_conflict", "path":"file", "basis":review["basis"]}));
    f.git(&["commit", "-qm", "resolved"]);
    f.rpc(selected_stash_request(
        "stash_drop",
        &stash_selection(&f, 0),
    ));
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    for kind in ["sha256", "split", "linked", "reftable"] {
        let options: &[&str] = match kind {
            "sha256" => &["--object-format=sha256"],
            "reftable" => &["--ref-format=reftable"],
            _ => &[],
        };
        let mut f = Fixture::with_options(options);
        f.write("file", "one\ntwo\n");
        f.git(&["add", "--", "file"]);
        f.git(&["commit", "-qm", "base"]);
        if kind == "split" {
            f.git(&["update-index", "--split-index"]);
        }
        if kind == "linked" {
            let sibling = f.root.join("linked-checkout");
            f.git(&["worktree", "add", "-qb", "other", sibling.to_str().unwrap()]);
            f.repo = sibling;
        }
        let link = f.repo.join("link");
        symlink("outside-not-followed", &link).unwrap();
        f.git(&["add", "--", "link"]);
        fs::write(f.repo.join("file"), b"changed\0binary\n").unwrap();
        let saved = f.rpc(json!({"method":"stash_save", "message":"", "desktop":true}));
        assert_eq!(saved["created"], true, "{kind}");
        assert_eq!(
            saved["oid"].as_str().unwrap().len(),
            if kind == "sha256" { 64 } else { 40 },
            "{kind}"
        );
        let mut request = selected_stash_request("stash_apply", &stash_selection(&f, 0));
        request["restore_index"] = json!(true);
        request["pop"] = json!(true);
        f.rpc(request);
        assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"changed\0binary\n");
        assert_eq!(
            fs::read_link(link).unwrap(),
            std::path::Path::new("outside-not-followed")
        );
        assert!(
            f.rpc(json!({"method":"stash_list"}))["entries"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
}

#[cfg(unix)]
#[test]
fn structured_stashes_preserve_raw_paths_and_pin_mutations() {
    use std::os::unix::ffi::OsStrExt;
    let unborn = Fixture::new();
    unborn.write("new", "keep");
    let failed = unborn.request(json!({"method":"stash_save"}), false);
    assert_eq!(failed["created"], false);
    assert_eq!(fs::read(unborn.repo.join("new")).unwrap(), b"keep");

    let f = Fixture::new();
    f.write("file", "one\ntwo\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base"]);
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        f.rpc(json!({"method":"stash_save","message":"saved"}))["created"],
        false
    );
    f.write("file", "index\ntwo\n");
    f.git(&["add", "--", "file"]);
    f.write("file", "index\nworking\n");
    let raw_bytes: &[u8] = if cfg!(target_os = "macos") {
        b"-untracked-\n"
    } else {
        b"-untracked-\xff\n"
    };
    let raw = f.repo.join(OsStr::from_bytes(raw_bytes));
    fs::write(&raw, b"raw saved\n").unwrap();
    f.write(".gitignore", "ignored\n");
    f.git(&["add", "--", ".gitignore"]);
    f.write("ignored", "ignored data");
    f.git(&["tag", "main"]);
    let saved =
        f.rpc(json!({"method":"stash_save","message":"","desktop":true,"include_untracked":true}));
    assert_eq!(saved["created"], true);
    let selected = stash_selection(&f, 0);
    assert_eq!(selected["oid"], saved["oid"]);
    let listing = f.rpc(json!({"method":"stash_list"}));
    let entry = &listing["entries"][0];
    assert_eq!(entry["branch"], "main");
    assert!(
        entry["message"]
            .as_str()
            .unwrap()
            .contains("!!GitHub_Desktop<main>")
    );
    assert_eq!(entry["parents"].as_array().unwrap().len(), 3);
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"one\ntwo\n");
    assert!(!raw.exists());
    assert_eq!(fs::read(f.repo.join("ignored")).unwrap(), b"ignored data");
    let capture = f.rpc(json!({"method":"stash_files","oid":entry["oid"]}));
    let files = capture["files"].as_array().unwrap();
    let raw_file = files
        .iter()
        .find(|item| item["path"]["bytes"] == json!(raw_bytes))
        .unwrap();
    let tracked = files
        .iter()
        .find(|item| item["path"]["bytes"] == json!(b"file"))
        .unwrap();
    assert_eq!(raw_file["untracked"], true);
    assert_eq!(tracked["untracked"], false);
    let staged = capture["staged_files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["display_path"] == "file")
        .unwrap();
    for item in [tracked, raw_file, staged] {
        let view = f.rpc(
            json!({"method":"commit_diff","path":item["path"],"commit":item["commit"],"parent":0}),
        );
        assert_eq!(view["can_select"], false);
        assert!(!view["hunks"].as_array().unwrap().is_empty());
    }
    let before = f.git(&["status", "--porcelain=v2", "-z"]).stdout;
    f.rpc(json!({"method":"stash_list"}));
    f.rpc(json!({"method":"stash_files","oid":entry["oid"]}));
    assert_eq!(f.git(&["status", "--porcelain=v2", "-z"]).stdout, before);
    f.write("file", "newer stash\n");
    f.rpc(json!({"method":"stash_save","message":"newer"}));
    for method in ["stash_apply", "stash_drop", "stash_move"] {
        let mut request = selected_stash_request(method, &selected);
        if method == "stash_move" {
            request["branch"] = json!("other");
        }
        f.fails(request);
    }
    assert_eq!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"one\ntwo\n");
    let applied = f.rpc(json!({"method":"stash_apply","oid":saved["oid"],"restore_index":true}));
    assert_eq!(applied["retained"], true);
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"index\nworking\n");
    assert_eq!(fs::read(&raw).unwrap(), b"raw saved\n");
    assert_eq!(f.git(&["show", ":file"]).stdout, b"index\ntwo\n");
    f.git(&["reset", "--hard", "-q"]);
    fs::remove_file(&raw).unwrap();
    fs::remove_file(f.repo.join("ignored")).unwrap();
    f.git(&["clean", "-fdq"]);
    let mut request = selected_stash_request("stash_apply", &stash_selection(&f, 0));
    request["pop"] = json!(true);
    assert_eq!(f.rpc(request)["retained"], false);
    assert_eq!(fs::read(f.repo.join("file")).unwrap(), b"newer stash\n");
    assert_eq!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    f.git(&["reset", "--hard", "-q"]);
    let original = f.rpc(json!({"method":"stash_list"}))["entries"][0].clone();
    let mut request = selected_stash_request("stash_move", &stash_selection(&f, 0));
    request["branch"] = json!("feature/other");
    assert_eq!(f.rpc(request)["original_retained"], false);
    let after = f.rpc(json!({"method":"stash_list"}))["entries"][0].clone();
    assert_eq!(after["branch"], "feature/other");
    assert_eq!(after["parents"], original["parents"]);
    assert_eq!(after["tree"], original["tree"]);
    let mut request = selected_stash_request("stash_move", &stash_selection(&f, 0));
    request["branch"] = json!("feature/other");
    let unchanged = f.rpc(request);
    assert_eq!(unchanged["unchanged"], true);
    assert_eq!(unchanged["oid"], after["oid"]);
    assert_eq!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        f.rpc(json!({"method":"stash_files","oid":after["oid"]}))["files"]
            .as_array()
            .unwrap()
            .len(),
        files.len()
    );
    f.git(&["config", "user.useConfigOnly", "true"]);
    f.git(&["config", "--unset", "user.name"]);
    f.git(&["config", "--unset", "user.email"]);
    let selected = stash_selection(&f, 0);
    let mut request = selected_stash_request("stash_move", &selected);
    request["branch"] = json!("another");
    f.fails(request);
    assert_eq!(
        f.rpc(json!({"method":"stash_list"}))["entries"][0]["oid"],
        selected["oid"]
    );
    f.git(&["config", "user.name", "Stash Test"]);
    f.git(&["config", "user.email", "stash@example.invalid"]);
    f.rpc(selected_stash_request(
        "stash_drop",
        &stash_selection(&f, 0),
    ));
    assert!(
        f.rpc(json!({"method":"stash_list"}))["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}
