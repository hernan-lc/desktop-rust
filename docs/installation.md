# Installation and data directories

There is no signed production installer yet. Current packages are development
artifacts created with `pnpm package`.

## Linux development install

`pnpm install:linux` installs a per-user package and menu entry without root.
Git, GTK 3, WebKitGTK 4.1, and xdg-utils are required; Git LFS is optional.
The installer does not change URL-handler defaults.

## Windows and macOS

`pnpm package` stages relocatable development packages under `dist/`. They are
useful for validation but are not signed or notarized production installers.

## User data

The Rust shell uses a separate `GitHub Desktop Rust` application-data directory
so it does not overwrite an existing GitHub Desktop installation. Set
`DESKTOP_USER_DATA` to isolate a test profile. Logs are written under the
`logs` subdirectory of that profile.
