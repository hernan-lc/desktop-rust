# Known issues and release caveats

This fork is not an official GitHub Desktop release.

## Release work still pending

- Signed and notarized macOS application bundles.
- Windows installer/signing and WebView2 bootstrap validation.
- Production update-channel ownership and end-to-end update verification.
- Production OAuth application verification and callback registration.
- Manual cross-platform GUI QA beyond the automated native startup smoke test.

## Platform caveats

- Development packages are not production installers and must not replace an
  existing stable GitHub Desktop installation.
- The Rust shell stores data in `GitHub Desktop Rust`, separate from upstream
  GitHub Desktop. Do not copy production state into it unless validating a
  migration explicitly.
- WebView2 is required on Windows; WKWebView is provided by macOS; WebKitGTK
  4.1 and GTK 3 are required on Linux.

Report issues in this fork with the operating system, build/commit, exact
steps, logs, and whether the behavior also occurs in upstream GitHub Desktop.
