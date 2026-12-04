use std::os::unix::ffi::OsStringExt;

pub fn copilot_prebuild_dir() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        arch => arch,
    };
    format!("{os}-{arch}")
}

pub fn raw_editor_name() -> std::ffi::OsString {
    if cfg!(target_os = "macos") {
        std::ffi::OsString::from("raw- \" $(touch must-not-exist)\n.txt")
    } else {
        std::ffi::OsString::from_vec(b"raw-\xff \" $(touch must-not-exist)\n.txt".to_vec())
    }
}
