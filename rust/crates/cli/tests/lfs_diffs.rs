mod lfs_support;

use lfs_support::*;

#[cfg(unix)]
#[test]
fn lfs_discard_undo_preserves_payloads_and_cache_boundaries() {
    use std::os::unix::{
        ffi::{OsStrExt, OsStringExt},
        fs::symlink,
    };
    require_scratch!(scratch);
    for label in [
        "standard",
        "sha256",
        "custom-storage",
        "linked",
        "raw-path",
        "noncanonical",
        "raw-repository",
    ] {
        let raw_repo = if cfg!(target_os = "macos") {
            OsString::from("\t-repository")
        } else {
            OsString::from_vec(b"\xfe-repository".to_vec())
        };
        let repo_name = if label == "raw-repository" {
            raw_repo.as_os_str()
        } else {
            OsStr::new(label)
        };
        let options: &[&str] = if label == "sha256" {
            &["--object-format=sha256"]
        } else {
            &[]
        };
        let mut f = Fixture::unconfigured(&scratch, repo_name, options);
        assert_eq!(f.rpc(json!({"method":"lfs_install"}), true)["code"], 0);
        if label == "custom-storage" {
            f.git(&[
                "config",
                "lfs.storage",
                scratch.root.join("LFS store with spaces").to_str().unwrap(),
            ]);
        }
        f.git(&["lfs", "track", "*.bin"]);
        let name = if label == "raw-path" {
            if cfg!(target_os = "macos") {
                OsStr::new("\n.bin")
            } else {
                OsStr::from_bytes(b"\xff.bin")
            }
        } else {
            OsStr::new("large.bin")
        };
        let path = if label == "raw-path" {
            json!({"bytes":name.as_bytes()})
        } else {
            json!("large.bin")
        };
        let mut file = f.repo.join(name);
        fs::write(&file, b"head\0binary\n").unwrap();
        f.commit();
        if label == "linked" {
            let linked = scratch.root.join("linked-tree");
            f.git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
            f.repo = linked;
            file = f.repo.join(name);
        }
        let staged = b"staged payload\0\n".repeat(if label == "standard" { 300_000 } else { 300 });
        let working = b"working payload\n";
        fs::write(&file, &staged).unwrap();
        f.git_os(&[OsStr::new("add"), OsStr::new("--"), name], true);
        let mut index_name = OsString::from(":");
        index_name.push(name);
        let mut saved_pointer = f.git_os(&[OsStr::new("show"), &index_name], true).stdout;
        if label == "noncanonical" {
            let text = String::from_utf8(saved_pointer)
                .unwrap()
                .trim_end_matches('\n')
                .replace('\n', "\r\n")
                .replace("size ", "size +0");
            saved_pointer = text.into_bytes();
            let candidate = scratch.root.join("noncanonical-pointer");
            fs::write(&candidate, &saved_pointer).unwrap();
            f.git(&[
                "lfs",
                "pointer",
                "--check",
                &format!("--file={}", candidate.display()),
            ]);
            let blob = String::from_utf8(
                f.git(&[
                    "hash-object",
                    "-w",
                    "--no-filters",
                    "--",
                    candidate.to_str().unwrap(),
                ])
                .stdout,
            )
            .unwrap();
            f.git_os(
                &[
                    OsStr::new("update-index"),
                    OsStr::new("--cacheinfo"),
                    OsStr::new("100644"),
                    OsStr::new(blob.trim()),
                    name,
                ],
                true,
            );
        }
        let text = String::from_utf8(saved_pointer.clone()).unwrap();
        let oid = text
            .lines()
            .find_map(|line| line.strip_prefix("oid sha256:"))
            .unwrap();
        let mut media = f.media();
        let mut cache = media.join(&oid[..2]).join(&oid[2..4]).join(oid);
        assert_eq!(fs::read(&cache).unwrap(), staged);
        fs::write(&file, working).unwrap();
        let plan = f.rpc(json!({"method":"discard_preview", "path":path}), true);
        assert!(plan["backup_bytes"].as_u64().unwrap() >= (staged.len() + working.len()) as u64);
        let result = f.rpc(
            json!({"method":"discard", "path":path, "basis":plan["basis"]}),
            true,
        );
        let undo_id = result["undo_id"].as_str().unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"head\0binary\n");
        let gitdir = f.git(&["rev-parse", "--absolute-git-dir"]).stdout;
        let gitdir = PathBuf::from(OsString::from_vec(
            gitdir.strip_suffix(b"\n").unwrap().to_vec(),
        ));
        let journal = gitdir.join("desktop-undo").join(undo_id);
        assert_eq!(
            fs::read(journal.join(format!("lfs-{oid}"))).unwrap(),
            staged
        );
        fs::remove_file(&cache).unwrap();
        f.git(&["prune", "--expire", "now"]);
        if label == "custom-storage" {
            let moved = scratch.root.join("Moved LFS storage");
            copy_tree(&media, &moved.join("objects"));
            f.git(&["config", "lfs.storage", moved.to_str().unwrap()]);
            media = moved.join("objects");
            cache = media.join(&oid[..2]).join(&oid[2..4]).join(oid);
            assert!(!cache.exists());
        }
        f.undo(undo_id, true);
        assert_eq!(fs::read(&file).unwrap(), working);
        assert_eq!(
            f.git_os(&[OsStr::new("show"), &index_name], true).stdout,
            saved_pointer
        );
        assert_eq!(fs::read(&cache).unwrap(), staged);
        fs::write(&file, &saved_pointer).unwrap();
        f.git_os(&[OsStr::new("lfs"), OsStr::new("checkout"), name], true);
        assert_eq!(fs::read(&file).unwrap(), staged);
        fs::write(&file, working).unwrap();
        fs::remove_file(&cache).unwrap();
        let before = fs::read(gitdir.join("index")).unwrap();
        f.rpc(json!({"method":"discard_preview","path":path}), false);
        assert_eq!(fs::read(&file).unwrap(), working);
        assert_eq!(fs::read(gitdir.join("index")).unwrap(), before);
        fs::write(&cache, b"corrupt local payload").unwrap();
        f.rpc(json!({"method":"discard_preview","path":path}), false);
        fs::write(&cache, &staged).unwrap();
        let undo_id = f.discard(path.clone());
        let before = fs::read(gitdir.join("index")).unwrap();
        let saved = gitdir
            .join("desktop-undo")
            .join(&undo_id)
            .join(format!("lfs-{oid}"));
        fs::write(&saved, b"corrupt backup").unwrap();
        f.undo(&undo_id, false);
        assert_eq!(fs::read(&file).unwrap(), b"head\0binary\n");
        assert_eq!(fs::read(gitdir.join("index")).unwrap(), before);
        fs::write(&saved, &staged).unwrap();
        fs::write(&cache, b"corrupt destination").unwrap();
        f.undo(&undo_id, false);
        assert_eq!(fs::read(&file).unwrap(), b"head\0binary\n");
        fs::remove_file(&cache).unwrap();
        let outside = scratch.root.join(format!("outside-{label}"));
        fs::write(&outside, b"untouched").unwrap();
        symlink(&outside, &cache).unwrap();
        f.undo(&undo_id, false);
        assert_eq!(fs::read(outside).unwrap(), b"untouched");
        assert_eq!(fs::read(&file).unwrap(), b"head\0binary\n");
        fs::remove_file(&cache).unwrap();
        f.undo(&undo_id, true);
        assert_eq!(fs::read(&file).unwrap(), working);
        assert_eq!(fs::read(&cache).unwrap(), staged);
    }
}
#[cfg(unix)]
#[test]
fn lfs_empty_pointer_and_missing_executable() {
    use std::os::unix::fs::PermissionsExt;
    require_scratch!(scratch);
    let mut f = Fixture::unconfigured(&scratch, OsStr::new("empty-pointer"), &[]);
    f.rpc(json!({"method":"lfs_install"}), true);
    f.git(&["lfs", "track", "*.bin"]);
    let file = f.repo.join("empty.bin");
    fs::write(&file, b"head body\n").unwrap();
    f.commit();
    let empty = pointer(b"");
    let saved = scratch.root.join("empty-pointer-blob");
    fs::write(&saved, &empty).unwrap();
    let blob = String::from_utf8(
        f.git(&[
            "hash-object",
            "-w",
            "--no-filters",
            "--",
            saved.to_str().unwrap(),
        ])
        .stdout,
    )
    .unwrap();
    f.git(&[
        "update-index",
        "--cacheinfo",
        "100644",
        blob.trim(),
        "empty.bin",
    ]);
    fs::write(&file, b"working body\n").unwrap();
    let undo = f.discard(json!("empty.bin"));
    f.undo(&undo, true);
    assert_eq!(fs::read(&file).unwrap(), b"working body\n");
    assert_eq!(f.git(&["show", ":empty.bin"]).stdout, empty.as_bytes());
    fs::write(&file, &empty).unwrap();
    f.git(&["lfs", "checkout", "empty.bin"]);
    assert!(fs::read(&file).unwrap().is_empty());
    let fake = scratch.root.join("missing-lfs-empty");
    fs::create_dir(&fake).unwrap();
    let tool = fake.join("git-lfs");
    fs::write(&tool, "#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
    let mut paths = vec![fake.clone()];
    paths.extend(std::env::split_paths(&f.path));
    f.path = std::env::join_paths(paths).unwrap();
    f.exec_path = Some(fake);
    let status = f.rpc(json!({"method":"lfs_status", "paths":["empty.bin"]}), true);
    assert_eq!(status["available"], false);
    assert_eq!(status["files"][0]["tracked"], true);
    assert!(status.get("hint").is_some());
}
#[test]
fn lfs_diff_transactions_and_cache_safety() {
    require_scratch!(scratch);
    let f = Fixture::new(&scratch, "text", &[]);
    let file = f.repo.join("data.lfs");
    let base = (0..60).map(|n| format!("line {n}\n")).collect::<String>();
    let modified = base
        .replace("line 2\n", "changed two\n")
        .replace("line 50\n", "changed fifty\n");
    fs::write(&file, &base).unwrap();
    f.commit();
    fs::write(&file, &modified).unwrap();
    fs::write(f.repo.join("unrelated"), b"keep staged").unwrap();
    f.git(&["add", "--", "unrelated"]);
    let unrelated = f.git(&["ls-files", "--stage", "--", "unrelated"]).stdout;
    let view = f.detail(json!("data.lfs"), false);
    assert_eq!(view["kind"], "text");
    assert_eq!(view["can_select"], true);
    assert_eq!(view["hunks"].as_array().unwrap().len(), 2);
    assert_eq!(view["before"]["lfs"]["state"], "available");
    assert_eq!(view["before"]["size"], base.len());
    assert!(
        view["hunks"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|h| h["lines"].as_array().unwrap())
            .all(|line| !line["text"].as_str().unwrap().contains("version https:"))
    );
    let first = changes(&view, Some(0));
    f.select(json!("data.lfs"), &view, first.clone(), true);
    assert_eq!(
        f.index("data.lfs"),
        base.replace("line 2\n", "changed two\n").as_bytes()
    );
    assert_eq!(fs::read(&file).unwrap(), modified.as_bytes());
    assert_eq!(
        f.git(&["ls-files", "--stage", "--", "unrelated"]).stdout,
        unrelated
    );
    f.select(json!("data.lfs"), &view, first, false);
    f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), false));
    assert_eq!(f.index("data.lfs"), modified.as_bytes());
    let staged = f.detail(json!("data.lfs"), true);
    assert_eq!(staged["before"]["lfs"]["state"], "available");
    assert_eq!(staged["after"]["lfs"]["state"], "available");
    f.select(json!("data.lfs"), &staged, changes(&staged, Some(0)), true);
    assert_eq!(
        f.index("data.lfs"),
        base.replace("line 50\n", "changed fifty\n").as_bytes()
    );
    f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), true));
    assert_eq!(f.index("data.lfs"), base.as_bytes());
    assert_eq!(fs::read(&file).unwrap(), modified.as_bytes());

    let view = f.detail(json!("data.lfs"), false);
    let selection = json!({"basis":view["basis"],"lines":changes(&view, Some(0))});
    let preview = f.rpc(json!({"method":"discard_preview","path":"data.lfs","scope":"working_tree","selection":selection}), true);
    let undo = f.rpc(json!({"method":"discard","path":"data.lfs","scope":"working_tree","selection":selection,"basis":preview["basis"]}), true);
    assert_eq!(
        fs::read(&file).unwrap(),
        base.replace("line 50\n", "changed fifty\n").as_bytes()
    );
    assert_eq!(f.index("data.lfs"), base.as_bytes());
    f.rpc(
        json!({"method":"undo_discard","undo_id":undo["undo_id"]}),
        true,
    );
    assert_eq!(fs::read(&file).unwrap(), modified.as_bytes());
    let view = f.detail(json!("data.lfs"), false);
    let before = fs::read(f.repo.join(".git/index")).unwrap();
    f.git(&["config", "filter.lfs.smudge", "git-lfs smudge --skip -- %f"]);
    f.select(json!("data.lfs"), &view, changes(&view, None), false);
    assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), before);
    f.rpc(json!({"method":"lfs_install","force":true}), true);
    f.git(&["config", "--unset", "filter.lfs.process"]);
    f.git(&["config", "filter.lfs.clean", "cat"]);
    let view = f.detail(json!("data.lfs"), false);
    f.select(json!("data.lfs"), &view, changes(&view, None), false);
    assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), before);
    assert_eq!(fs::read(&file).unwrap(), modified.as_bytes());
    f.rpc(json!({"method":"lfs_install","force":true}), true);
    f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), false));
    f.git(&["commit", "-qm", "modified LFS"]);
    let history = f.rpc(
        json!({"method":"commit_diff","path":"data.lfs","commit":"HEAD"}),
        true,
    );
    assert_eq!(history["kind"], "text");
    assert_eq!(history["hunks"].as_array().unwrap().len(), 2);
    assert_eq!(history["can_select"], false);

    let server = OfflineProbe::new();
    f.git(&["config", "lfs.url", &server.url]);
    let cache = f.cache(modified.as_bytes());
    fs::remove_file(&cache).unwrap();
    fs::write(&file, format!("{modified}working\n")).unwrap();
    let before_index = fs::read(f.repo.join(".git/index")).unwrap();
    let working = fs::read(&file).unwrap();
    for request in [
        json!({"method":"diff_detail","path":"data.lfs"}),
        json!({"method":"diff_detail","path":"data.lfs","staged":true}),
        json!({"method":"commit_diff","path":"data.lfs","commit":"HEAD"}),
    ] {
        let missing = f.rpc(request, true);
        assert_eq!(missing["kind"], "lfs_unavailable");
        assert_eq!(missing["hunks"], json!([]));
        assert_eq!(missing["can_select"], false);
        assert!(!cache.exists());
        server.assert_offline();
    }
    assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), before_index);
    assert_eq!(fs::read(&file).unwrap(), working);
    fs::write(&cache, vec![b'x'; modified.len()]).unwrap();
    let corrupt = f.detail(json!("data.lfs"), false);
    assert_eq!(corrupt["before"]["lfs"]["state"], "corrupt");
    assert_eq!(corrupt["kind"], "lfs_unavailable");
    fs::remove_file(&cache).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let outside = scratch.root.join("outside");
        fs::write(&outside, modified.as_bytes()).unwrap();
        symlink(&outside, &cache).unwrap();
        assert_eq!(
            f.detail(json!("data.lfs"), false)["before"]["lfs"]["state"],
            "unavailable"
        );
        assert_eq!(fs::read(&outside).unwrap(), modified.as_bytes());
        fs::remove_file(&cache).unwrap();
        assert!(
            Command::new("mkfifo")
                .arg(&cache)
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(
            f.detail(json!("data.lfs"), false)["kind"],
            "lfs_unavailable"
        );
        fs::remove_file(&cache).unwrap();
    }
    fs::write(&cache, modified.as_bytes()).unwrap();
    server.finish();

    fs::remove_file(&file).unwrap();
    f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), false));
    assert!(f.git(&["ls-files", "--", "data.lfs"]).stdout.is_empty());
    f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), true));
    assert_eq!(f.index("data.lfs"), modified.as_bytes());
    assert!(!file.exists());
    fs::write(&file, b"").unwrap();
    f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), false));
    assert!(f.git(&["show", ":data.lfs"]).stdout.is_empty());
    f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), true));
    assert_eq!(f.index("data.lfs"), modified.as_bytes());
    fs::write(&file, &modified).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        for name in [
            b"new.lfs".as_slice(),
            b":(glob)*.lfs",
            b"-dash.lfs",
            b"line\nbreak.lfs",
            if cfg!(target_os = "macos") {
                b"\n.lfs".as_slice()
            } else {
                b"\xff.lfs".as_slice()
            },
        ] {
            let target = f.repo.join(OsStr::from_bytes(name));
            fs::write(&target, b"one\r\ntwo\r\nlast").unwrap();
            let path = json!({"bytes":name});
            let view = f.detail(path.clone(), false);
            assert_eq!(view["can_select"], true);
            let ids = changes(&view, None);
            f.select(
                path.clone(),
                &view,
                vec![ids[0].clone(), ids.last().unwrap().clone()],
                true,
            );
            assert_eq!(f.index_os(OsStr::from_bytes(name)), b"one\r\nlast");
            assert_eq!(fs::read(target).unwrap(), b"one\r\ntwo\r\nlast");
            f.select_all(path.clone(), &f.detail(path, true));
            assert!(
                f.git_os(
                    &[
                        OsStr::new("--literal-pathspecs"),
                        OsStr::new("ls-files"),
                        OsStr::new("--"),
                        OsStr::from_bytes(name)
                    ],
                    true
                )
                .stdout
                .is_empty()
            );
        }
    }
}
#[test]
fn lfs_diff_uses_the_right_cache_and_index() {
    require_scratch!(scratch);
    for label in ["sha256", "linked", "split", "storage"] {
        let options: &[&str] = if label == "sha256" {
            &["--object-format=sha256"]
        } else {
            &[]
        };
        let mut f = Fixture::new(&scratch, label, options);
        if label == "storage" {
            f.git(&[
                "config",
                "lfs.storage",
                scratch.root.join("custom store").to_str().unwrap(),
            ]);
        }
        let mut target = f.repo.join("data.lfs");
        fs::write(&target, b"before\nsecond\n").unwrap();
        f.commit();
        if label == "linked" {
            let linked = scratch.root.join("worktree");
            f.git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
            f.repo = linked;
            target = f.repo.join("data.lfs");
        }
        if label == "split" {
            f.git(&["config", "core.splitIndex", "true"]);
            f.git(&["update-index", "--split-index"]);
        }
        fs::write(&target, b"after\nsecond\n").unwrap();
        f.select_all(json!("data.lfs"), &f.detail(json!("data.lfs"), false));
        assert_eq!(f.index("data.lfs"), fs::read(&target).unwrap(), "{label}");
    }
}
#[test]
fn lfs_conflict_previews_do_not_repair_missing_objects() {
    require_scratch!(scratch);
    let f = Fixture::new(&scratch, "conflict", &[]);
    let target = f.repo.join("data.lfs");
    fs::write(&target, b"base\nsecond\n").unwrap();
    f.commit();
    f.git(&["switch", "-qc", "side"]);
    fs::write(&target, b"side\nsecond\n").unwrap();
    f.commit();
    f.git(&["switch", "-q", "main"]);
    fs::write(&target, b"main\nsecond\n").unwrap();
    f.commit();
    f.git_os(&[OsStr::new("merge"), OsStr::new("side")], false);
    let detail = f.rpc(json!({"method":"conflict_detail","path":"data.lfs"}), true);
    let stages = detail["stages"].as_array().unwrap();
    assert_eq!(
        stages
            .iter()
            .map(|stage| stage["text"].clone())
            .collect::<Vec<_>>(),
        vec![
            json!("base\nsecond\n"),
            json!("main\nsecond\n"),
            json!("side\nsecond\n")
        ]
    );
    assert!(
        stages
            .iter()
            .all(|stage| stage["preview"]["lfs"]["state"] == "available")
    );
    let side = f.cache(b"side\nsecond\n");
    fs::remove_file(&side).unwrap();
    let before = fs::read(f.repo.join(".git/index")).unwrap();
    let detail = f.rpc(json!({"method":"conflict_detail","path":"data.lfs"}), true);
    assert!(detail["stages"][2]["text"].is_null());
    assert_eq!(detail["stages"][2]["preview"]["lfs"]["state"], "missing");
    assert!(!side.exists());
    assert_eq!(fs::read(f.repo.join(".git/index")).unwrap(), before);
    fs::write(side, b"side\nsecond\n").unwrap();
    f.rpc(json!({"method":"resolve_conflict","path":"data.lfs","choice":"ours","basis":detail["basis"]}), true);
    assert_eq!(fs::read(target).unwrap(), b"main\nsecond\n");
    assert_eq!(f.index("data.lfs"), b"main\nsecond\n");
    assert!(f.git(&["ls-files", "-u"]).stdout.is_empty());
}
