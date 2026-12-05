mod lfs_support;

use lfs_support::*;

#[cfg(unix)]
#[test]
fn lfs_transfers_use_local_storage_and_preserve_working_files() {
    use std::os::unix::fs::symlink;
    require_scratch!(scratch);
    let f = Fixture::unconfigured(&scratch, OsStr::new("transfer-source"), &[]);
    f.rpc(json!({"method":"lfs_install"}), true);
    fs::write(
        f.repo.join(".gitattributes"),
        "# preserve this comment\nordinary text=auto\n",
    )
    .unwrap();
    f.commit();
    f.rpc(json!({"method":"lfs_track","patterns":["*.bin"]}), true);
    let a = b"payload A\0\n";
    let b = b"payload B\n";
    let c = b"payload C on side\n";
    fs::write(f.repo.join("a.bin"), a).unwrap();
    fs::write(f.repo.join("b.bin"), b).unwrap();
    f.commit();
    f.git(&["switch", "-qc", "side"]);
    fs::write(f.repo.join("c.bin"), c).unwrap();
    f.commit();
    f.git(&["switch", "main"]);
    let remote = scratch.root.join("remote store.git");
    assert!(
        f.command("git")
            .args(["init", "--bare", "-q"])
            .arg(&remote)
            .status()
            .unwrap()
            .success()
    );
    assert!(
        f.command("git")
            .arg("-C")
            .arg(&remote)
            .args(["symbolic-ref", "HEAD", "refs/heads/main"])
            .status()
            .unwrap()
            .success()
    );
    f.git(&["remote", "add", "origin", remote.to_str().unwrap()]);
    let remote_object = |body: &[u8]| {
        let oid = format!("{:x}", Sha256::digest(body));
        remote
            .join("lfs/objects")
            .join(&oid[..2])
            .join(&oid[2..4])
            .join(oid)
    };
    let result = f.cli(&["lfs", "push", "--dry-run"], true);
    let plan: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert!(
        plan["stdout"]
            .as_str()
            .unwrap()
            .contains(&format!("{:x}", Sha256::digest(a)))
    );
    assert!(
        plan["stdout"]
            .as_str()
            .unwrap()
            .contains(&format!("{:x}", Sha256::digest(b)))
    );
    assert!(!remote_object(a).exists());
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_transfer","request":{"action":"push"}}),
            true
        )["code"],
        0
    );
    assert_eq!(fs::read(remote_object(a)).unwrap(), a);
    assert_eq!(fs::read(remote_object(b)).unwrap(), b);
    assert!(!remote_object(c).exists());
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_transfer","request":{"action":"push","all":true}}),
            true
        )["code"],
        0
    );
    assert_eq!(fs::read(remote_object(c)).unwrap(), c);
    let hooks = scratch.root.join("no hooks");
    fs::create_dir(&hooks).unwrap();
    f.git(&[
        "-c",
        &format!("core.hooksPath={}", hooks.display()),
        "push",
        "origin",
        "main",
        "side",
    ]);
    let cloned = scratch.root.join("cloned");
    let output = f
        .command("git")
        .args(["clone", "-q"])
        .arg(&remote)
        .arg(&cloned)
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut x = Fixture {
        scratch: &scratch,
        repo: cloned.clone(),
        path: scratch.path.clone(),
        exec_path: None,
        literal_pathspecs: false,
    };
    x.rpc(json!({"method":"lfs_install"}), true);
    assert_eq!(
        fs::read(cloned.join("a.bin")).unwrap(),
        pointer(a).as_bytes()
    );
    assert!(!x.cache(a).exists());
    let index = x.git(&["ls-files", "--stage"]).stdout;
    let result = x.cli(&["lfs", "fetch", "--include", "a.bin"], true);
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap()["code"],
        0
    );
    assert_eq!(fs::read(x.cache(a)).unwrap(), a);
    assert!(!x.cache(b).exists());
    assert_eq!(
        fs::read(cloned.join("a.bin")).unwrap(),
        pointer(a).as_bytes()
    );
    x.literal_pathspecs = true;
    let result = x.cli(&["lfs", "checkout", "a.bin"], true);
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap()["code"],
        0
    );
    x.literal_pathspecs = false;
    assert_eq!(fs::read(cloned.join("a.bin")).unwrap(), a);
    assert_eq!(
        fs::read(cloned.join("b.bin")).unwrap(),
        pointer(b).as_bytes()
    );
    fs::write(cloned.join("a.bin"), b"user edits must survive").unwrap();
    assert_eq!(
        x.rpc(
            json!({"method":"lfs_transfer","request":{"action":"pull","include":"b.bin"}}),
            true
        )["code"],
        0
    );
    assert_eq!(
        fs::read(cloned.join("a.bin")).unwrap(),
        b"user edits must survive"
    );
    assert_eq!(fs::read(cloned.join("b.bin")).unwrap(), b);
    assert_eq!(x.git(&["ls-files", "--stage"]).stdout, index);
    fs::remove_file(x.cache(b)).unwrap();
    fs::write(cloned.join("b.bin"), pointer(b)).unwrap();
    x.rpc(
        json!({"method":"lfs_transfer","request":{"action":"fetch","dry_run":true}}),
        true,
    );
    assert!(!x.cache(b).exists());
    x.rpc(
        json!({"method":"lfs_transfer","request":{"action":"fetch","exclude":"a.bin"}}),
        true,
    );
    assert_eq!(fs::read(x.cache(b)).unwrap(), b);
    // Local transports may hard-link cache entries to the remote store.
    fs::remove_file(x.cache(b)).unwrap();
    fs::write(x.cache(b), b"corrupt").unwrap();
    x.rpc(
        json!({"method":"lfs_transfer","request":{"action":"fetch","refetch":true}}),
        true,
    );
    assert_eq!(fs::read(x.cache(b)).unwrap(), b);
    assert!(!x.cache(c).exists());
    x.rpc(
        json!({"method":"lfs_transfer","request":{"action":"fetch","all":true}}),
        true,
    );
    assert_eq!(fs::read(x.cache(c)).unwrap(), c);
    fs::write(cloned.join("a.bin"), pointer(a)).unwrap();
    fs::write(cloned.join("b.bin"), pointer(b)).unwrap();
    x.rpc(json!({"method":"lfs_checkout","patterns":["a.*"]}), true);
    assert_eq!(fs::read(cloned.join("a.bin")).unwrap(), a);
    assert_eq!(
        fs::read(cloned.join("b.bin")).unwrap(),
        pointer(b).as_bytes()
    );
    fs::remove_file(x.cache(b)).unwrap();
    x.rpc(json!({"method":"lfs_checkout"}), true);
    assert!(!x.cache(b).exists());
    assert_eq!(
        fs::read(cloned.join("b.bin")).unwrap(),
        pointer(b).as_bytes()
    );
    x.rpc(
        json!({"method":"lfs_transfer","request":{"action":"fetch"}}),
        true,
    );
    fs::remove_file(cloned.join("b.bin")).unwrap();
    let outside = scratch.root.join("outside-pointer");
    fs::write(&outside, pointer(b)).unwrap();
    symlink(&outside, cloned.join("b.bin")).unwrap();
    x.rpc(json!({"method":"lfs_checkout"}), true);
    assert_eq!(fs::read(outside).unwrap(), pointer(b).as_bytes());
    fs::remove_file(cloned.join("b.bin")).unwrap();
    fs::write(cloned.join("b.bin"), pointer(b)).unwrap();
    for request in [
        json!({"action":"fetch","all":true,"include":""}),
        json!({"action":"fetch","remote":"--bad"}),
        json!({"action":"fetch","remote":"missing"}),
        json!({"action":"fetch","refs":["not-a-commit"]}),
        json!({"action":"fetch","prune":true}),
    ] {
        x.rpc(json!({"method":"lfs_transfer","request":request}), false);
    }
}
#[cfg(unix)]
#[test]
fn lfs_http_authentication_is_redacted_and_cancellation_preserves_state() {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    use std::thread;
    use std::time::{Duration, Instant};

    struct HttpFixture {
        stop: Arc<AtomicBool>,
        block: Arc<AtomicBool>,
        contacts: Arc<AtomicUsize>,
        worker: Option<thread::JoinHandle<()>>,
        address: std::net::SocketAddr,
    }
    impl Drop for HttpFixture {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            if let Some(worker) = self.worker.take() {
                worker.join().unwrap();
            }
        }
    }
    struct ChildGuard(Option<std::process::Child>);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            if let Some(child) = &mut self.0 {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    const SECRET: &str = "synthetic-lfs-secret";
    require_scratch!(scratch);
    let f = Fixture::unconfigured(&scratch, OsStr::new("auth-source"), &[]);
    f.rpc(json!({"method":"lfs_install"}), true);
    f.rpc(json!({"method":"lfs_track","patterns":["*.bin"]}), true);
    let a = b"payload A\0\n";
    let b = b"payload B\n";
    fs::write(f.repo.join("a.bin"), a).unwrap();
    fs::write(f.repo.join("b.bin"), b).unwrap();
    f.commit();
    let remote = scratch.root.join("auth-remote.git");
    assert!(
        f.command("git")
            .args(["init", "--bare", "-q"])
            .arg(&remote)
            .status()
            .unwrap()
            .success()
    );
    assert!(
        f.command("git")
            .arg("-C")
            .arg(&remote)
            .args(["symbolic-ref", "HEAD", "refs/heads/main"])
            .status()
            .unwrap()
            .success()
    );
    f.git(&["remote", "add", "origin", remote.to_str().unwrap()]);
    f.rpc(
        json!({"method":"lfs_transfer","request":{"action":"push"}}),
        true,
    );
    let hooks = scratch.root.join("auth-no-hooks");
    fs::create_dir(&hooks).unwrap();
    f.git(&[
        "-c",
        &format!("core.hooksPath={}", hooks.display()),
        "push",
        "origin",
        "main",
    ]);
    let cloned = scratch.root.join("auth-clone");
    let output = f
        .command("git")
        .args(["clone", "-q"])
        .arg(&remote)
        .arg(&cloned)
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let x = Fixture {
        scratch: &scratch,
        repo: cloned.clone(),
        path: scratch.path.clone(),
        exec_path: None,
        literal_pathspecs: false,
    };
    x.rpc(json!({"method":"lfs_install"}), true);
    x.rpc(
        json!({"method":"lfs_transfer","request":{"action":"fetch"}}),
        true,
    );
    x.rpc(json!({"method":"lfs_checkout","patterns":["a.bin"]}), true);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let block = Arc::new(AtomicBool::new(false));
    let contacts = Arc::new(AtomicUsize::new(0));
    let (worker_stop, worker_block, worker_contacts) =
        (stop.clone(), block.clone(), contacts.clone());
    let worker = thread::spawn(move || {
        while !worker_stop.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream
                        .set_read_timeout(Some(Duration::from_secs(2)))
                        .unwrap();
                    let mut request = [0; 8192];
                    if stream.read(&mut request).unwrap_or(0) == 0 {
                        continue;
                    }
                    worker_contacts.fetch_add(1, Ordering::AcqRel);
                    while worker_block.load(Ordering::Acquire)
                        && !worker_stop.load(Ordering::Acquire)
                    {
                        thread::sleep(Duration::from_millis(10));
                    }
                    let body = format!("401 Authentication failed {SECRET}");
                    let response = format!(
                        "HTTP/1.1 401 Unauthorized\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes());
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10))
                }
                Err(error) => panic!("HTTP fixture: {error}"),
            }
        }
    });
    let server = HttpFixture {
        stop,
        block,
        contacts,
        worker: Some(worker),
        address,
    };
    x.git(&[
        "config",
        "lfs.url",
        &format!("http://user:{SECRET}@{}/objects", server.address),
    ]);
    fs::remove_file(x.cache(b)).unwrap();
    let request = json!({"method":"lfs_transfer", "request":{"action":"fetch"}}).to_string();
    let failed = x.cli(&["repo", &request], false);
    let result: Value = serde_json::from_slice(&failed.stdout).unwrap();
    assert_ne!(result["code"], 0);
    assert_eq!(result["error_kind"], "authentication");
    assert!(!String::from_utf8_lossy(&failed.stdout).contains(SECRET));
    assert!(!String::from_utf8_lossy(&failed.stderr).contains(SECRET));
    let before = x.git(&["ls-files", "--stage"]).stdout;
    let working = fs::read(cloned.join("a.bin")).unwrap();
    let count = server.contacts.load(Ordering::Acquire);
    server.block.store(true, Ordering::Release);
    let mut child = ChildGuard(Some(
        x.command(env!("CARGO_BIN_EXE_desktop-rs"))
            .arg("-C")
            .arg(&cloned)
            .args([
                "repo",
                &json!({"method":"lfs_transfer","request":{"action":"pull"}}).to_string(),
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    ));
    let deadline = Instant::now() + Duration::from_secs(10);
    while server.contacts.load(Ordering::Acquire) == count {
        assert!(
            Instant::now() < deadline,
            "LFS pull did not reach local endpoint"
        );
        assert!(
            child.0.as_mut().unwrap().try_wait().unwrap().is_none(),
            "LFS pull exited before reaching endpoint"
        );
        thread::sleep(Duration::from_millis(20));
    }
    assert!(
        Command::new("kill")
            .args(["-INT", &child.0.as_ref().unwrap().id().to_string()])
            .status()
            .unwrap()
            .success()
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    while child.0.as_mut().unwrap().try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "cancelled LFS pull did not exit");
        thread::sleep(Duration::from_millis(20));
    }
    let output = child.0.take().unwrap().wait_with_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(130),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!cloned.join(".git/index.lock").exists());
    assert_eq!(x.git(&["ls-files", "--stage"]).stdout, before);
    assert_eq!(fs::read(cloned.join("a.bin")).unwrap(), working);
}
#[cfg(unix)]
#[test]
fn lfs_checkout_preserves_staged_and_working_content_and_runs_hooks() {
    use std::os::unix::fs::PermissionsExt;
    require_scratch!(scratch);
    let mut f = Fixture::new(&scratch, "checkout-lfs", &[]);
    let file = f.repo.join("data.lfs");
    fs::write(&file, b"base payload\n").unwrap();
    f.commit();
    f.git(&["switch", "-qc", "other"]);
    fs::write(&file, b"target payload\n").unwrap();
    f.commit();
    f.git(&["switch", "-q", "main"]);
    fs::write(&file, b"index payload\n").unwrap();
    f.git(&["add", "--", "data.lfs"]);
    fs::write(&file, b"working payload\n").unwrap();
    let untracked = f.repo.join("new.lfs");
    fs::write(&untracked, b"untracked payload\n").unwrap();
    let hook = f.repo.join(".git/hooks/post-checkout");
    let original = fs::read_to_string(&hook).unwrap();
    let marker = scratch.root.join("hook-ran");
    let quoted = marker.to_string_lossy().replace('\'', "'\\''");
    let replacement = format!("#!/bin/sh\nprintf ran > '{quoted}'");
    assert!(original.contains("#!/bin/sh"));
    fs::write(&hook, original.replacen("#!/bin/sh", &replacement, 1)).unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
    f.literal_pathspecs = true;
    let preview = f.rpc(json!({"method":"checkout_preview", "branch":"other"}), true);
    let result = f.rpc(json!({"method":"checkout", "branch":"other", "strategy":"StashOnCurrentBranch", "basis":preview["basis"]}), true);
    let saved = result["saved_oid"].as_str().unwrap();
    assert_eq!(fs::read_to_string(&marker).unwrap(), "ran");
    assert_eq!(fs::read(&file).unwrap(), b"target payload\n");
    assert!(!untracked.exists());
    let preview = f.rpc(json!({"method":"checkout_preview", "branch":"main"}), true);
    f.rpc(json!({"method":"checkout", "branch":"main", "strategy":"MoveToNewBranch", "basis":preview["basis"]}), true);
    f.rpc(
        json!({"method":"stash_apply", "oid":saved, "restore_index":true, "pop":true}),
        true,
    );
    assert_eq!(fs::read(&file).unwrap(), b"working payload\n");
    assert_eq!(fs::read(&untracked).unwrap(), b"untracked payload\n");
    let index = String::from_utf8(f.git(&["show", ":data.lfs"]).stdout).unwrap();
    assert!(index.contains(&format!(
        "oid sha256:{:x}",
        Sha256::digest(b"index payload\n")
    )));
}
#[test]
fn lfs_stash_restores_index_and_working_payload_with_literal_pathspecs() {
    require_scratch!(scratch);
    let mut f = Fixture::new(&scratch, "stash-lfs", &[]);
    let file = f.repo.join("data.lfs");
    fs::write(&file, b"base payload\n").unwrap();
    f.commit();
    fs::write(&file, b"saved LFS payload\n").unwrap();
    f.git(&["add", "--", "data.lfs"]);
    fs::write(&file, b"working LFS payload\n").unwrap();
    f.literal_pathspecs = true;
    f.rpc(json!({"method":"stash_save", "message":"saved"}), true);
    let listing = f.rpc(json!({"method":"stash_list"}), true);
    let selected = &listing["entries"][0];
    f.rpc(json!({"method":"stash_apply", "oid":selected["oid"], "index":selected["index"], "basis":listing["basis"], "restore_index":true, "pop":true}), true);
    assert_eq!(fs::read(&file).unwrap(), b"working LFS payload\n");
    assert!(
        String::from_utf8(f.git(&["show", ":data.lfs"]).stdout)
            .unwrap()
            .contains("oid sha256:")
    );
}
#[test]
fn lfs_payload_formats_and_extension_pointers_are_conservative() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    require_scratch!(scratch);
    let f = Fixture::new(&scratch, "formats", &[]);
    let target = f.repo.join("data.lfs");
    let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6SAAAAABJRU5ErkJggg==").unwrap();
    fs::write(&target, &png).unwrap();
    f.commit();
    let mut changed_png = png.clone();
    changed_png.extend_from_slice(b"after");
    fs::write(&target, changed_png).unwrap();
    let view = f.detail(json!("data.lfs"), false);
    assert_eq!(view["kind"], "image");
    assert_eq!(
        STANDARD
            .decode(view["before"]["image"]["data"].as_str().unwrap())
            .unwrap(),
        png
    );
    fs::write(&target, b"before\0binary").unwrap();
    f.commit();
    fs::write(&target, b"after\0binary").unwrap();
    assert_eq!(f.detail(json!("data.lfs"), false)["kind"], "binary");
    fs::write(&target, b"large\n".repeat(180000)).unwrap();
    f.commit();
    fs::write(&target, b"working small").unwrap();
    let large = f.detail(json!("data.lfs"), false);
    assert_eq!(large["kind"], "too_large");
    assert_eq!(large["before"]["lfs"]["state"], "too_large");
    assert_eq!(large["before"]["size"], 1_080_000);

    let encoded = b"encoded extension bytes";
    fs::write(&target, encoded).unwrap();
    f.git(&["add", "--", "data.lfs"]);
    let extended = pointer(encoded).replace(
        "oid sha256:",
        &format!("ext-0-example sha256:{}\noid sha256:", "a".repeat(64)),
    );
    let blob = scratch.root.join("extension-pointer");
    fs::write(&blob, extended).unwrap();
    let oid = String::from_utf8(
        f.git(&[
            "hash-object",
            "-w",
            "--no-filters",
            "--",
            blob.to_str().unwrap(),
        ])
        .stdout,
    )
    .unwrap();
    f.git(&[
        "update-index",
        "--cacheinfo",
        "100644",
        oid.trim(),
        "data.lfs",
    ]);
    let extension = f.detail(json!("data.lfs"), false);
    assert_eq!(extension["kind"], "lfs_unavailable");
    assert_eq!(extension["before"]["lfs"]["state"], "extension");
    let old = pointer(encoded)
        .trim_end_matches('\n')
        .replace("git-lfs.github", "hawser.github")
        .replace('\n', "\r\n")
        .replace("size ", "size +0");
    fs::write(&blob, old).unwrap();
    let oid = String::from_utf8(
        f.git(&[
            "hash-object",
            "-w",
            "--no-filters",
            "--",
            blob.to_str().unwrap(),
        ])
        .stdout,
    )
    .unwrap();
    f.git(&[
        "update-index",
        "--cacheinfo",
        "100644",
        oid.trim(),
        "data.lfs",
    ]);
    fs::write(&target, [encoded.as_slice(), b" edited"].concat()).unwrap();
    let view = f.detail(json!("data.lfs"), false);
    assert_eq!(view["before"]["oid"], oid.trim());
    assert_eq!(view["before"]["lfs"]["state"], "available");
    assert_eq!(view["can_select"], true);
    f.select_all(json!("data.lfs"), &view);
    assert_eq!(f.index("data.lfs"), fs::read(&target).unwrap());
    let marker = scratch.root.join("extension-must-not-run");
    f.git(&[
        "config",
        "lfs.extension.test.clean",
        &format!("touch {}", marker.display()),
    ]);
    fs::write(&target, [encoded.as_slice(), b" another edit"].concat()).unwrap();
    assert_eq!(f.detail(json!("data.lfs"), false)["can_select"], false);
    assert!(!marker.exists());
    f.git(&["config", "--remove-section", "lfs.extension.test"]);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut f = f;
        let fake = scratch.root.join("missing-lfs");
        fs::create_dir(&fake).unwrap();
        let tool = fake.join("git-lfs");
        fs::write(&tool, "#!/bin/sh\nexit 1\n").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
        let mut paths = vec![fake.clone()];
        paths.extend(std::env::split_paths(&f.path));
        f.path = std::env::join_paths(paths).unwrap();
        f.exec_path = Some(fake);
        let unavailable = f.detail(json!("data.lfs"), false);
        assert_eq!(unavailable["kind"], "lfs_unavailable");
        assert_eq!(unavailable["before"]["lfs"]["state"], "unavailable");
    }
}
