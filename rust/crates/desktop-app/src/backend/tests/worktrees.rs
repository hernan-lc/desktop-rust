use super::*;

#[test]
fn reads_worktrees_from_explicit_paths() {
    let root = std::env::temp_dir().join(format!("desktop-wry-worktrees-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let bare = root.join("bare.git");
    assert!(
        Command::new("git")
            .args(["init", "--bare", "-q"])
            .arg(&bare)
            .status()
            .unwrap()
            .success()
    );
    let backend = Backend::new(16).unwrap();
    let result = backend
        .read_args(vec![json!({"repository_path":bare,"method":"worktrees"})])
        .unwrap();
    assert_eq!(result[0]["bare"], true);
    assert_eq!(result[0]["main"], true);
    let from_git_dir = backend
        .read_args(vec![
            json!({"repository_path":bare,"method":"worktrees_from_git_dir"}),
        ])
        .unwrap();
    assert_eq!(from_git_dir, result);
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":"relative","method":"worktrees_from_git_dir"})
            ])
            .is_err()
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":bare,"method":"worktrees","include_untracked":true})
            ])
            .is_err()
    );
    fs::remove_dir_all(root).unwrap();
}
