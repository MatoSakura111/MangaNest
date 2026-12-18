//! 本机播放器：探测与启动。**探测绝不启动进程**。
//!
//! 探测顺序：设置里指定 → App Paths（注册表）→ PATH → 常见安装目录 → 认输。
//!
//! 为什么不能只看 PATH：mpv.net 这类播放器只注册在 **App Paths**，
//! PATH 里根本没有；而 `.mp4/.mkv` 的 UserChoice 指向系统 AppX，
//! 直接"用系统默认打开"也不会用用户装的那个播放器。

use std::path::{Path, PathBuf};
use std::process::Command;
use serde::Serialize;
use serde_json::{json, Map, Value};
use crate::anime::{episode_of, fixed_drives, VIDEO_EXTS};

mod part_a;
mod part_b;
pub use part_a::*;
pub use part_b::*;
