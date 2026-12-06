//! End-to-end typed Git workflows in isolated repositories.
use serde_json::{Value, json};
#[cfg(unix)]
use std::ffi::OsStr;
use std::fs;

use support::*;

mod support;

#[test]
fn typed_mutations_and_recovery_with_real_git() {
    let f = Fixture::new();
    f.write("file.txt", "initial\n");
    f.stage("file.txt");
    f.write("file.txt", "initial modified\n");
    f.rpc(json!({"method":"unstage", "paths":["file.txt"]}));
    let snapshot = f.rpc(json!({"method":"snapshot"}));
    assert_eq!(snapshot["branch"], "main");
    assert!(snapshot["head"].is_null());
    assert_eq!(snapshot["files"][0]["index"], "?");
    f.stage("file.txt");
    f.rpc(json!({"method":"commit", "summary":"First commit", "description":"Description\nsecond line"}));
    let first = f.git_text(&["rev-parse", "HEAD"]);
    assert!(
        f.git_text(&["log", "-1", "--format=%B"])
            .contains("Description\nsecond line")
    );

    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let names: &[&[u8]] = &[
            b":(glob)*.txt",
            b"line\nbreak",
            if cfg!(target_os = "macos") {
                b"invalid-\n".as_slice()
            } else {
                b"invalid-\xff".as_slice()
            },
            b"-flag",
            // Valid-UTF8 Unicode surface: CJK, astral-plane emoji, and the
            // NFC/NFD normalization pair that must remain two distinct
            // paths even on case/normalization-insensitive tooling.
            "-🦀.txt".as_bytes(),
            // APFS normalizes the composing accent before storage, so a
            // byte-exact composing/NFC pair cannot exist there.
            if cfg!(target_os = "macos") {
                "-.txt".as_bytes()
            } else {
                "e\u{301}-composing.txt".as_bytes()
            },
            "\u{e9}-precomposed.txt".as_bytes(),
        ];
        for name in names {
            fs::write(f.repo.join(OsStr::from_bytes(name)), b"unusual\n").unwrap();
        }
        // Read-direction pin: the snapshot surface must return every
        // unusual path in a representation that round-trips byte-exactly
        // back through the wire — feeding the echoed path values into
        // stage must select exactly the same files git sees. Without this
        // the renderer could not even display (let alone operate on)
        // invalid-UTF8 or control-character names.
        let unusual_snapshot = f.rpc(json!({"method":"snapshot"}));
        let echoed: Vec<Value> = unusual_snapshot["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|file| {
                let path = file["path"].clone();
                let bytes = path.get("bytes").and_then(Value::as_array).map(|v| {
                    v.iter()
                        .filter_map(Value::as_u64)
                        .map(|b| b as u8)
                        .collect::<Vec<_>>()
                });
                let text = path.as_str().map(|s| s.as_bytes().to_vec());
                let raw = bytes.or(text)?;
                names
                    .iter()
                    .any(|name| raw == name.to_vec())
                    .then_some(path)
            })
            .collect();
        assert_eq!(
            echoed.len(),
            names.len(),
            "snapshot did not surface every unusual path byte-exactly: {}",
            unusual_snapshot["files"]
        );
        f.rpc(json!({"method":"stage", "paths": echoed}));
        let round_tripped = f.git(&["diff", "--cached", "--name-only", "-z"]).stdout;
        let round_tripped: Vec<_> = round_tripped.split(|byte| *byte == 0).collect();
        assert!(
            names.iter().all(|name| round_tripped.contains(name)),
            "echoed wire paths did not reselect the same files"
        );
        f.rpc(json!({"method":"unstage", "paths": echoed.clone()}));
        // Write-direction pin with hand-constructed byte representations.
        for name in names {
            f.rpc(json!({"method":"stage", "paths":[{"bytes":name}]}));
        }
        let staged = f.git(&["diff", "--cached", "--name-only", "-z"]).stdout;
        let staged: Vec<_> = staged.split(|byte| *byte == 0).collect();
        assert!(names.iter().all(|name| staged.contains(name)));
        f.commit("Unusual paths");
    }
    f.fails(json!({"method":"stage", "paths":[]}));
    f.fails(json!({"method":"stage", "paths":["../outside"]}));
    #[cfg(unix)]
    f.fails(json!({"method":"stage", "paths":["/etc/passwd"]}));
    f.fails(json!({"method":"create_branch", "name":"--orphan"}));
    f.fails(json!({"method":"create_branch", "name":"@{-1}"}));
    f.fails(json!({"method":"commit", "summary":"bad\nsummary"}));
    f.fails(json!({"method":"stage", "paths":["file.txt"], "force":true}));

    f.write("file.txt", "second\n");
    f.stage("file.txt");
    assert!(
        f.rpc(json!({"method":"diff", "staged":true, "path":"file.txt"}))["stdout"]
            .as_str()
            .unwrap()
            .contains("+second")
    );
    f.rpc(json!({"method":"unstage", "paths":["file.txt"]}));
    assert_eq!(fs::read(f.repo.join("file.txt")).unwrap(), b"second\n");
    f.rpc(json!({"method":"stash_save", "message":"saved work"}));
    assert_eq!(f.rpc(json!({"method":"snapshot"}))["files"], json!([]));
    let listing = f.rpc(json!({"method":"stash_list"}));
    let entry = &listing["entries"][0];
    assert!(entry["message"].as_str().unwrap().contains("saved work"));
    f.rpc(json!({"method":"stash_apply", "oid":entry["oid"]}));
    assert_eq!(fs::read(f.repo.join("file.txt")).unwrap(), b"second\n");
    f.rpc(json!({"method":"stash_drop", "index":0, "oid":entry["oid"], "basis":listing["basis"]}));
    f.stage("file.txt");
    f.commit("Second");
    let second = f.git_text(&["rev-parse", "HEAD"]);

    f.rpc(json!({"method":"create_branch", "name":"feature@work", "checkout":true}));
    f.write("feature", "feature\n");
    f.stage("feature");
    f.commit("Feature");
    let feature = f.git_text(&["rev-parse", "HEAD"]);
    f.checkout("main");
    f.rpc(json!({"method":"merge", "branch":"feature@work"}));
    assert!(f.repo.join("feature").exists());
    f.rpc(json!({"method":"delete_branch", "name":"feature@work"}));
    f.rpc(json!({"method":"tag_create", "name":"v1", "target":first}));
    assert!(
        f.rpc(json!({"method":"tags"}))["stdout"]
            .as_str()
            .unwrap()
            .contains("v1")
    );
    f.rpc(json!({"method":"tag_delete", "name":"v1"}));

    f.rpc(json!({"method":"create_branch", "name":"pick", "checkout":true}));
    f.git(&["reset", "--hard", &second]);
    f.rpc(json!({"method":"cherry_pick", "commit":feature}));
    let picked = f.git_text(&["rev-parse", "HEAD"]);
    f.rpc(json!({"method":"revert", "commit":picked}));
    assert!(!f.repo.join("feature").exists());
    f.checkout("main");

    f.rpc(json!({"method":"create_branch", "name":"rebased", "checkout":true}));
    f.write("rebase-file", "rebased\n");
    f.stage("rebase-file");
    f.commit("Rebase me");
    f.checkout("main");
    f.write("main-file", "main\n");
    f.stage("main-file");
    f.commit("Advance main");
    f.checkout("rebased");
    f.rpc(json!({"method":"rebase", "branch":"main"}));
    assert!(f.repo.join("main-file").exists() && f.repo.join("rebase-file").exists());
    f.checkout("main");

    let remote = f.root.join("remote.git");
    let output = f
        .command("git")
        .args(["init", "--bare", "-q"])
        .arg(&remote)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    f.rpc(json!({"method":"add_remote", "name":"origin", "url":remote}));
    assert!(
        f.rpc(json!({"method":"remotes"}))["stdout"]
            .as_str()
            .unwrap()
            .contains("origin")
    );
    f.rpc(json!({"method":"push", "remote":"origin", "branch":"main", "set_upstream":true}));
    f.rpc(json!({"method":"fetch", "remote":"origin"}));
    f.rpc(json!({"method":"pull", "remote":"origin", "branch":"main"}));
    f.rpc(json!({"method":"remove_remote", "name":"origin"}));
    assert_eq!(f.rpc(json!({"method":"remotes"}))["stdout"], "");
    f.fails(json!({"method":"fetch", "remote":"--upload-pack=bad"}));
    f.fails(json!({"method":"add_remote", "name":"origin", "url":"ext::malicious"}));

    f.rpc(json!({"method":"create_branch", "name":"conflicting", "checkout":true}));
    f.write("file.txt", "conflict side\n");
    f.stage("file.txt");
    f.commit("Conflict side");
    f.checkout("main");
    f.write("file.txt", "main side\n");
    f.stage("file.txt");
    f.commit("Main side");
    f.fails(json!({"method":"merge", "branch":"conflicting"}));
    assert!(
        f.rpc(json!({"method":"snapshot"}))["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["conflicted"] == true)
    );
    f.rpc(json!({"method":"merge_abort"}));
    assert_eq!(fs::read(f.repo.join("file.txt")).unwrap(), b"main side\n");
    assert_eq!(f.rpc(json!({"method":"snapshot"}))["files"], json!([]));
    f.fails(json!({"method":"rebase", "branch":"conflicting"}));
    assert!(
        f.rpc(json!({"method":"snapshot"}))["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["conflicted"] == true)
    );
    f.rpc(json!({"method":"rebase_abort"}));
    assert_eq!(fs::read(f.repo.join("file.txt")).unwrap(), b"main side\n");
    f.fails(json!({"method":"rebase", "branch":"conflicting"}));
    f.write("file.txt", "resolved\n");
    f.stage("file.txt");
    f.rpc(json!({"method":"rebase_continue"}));
    assert_eq!(f.rpc(json!({"method":"snapshot"}))["files"], json!([]));
    assert_eq!(fs::read(f.repo.join("file.txt")).unwrap(), b"resolved\n");

    let subdir = f.repo.join("subdir");
    fs::create_dir(&subdir).unwrap();
    let output = f
        .command(env!("CARGO_BIN_EXE_desktop-rs"))
        .arg("-C")
        .arg(&subdir)
        .arg("snapshot")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        value["root"].as_str().unwrap().replace('\\', "/"),
        path_text(&f.repo)
    );
}

#[test]
fn scale_status_and_history_across_many_files_and_commits() {
    let f = Fixture::new();
    const FILES: usize = 400;
    const COMMITS: usize = 60;

    // Seed the base commit with many files spread over nested directories.
    for index in 0..FILES {
        let dir = f.repo.join(format!("dir{:02}", index % 20));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(format!("file{index}.txt")),
            format!("base {index}\n"),
        )
        .unwrap();
    }
    let all: Vec<String> = (0..FILES)
        .map(|index| format!("dir{:02}/file{index}.txt", index % 20))
        .collect();
    f.rpc(json!({"method":"stage", "paths": all}));
    f.commit("Scale base");

    // Modify every file at once: the snapshot must surface exactly FILES
    // entries, each byte-exact in path and correct in status — this is the
    // scale at which chunked/streamed parsing bugs would drop or corrupt
    // entries.
    for index in 0..FILES {
        let path = f.repo.join(format!("dir{:02}/file{index}.txt", index % 20));
        fs::write(&path, format!("base {index}\nmodified\n")).unwrap();
    }
    let snapshot = f.rpc(json!({"method":"snapshot"}));
    let files = snapshot["files"].as_array().unwrap();
    assert_eq!(
        files.len(),
        FILES,
        "snapshot dropped or duplicated entries at scale"
    );
    // The wire always carries paths as byte arrays (byte-exact contract);
    // decode and compare byte-exactly rather than relying on display form.
    let mut seen: Vec<Vec<u8>> = files
        .iter()
        .map(|file| {
            file["path"]["bytes"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_u64)
                .map(|byte| byte as u8)
                .collect()
        })
        .collect();
    seen.sort();
    for index in 0..FILES {
        let expected = format!("dir{:02}/file{index}.txt", index % 20).into_bytes();
        assert!(
            seen.binary_search(&expected).is_ok(),
            "missing {} in scaled snapshot",
            String::from_utf8_lossy(&expected)
        );
    }

    // Commit the sweep so the tree is clean before the commit-graph growth.
    let dirty: Vec<Value> = files.iter().map(|file| file["path"].clone()).collect();
    f.rpc(json!({"method":"stage", "paths": dirty}));
    f.commit("Modification sweep");

    // Grow the commit graph, then verify history-driven operations stay
    // correct: log length, checkout of an early commit, and branch state.
    for round in 0..COMMITS {
        fs::write(f.repo.join("dir00/file0.txt"), format!("round {round}\n")).unwrap();
        f.rpc(json!({"method":"stage", "paths":["dir00/file0.txt"]}));
        f.commit(&format!("round {round}"));
    }
    let log = f.git_text(&["rev-list", "--count", "HEAD"]);
    assert_eq!(log.parse::<usize>().unwrap(), COMMITS + 2);

    // Post-scale consistency: after the commit-graph growth the working
    // tree is clean, so the snapshot surface must report zero files and
    // the correct head — pinning that scale did not corrupt state.
    let settled = f.rpc(json!({"method":"snapshot"}));
    assert_eq!(settled["files"], json!([]));
    assert_eq!(settled["head"], json!(f.git_text(&["rev-parse", "HEAD"])));
}
