# Windows package staging

`node --import @oxc-node/core/register script/package-rust.ts windows` creates an unsigned development staging directory under `dist/`. WebView2 is a runtime prerequisite. Production installer creation, signing, protocol registration, and update integration are still release work.
