//! Platform-specific substitutes for filenames that Unix fixtures intentionally
//! make non-Unicode. APFS cannot create invalid-byte names at all.
pub(crate) fn raw_bytes(bytes: &[u8]) -> Vec<u8> {
    bytes
        .iter()
        .map(|byte| match (cfg!(target_os = "macos"), *byte) {
            (true, 0xff) => b'\n',
            (true, 0xfe) => b'\t',
            (_, byte) => byte,
        })
        .collect()
}
