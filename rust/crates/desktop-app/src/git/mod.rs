//! Rust port of `app/src/lib/git/**` (71 TypeScript files).
//!
//! Desktop shells out to Git rather than linking libgit2. The port keeps that
//! architecture: [`core::GitEngine`] owns the process and environment, and
//! each module reconstructs the same porcelain commands and parsers.

// These modules preserve the typed legacy port surface even where the active
// Tao/Wry shell exercises only a subset of it in a binary crate.
#![allow(dead_code)]

pub mod core;
pub mod diff;
pub mod log;
pub mod operations;
pub mod refs;
pub mod status;

#[allow(unused_imports)]
pub use core::{GitEngine, GitOptions, GitOutput};
#[allow(unused_imports)]
pub use status::get_status;
