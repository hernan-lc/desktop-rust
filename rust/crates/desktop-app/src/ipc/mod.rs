//! The legacy shell IPC contract, reimplemented for wry.
//!
//! `channels` is a literal transcription of `ipc-shared.ts`; `protocol`
//! defines the wire frames and the [`Host`](protocol::Host) seam that keeps
//! this crate independent of tao/wry.

// These modules preserve the typed legacy port surface even where the active
// Tao/Wry shell exercises only a subset of it in a binary crate.
#![allow(dead_code)]

pub mod channels;
pub mod protocol;

#[allow(unused_imports)]
pub use channels::{event, invoke, send};
#[allow(unused_imports)]
pub use protocol::{
    FileFilter, Host, IpcMessage, MenuItemState, MenuStateUpdate, MessageOptions, NullHost,
    OpenDialogOptions, RpcResult, SaveDialogOptions, SerializableMenuItem, WindowAction,
    WindowQuery,
};
