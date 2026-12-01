//! Host services for the legacy renderer.
//!
//! The legacy shell's renderer ran with Node integration and called `dugite`, `fs`,
//! `keytar` and an unrestricted `fetch` directly. A webview has none of
//! those, so the web build's shims (`app/src/web/*`) forward each call to a
//! `desktop.io.*` command implemented here.
//!
//! These commands are stateless: they never touch [`AppState`], so the shell
//! runs them on their own threads. A long clone or HTTP request must not
//! block the IPC worker or the state lock.
//!
//! [`AppState`]: crate::models::app_state::AppState

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::app::DesktopApp;
use crate::error::{AppError, Result};
use crate::io::limits::{Resources, STREAM_BLOCK};
use crate::storage::{base64_decode, base64_encode};
use sha2::Digest;

pub const PREFIX: &str = "desktop.io.";

pub mod executor;
pub mod limits;
mod process;

pub use process::EVENT as PROCESS_EVENT;

/// The renderer's `__dirname` in the web build (`BundleRoot` in
/// `app/src/web/bundle.ts`). Not a real directory: the shims map paths under
/// it onto resources served from the page origin.
pub const BUNDLE_ROOT: &str = "/__desktop_app__";

/// Which executor serves a host operation. The lanes are separate so that a
/// slow operation in one cannot starve the others.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    /// Process stdin, output acknowledgements and kill. Each request is tiny
    /// and never waits for the child, so this lane always makes progress.
    Control,
    /// Operations that may run for a long time: git, HTTP, process spawn,
    /// hashing and recursive file work.
    Long,
    /// Everything else: metadata, ranges, small file operations, keychain.
    Short,
}

/// Whether `channel` is served by this module.
pub fn handles(channel: &str) -> bool {
    channel.starts_with(PREFIX)
}

/// The lane for a `desktop.io.*` channel. Unknown channels are `Short`, so
/// they fail quickly with `UnknownChannel`.
pub fn lane(channel: &str) -> Lane {
    match channel.strip_prefix(PREFIX).unwrap_or("") {
        "process-write" | "process-end" | "process-kill" | "process-ack" | "cancel" => {
            Lane::Control
        }
        "http-fetch"
        | "process-spawn"
        | "fs-copy"
        | "fs-copy-file"
        | "fs-hash"
        | "fs-handle-read-file"
        | "open-path" => Lane::Long,
        "fs-rm" => Lane::Long,
        _ => Lane::Short,
    }
}

/// Synchronous (`invokeSync`) calls may use only short work. A recursive
/// removal is long work here: it keeps the renderer blocked, so the caller
/// must use the asynchronous API.
pub fn allowed_synchronously(channel: &str, args: &[Value]) -> bool {
    if !handles(channel) {
        // Renderer state commands are asynchronous only.
        return false;
    }
    let recursive = args
        .first()
        .and_then(|o| o.get("recursive"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    match lane(channel) {
        Lane::Short => true,
        Lane::Control => false,
        Lane::Long => channel == "desktop.io.fs-rm" && !recursive,
    }
}

pub fn invoke(app: &DesktopApp, channel: &str, args: &[Value]) -> Result<Value> {
    let empty = json!({});
    let o = args.first().unwrap_or(&empty);
    match channel.strip_prefix(PREFIX).unwrap_or("") {
        "http-fetch" => http_fetch(&app.resources, o),
        "fs-read-range" => read_range(o),
        "fs-hash" => file_hash(o),
        "open-path" => Ok(json!(crate::platform::open_path(&string(o, "path")?))),
        "cancel" => cancel(o),
        "keychain-get" => Ok(app
            .secure
            .get_item(&keychain_key(o)?, &string(o, "account")?)?
            .map(Value::String)
            .unwrap_or(Value::Null)),
        "keychain-set" => {
            app.secure.set_item(
                &keychain_key(o)?,
                &string(o, "account")?,
                &string(o, "password")?,
            )?;
            Ok(Value::Null)
        }
        "keychain-delete" => {
            app.secure
                .delete_item(&keychain_key(o)?, &string(o, "account")?)?;
            Ok(json!(true))
        }
        "process-spawn" => process::spawn(app, o),
        "process-write" => process::write(o),
        "process-end" => process::end_input(o),
        "process-ack" => process::ack(o),
        "process-kill" => process::kill(app, o),
        other => match other.strip_prefix("fs-") {
            Some(operation) => fs_invoke(operation, o),
            None => Err(AppError::UnknownChannel(channel.to_string())),
        },
    }
}

/// Renderer shutdown: stop children and release every stream waiting for
/// credit. See [`process::shutdown`].
pub fn shutdown(app: &DesktopApp) {
    process::shutdown(app);
    file_handles()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// Live counters for development tooling. Holds no stream content.
pub fn diagnostics(app: &DesktopApp) -> Value {
    json!({ "processes": process::diagnostics(app) })
}

fn string(o: &Value, key: &str) -> Result<String> {
    o.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| AppError::BadArgs(format!("missing `{key}`")))
}

fn flag(o: &Value, key: &str) -> bool {
    o.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// keytar addresses a secret by (service, account). The store hashes one key.
fn keychain_key(o: &Value) -> Result<String> {
    Ok(format!(
        "{}\n{}",
        string(o, "service")?,
        string(o, "account")?
    ))
}

fn aborted() -> AppError {
    AppError::Coded {
        code: "ABORT_ERR".into(),
        message: "The operation was aborted.".into(),
    }
}

// ---------------------------------------------------------------------------
// cancellation
// ---------------------------------------------------------------------------

/// Cancellation flags by request id. A flag can be raised before its request
/// starts (the request is then refused) or while it runs (it is stopped).
fn cancel_flags() -> &'static Mutex<HashMap<u64, Arc<AtomicBool>>> {
    static FLAGS: OnceLock<Mutex<HashMap<u64, Arc<AtomicBool>>>> = OnceLock::new();
    FLAGS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Above this many flags, ones nobody is waiting on are dropped. A raised
/// flag is kept until its request has run.
const CANCEL_FLAG_LIMIT: usize = 1024;

fn cancel_flag(id: u64) -> Arc<AtomicBool> {
    let mut flags = cancel_flags().lock().unwrap_or_else(|e| e.into_inner());
    if flags.len() >= CANCEL_FLAG_LIMIT {
        flags.retain(|_, flag| Arc::strong_count(flag) > 1 || flag.load(Ordering::SeqCst));
    }
    flags
        .entry(id)
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .clone()
}

/// Holds a request's flag for the life of the request and removes it on drop.
struct CancelGuard {
    id: Option<u64>,
    flag: Option<Arc<AtomicBool>>,
}

impl CancelGuard {
    fn new(o: &Value) -> Self {
        let id = o.get("cancelId").and_then(Value::as_u64);
        Self {
            id,
            flag: id.map(cancel_flag),
        }
    }

    fn raised(&self) -> bool {
        self.flag
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id {
            cancel_flags()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
        }
    }
}

/// `desktop.io.cancel`: raise the flag of a request, queued or running.
fn cancel(o: &Value) -> Result<Value> {
    let id = unsigned(o, "cancelId")?;
    cancel_flag(id).store(true, Ordering::SeqCst);
    Ok(Value::Null)
}

fn unsigned(o: &Value, key: &str) -> Result<u64> {
    o.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| AppError::BadArgs(format!("`{key}` must be a non-negative integer")))
}

/// Translate the renderer's environment for a git child. `None` removes a
/// variable (the renderer passes `undefined` for those).
pub(crate) fn git_environment(env: Option<&Value>) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    let Some(map) = env.and_then(Value::as_object) else {
        return out;
    };

    for (key, value) in map {
        let value = match value {
            Value::String(s) => Some(s.clone()),
            Value::Null => None,
            other => Some(other.to_string()),
        };

        match key.as_str() {
            // Bundled-git locations inside the legacy shell app directory.
            "LOCAL_GIT_DIRECTORY" | "GIT_EXEC_PATH" | "GIT_TEMPLATE_DIR" => {}
            _ => out.push((key.clone(), value)),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// http
// ---------------------------------------------------------------------------

fn http_client(follow_redirects: bool) -> &'static reqwest::blocking::Client {
    static FOLLOW: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    static MANUAL: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    let build = |policy| {
        reqwest::blocking::Client::builder()
            .redirect(policy)
            .connect_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(300))
            .build()
            .expect("the HTTP client configuration is static")
    };
    if follow_redirects {
        FOLLOW.get_or_init(|| build(reqwest::redirect::Policy::limited(20)))
    } else {
        MANUAL.get_or_init(|| build(reqwest::redirect::Policy::none()))
    }
}

/// `fetch` for cross-origin requests. The page's origin is `desktop://`, so
/// the webview's own network stack applies CORS to every GitHub request;
/// The legacy shell's renderer was exempt from it.
fn http_fetch(resources: &Resources, o: &Value) -> Result<Value> {
    let url = string(o, "url")?;
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(AppError::BadArgs("only http(s) URLs can be fetched".into()));
    }
    let method = reqwest::Method::from_bytes(
        o.get("method")
            .and_then(Value::as_str)
            .unwrap_or("GET")
            .to_ascii_uppercase()
            .as_bytes(),
    )
    .map_err(|_| AppError::BadArgs("invalid HTTP method".into()))?;
    let redirect = o
        .get("redirect")
        .and_then(Value::as_str)
        .unwrap_or("follow");

    let mut request = http_client(redirect == "follow").request(method, &url);
    if let Some(headers) = o.get("headers").and_then(Value::as_array) {
        for pair in headers {
            if let (Some(name), Some(value)) = (
                pair.get(0).and_then(Value::as_str),
                pair.get(1).and_then(Value::as_str),
            ) {
                request = request.header(name, value);
            }
        }
    }
    if let Some(body) = o.get("body").and_then(Value::as_str) {
        request = request.body(base64_decode(body)?);
    }

    let response = request.send()?;
    let status = response.status();
    if redirect == "error" && status.is_redirection() {
        return Err(AppError::msg(
            "the request was redirected, which it does not allow",
        ));
    }

    let headers: Vec<Value> = response
        .headers()
        .iter()
        .map(|(name, value)| json!([name.as_str(), String::from_utf8_lossy(value.as_bytes())]))
        .collect();
    let final_url = response.url().to_string();
    // Read at most the ceiling plus one byte, so an oversized body is detected
    // without being retained.
    let ceiling = resources.limits.http_response;
    let mut body = Vec::new();
    response.take(ceiling as u64 + 1).read_to_end(&mut body)?;
    if body.len() > ceiling {
        return Err(AppError::Detailed {
            code: "DESKTOP_HTTP_RESPONSE_LIMIT".into(),
            message: format!("the response is larger than {ceiling} bytes and was not retained"),
            details: json!({ "truncated": true }),
        });
    }
    let _credit = resources
        .results
        .try_acquire(body.len())
        .ok_or_else(|| AppError::Coded {
            code: "EBUSY".into(),
            message: "EBUSY: QUEUE_FULL, too many results are being retained".into(),
        })?;

    Ok(json!({
        "url": final_url,
        "status": status.as_u16(),
        "statusText": status.canonical_reason().unwrap_or(""),
        "headers": headers,
        "body": base64_encode(&body),
    }))
}

// ---------------------------------------------------------------------------
// fs
// ---------------------------------------------------------------------------

/// Map an I/O failure onto the `code` Node attaches to its errors; renderer
/// code branches on `ENOENT` and friends.
fn io_error(error: &std::io::Error, context: &str) -> AppError {
    use std::io::ErrorKind as K;
    let code = match error.kind() {
        K::NotFound => "ENOENT",
        K::PermissionDenied => "EACCES",
        K::AlreadyExists => "EEXIST",
        K::NotADirectory => "ENOTDIR",
        K::IsADirectory => "EISDIR",
        K::DirectoryNotEmpty => "ENOTEMPTY",
        K::InvalidInput => "EINVAL",
        K::CrossesDevices => "EXDEV",
        K::ReadOnlyFilesystem => "EROFS",
        K::StorageFull => "ENOSPC",
        K::TimedOut => "ETIMEDOUT",
        K::Interrupted => "EINTR",
        _ => "EIO",
    };
    AppError::Coded {
        code: code.to_string(),
        message: format!("{code}: {error}, {context}"),
    }
}

fn metadata_json(meta: &std::fs::Metadata) -> Value {
    let millis = |time: std::io::Result<std::time::SystemTime>| {
        time.ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0)
    };
    let nanos = |time: std::io::Result<std::time::SystemTime>| {
        time.ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i128 * 1_000_000_000 + i128::from(d.subsec_nanos()))
            .unwrap_or(0)
    };
    #[cfg(unix)]
    let (mode, dev, ino, nlink, uid, gid, rdev, blksize, blocks, ctime_ns) = {
        use std::os::unix::fs::MetadataExt;
        (
            meta.mode(),
            meta.dev(),
            meta.ino(),
            meta.nlink(),
            meta.uid(),
            meta.gid(),
            meta.rdev(),
            meta.blksize(),
            meta.blocks(),
            meta.ctime() as i128 * 1_000_000_000 + i128::from(meta.ctime_nsec()),
        )
    };
    #[cfg(not(unix))]
    let (mode, dev, ino, nlink, uid, gid, rdev, blksize, blocks, ctime_ns) = (
        if meta.permissions().readonly() {
            0o444u32
        } else {
            0o666u32
        },
        0u64,
        0u64,
        1u64,
        0u32,
        0u32,
        0u64,
        0u64,
        0u64,
        nanos(meta.modified()),
    );

    let file_type = meta.file_type();
    json!({
        "isFile": file_type.is_file(),
        "isDirectory": file_type.is_dir(),
        "isSymbolicLink": file_type.is_symlink(),
        "size": meta.len(),
        "mode": mode,
        "dev": dev,
        // Inode numbers can exceed 2^53; identity comparisons need the exact value.
        "ino": ino.to_string(),
        "nlink": nlink,
        "uid": uid,
        "gid": gid,
        "rdev": rdev,
        "blksize": blksize,
        "blocks": blocks,
        "mtimeMs": millis(meta.modified()),
        "atimeMs": millis(meta.accessed()),
        "birthtimeMs": millis(meta.created()),
        "ctimeMs": millis(meta.modified()),
        // Nanosecond precision is required by bigint fencing. JSON numbers
        // cannot represent these values exactly, so they travel as decimal strings.
        "mtimeNs": nanos(meta.modified()).to_string(),
        "atimeNs": nanos(meta.accessed()).to_string(),
        "birthtimeNs": nanos(meta.created()).to_string(),
        "ctimeNs": ctime_ns.to_string(),
    })
}

struct FileHandleEntry {
    file: Mutex<File>,
}

fn file_handles() -> &'static Mutex<HashMap<u64, Arc<FileHandleEntry>>> {
    static HANDLES: OnceLock<Mutex<HashMap<u64, Arc<FileHandleEntry>>>> = OnceLock::new();
    HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_handle(o: &Value) -> Result<Arc<FileHandleEntry>> {
    let id = unsigned(o, "id")?;
    file_handles()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned()
        .ok_or_else(|| AppError::Coded {
            code: "EBADF".into(),
            message: format!("EBADF: bad file descriptor, stat '{id}'"),
        })
}

fn open_options(o: &Value) -> Result<std::fs::OpenOptions> {
    let mut options = std::fs::OpenOptions::new();
    if let Some(flags) = o.get("flags").and_then(Value::as_u64) {
        // The web shim uses Linux's stable numeric constants on every platform.
        const O_RDONLY: u64 = 0;
        const O_WRONLY: u64 = 1;
        const O_RDWR: u64 = 2;
        const O_CREAT: u64 = 0o100;
        const O_EXCL: u64 = 0o200;
        const O_TRUNC: u64 = 0o1000;
        const O_APPEND: u64 = 0o2000;
        match flags & 3 {
            O_RDONLY => {
                options.read(true);
            }
            O_WRONLY => {
                options.write(true);
            }
            O_RDWR => {
                options.read(true).write(true);
            }
            _ => return Err(AppError::BadArgs("invalid open access mode".into())),
        }
        if flags & O_CREAT != 0 {
            if flags & O_EXCL != 0 {
                options.create_new(true);
            } else {
                options.create(true);
            }
        }
        if flags & O_TRUNC != 0 {
            options.truncate(true);
        }
        if flags & O_APPEND != 0 {
            options.append(true);
        }
    } else {
        let flags = o.get("flags").and_then(Value::as_str).unwrap_or("r");
        match flags {
            "r" => {
                options.read(true);
            }
            "r+" => {
                options.read(true).write(true);
            }
            "w" | "w+" => {
                if flags == "w+" {
                    options.read(true);
                }
                options.write(true).create(true).truncate(true);
            }
            "wx" | "wx+" | "x" | "x+" => {
                if flags.ends_with('+') {
                    options.read(true);
                }
                options.write(true).create_new(true);
            }
            "a" | "a+" => {
                if flags == "a+" {
                    options.read(true);
                }
                options.append(true).create(true);
            }
            "ax" | "ax+" => {
                if flags == "ax+" {
                    options.read(true);
                }
                options.append(true).create_new(true);
            }
            _ => {
                return Err(AppError::BadArgs(format!(
                    "unsupported open flags `{flags}`"
                )));
            }
        }
    }
    #[cfg(unix)]
    if let Some(mode) = o.get("mode").and_then(Value::as_u64) {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode as u32);
    }
    Ok(options)
}

fn same_file_identity(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    #[cfg(not(unix))]
    {
        let a = metadata_json(a);
        let b = metadata_json(b);
        a["dev"] == b["dev"] && a["ino"] == b["ino"]
    }
}

/// Open, read and re-certify the canonical target of a regular file. The
/// caller compares the returned versions; performing the sequence inside one
/// host call preserves the legacy non-yielding fence shape.
fn read_regular_verified(o: &Value) -> Result<Value> {
    let target = PathBuf::from(string(o, "path")?);
    let max_bytes = unsigned(o, "maxBytes")?;
    let mut file =
        File::open(&target).map_err(|e| io_error(&e, &format!("open '{}'", target.display())))?;
    let held = file
        .metadata()
        .map_err(|e| io_error(&e, &format!("stat '{}'", target.display())))?;
    if !held.is_file() {
        return Ok(json!({
            "data": "",
            "physical": Value::Null,
            "stat": metadata_json(&held),
            "target": Value::Null,
            "matches": false,
        }));
    }
    if held.len() > max_bytes {
        return Err(AppError::Coded {
            code: "EFBIG".into(),
            message: format!("EFBIG: file too large, read '{}'", target.display()),
        });
    }
    let physical = std::fs::canonicalize(&target)
        .map_err(|e| io_error(&e, &format!("realpath '{}'", target.display())))?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| io_error(&e, &format!("read '{}'", target.display())))?;
    if bytes.len() as u64 > max_bytes {
        return Err(AppError::Coded {
            code: "EFBIG".into(),
            message: format!("EFBIG: file too large, read '{}'", target.display()),
        });
    }
    let current = std::fs::symlink_metadata(&physical)
        .map_err(|e| io_error(&e, &format!("lstat '{}'", physical.display())))?;
    Ok(json!({
        "data": base64_encode(&bytes),
        "physical": physical.to_string_lossy(),
        "stat": metadata_json(&held),
        "target": metadata_json(&current),
        "matches": same_file_identity(&held, &current),
    }))
}

fn open_handle(o: &Value) -> Result<Value> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let target = PathBuf::from(string(o, "path")?);
    let file = open_options(o)?
        .open(&target)
        .map_err(|e| io_error(&e, &format!("open '{}'", target.display())))?;
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    file_handles()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            id,
            Arc::new(FileHandleEntry {
                file: Mutex::new(file),
            }),
        );
    Ok(json!({ "id": id }))
}

fn fs_invoke(operation: &str, o: &Value) -> Result<Value> {
    let path = || string(o, "path").map(PathBuf::from);
    let wrap = |result: std::io::Result<Value>, what: &str| {
        result.map_err(|e| {
            io_error(
                &e,
                &format!("{what} '{}'", string(o, "path").unwrap_or_default()),
            )
        })
    };

    match operation {
        "read-regular-verified" => read_regular_verified(o),
        "open" => open_handle(o),
        "handle-stat" => {
            let entry = file_handle(o)?;
            entry
                .file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .metadata()
                .map(|m| metadata_json(&m))
                .map_err(|e| io_error(&e, "stat file handle"))
        }
        "handle-read-file" => {
            let entry = file_handle(o)?;
            let mut bytes = Vec::new();
            entry
                .file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .read_to_end(&mut bytes)
                .map_err(|e| io_error(&e, "read file handle"))?;
            Ok(json!(base64_encode(&bytes)))
        }
        "handle-write-file" => {
            let entry = file_handle(o)?;
            let data = base64_decode(&string(o, "data")?)?;
            entry
                .file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .write_all(&data)
                .map_err(|e| io_error(&e, "write file handle"))?;
            Ok(Value::Null)
        }
        "handle-chmod" => {
            let entry = file_handle(o)?;
            #[cfg(unix)]
            let result = {
                use std::os::unix::fs::PermissionsExt;
                let mode = o.get("mode").and_then(Value::as_u64).unwrap_or(0o644) as u32;
                entry
                    .file
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .set_permissions(std::fs::Permissions::from_mode(mode))
            };
            #[cfg(not(unix))]
            let result = entry
                .file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .metadata()
                .map(|_| ());
            result.map_err(|e| io_error(&e, "chmod file handle"))?;
            Ok(Value::Null)
        }
        "handle-utimes" => {
            let entry = file_handle(o)?;
            let seconds = |key: &str| -> Result<std::time::SystemTime> {
                let value = o
                    .get(key)
                    .and_then(Value::as_f64)
                    .ok_or_else(|| AppError::BadArgs(format!("`{key}` must be a number")))?;
                if !(value.is_finite() && (0.0..=253_402_300_799.0).contains(&value)) {
                    return Err(AppError::BadArgs(format!(
                        "`{key}` must be a finite non-negative number"
                    )));
                }
                Ok(UNIX_EPOCH + Duration::from_secs_f64(value))
            };
            let times = std::fs::FileTimes::new()
                .set_accessed(seconds("atime")?)
                .set_modified(seconds("mtime")?);
            entry
                .file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .set_times(times)
                .map_err(|e| io_error(&e, "utimes file handle"))?;
            Ok(Value::Null)
        }
        "handle-sync" => {
            let entry = file_handle(o)?;
            entry
                .file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .sync_all()
                .map_err(|e| io_error(&e, "sync file handle"))?;
            Ok(Value::Null)
        }
        "handle-close" => {
            let id = unsigned(o, "id")?;
            file_handles()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id)
                .ok_or_else(|| AppError::Coded {
                    code: "EBADF".into(),
                    message: format!("EBADF: bad file descriptor, close '{id}'"),
                })?;
            Ok(Value::Null)
        }
        "read-file" => wrap(
            std::fs::read(path()?).map(|b| json!(base64_encode(&b))),
            "open",
        ),
        "write-file" => {
            let data = base64_decode(&string(o, "data")?)?;
            let target = path()?;
            wrap(
                (|| {
                    let mut options = std::fs::OpenOptions::new();
                    options.write(true);
                    if flag(o, "exclusive") {
                        // O_CREAT | O_EXCL: fail with EEXIST rather than overwrite.
                        options.create_new(true);
                    } else {
                        options.create(true);
                    }
                    if flag(o, "exclusive") {
                    } else if flag(o, "append") {
                        options.append(true);
                    } else {
                        options.truncate(true);
                    }
                    #[cfg(unix)]
                    if let Some(mode) = o.get("mode").and_then(Value::as_u64) {
                        use std::os::unix::fs::OpenOptionsExt;
                        options.mode(mode as u32);
                    }
                    options.open(&target)?.write_all(&data)?;
                    Ok(Value::Null)
                })(),
                "open",
            )
        }
        "stat" => wrap(
            std::fs::metadata(path()?).map(|m| metadata_json(&m)),
            "stat",
        ),
        "lstat" => wrap(
            std::fs::symlink_metadata(path()?).map(|m| metadata_json(&m)),
            "lstat",
        ),
        "exists" => Ok(json!(path()?.exists())),
        "access" => {
            let target = path()?;
            let meta = wrap(std::fs::metadata(&target).map(|_| Value::Null), "access")?;
            // W_OK = 2. A read-only file fails a write check.
            if o.get("mode").and_then(Value::as_u64).unwrap_or(0) & 2 != 0
                && std::fs::metadata(&target)
                    .map(|m| m.permissions().readonly())
                    .unwrap_or(false)
            {
                return Err(AppError::Coded {
                    code: "EACCES".into(),
                    message: format!("EACCES: permission denied, access '{}'", target.display()),
                });
            }
            Ok(meta)
        }
        "readdir" => {
            let target = path()?;
            wrap(
                (|| {
                    let mut entries = Vec::new();
                    for entry in std::fs::read_dir(&target)? {
                        let entry = entry?;
                        let file_type = entry.file_type()?;
                        entries.push(json!({
                            "name": entry.file_name().to_string_lossy(),
                            "isFile": file_type.is_file(),
                            "isDirectory": file_type.is_dir(),
                            "isSymbolicLink": file_type.is_symlink(),
                        }));
                    }
                    Ok(Value::Array(entries))
                })(),
                "scandir",
            )
        }
        "mkdir" => {
            let target = path()?;
            let result = if flag(o, "recursive") {
                std::fs::create_dir_all(&target)
            } else {
                std::fs::create_dir(&target)
            };
            wrap(result.map(|_| Value::Null), "mkdir")
        }
        "mkdtemp" => {
            let prefix = string(o, "prefix")?;
            for attempt in 0..32u32 {
                let suffix = unique_suffix(attempt);
                let candidate = PathBuf::from(format!("{prefix}{suffix}"));
                match std::fs::create_dir(&candidate) {
                    Ok(()) => return Ok(json!(candidate.to_string_lossy())),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(io_error(&e, &format!("mkdtemp '{prefix}XXXXXX'"))),
                }
            }
            Err(AppError::msg(
                "unable to create a unique temporary directory",
            ))
        }
        "rm" => {
            let target = path()?;
            let result = match std::fs::symlink_metadata(&target) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && flag(o, "force") => Ok(()),
                Err(e) => Err(e),
                Ok(meta) if meta.is_dir() && flag(o, "recursive") => {
                    std::fs::remove_dir_all(&target)
                }
                Ok(meta) if meta.is_dir() => std::fs::remove_dir(&target),
                Ok(_) => std::fs::remove_file(&target),
            };
            wrap(result.map(|_| Value::Null), "rm")
        }
        "unlink" => wrap(std::fs::remove_file(path()?).map(|_| Value::Null), "unlink"),
        "rmdir" => wrap(std::fs::remove_dir(path()?).map(|_| Value::Null), "rmdir"),
        "rename" => wrap(
            std::fs::rename(path()?, string(o, "to")?).map(|_| Value::Null),
            "rename",
        ),
        "copy-file" => wrap(
            std::fs::copy(path()?, string(o, "to")?).map(|_| Value::Null),
            "copyfile",
        ),
        "copy" => wrap(
            copy_recursive(&path()?, Path::new(&string(o, "to")?)).map(|_| Value::Null),
            "cp",
        ),
        "realpath" => wrap(
            std::fs::canonicalize(path()?).map(|p| json!(p.to_string_lossy())),
            "realpath",
        ),
        "readlink" => wrap(
            std::fs::read_link(path()?).map(|p| {
                #[cfg(unix)]
                let bytes = {
                    use std::os::unix::ffi::OsStrExt;
                    p.as_os_str().as_bytes().to_vec()
                };
                #[cfg(not(unix))]
                let bytes = p.to_string_lossy().as_bytes().to_vec();
                json!({
                    "target": p.to_string_lossy(),
                    "target_base64": base64_encode(&bytes),
                })
            }),
            "readlink",
        ),
        "symlink" => {
            let link = path()?;
            let target = string(o, "target")?;
            #[cfg(unix)]
            let result = std::os::unix::fs::symlink(&target, &link);
            #[cfg(windows)]
            let result = if Path::new(&target).is_dir() {
                std::os::windows::fs::symlink_dir(&target, &link)
            } else {
                std::os::windows::fs::symlink_file(&target, &link)
            };
            wrap(result.map(|_| Value::Null), "symlink")
        }
        "chmod" => {
            let target = path()?;
            #[cfg(unix)]
            let result = {
                use std::os::unix::fs::PermissionsExt;
                let mode = o.get("mode").and_then(Value::as_u64).unwrap_or(0o644) as u32;
                std::fs::set_permissions(&target, std::fs::Permissions::from_mode(mode))
            };
            #[cfg(not(unix))]
            let result = std::fs::metadata(&target).map(|_| ());
            wrap(result.map(|_| Value::Null), "chmod")
        }
        other => Err(AppError::UnknownChannel(format!("{PREFIX}fs-{other}"))),
    }
}

/// Largest range one `fs-read-range` call returns. Longer reads are chained.
const RANGE_LIMIT: usize = STREAM_BLOCK;

/// `fs-read-range`: `length` bytes at `offset`, read with a seek. Returns the
/// file identity too, so a caller reading in blocks can detect a replaced or
/// changed file and fail instead of mixing versions.
fn read_range(o: &Value) -> Result<Value> {
    let path = PathBuf::from(string(o, "path")?);
    let offset = unsigned(o, "offset")?;
    let length = unsigned(o, "length")?;
    if length > RANGE_LIMIT as u64 {
        return Err(AppError::BadArgs(format!(
            "`length` may not exceed {RANGE_LIMIT} bytes"
        )));
    }
    offset
        .checked_add(length)
        .ok_or_else(|| AppError::BadArgs("`offset` + `length` overflows".into()))?;

    let mut file =
        File::open(&path).map_err(|e| io_error(&e, &format!("open '{}'", path.display())))?;
    let meta = file
        .metadata()
        .map_err(|e| io_error(&e, &format!("stat '{}'", path.display())))?;
    if meta.is_dir() {
        return Err(AppError::Coded {
            code: "EISDIR".into(),
            message: format!(
                "EISDIR: illegal operation on a directory, read '{}'",
                path.display()
            ),
        });
    }
    file.seek(SeekFrom::Start(offset))?;
    let mut data = vec![0u8; length as usize];
    let mut filled = 0usize;
    while filled < data.len() {
        let read = file.read(&mut data[filled..])?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    data.truncate(filled);
    Ok(json!({
        "data": base64_encode(&data),
        "bytesRead": filled,
        "eof": offset.saturating_add(filled as u64) >= meta.len(),
        "identity": metadata_json(&meta),
    }))
}

/// `fs-hash`: the hex digest of a file, computed in blocks here. The file
/// never crosses to the renderer. Honours `cancelId` between blocks.
fn file_hash(o: &Value) -> Result<Value> {
    let algorithm = string(o, "algorithm")?;
    let path = PathBuf::from(string(o, "path")?);
    let cancel = CancelGuard::new(o);
    if cancel.raised() {
        return Err(aborted());
    }
    let mut file =
        File::open(&path).map_err(|e| io_error(&e, &format!("open '{}'", path.display())))?;
    if file.metadata().map(|m| m.is_dir()).unwrap_or(false) {
        return Err(AppError::Coded {
            code: "EISDIR".into(),
            message: format!(
                "EISDIR: illegal operation on a directory, read '{}'",
                path.display()
            ),
        });
    }
    let digest = match algorithm.as_str() {
        "sha1" => hash_blocks(&mut file, sha1::Sha1::new(), &cancel)?,
        "sha256" => hash_blocks(&mut file, sha2::Sha256::new(), &cancel)?,
        other => return Err(AppError::BadArgs(format!("unsupported digest `{other}`"))),
    };
    Ok(json!(digest))
}

fn hash_blocks<D: sha2::Digest>(
    file: &mut File,
    mut hasher: D,
    cancel: &CancelGuard,
) -> Result<String> {
    let mut chunk = vec![0u8; STREAM_BLOCK];
    loop {
        if cancel.raised() {
            return Err(aborted());
        }
        let read = file.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        hasher.update(&chunk[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(from)?;
    if meta.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

/// Six characters for `mkdtemp`, unique per process, call and attempt.
fn unique_suffix(attempt: u32) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

    let nanos = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut seed = nanos
        ^ (std::process::id() as u64).rotate_left(32)
        ^ COUNTER
            .fetch_add(1, Ordering::Relaxed)
            .wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ attempt as u64;
    (0..6)
        .map(|_| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ALPHABET[((seed >> 33) % ALPHABET.len() as u64) as usize] as char
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::io::limits::{Limits, Profile};

    fn test_resources() -> Resources {
        Resources::new(Limits::for_profile(Profile::Default))
    }

    #[test]
    fn generic_git_exec_is_not_available_to_the_renderer() {
        let app = DesktopApp::new(Arc::new(crate::ipc::protocol::NullHost)).unwrap();
        let channel = "desktop.io.git-exec";
        assert!(matches!(
            invoke(&app, channel, &[json!({"args": ["--version"]})]),
            Err(AppError::UnknownChannel(name)) if name == channel
        ));
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("desktop-io-{name}-{}", unique_suffix(0)));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn code(error: AppError) -> String {
        error.to_rpc_error().code.unwrap_or_default()
    }

    #[test]
    fn fs_round_trip_and_node_error_codes() {
        let dir = temp_dir("fs");
        let file = dir.join("a.bin");
        let path = json!({ "path": file, "data": base64_encode(&[0, 159, 255, 10]) });

        fs_invoke("write-file", &path).unwrap();
        assert_eq!(
            fs_invoke("read-file", &path).unwrap(),
            json!(base64_encode(&[0, 159, 255, 10]))
        );

        let stat = fs_invoke("stat", &path).unwrap();
        assert_eq!(stat["isFile"], true);
        assert_eq!(stat["size"], 4);

        let listing = fs_invoke("readdir", &json!({ "path": dir })).unwrap();
        assert_eq!(listing[0]["name"], "a.bin");

        let missing = json!({ "path": dir.join("missing") });
        assert_eq!(code(fs_invoke("stat", &missing).unwrap_err()), "ENOENT");
        assert_eq!(
            code(fs_invoke("read-file", &missing).unwrap_err()),
            "ENOENT"
        );
        assert_eq!(fs_invoke("exists", &missing).unwrap(), json!(false));
        assert_eq!(
            code(fs_invoke("mkdir", &json!({ "path": dir })).unwrap_err()),
            "EEXIST"
        );
        let exclusive = json!({ "path": file, "data": "", "exclusive": true });
        assert_eq!(
            code(fs_invoke("write-file", &exclusive).unwrap_err()),
            "EEXIST"
        );
        assert_eq!(
            code(fs_invoke("rm", &json!({ "path": dir })).unwrap_err()),
            "ENOTEMPTY"
        );
        fs_invoke("rm", &json!({ "path": dir.join("missing"), "force": true })).unwrap();

        fs_invoke("rm", &json!({ "path": dir, "recursive": true })).unwrap();
        assert!(!dir.exists());
    }

    #[cfg(unix)]
    #[test]
    fn readlink_preserves_non_utf8_unix_target_bytes() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::symlink;

        let dir = temp_dir("readlink-bytes");
        let link = dir.join("link");
        let target_bytes = [0xff, 0xfe, b'/', 0x80];
        symlink(std::ffi::OsStr::from_bytes(&target_bytes), &link).unwrap();

        let result = fs_invoke("readlink", &json!({ "path": link })).unwrap();
        assert_eq!(
            base64_decode(result["target_base64"].as_str().unwrap()).unwrap(),
            target_bytes
        );
        assert!(
            result["target"].as_str().unwrap().contains('\u{fffd}'),
            "the string form follows Node's lossy UTF-8 conversion"
        );

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mkdtemp_creates_distinct_directories() {
        let prefix = std::env::temp_dir().join("desktop-io-mkdtemp-");
        let o = json!({ "prefix": prefix });
        let a = fs_invoke("mkdtemp", &o).unwrap();
        let b = fs_invoke("mkdtemp", &o).unwrap();
        assert_ne!(a, b);
        for dir in [a, b] {
            let dir = dir.as_str().unwrap();
            assert!(Path::new(dir).is_dir());
            std::fs::remove_dir(dir).unwrap();
        }
    }

    #[test]
    fn trampoline_settings_are_preserved_for_legacy_git_processes() {
        let env = json!({
            "DESKTOP_PORT": 12345,
            "DESKTOP_TRAMPOLINE_TOKEN": "t",
            "GIT_ASKPASS": "",
            "LOCAL_GIT_DIRECTORY": "/__desktop_app__/git",
            "TERM": "dumb",
            "GIT_EDITOR": null,
            "GIT_CONFIG_PARAMETERS": "'a.b=c' 'credential.helper=' 'credential.helper=desktop'",
        });
        let mut out = git_environment(Some(&env));
        out.sort();
        assert_eq!(
            out,
            vec![
                ("DESKTOP_PORT".to_string(), Some("12345".to_string())),
                (
                    "DESKTOP_TRAMPOLINE_TOKEN".to_string(),
                    Some("t".to_string())
                ),
                ("GIT_ASKPASS".to_string(), Some(String::new())),
                (
                    "GIT_CONFIG_PARAMETERS".to_string(),
                    Some("'a.b=c' 'credential.helper=' 'credential.helper=desktop'".to_string())
                ),
                ("GIT_EDITOR".to_string(), None),
                ("TERM".to_string(), Some("dumb".to_string())),
            ]
        );
    }

    #[test]
    fn range_reads_return_exact_bytes_and_report_eof() {
        let dir = temp_dir("range");
        let file = dir.join("big.bin");
        let content: Vec<u8> = (0..(3 * 1024 * 1024 + 17))
            .map(|i| (i % 253) as u8)
            .collect();
        std::fs::write(&file, &content).unwrap();

        let block =
            read_range(&json!({ "path": file, "offset": 1024 * 1024u64, "length": 65536u64 }))
                .unwrap();
        let bytes = base64_decode(block["data"].as_str().unwrap()).unwrap();
        assert_eq!(block["bytesRead"], 65536);
        assert_eq!(block["eof"], false);
        assert_eq!(bytes, content[1024 * 1024..1024 * 1024 + 65536]);

        let tail = read_range(
            &json!({ "path": file, "offset": content.len() as u64 - 5, "length": 65536u64 }),
        )
        .unwrap();
        assert_eq!(tail["bytesRead"], 5);
        assert_eq!(tail["eof"], true);
        let past = read_range(
            &json!({ "path": file, "offset": content.len() as u64 + 10, "length": 8u64 }),
        )
        .unwrap();
        assert_eq!(past["bytesRead"], 0);
        assert_eq!(past["eof"], true);

        assert!(matches!(
            read_range(&json!({ "path": file, "offset": 0u64, "length": 65537u64 })),
            Err(AppError::BadArgs(_))
        ));
        assert!(matches!(
            read_range(&json!({ "path": file, "offset": u64::MAX, "length": 2u64 })),
            Err(AppError::BadArgs(_))
        ));
        assert!(matches!(
            read_range(&json!({ "path": file, "offset": -1, "length": 2u64 })),
            Err(AppError::BadArgs(_))
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn open_file_handles_pin_the_original_inode_across_path_replacement() {
        use std::os::unix::fs::MetadataExt;
        let dir = temp_dir("handle-pinning");
        let path = dir.join("lock");
        std::fs::write(&path, b"original").unwrap();
        let opened = fs_invoke(
            "open",
            &json!({"path": path, "flags": "wx", "mode": 0o600u32}),
        );
        assert!(opened.is_err(), "an existing path cannot be recreated");
        std::fs::remove_file(&path).unwrap();
        let opened = fs_invoke(
            "open",
            &json!({"path": path, "flags": "wx", "mode": 0o600u32}),
        )
        .unwrap();
        let id = opened["id"].as_u64().unwrap();
        let original = std::fs::symlink_metadata(&path).unwrap();
        let replacement = dir.join("replacement");
        std::fs::write(&replacement, b"replacement").unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        let stat = fs_invoke("handle-stat", &json!({"id": id})).unwrap();
        assert_eq!(stat["dev"].as_u64().unwrap(), original.dev());
        assert_eq!(stat["ino"].as_str().unwrap(), original.ino().to_string());
        fs_invoke(
            "handle-write-file",
            &json!({"id": id, "data": base64_encode(b"owned")}),
        )
        .unwrap();
        fs_invoke(
            "handle-utimes",
            &json!({"id": id, "atime": 1000.0, "mtime": 2000.0}),
        )
        .unwrap();
        let timed = fs_invoke("handle-stat", &json!({"id": id})).unwrap();
        assert_eq!(timed["mtimeNs"].as_str().unwrap(), "2000000000000");
        fs_invoke("handle-close", &json!({"id": id})).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
        assert!(fs_invoke("handle-stat", &json!({"id": id})).is_err());

        let readable = dir.join("readable");
        std::fs::write(&readable, b"original bytes").unwrap();
        let opened = fs_invoke("open", &json!({"path": readable, "flags": 0u64})).unwrap();
        let read_id = opened["id"].as_u64().unwrap();
        let replacement = dir.join("readable-replacement");
        std::fs::write(&replacement, b"replacement bytes").unwrap();
        std::fs::rename(&replacement, &readable).unwrap();
        let bytes = fs_invoke("handle-read-file", &json!({"id": read_id})).unwrap();
        assert_eq!(
            base64_decode(bytes.as_str().unwrap()).unwrap(),
            b"original bytes"
        );
        fs_invoke("handle-close", &json!({"id": read_id})).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn read_regular_verified_pins_the_open_file_and_reports_its_target() {
        let dir = temp_dir("read-regular-verified");
        let file = dir.join("regular");
        std::fs::write(&file, b"verified bytes").unwrap();
        let result = fs_invoke(
            "read-regular-verified",
            &json!({ "path": file, "maxBytes": 1024u64 }),
        )
        .unwrap();
        assert_eq!(
            base64_decode(result["data"].as_str().unwrap()).unwrap(),
            b"verified bytes"
        );
        assert_eq!(result["matches"], true);
        assert!(result["target"].is_object());
        let physical = result["physical"].as_str().unwrap();
        assert!(physical.ends_with("regular"));

        let directory = dir.join("directory");
        std::fs::create_dir(&directory).unwrap();
        let result = fs_invoke(
            "read-regular-verified",
            &json!({ "path": directory, "maxBytes": 1024u64 }),
        )
        .unwrap();
        assert_eq!(result["matches"], false);
        assert!(result["target"].is_null());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn metadata_preserves_exact_unix_bigint_fencing_fields() {
        use std::os::unix::fs::MetadataExt;
        let dir = temp_dir("metadata");
        let file = dir.join("regular");
        std::fs::write(&file, b"metadata").unwrap();
        let native = std::fs::symlink_metadata(&file).unwrap();
        let value = metadata_json(&native);
        let expected_ns = |seconds: i64, nanoseconds: i64| {
            (seconds as i128 * 1_000_000_000 + i128::from(nanoseconds)).to_string()
        };
        assert_eq!(value["nlink"], native.nlink());
        assert_eq!(value["uid"], native.uid());
        assert_eq!(value["gid"], native.gid());
        assert_eq!(value["rdev"], native.rdev());
        assert_eq!(value["blksize"], native.blksize());
        assert_eq!(value["blocks"], native.blocks());
        assert_eq!(
            value["mtimeNs"],
            expected_ns(native.mtime(), native.mtime_nsec())
        );
        assert_eq!(
            value["ctimeNs"],
            expected_ns(native.ctime(), native.ctime_nsec())
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn file_hashes_match_known_digests() {
        let dir = temp_dir("hash");
        let file = dir.join("abc.txt");
        std::fs::write(&file, b"abc").unwrap();
        assert_eq!(
            file_hash(&json!({ "path": file, "algorithm": "sha1" })).unwrap(),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            file_hash(&json!({ "path": file, "algorithm": "sha256" })).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(matches!(
            file_hash(&json!({ "path": file, "algorithm": "md5" })),
            Err(AppError::BadArgs(_))
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn http_fetch_rejects_non_http_urls() {
        let error =
            http_fetch(&test_resources(), &json!({ "url": "file:///etc/passwd" })).unwrap_err();
        assert!(matches!(error, AppError::BadArgs(_)));
    }
}
