use super::*;
fn parse(value: &[u8], source: &[u8]) -> Vec<Pattern> {
    MacroProcessor::new().parse(value, source, true)
}
#[test]
fn preserves_duplicates_exclusions_and_sticky_lockable() {
    let patterns = parse(b"*.bin filter=lfs lockable -lockable\n*.bin filter=lfs filter=other\n*.dat -filter\n*.x lockable\n", b".gitattributes");
    assert_eq!(patterns.len(), 4);
    assert!(patterns[0].tracked && patterns[0].lockable);
    assert!(!patterns[1].tracked && !patterns[2].tracked && patterns[3].lockable);
    assert_eq!(patterns[0].pattern, patterns[1].pattern);
}
#[test]
fn macros_expand_once_and_unspecified_filter_remains_an_exclusion() {
    let mut processor = MacroProcessor::new();
    assert!(
        processor
            .parse(
                b"[attr]lfs filter=lfs lockable\n[attr]alias lfs\n",
                b"",
                true
            )
            .is_empty()
    );
    let patterns = processor.parse(
        b"a lfs\nb !lfs\nc alias\n[attr]nested filter=lfs\nd nested\n",
        b"sub/.gitattributes",
        false,
    );
    assert_eq!(patterns.len(), 2);
    assert_eq!(patterns[0].pattern, "sub/a");
    assert!(patterns[0].tracked && patterns[0].lockable);
    assert!(!patterns[1].tracked && !patterns[1].lockable);
}
#[test]
fn go_quoted_patterns_and_wildmatch_slash_escaping() {
    let patterns = parse(
        br#""sp ace\t\141\x62\u03bb" filter=lfs
raw\path filter=lfs
literal\* filter=lfs
"#,
        b"deep/.gitattributes",
    );
    assert_eq!(patterns[0].pattern, "deep/sp ace\tabλ");
    assert_eq!(patterns[1].pattern, "deep/raw/path");
    assert_eq!(patterns[2].pattern, "deep/literal\\*");
    assert_eq!(go_string(&[0xf0, 0x90]), "��");
}
#[test]
fn native_parser_drops_whole_invalid_files_and_splits_only_spaces() {
    assert!(parse(b"ok filter=lfs\n\"broken filter=lfs\n", b".gitattributes").is_empty());
    assert!(
        parse(
            b"ok filter=lfs\n[[:unknown:]] filter=lfs\n",
            b".gitattributes"
        )
        .is_empty()
    );
    assert!(parse(b"*.bin\tfilter=lfs\n", b".gitattributes").is_empty());
    assert_eq!(parse(b"[unclosed filter=lfs\n", b".gitattributes").len(), 1);
}
#[test]
fn go_unstable_source_ties_match_native_thirteen_file_oracle() {
    assert_eq!(
        go_source_order(&[1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1]),
        vec![9, 1, 3, 5, 7, 11, 2, 4, 6, 8, 0, 10, 12]
    );
}
#[test]
fn local_format_comparison_preserves_native_space_only_trim() {
    assert_eq!(trim_config_output(b" 0 "), b"0");
    assert_eq!(trim_config_output(b"0\n"), b"0");
    assert_eq!(trim_config_output(b"   "), b"");
    assert_eq!(trim_config_output(b"\t0\t"), b"\t0\t");
    assert_eq!(trim_config_output(b"\r0\r"), b"\r0\r");
}
#[test]
fn attribute_reads_are_bounded_and_errors_do_not_echo_source_content() {
    let root = std::env::temp_dir().join(format!(
        "desktop-attributes-budget-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir(&root).unwrap();
    let file = root.join("private-content-marker");
    fs::write(&file, vec![b'x'; ATTRIBUTE_INSPECTION_BUDGET + 1]).unwrap();
    let mut budget = ATTRIBUTE_INSPECTION_BUDGET;
    let error = read_attributes(&file, false, &mut budget)
        .unwrap_err()
        .to_string();
    assert_eq!(error, "Git attribute content exceeds the inspection limit");
    assert!(!error.contains("private-content-marker"));
    fs::remove_dir_all(root).unwrap();
}
#[cfg(unix)]
#[test]
fn attribute_fifos_do_not_block_and_regular_symlinks_are_supported() {
    use std::{
        ffi::CString,
        os::unix::fs::symlink,
        time::{Duration, Instant},
    };
    let root =
        std::env::temp_dir().join(format!("desktop-attributes-kind-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let fifo = root.join("pipe");
    let encoded = CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(encoded.as_ptr(), 0o600) }, 0);
    let before = Instant::now();
    let mut budget = ATTRIBUTE_INSPECTION_BUDGET;
    assert!(
        read_attributes(&fifo, false, &mut budget)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        read_attributes(&fifo, true, &mut budget)
            .unwrap_err()
            .to_string(),
        "Global Git attributes must be a regular file"
    );
    assert!(before.elapsed() < Duration::from_secs(2));
    let regular = root.join("regular");
    fs::write(&regular, b"*.bin filter=lfs\n").unwrap();
    let alias = root.join("alias");
    symlink(&regular, &alias).unwrap();
    assert_eq!(
        read_attributes(&alias, true, &mut budget).unwrap().unwrap(),
        b"*.bin filter=lfs\n"
    );
    fs::remove_dir_all(root).unwrap();
}
// The recorded native oracle uses Android/Linux path and case semantics.
// Run the production reader in a child test process so its Git environment
// is isolated without mutating this test process's environment or HOME.
#[cfg(any(target_os = "linux", target_os = "android"))]
mod oracle {
    use super::*;
    use serde_json::{Value, json};
    use std::{
        io::Write,
        process::{Command, Output, Stdio},
    };
    const CHILD_ROOT: &str = "DESKTOP_RS_LFS_ATTRIBUTES_ORACLE_ROOT";
    const FIXTURE: &str = include_str!("../../../../tests/lfs-attributes-oracle.json");
    struct Temporary(PathBuf);
    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn recorded_native_patterns_and_format_versions_are_read_only() {
        let home = std::env::var_os("HOME");
        let directory =
            std::env::temp_dir().join(format!("desktop-lfs-oracle-{}", uuid::Uuid::new_v4()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&directory).unwrap();
        let _temporary = Temporary(directory.clone());
        fs::create_dir(directory.join("templates")).unwrap();
        let global = directory.join("empty-config");
        fs::write(&global, []).unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "lfs_attributes::tests::oracle::worker",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD_ROOT, &directory)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", &global)
            .env("GIT_CONFIG_SYSTEM", &global)
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_COUNT", "0")
            .stdin(Stdio::null());
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy();
            if name.starts_with("GIT_CONFIG_KEY_")
                || name.starts_with("GIT_CONFIG_VALUE_")
                || matches!(
                    name.as_ref(),
                    "GIT_CONFIG_PARAMETERS"
                        | "GIT_CONFIG"
                        | "GIT_DIR"
                        | "GIT_COMMON_DIR"
                        | "GIT_WORK_TREE"
                        | "GIT_INDEX_FILE"
                        | "GIT_OBJECT_DIRECTORY"
                        | "GIT_ALTERNATE_OBJECT_DIRECTORIES"
                        | "GIT_LITERAL_PATHSPECS"
                        | "GIT_GLOB_PATHSPECS"
                        | "GIT_NOGLOB_PATHSPECS"
                        | "GIT_ICASE_PATHSPECS"
                )
            {
                command.env_remove(key);
            }
        }
        let output = command.output().unwrap();
        assert!(
            output.status.success(),
            "native oracle replay failed:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            String::from_utf8_lossy(&output.stdout)
                .contains("34 pattern cases and 18 format cases passed")
        );
        assert_eq!(fs::read(global).unwrap(), b"");
        assert_eq!(std::env::var_os("HOME"), home);
    }
    #[test]
    #[ignore = "isolated worker launched by recorded_native_patterns_and_format_versions_are_read_only"]
    fn worker() {
        let base = PathBuf::from(
            std::env::var_os(CHILD_ROOT).expect("oracle worker requires isolated environment"),
        );
        let home = std::env::var_os("HOME");
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let cases = fixture["cases"].as_array().unwrap();
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let parent = base.join(name);
            fs::create_dir(&parent).unwrap();
            let root = parent.join("root");
            let linked = case["setup"]["linked_worktree"].as_bool().unwrap_or(false);
            let primary = if linked {
                parent.join("main")
            } else {
                root.clone()
            };
            initialize(&primary, &base.join("templates"));
            if linked {
                git(
                    &primary,
                    vec![
                        "worktree".into(),
                        "add".into(),
                        "--quiet".into(),
                        "--orphan".into(),
                        "-b".into(),
                        "oracle-linked".into(),
                        root.clone().into_os_string(),
                    ],
                    None,
                );
            }
            let common = primary.join(".git");
            for file in case["files"].as_array().unwrap() {
                let path = expand(&decode_field(file, "path"), &root, &common);
                let path = PathBuf::from(os_from_bytes(&path).unwrap());
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                let mut content = decode_field(file, "content");
                if file["expand_placeholders"].as_bool().unwrap_or(false) {
                    content = expand(&content, &root, &common);
                }
                fs::write(path, content).unwrap();
            }
            for (key, value) in case["config"].as_object().unwrap() {
                git(
                    &root,
                    vec![
                        "config".into(),
                        "--local".into(),
                        key.into(),
                        os_from_bytes(&expand(value.as_str().unwrap().as_bytes(), &root, &common))
                            .unwrap(),
                    ],
                    None,
                );
            }
            // Exclude only the explicitly authored fixture ignore files.
            let excludes = parent.join("empty-excludes");
            fs::write(&excludes, []).unwrap();
            git(
                &root,
                vec![
                    "config".into(),
                    "--local".into(),
                    "core.excludesfile".into(),
                    excludes.into_os_string(),
                ],
                None,
            );
            for file in case["files"].as_array().unwrap() {
                if file["tracked"].as_bool().unwrap_or(false) {
                    git(
                        &root,
                        vec![
                            "--literal-pathspecs".into(),
                            "add".into(),
                            "--force".into(),
                            "--".into(),
                            os_from_bytes(&expand(&decode_field(file, "path"), &root, &common))
                                .unwrap(),
                        ],
                        None,
                    );
                }
            }
            for path in case["setup"]["remove_working"]
                .as_array()
                .into_iter()
                .flatten()
            {
                fs::remove_file(PathBuf::from(
                    os_from_bytes(&expand(path.as_str().unwrap().as_bytes(), &root, &common))
                        .unwrap(),
                ))
                .unwrap();
            }
            for path in case["setup"]["remove_index"]
                .as_array()
                .into_iter()
                .flatten()
            {
                git(
                    &root,
                    vec![
                        "--literal-pathspecs".into(),
                        "update-index".into(),
                        "--force-remove".into(),
                        "--".into(),
                        os_from_bytes(&expand(path.as_str().unwrap().as_bytes(), &root, &common))
                            .unwrap(),
                    ],
                    None,
                );
            }
            for key in case["setup"]["unset_config"]
                .as_array()
                .into_iter()
                .flatten()
            {
                git(
                    &root,
                    vec![
                        "config".into(),
                        "--local".into(),
                        "--unset-all".into(),
                        key.as_str().unwrap().into(),
                    ],
                    None,
                );
            }
            if case["setup"]["conflict_index"].as_bool().unwrap_or(false) {
                let blob = git(
                    &root,
                    args(&["hash-object", "-w", "--stdin"]),
                    Some(b"fixture conflict blob\n"),
                );
                let oid = std::str::from_utf8(&blob.stdout).unwrap().trim();
                let mut index = String::new();
                for stage in 1..=3 {
                    index.push_str(&format!("100644 {oid} {stage}\t.gitattributes\n"));
                }
                git(
                    &root,
                    args(&["update-index", "--index-info"]),
                    Some(index.as_bytes()),
                );
            }
            let before = snapshot(&parent);
            let actual = runtime
                .block_on(async {
                    let repository = Repository::open(&root).await?;
                    inspect(&repository).await
                })
                .unwrap_or_else(|error| panic!("{name}: {error}"));
            assert_eq!(
                normalize(json!(actual), &root, &common),
                case["expected"]["patterns"],
                "pattern oracle case {name}"
            );
            assert_eq!(
                snapshot(&parent),
                before,
                "inspection changed fixture {name}"
            );
            println!("pattern {name}: passed");
        }
        let versions = fixture["version_cases"].as_array().unwrap();
        for case in versions {
            let name = case["name"].as_str().unwrap();
            let parent = base.join(format!("version-{name}"));
            fs::create_dir(&parent).unwrap();
            let root = parent.join("root");
            initialize(&root, &base.join("templates"));
            let global = parent.join("empty-attributes");
            fs::write(&global, []).unwrap();
            git(
                &root,
                vec![
                    "config".into(),
                    "--local".into(),
                    "core.attributesfile".into(),
                    global.into_os_string(),
                ],
                None,
            );
            for value in case["config_before"].as_array().unwrap() {
                git(
                    &root,
                    vec![
                        "config".into(),
                        "--local".into(),
                        "--add".into(),
                        "lfs.repositoryformatversion".into(),
                        value.as_str().unwrap().into(),
                    ],
                    None,
                );
            }
            let before = snapshot(&parent);
            let result = runtime.block_on(async {
                let repository = Repository::open(&root).await?;
                inspect(&repository).await
            });
            assert_eq!(
                result.is_ok(),
                case["code"] == 0,
                "format oracle case {name}: {result:?}"
            );
            if let Ok(patterns) = result {
                assert_eq!(
                    json!({"patterns":patterns}),
                    case["stdout_json"],
                    "format case {name}"
                );
            }
            assert_eq!(
                snapshot(&parent),
                before,
                "inspection changed format fixture {name}"
            );
            println!("format {name}: passed");
        }
        assert_eq!(cases.len(), 34);
        assert_eq!(versions.len(), 18);
        assert_eq!(std::env::var_os("HOME"), home);
        println!("34 pattern cases and 18 format cases passed");
    }
    fn initialize(root: &Path, templates: &Path) {
        fs::create_dir(root).unwrap();
        let mut template = OsString::from("--template=");
        template.push(templates);
        git(
            root,
            vec![
                "init".into(),
                "--quiet".into(),
                "--object-format=sha1".into(),
                "--initial-branch=main".into(),
                template,
            ],
            None,
        );
    }
    fn git(root: &Path, args: Vec<OsString>, input: Option<&[u8]>) -> Output {
        let mut child = Command::new("git")
            .args(args)
            .current_dir(root)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if let Some(input) = input {
            child.stdin.take().unwrap().write_all(input).unwrap();
        }
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "fixture Git command failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }
    fn decode_field(file: &Value, field: &str) -> Vec<u8> {
        if let Some(value) = file[field].as_str() {
            return value.as_bytes().to_vec();
        }
        let hex = file[format!("{field}_hex")].as_str().unwrap();
        hex.as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }
    fn expand(value: &[u8], root: &Path, common: &Path) -> Vec<u8> {
        let mut result = value.to_vec();
        for (marker, path) in [(b"COMMON".as_slice(), common), (b"ROOT".as_slice(), root)] {
            let mut expanded = Vec::new();
            let mut position = 0;
            while position < result.len() {
                if result[position..].starts_with(marker) {
                    expanded.extend_from_slice(path.as_os_str().as_encoded_bytes());
                    position += marker.len();
                } else {
                    expanded.push(result[position]);
                    position += 1;
                }
            }
            result = expanded;
        }
        result
    }
    fn normalize(value: Value, root: &Path, common: &Path) -> Value {
        match value {
            Value::String(value) => Value::String(
                value
                    .replace(&go_string(common.as_os_str().as_encoded_bytes()), "COMMON")
                    .replace(&go_string(root.as_os_str().as_encoded_bytes()), "ROOT"),
            ),
            Value::Array(values) => Value::Array(
                values
                    .into_iter()
                    .map(|v| normalize(v, root, common))
                    .collect(),
            ),
            Value::Object(values) => Value::Object(
                values
                    .into_iter()
                    .map(|(k, v)| (k, normalize(v, root, common)))
                    .collect(),
            ),
            other => other,
        }
    }
    fn snapshot(root: &Path) -> Vec<(PathBuf, Option<Vec<u8>>)> {
        fn walk(path: &Path, values: &mut Vec<(PathBuf, Option<Vec<u8>>)>) {
            for entry in fs::read_dir(path).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                if entry.file_type().unwrap().is_dir() {
                    values.push((path.clone(), None));
                    walk(&path, values);
                } else {
                    values.push((path.clone(), Some(fs::read(path).unwrap())));
                }
            }
        }
        let mut result = Vec::new();
        walk(root, &mut result);
        result.sort_by(|a, b| a.0.cmp(&b.0));
        result
    }
}
#[test]
fn shared_output_budget_bounds_short_rows_with_long_sources() {
    let mut processor = MacroProcessor::new();
    let source = format!("{}private-marker/.gitattributes", "long/".repeat(128));
    let body = b"x filter=lfs\n".repeat(2000);
    let error = processor
        .parse_with_budget(
            &body,
            source.as_bytes(),
            true,
            &mut OutputBudget {
                remaining: ATTRIBUTE_INSPECTION_BUDGET,
            },
        )
        .unwrap_err()
        .to_string();
    assert_eq!(error, "Git attribute output exceeds the inspection limit");
    assert!(!error.contains("private-marker"));
    let mut exposed = OutputBudget { remaining: 200 };
    assert_eq!(
        processor
            .parse_with_budget(b"x filter=lfs\n", b".gitattributes", true, &mut exposed)
            .unwrap()
            .len(),
        1
    );
    assert!(
        processor
            .parse_with_budget(b"x filter=lfs\n", b".gitattributes", true, &mut exposed)
            .is_err()
    );
}
