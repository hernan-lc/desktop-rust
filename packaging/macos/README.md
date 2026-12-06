# macOS package staging

`node --import @oxc-node/core/register script/package-rust.ts macos` creates an unsigned development staging directory under `dist/`. Production bundle structure, signing, and notarization are still release work; use a fork-owned bundle identifier and signing identity when implementing them.
