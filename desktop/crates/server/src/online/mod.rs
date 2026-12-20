//! 在线漫画源：**只做搬运，不执行 JS**。
//!
//! 源脚本是 VeneraNext 那一套 `class X extends ComicSource`，真正跑起来的地方是
//! 前端（`web/online-engine.js`，在 WebView 里）。这个模块只干三件事：
//!
//! 1. 存脚本（`data/online/src/<key>.js`）和一份索引（`sources.json`）；
//! 2. 代发 HTTP —— 不代发就没法用：浏览器禁止脚本设置 Referer / Cookie，
//!    源站又基本不给 CORS；
//! 3. 代取图片 —— 封面/正文都要带 Referer（有的还要 Cookie/签名），
//!    前端直接 `<img src>` 必 403，这是硬约束不是优化。
//!
//! ⚠ **不要把源塞进 `stores`**：那是「书存在哪个云端」的账，多一条会让上传目标、
//! 容量统计和分类规则全乱。在线源只在这份文件里有账。

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use base64::Engine as _;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use tokio::sync::{Notify, Semaphore};

mod part_a;
mod part_b;
mod part_c;
mod tests;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
pub use tests::*;
