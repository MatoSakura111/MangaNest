//! MangaNest 核心库。
//!
//! 这一层**不许**依赖窗口壳（tauri / win32），也不许做 IO 之外的事。
//! 目的是让契约（K1/K2/K3…）能被单测钉死——那是用户数据不丢的唯一保障。
//!
//! 计划：
//! - P0：paths / bookid（本文件已实现）+ 配置只读
//! - P1：store / atomic / dataguard / seal / cachepath
//! - P2：library / media / render / thumbs
//! - P3：jobs / telegraph / cloud
//! - P4：anime / bt / onsrc

pub mod atomic;
pub mod anime;
pub mod anime_covers;
pub mod anime_player;
pub mod bookid;
pub mod bookmeta;
pub mod clock;
pub mod dataguard;
pub mod drop;
pub mod enhance;
pub mod index;
pub mod library;
pub mod media;
pub mod memtrim;
pub mod paths;
pub mod pdfwrite;
pub mod recycle;
pub mod render;
pub mod roots;
pub mod seal;
pub mod sigv4;
pub mod store;
pub mod telegraph;
pub mod thumbs;

pub use bookid::book_id;
pub use paths::{book_key, norm_path};

/// 程序版本（与 Cargo.toml 同步；对外 `/api/version` 用）。
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
