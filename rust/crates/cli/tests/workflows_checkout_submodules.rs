//! End-to-end typed Git workflows in isolated repositories.
use serde_json::json;
use std::fs;

use support::*;

mod support;

#[test]
fn detached_checkout_pins_review_and_preserves_local_changes() {
    for options in [&[][..], &["--object-format=sha256"][..]] {
        let f = Fixture::with_options(options);
        f.write("file", "first\n");
        f.git(&["add", "--", "file"]);
        f.git(&["commit", "-qm", "first"]);
        let first = f.git_text(&["rev-parse", "HEAD"]);
        f.write("file", "second\n");
        f.git(&["add", "--", "file"]);
        f.git(&["commit", "-qm", "second"]);
        let head = f.git_text(&["rev-parse", "HEAD"]);
        let review = f.rpc(json!({"method":"renderer_detach_preview","commit":first}));
        f.write("local", "untracked\n");
        f.fails(json!({"method":"renderer_detach","commit":first,"basis":review["basis"]}));
        assert_eq!(f.git_text(&["rev-parse", "HEAD"]), head);
        let review = f.rpc(json!({"method":"renderer_detach_preview","commit":first}));
        f.write("file", "local edit\n");
        let review_with_edit = f.rpc(json!({"method":"renderer_detach_preview","commit":first}));
        f.fails(json!({"method":"renderer_detach","commit":first,"basis":review["basis"]}));
        f.fails(
            json!({"method":"renderer_detach","commit":first,"basis":review_with_edit["basis"]}),
        );
        assert_eq!(
            fs::read_to_string(f.repo.join("file")).unwrap(),
            "local edit\n"
        );
        f.write("file", "second\n");
        let review = f.rpc(json!({"method":"renderer_detach_preview","commit":first}));
        f.rpc(json!({"method":"renderer_detach","commit":first,"basis":review["basis"]}));
        assert_eq!(f.git_text(&["rev-parse", "HEAD"]), first);
        assert!(
            !f.command("git")
                .arg("-C")
                .arg(&f.repo)
                .args(["symbolic-ref", "--quiet", "HEAD"])
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(
            fs::read_to_string(f.repo.join("local")).unwrap(),
            "untracked\n"
        );
        f.fails(json!({"method":"renderer_detach_preview","commit":"HEAD^"}));
    }
}

#[test]
fn direct_checkout_scopes_file_protocol_to_submodule_update() {
    let child = Fixture::new();
    child.write("file", "module content\n");
    child.git(&["add", "--", "file"]);
    child.git(&["commit", "-qm", "module"]);
    let parent = Fixture::new();
    parent.write("file", "base\n");
    parent.git(&["add", "--", "file"]);
    parent.git(&["commit", "-qm", "base"]);
    parent.git(&["switch", "-qc", "target"]);
    parent.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "--",
        child.repo.to_str().unwrap(),
        "module",
    ]);
    parent.git(&["add", "--all"]);
    parent.git(&["commit", "-qm", "add submodule"]);
    parent.git(&["submodule", "deinit", "-f", "--", "module"]);
    parent.git(&["switch", "-q", "main"]);
    let module_git = parent.repo.join(".git/modules/module");
    if module_git.exists() {
        fs::remove_dir_all(&module_git).unwrap();
    }
    let plan = parent.rpc(json!({"method":"checkout_preview","branch":"refs/heads/target"}));
    parent.fails(json!({"method":"renderer_checkout_direct","branch":"refs/heads/target","basis":plan["basis"],"allow_file_protocol":false}));
    assert_eq!(parent.git_text(&["branch", "--show-current"]), "target");
    parent.git(&["switch", "-q", "main"]);
    if module_git.exists() {
        fs::remove_dir_all(&module_git).unwrap();
    }
    let plan = parent.rpc(json!({"method":"checkout_preview","branch":"refs/heads/target"}));
    parent.rpc(json!({"method":"renderer_checkout_direct","branch":"refs/heads/target","basis":plan["basis"],"allow_file_protocol":true}));
    assert_eq!(
        fs::read_to_string(parent.repo.join("module/file")).unwrap(),
        "module content\n"
    );
    assert!(
        !parent
            .command("git")
            .arg("-C")
            .arg(&parent.repo)
            .args(["config", "--get", "protocol.file.allow"])
            .status()
            .unwrap()
            .success()
    );
}

#[test]
fn checkout_recurses_into_submodules_and_preserves_local_work() {
    let child = Fixture::new();
    child.write("file", "base\n");
    child.git(&["add", "--", "file"]);
    child.git(&["commit", "-qm", "base"]);
    let first = child.git_text(&["rev-parse", "HEAD"]);
    child.write("file", "target child\n");
    child.git(&["add", "--", "file"]);
    child.git(&["commit", "-qm", "target"]);
    let second = child.git_text(&["rev-parse", "HEAD"]);

    let parent = Fixture::new();
    parent.write("file", "base\n");
    parent.git(&["add", "--", "file"]);
    parent.git(&["commit", "-qm", "base"]);
    parent.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "--",
        child.repo.to_str().unwrap(),
        "module",
    ]);
    let nested = parent.repo.join("module");
    let nested_git = |args: &[&str]| {
        let result = parent
            .command("git")
            .arg("-C")
            .arg(&nested)
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    };
    nested_git(&["config", "user.name", "Migration Test"]);
    nested_git(&["config", "user.email", "migration@example.invalid"]);
    nested_git(&["checkout", "--detach", "-q", &first]);
    parent.git(&["add", "--all"]);
    parent.git(&["commit", "-qm", "first submodule"]);
    parent.git(&["switch", "-qc", "other"]);
    nested_git(&["checkout", "--detach", "-q", &second]);
    parent.git(&["add", "--all"]);
    parent.git(&["commit", "-qm", "second submodule"]);
    parent.git(&["switch", "-q", "main"]);
    nested_git(&["checkout", "--detach", "-q", &first]);
    let checkout = |branch: &str, success: bool| {
        let plan = parent.rpc(json!({"method":"checkout_preview", "branch":branch}));
        parent.request(json!({"method":"checkout", "branch":branch, "strategy":"MoveToNewBranch", "basis":plan["basis"]}), success)
    };
    checkout("other", true);
    assert_eq!(nested_git(&["rev-parse", "HEAD"]), second);
    checkout("main", true);
    assert_eq!(nested_git(&["rev-parse", "HEAD"]), first);

    let local = nested.join("local-only");
    fs::write(&local, b"keep one").unwrap();
    let plan = parent.rpc(json!({"method":"checkout_preview", "branch":"other"}));
    let meta = fs::metadata(&local).unwrap();
    fs::write(&local, b"keep two").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&local)
        .unwrap()
        .set_times(
            fs::FileTimes::new()
                .set_accessed(meta.accessed().unwrap())
                .set_modified(meta.modified().unwrap()),
        )
        .unwrap();
    parent.fails(json!({"method":"checkout", "branch":"other", "strategy":"MoveToNewBranch", "basis":plan["basis"]}));
    assert_eq!(nested_git(&["rev-parse", "HEAD"]), first);
    assert_eq!(fs::read(&local).unwrap(), b"keep two");
    checkout("other", true);
    assert_eq!(nested_git(&["rev-parse", "HEAD"]), second);
    assert_eq!(fs::read(&local).unwrap(), b"keep two");
    checkout("main", true);
    fs::write(nested.join("file"), b"keep competing local\n").unwrap();
    checkout("other", false);
    let history = parent.rpc(json!({"method":"checkout_history"}));
    assert_eq!(history[0]["receipt"]["phase"], "submodules");
    assert!(!history[0]["receipt"]["error"].is_null());
    assert_eq!(
        parent.git_text(&["symbolic-ref", "--short", "HEAD"]),
        "other"
    );
    assert_eq!(nested_git(&["rev-parse", "HEAD"]), first);
    assert_eq!(
        fs::read(nested.join("file")).unwrap(),
        b"keep competing local\n"
    );
    assert_eq!(fs::read(&local).unwrap(), b"keep two");
    nested_git(&[
        "stash",
        "push",
        "--include-untracked",
        "-m",
        "retained child work",
    ]);
    parent.rpc(json!({"method":"submodule_update", "paths":["module"], "recursive":true}));
    assert_eq!(nested_git(&["rev-parse", "HEAD"]), second);
    assert!(nested_git(&["stash", "list"]).contains("retained child work"));
}
