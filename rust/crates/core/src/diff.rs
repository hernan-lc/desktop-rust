//! Captured file diffs and content-based partial index transactions.
use crate::{GitPath, Repository, args, os_from_bytes, process, validate_path};
use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    ffi::OsStr,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};

mod capture;
mod conflict;
mod index;
mod selected;
mod selection;
mod working;

fn replace_bytes(haystack: &[u8], needle: &[u8], replacement: &[u8]) -> Vec<u8> {
    if needle.is_empty() {
        return haystack.to_vec();
    }
    let mut result = Vec::with_capacity(haystack.len());
    let mut index = 0;
    while index < haystack.len() {
        if haystack[index..].starts_with(needle) {
            result.extend_from_slice(replacement);
            index += needle.len();
        } else {
            result.push(haystack[index]);
            index += 1;
        }
    }
    result
}
const CONTENT_LIMIT: usize = 1024 * 1024;
const INDEX_LIMIT: u64 = 64 * 1024 * 1024;
#[derive(Clone)]
struct Entry {
    mode: String,
    oid: String,
}
#[derive(Clone, Serialize)]
struct LfsPreview {
    #[serde(flatten)]
    object: crate::lfs::LfsObject,
    state: &'static str,
}
struct Side {
    lfs: Option<LfsPreview>,
    entry: Option<Entry>,
    bytes: Vec<u8>,
    oversized: bool,
    size: u64,
}
pub(crate) struct SelectedWorktreeSnapshot {
    patch: Vec<u8>,
    pub(crate) index: Vec<u8>,
    pub(crate) live_index: Option<Vec<u8>>,
    pub(crate) head: Vec<u8>,
    pub(crate) branch: Vec<u8>,
    pub(crate) operation: String,
    pub(crate) tree: Option<String>,
    review: Option<crate::commit::StagedReview>,
}
#[derive(Serialize)]
struct Preview {
    #[serde(skip_serializing_if = "Option::is_none")]
    lfs: Option<LfsPreview>,
    mode: Option<String>,
    oid: Option<String>,
    size: u64,
    image: Option<Image>,
    text: Option<String>,
}
#[derive(Serialize)]
struct Image {
    mime: &'static str,
    data: String,
}
#[derive(Serialize)]
struct View {
    #[serde(skip)]
    selection_lfs: bool,
    path: GitPath,
    staged: bool,
    kind: &'static str,
    basis: String,
    can_select: bool,
    before: Preview,
    after: Preview,
    hunks: Vec<Hunk>,
}
#[derive(Serialize)]
struct Hunk {
    old_start: usize,
    old_count: usize,
    new_start: usize,
    new_count: usize,
    lines: Vec<Line>,
}
#[derive(Serialize)]
struct Line {
    id: usize,
    kind: &'static str,
    old_line: Option<usize>,
    new_line: Option<usize>,
    text: String,
    no_newline: bool,
    #[serde(skip)]
    bytes: Vec<u8>,
}

impl Side {
    fn preview(&self) -> Preview {
        Preview {
            lfs: self.lfs.clone(),
            mode: self.entry.as_ref().map(|entry| entry.mode.clone()),
            oid: self.entry.as_ref().map(|entry| entry.oid.clone()),
            size: self.size,
            text: self
                .entry
                .as_ref()
                .filter(|entry| entry.mode == "120000")
                .map(|_| String::from_utf8_lossy(&self.bytes).into_owned()),
            image: image_type(&self.bytes).map(|mime| Image {
                mime,
                data: STANDARD.encode(&self.bytes),
            }),
        }
    }
    fn lfs_unavailable(&self) -> bool {
        self.lfs
            .as_ref()
            .is_some_and(|preview| !matches!(preview.state, "available" | "too_large"))
    }
    fn exists(&self) -> bool {
        self.entry.is_some()
    }
    fn regular(&self) -> bool {
        self.entry
            .as_ref()
            .is_none_or(|entry| matches!(entry.mode.as_str(), "100644" | "100755"))
    }
}

fn normalized_selection_path(path: GitPath) -> Result<std::ffi::OsString> {
    let path = validate_path(path)?;
    Ok(Path::new(&path)
        .components()
        .collect::<PathBuf>()
        .into_os_string())
}

fn ensure_success(output: &process::RawOutput) -> Result<()> {
    if output.code != 0 {
        bail!("{}", String::from_utf8_lossy(&output.stderr));
    }
    Ok(())
}
fn split_record(record: &[u8]) -> Result<(&str, &[u8])> {
    let split = record
        .iter()
        .position(|b| *b == b'\t')
        .context("invalid Git entry")?;
    Ok((std::str::from_utf8(&record[..split])?, &record[split + 1..]))
}
fn file_mode(metadata: &fs::Metadata) -> &'static str {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 != 0 {
            "100755"
        } else {
            "100644"
        }
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        "100644"
    }
}
fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else {
        None
    }
}
fn read_bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        bail!("file exceeds size limit");
    }
    Ok(bytes)
}
pub(crate) fn read_index(path: &Path) -> Result<Option<Vec<u8>>> {
    match read_bounded_file(path, INDEX_LIMIT) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

struct Scratch {
    index_path: PathBuf,
    directory: PathBuf,
    alternate_index: PathBuf,
    before: PathBuf,
    after: PathBuf,
}
impl Scratch {
    fn new(index_path: &Path) -> Result<Self> {
        let parent = index_path.parent().context("index has no parent")?;
        let directory = parent.join(format!("desktop-diff-{}", uuid::Uuid::new_v4()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&directory)?;
        Ok(Self {
            index_path: index_path.to_owned(),
            alternate_index: directory.join("index"),
            before: directory.join("before"),
            after: directory.join("after"),
            directory,
        })
    }
    fn write_index(&self, bytes: &[u8]) -> Result<()> {
        fs::write(&self.alternate_index, bytes)?;
        Ok(())
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}
pub(crate) use crate::index_transaction::IndexTransaction;

fn parse_hunks(patch: &[u8]) -> Result<Vec<Hunk>> {
    let mut hunks = Vec::<Hunk>::new();
    let mut id = 0;
    let mut old_cursor = 0;
    let mut new_cursor = 0;
    for raw in patch.split_inclusive(|b| *b == b'\n') {
        if raw.starts_with(b"@@ ") {
            let header = std::str::from_utf8(raw)?;
            let mut parts = header.split_whitespace();
            parts.next();
            let (old_start, old_count) = parse_range(parts.next().context("missing old range")?)?;
            let (new_start, new_count) = parse_range(parts.next().context("missing new range")?)?;
            old_cursor = old_start;
            new_cursor = new_start;
            hunks.push(Hunk {
                old_start,
                old_count,
                new_start,
                new_count,
                lines: Vec::new(),
            });
            continue;
        }
        let Some(hunk) = hunks.last_mut() else {
            continue;
        };
        if raw.starts_with(b"\\ No newline at end of file") {
            let previous = hunk
                .lines
                .last_mut()
                .context("newline marker without a line")?;
            previous.no_newline = true;
            if previous.bytes.ends_with(b"\n") {
                previous.bytes.pop();
            }
            continue;
        }
        let kind = match raw.first() {
            Some(b' ') => "context",
            Some(b'+') => "added",
            Some(b'-') => "deleted",
            _ => bail!("invalid diff line"),
        };
        let old_line = (kind != "added").then_some(old_cursor);
        let new_line = (kind != "deleted").then_some(new_cursor);
        if kind != "added" {
            old_cursor += 1;
        }
        if kind != "deleted" {
            new_cursor += 1;
        }
        let bytes = raw[1..].to_vec();
        let text =
            String::from_utf8_lossy(bytes.strip_suffix(b"\n").unwrap_or(&bytes)).into_owned();
        hunk.lines.push(Line {
            id,
            kind,
            old_line,
            new_line,
            text,
            no_newline: false,
            bytes,
        });
        id += 1;
    }
    Ok(hunks)
}
fn parse_range(value: &str) -> Result<(usize, usize)> {
    let value = &value[1..];
    if let Some((start, count)) = value.split_once(',') {
        Ok((start.parse()?, count.parse()?))
    } else {
        Ok((value.parse()?, 1))
    }
}
fn select_content(
    old: &[u8],
    hunks: &[Hunk],
    selected: &HashSet<usize>,
    reverse: bool,
) -> Result<Vec<u8>> {
    let old_lines: Vec<_> = old.split_inclusive(|b| *b == b'\n').collect();
    let mut cursor = 0;
    let mut desired = Vec::new();
    for hunk in hunks {
        let start = if hunk.old_count == 0 {
            hunk.old_start
        } else {
            hunk.old_start.saturating_sub(1)
        };
        if start < cursor || start > old_lines.len() {
            bail!("invalid diff old range");
        }
        for line in &old_lines[cursor..start] {
            desired.extend(*line);
        }
        cursor = start;
        for line in &hunk.lines {
            let include = match line.kind {
                "context" => true,
                "deleted" => selected.contains(&line.id) == reverse,
                "added" => selected.contains(&line.id) != reverse,
                _ => false,
            };
            if line.kind != "added" {
                if old_lines.get(cursor) != Some(&line.bytes.as_slice()) {
                    bail!("diff no longer matches its captured base");
                }
                cursor += 1;
            }
            if include {
                desired.extend(&line.bytes);
            }
        }
    }
    for line in &old_lines[cursor..] {
        desired.extend(*line);
    }
    Ok(desired)
}

#[cfg(test)]
mod tests;
