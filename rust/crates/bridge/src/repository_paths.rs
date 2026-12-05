pub(super) async fn canonical_display_path(
    path: std::path::PathBuf,
) -> anyhow::Result<std::path::PathBuf> {
    desktop_core::cancellation::blocking(move || {
        Ok(desktop_core::display_canonical(path.canonicalize()?))
    })
    .await
}

pub(super) fn retained_staging_path_value(path: &std::path::Path) -> serde_json::Value {
    let value = match path.to_str() {
        Some(text) => desktop_core::GitPath::Text(text.to_owned()),
        None => desktop_core::GitPath::Bytes {
            bytes: path.as_os_str().as_encoded_bytes().to_vec(),
        },
    };
    serde_json::json!(value)
}
