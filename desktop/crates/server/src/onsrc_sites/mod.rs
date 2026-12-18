//! 五个在线源的**站点适配器**。
//!
//! 这个文件里只有"某一家站怎么解析"：HTML 正则、URL 拼法、加密线路名单、线路净度。
//! 中继、缓存、体检、播放器一行都不在这里 —— 接新站 = 再加一组函数 + 注册表加一行。
//!
//! # 站点入口（2026-11-23 ~ 11-26 逐跳实测，别照旧文档抄）
//!
//! | 源 | 搜索 → 详情 → 播放页 | 最后一跳 |
//! |---|---|---|
//! | girigiri | `/api.php/Vod/get_list` → `get_detail` → `get_play_info` | MP4 直链 |
//! | akianime | `/bgmsearch/…?wd=` → `/bgmdetail/<sid>.html` → `/bgmplay/<sid>-<line>-<ep>` | `player_aaaa.url` |
//! | mxdm | `/search/?wd=` → `/detail/<sid>/` → `/play/<sid>-<line>-<ep>/` | m3u8 直链 |
//! | anime7 | `/vod-search/?wd=` → `/vod-detail/<sid>/` → `/vod-play/<sid>-<line>-<ep>/` | `player_aaaa = {…}` 的 `url`，**base64(百分号编码)** |
//! | age | `/search?query=` → `/detail/<sid>` → `/play/<sid>/<line>/<ep>` → jx 页 | `var Vurl = '…'` |
//!
//! # 两条实测踩过的坑
//!
//! 1. **线路号不是 tab 的 key**。age 的 `data-bs-target="#playlist-source-ffm3u8"` 里
//!    `ffm3u8` 只是 CSS 记号，`/play/<sid>/<line>/<ep>` 中间那个数字才是线路号，
//!    而且每部番的对应关系不保证一样（实测这部 xigua=1、ffm3u8=2、bfzym3u8=3…），
//!    必须从页面里读，不能按 key 猜。
//! 2. **anime7 的 url 是 base64(百分号编码)**：先 base64 解出 `%68%74%74%70…`，
//!    再 unquote 才是 `https://…`。少解一层就把一坨字母丢给中继，表现是
//!    "解析出来了但播不了"，很难查。
//!
//! ⚠ 本文件全是**纯函数**：给一段 HTML 文本，出一个结构体。不联网、不读盘、不看配置。
//! 这样站点改版时只改这里，而且能拿真实页面切片当单测夹具。

use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;
use regex::{Captures, Regex};
use serde_json::{json, Value};

mod part_a;
mod part_b;
mod part_c;
pub use part_a::*;
pub use part_b::*;
pub use part_c::*;
