//! FORGE Capture app library crate.
//!
//! Exposes the owned-process module (`owned_process`) so the binary
//! and the integration tests share one implementation. The Tauri
//! shell itself stays in `src/main.rs`; this crate exists only to
//! give the module a stable import path.

pub mod owned_process;
