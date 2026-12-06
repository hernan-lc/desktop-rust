use super::*;

#[tokio::test]
async fn discard_preparation_future_stays_bounded() {
    let root = std::env::temp_dir().join(format!("desktop-discard-stack-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("init")
            .arg("-q")
            .arg(&root)
            .status()
            .unwrap()
            .success()
    );
    let repository = Repository::open(&root).await.unwrap();
    let future = repository.prepare_discard(
        vec![GitPath::Text("file".into())],
        DiscardScope::WorkingTree,
        None,
    );
    let size = std::mem::size_of_val(&future);
    assert!(
        size <= 64 * 1024,
        "discard preparation future grew to {size} bytes"
    );
    drop(future);
    fs::remove_dir_all(root).unwrap();
}
