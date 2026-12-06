//! Cancellation and process ownership through the real CLI bridge.
#![cfg(unix)]

mod bridge_cancellation_support;
mod support;

use bridge_cancellation_support::*;

#[tokio::test]
async fn cancellation_preserves_git_and_cleans_processes_across_sessions() {
    let f = Fixture::new();
    fs::write(f.repo.join("file.txt"), "before\n").unwrap();
    f.repo_git(&["add", "--", "file.txt"]);
    f.repo_git(&["commit", "-qm", "initial"]);
    let original = f.repo_git(&["rev-parse", "HEAD"]);
    let root_id = f.cli(&["-C", f.repo.to_str().unwrap(), "snapshot"])["root_id"]
        .as_str()
        .unwrap()
        .to_owned();
    fs::write(f.repo.join("file.txt"), "staged\n").unwrap();
    f.repo_git(&["add", "--", "file.txt"]);
    let hook = f.repo.join(".git/hooks/pre-commit");
    executable(&hook);
    let tools = f.root.join("bin");
    fs::create_dir_all(&tools).unwrap();
    executable(&tools.join("gh"));
    let path = std::env::join_paths(std::iter::once(tools).chain(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    )))
    .unwrap();
    let mut server = Command::new(env!("CARGO_BIN_EXE_desktop-rs"))
        .arg("-C")
        .arg(&f.repo)
        .arg("--config")
        .arg(f.root.join("registry.json"))
        .args(["serve", "--port", "0"])
        .env("HOME", &f.root)
        .env("PATH", path)
        .env("CANCELLATION_LOG", &f.log)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", f.root.join("gitconfig"))
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_CONFIG_COUNT")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .stderr(Stdio::piped())
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(server.stderr.take().unwrap()).lines();
    let line = timeout(Duration::from_secs(10), stderr.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let url = line.strip_prefix("Open ").expect("missing session URL");
    let (origin, token) = url.split_once("/#token=").expect("invalid session URL");
    let mut a = Client::connect(origin, token).await;
    let mut b = Client::connect(origin, token).await;
    a.send(json!({"id":1,"method":"commit","summary":"must not commit"}))
        .await;
    wait_for("commit hook did not start", || f.records().len() == 1).await;
    let hook_pids = f.records()[0].clone();
    b.send(json!({"id":1,"method":"snapshot"})).await;
    b.send(json!({"id":2,"method":"cancel","request_id":1}))
        .await;
    let replies = b.replies(&[1, 2]).await;
    assert_eq!(replies[&1]["error_code"], "cancelled");
    assert!(hook_pids.iter().all(|pid| alive(*pid)));
    a.send(json!({"id":2,"method":"create_branch","name":"never-created"}))
        .await;
    a.send(json!({"id":3,"method":"get_preferences"})).await;
    a.send(json!({"id":100,"method":"cancel","request_id":2}))
        .await;
    let replies = a.replies(&[2, 100]).await;
    assert_eq!(replies[&2]["error_code"], "cancelled");
    assert_eq!(replies[&100]["result"]["status"], "queued");
    a.send(json!({"id":101,"method":"cancel","request_id":1,"unexpected":true}))
        .await;
    assert!(a.receive().await.get("error").is_some());
    assert!(alive(hook_pids[0]));
    a.send(json!({"id":102,"method":"cancel","request_id":1}))
        .await;
    let replies = a.replies(&[1, 3, 102]).await;
    assert_eq!(replies[&1]["error_code"], "cancelled");
    assert_eq!(replies[&102]["result"]["status"], "requested");
    assert!(replies[&3]["result"].get("theme").is_some());
    wait_for("hook descendants survived", || {
        hook_pids.iter().all(|pid| !alive(*pid))
    })
    .await;
    assert_eq!(f.repo_git(&["rev-parse", "HEAD"]), original);
    assert!(!f.repo.join(".git/index.lock").exists());
    assert!(!f.repo_git(&["branch", "--list"]).contains("never-created"));
    assert_eq!(f.repo_git(&["show", ":file.txt"]), "staged\n");
    fs::remove_file(hook).unwrap();

    f.cli(&["preferences", "set", r#"{"theme":"light"}"#]);
    let preference = f.root.join("registry.preferences.json");
    let original_preferences = fs::read(&preference).unwrap();
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .open(preference.with_extension("lock"))
        .unwrap();
    lock.lock().unwrap();
    b.send(json!({"id":10,"method":"update_preferences","preferences":{"theme":"dark"}}))
        .await;
    sleep(Duration::from_millis(100)).await;
    b.send(json!({"id":11,"method":"cancel","request_id":10}))
        .await;
    let replies = b.replies(&[10, 11]).await;
    assert_eq!(replies[&10]["error_code"], "cancelled");
    assert_eq!(fs::read(&preference).unwrap(), original_preferences);
    drop(lock);

    a.gh(200).await;
    wait_for("gh did not start", || f.records().len() == 2).await;
    let gh_pids = f.records()[1].clone();
    b.send(json!({"id":201,"method":"cancel","request_id":200}))
        .await;
    assert_eq!(b.receive().await["result"]["status"], "not_found");
    assert!(gh_pids.iter().all(|pid| alive(*pid)));
    a.send(json!({"id":300,"method":"create_branch","name":"wrong-root","repository_id":root_id}))
        .await;
    for id in 301..331 {
        a.send(json!({"id":id,"method":"get_preferences"})).await;
    }
    a.send(json!({"id":400,"method":"get_preferences"})).await;
    assert_eq!(a.receive().await["error_code"], "queue_full");
    let other = f.root.join("other");
    f.git(&["init", "-q", "-b", "main", other.to_str().unwrap()]);
    f.git(&[
        "-C",
        other.to_str().unwrap(),
        "-c",
        "user.name=Cancellation Test",
        "-c",
        "user.email=cancel@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "other",
    ]);
    b.send(json!({"id":202,"method":"open_repository","path":other}))
        .await;
    assert_ne!(b.receive().await["result"]["root_id"], root_id);
    a.send(json!({"id":401,"method":"cancel","request_id":200}))
        .await;
    let mut expected = vec![200, 401];
    expected.extend(300..331);
    let replies = a.replies(&expected).await;
    assert!(
        replies[&300]["error"]
            .as_str()
            .unwrap()
            .contains("selection changed")
    );
    assert!(
        !f.repo_git(&["branch", "--list", "wrong-root"])
            .contains("wrong-root")
    );
    assert!(
        f.git(&[
            "-C",
            other.to_str().unwrap(),
            "branch",
            "--list",
            "wrong-root"
        ])
        .is_empty()
    );
    wait_for("cancel left gh descendants", || {
        gh_pids.iter().all(|pid| !alive(*pid))
    })
    .await;

    a.gh(210).await;
    wait_for("disconnect fixture did not start", || {
        f.records().len() == 3
    })
    .await;
    let disconnected = f.records()[2].clone();
    a.0.close(None).await.unwrap();
    wait_for("disconnect left descendants", || {
        disconnected.iter().all(|pid| !alive(*pid))
    })
    .await;
    let mut c = Client::connect(origin, token).await;
    c.gh(500).await;
    wait_for("duplicate fixture did not start", || f.records().len() == 4).await;
    let duplicate = f.records()[3].clone();
    c.send(json!({"id":500,"method":"get_preferences"})).await;
    let reply = c.receive().await;
    assert!(reply["id"].is_null() && reply["error"].as_str().unwrap().contains("duplicate"));
    wait_for("duplicate ID left descendants", || {
        duplicate.iter().all(|pid| !alive(*pid))
    })
    .await;
    b.gh(600).await;
    wait_for("shutdown fixture did not start", || f.records().len() == 5).await;
    let shutdown = f.records()[4].clone();
    assert!(signal(server.id().unwrap(), "INT"));
    assert!(
        timeout(Duration::from_secs(10), server.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    wait_for("shutdown left descendants", || {
        shutdown.iter().all(|pid| !alive(*pid))
    })
    .await;
}
