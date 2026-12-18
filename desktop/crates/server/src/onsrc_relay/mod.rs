//! 在线看的本机 HLS 中继。
//!
//! 播放器只看到 `http://127.0.0.1:<port>/api/anime/onsrc/hls/<token>/index.m3u8`，
//! 上游地址一个都不出后端。
//!
//! # 为什么不让播放器直接吃 m3u8 直链（方案原稿是那么写的，实测过不了）
//!
//! 1. **CDN 只认 `Referer`**：不带直接 RST。mpv 要 `--http-header-fields`、
//!    VLC 要 `--http-referrer`、PotPlayer 又一套 —— 换个播放器就废，
//!    而本机播放器是用户自己装的。
//! 2. **站方证书链残缺**（SSL.com 中间证书发了两份交叉签，OpenSSL 只认第一份）：
//!    浏览器/curl 能过，**ffmpeg 过不去**。免校验只在这一层做，且只取公开页面
//!    和公开视频分段，请求头里没有任何 token / cookie。
//! 3. **分段 ~195KB / 4 秒，单连接 ~100KB/s**：顺序取会卡在每段握手那 0.5 秒上。
//!
//! # 三条护栏（别改回"并发预取"）
//!
//! 做过「并发预取 3 段」，被源站打回来了：这个 CDN 并发到 4 条会随机挂死
//! 一条（同批 3 条 2~3 秒正常，第 4 条 26.6 秒才超时）。所以现在是：
//! ① 长连接复用（reqwest 连接池）；② 只在**播放器没在等段**时顺序补后面 1~2 段；
//! ③ 一次只有一条预读任务，会话一销毁就停。缺一条就退回"卡 20 秒"。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use serde_json::{json, Value};
use tokio::sync::{watch, OnceCell};
use crate::anime_onsrc::{lock, net_text, NetErr};

mod part_a;
mod part_b;
mod tests;
pub use part_a::*;
pub use part_b::*;
pub use tests::*;
