//! libmpv 的 FFI 与安全封装。
//!
//! 为什么单独成 crate：
//! - 播放内核要能被 `cargo test` 覆盖，不能和 Tauri / Win32 窗口缠在一起；
//! - 滤镜侧的接口（`vf` 串 / `vf-command` / `vf-metadata`）是定死的契约，
//!   把 FFI 收在一处，以后换 libmpv 版本只动这里；
//! - `src-tauri/src/libmpv.rs` 只保留"应用语义"（换集、预滚、状态快照），
//!   不再自己声明几十个 `extern "C"` 函数指针。
//!
//! ⚠ 线程模型：`mpv_handle` 官方允许任意线程调用；本封装里的 [`Player`]
//! 只持有裸指针，`Send + Sync` 由 mpv 的契约保证。`wait_event` 返回的事件
//! 指针**只在下一次 `wait_event` 之前有效**，这是 mpv 的规矩，不是这里偷懒。
//!
//! ⚠ LGPL：`libmpv-2.dll` 必须保持可替换（不静态链、不改名）。

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::Path;
use std::sync::Arc;

#[path = "lib_parts/part_a.rs"]
mod part_a;
#[path = "lib_parts/part_b.rs"]
mod part_b;
pub use part_a::*;
pub use part_b::*;
