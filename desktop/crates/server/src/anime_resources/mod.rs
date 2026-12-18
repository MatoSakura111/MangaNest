//! `/api/anime/resources` —— 关键词 → 5 个 BT 源。
//!
//! 这是"补齐缺集 / 追更"的资源发现层。**只要 HTTP + RSS 解析**，不依赖 BT 引擎，
//! 所以能单独做完。
//!
//! # 五个源，各有各的坑（都是用户现场打出来的）
//!
//! | 源 | 地址 | 坑 |
//! |---|---|---|
//! | acgnx（末日动漫） | `share.acgnx.cc/rss.xml?keyword=` | 只有磁力；体积在 description 的 `\| 1.1GB \|` 里，`enclosure length` 恒为 1 |
//! | comicat（漫猫） | `2.comicat.122000.xyz/rss-<kw>.xml` | 首页有访客验证码，HTML 抓不了，**只能走 RSS**；hash 在 `?hash=` 或 `/show-<hash>.html` |
//! | dmhy（动漫花园） | `share.dmhy.org/topics/rss/rss.xml?keyword=` | **btih 是 base32**（32 个大写字母），qB 要 hex，直接当 hash 用会加种失败；enclosure 写成 `<enclosure … ></enclosure>`（有闭合标签、内容是空） |
//! | mikan | `mikanime.tv/RSS/Search?searchstr=` | 老域名 `mikanani.me` 直连超时，`.tv` 才通；种子文件名就是 infoHash；`pubDate` 套在 `<torrent>` 里面 |
//! | nyaa | `nyaa.si/?page=rss&q=&c=1_2&f=0` | 命名空间是 `nyaa:`，解析要按 localname |
//!
//! # 没 VPN 时的关键行为
//!
//! 实测：nyaa.si / share.dmhy.org / mikanani.me / acg.rip 等**整站被封**（TLS 握手被 RST，
//! 换 DNS 救不了，是按 SNI 封的）。所以：
//!
//! 1. **别去撞墙**：判死的域名不发请求。以前照样各起一个线程去撞 8~12 秒，
//!    用户点一次搜索要干等十几秒还只拿到几条 mikan。
//! 2. **少一个源必须让人看得见**：跳过的源要写进 `errors`，
//!    **不能悄悄变少**（那样用户会以为"这站没资源"）。
//!
//! 判死口径照 `netstate.DEAD_STREAK`：**连续两次连接层失败**才判死，通了就清零
//! （一次抖动不算）。判死后 90 秒内不再去撞，比结果缓存的 120 秒短 ——
//! 免得一次网络抖动把一个能用的源按太久。HTTP 4xx/5xx 算"站点活着只是不给"，不判死。
//! 没有搬 `netstate` 那套常驻轮询的后台探测线程。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use serde_json::{json, Map, Value};
use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};

mod part_a;
mod part_b;
mod part_c;
mod part_d;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
pub use part_d::*;
