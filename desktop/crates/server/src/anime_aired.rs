//! 按 Bangumi 算「缺哪几集」+ 番名换站外详情页。
//!
//! 两条都不需要 BT 引擎，只要 Bangumi 一个 HTTP 源 —— 所以能真正做完。
//!
//! 三条口径（都是用户踩过之后定的，别改）：
//!
//! 1. **目录名带 `[bgm-554779]` 就直接直达那个条目**，不要按名字模糊搜。
//!    现版原话：「比按番名模糊搜准得多」。`命运石之门` 按名字搜的第 1 条
//!    是 IBM 那部 4 集短片（115660，7.0），正片 10380 是 8.8 —— 卡片上
//!    BGM 角标和封面就是这么错的。
//! 2. **`missing` 从 1 列到已放送集数**，不是"从本地最大集号往后"。
//!    本地有 1~3 集看着齐了，但 Bangumi 已放送 7 集 → 该说"缺 4 集"。
//! 两边口径必须一致（现版 修的）。
//! 3. **换不到详情页时如实回 `exact:false`**，让前端提示"只换到了搜索页"，
//!    不许当成功（「你提供的只是搜索页面搜到的而不是详情页」）。

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::anime_discover::bgm_json_pub;
use crate::state::AppState;

fn s_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn q1(q: &std::collections::HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

pub(crate) fn today() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (y, mo, d) = civil(secs);
    format!("{y:04}-{mo:02}-{d:02}")
}

fn civil(secs: i64) -> (i64, u32, u32) {
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let dd = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, dd)
}

/// 从目录名里抠 `[bgm-554779]` 的条目号。
pub fn bgm_sid_of(dir: &str) -> Option<u64> {
    let lower = dir.to_lowercase();
    let i = lower.find("[bgm-")?;
    let rest = &dir[i + 5..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u64>().ok()
}

/// 已放送几集 / 共几集。
///
/// 只数 `airdate <= 今天` 的（还没播的不算"缺"）。
async fn aired_episodes(state: &Arc<AppState>, sid: u64) -> (u32, u32) {
    let url = format!("https://api.bgm.tv/v0/episodes?subject_id={sid}&type=0&limit=100&offset=0");
    let Ok(doc) = bgm_json_pub(state, &url, 10).await else {
        return (0, 0);
    };
    let arr = doc
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let t = today();
    let aired = arr
        .iter()
        .filter(|e| {
            let air = e
                .get("airdate")
                .and_then(Value::as_str)
                .unwrap_or("9999")
                .chars()
                .take(10)
                .collect::<String>();
            air <= t
        })
        .filter_map(|e| e.get("sort").and_then(Value::as_u64))
        .max()
        .unwrap_or(0) as u32;
    (aired, arr.len() as u32)
}

/// 在本周放送表里按番名找条目号（没有 `[bgm-xxx]` 标记时的退路）。
async fn sid_by_name(state: &Arc<AppState>, name: &str) -> Option<u64> {
    let season = crate::anime_discover::season_calendar_pub(state.clone()).await;
    let nm = mh_core::anime::clean_name(name);
    if nm.is_empty() {
        return None;
    }
    for d in season
        .get("days")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        for it in d
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            for k in ["name", "jp"] {
                let cand = it.get(k).and_then(Value::as_str).unwrap_or("");
                if cand.is_empty() {
                    continue;
                }
                let c = mh_core::anime::clean_name(cand);
                if !c.is_empty() && (c.contains(&nm) || nm.contains(&c)) {
                    if let Some(id) = it.get("id").and_then(Value::as_u64) {
                        return Some(id);
                    }
                }
            }
        }
    }
    None
}

/// `GET /api/anime/aired?q=<番名>&dir=<目录>`
pub async fn get_aired(
    State(st): State<Arc<AppState>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let name = q1(&q, "q");
    let dir = q1(&q, "dir");

    // 1) 目录名里的 [bgm-N] 最准
    let mut sid = bgm_sid_of(&dir);
    // 2) 没有标记就退回归一后的番名去本周表里找
    if sid.is_none() {
        sid = sid_by_name(&st, &name).await;
    }
    let Some(sid) = sid else {
        return axum::Json(json!({
            "ok": false,
            "error": "没找到 Bangumi 条目",
            "aired": 0,
            "missing": [],
        }))
        .into_response();
    };

    let (aired, total) = aired_episodes(&st, sid).await;
    if aired == 0 {
        return axum::Json(json!({
            "ok": false,
            "error": "Bangumi 那边取不到放送进度",
            "id": sid,
            "aired": 0,
            "missing": [],
        }))
        .into_response();
    }

    // 3) 被「单纯删」掉的集不再冒出来（见 anime_online 的隐藏账本）
    let hidden = crate::anime_online::online_hidden(&st.data_dir, &sid.to_string(), &name);
    let hidden_set: std::collections::HashSet<u64> = hidden.iter().copied().collect();
    let missing: Vec<u64> = (1..=aired as u64)
        .filter(|n| !hidden_set.contains(n))
        .collect();

    axum::Json(json!({
        "ok": true,
        "id": sid,
        "aired": aired,
        "total": total,
        "url": format!("https://bgm.tv/subject/{sid}"),
        "missing": missing,
        "hidden": hidden,
    }))
    .into_response()
}

// ---------------------------------------------------------------- 站外详情页

/// `POST /api/anime/site {"site","name"}` —— 番名换站外详情页。
///
/// 只有三家：Bangumi / IMDb / 萌娘百科（AniList、MAL 已删，前端也不给入口）。
/// 换不到详情页就回 `exact:false` + 搜索页地址 —— **不许当成功**。
pub async fn post_site(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b: Map<String, Value> = if body.is_empty() {
        Map::new()
    } else {
        serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    };
    let site = s_of(b.get("site")).to_lowercase();
    let name = s_of(b.get("name"));
    if name.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没有番名"})).into_response();
    }
    let enc = pct(&name);
    match site.as_str() {
        "bangumi" => {
            // 先试本周表归一，拿不到就回搜索页
            if let Some(sid) = sid_by_name(&st, &name).await {
                return axum::Json(json!({
                    "ok": true,
                    "exact": true,
                    "url": format!("https://bgm.tv/subject/{sid}"),
                    "id": sid,
                }))
                .into_response();
            }
            axum::Json(json!({
                "ok": true,
                "exact": false,
                "url": format!("https://bgm.tv/subject_search/{enc}?cat=2"),
            }))
            .into_response()
        }
        "imdb" => {
            // IMDb 不给免 key 的搜索 API；按名字拼搜索页最稳，不编 id
            axum::Json(json!({
                "ok": true,
                "exact": false,
                "url": format!("https://www.imdb.com/find/?q={enc}&s=tt&ttype=tv"),
            }))
            .into_response()
        }
        "moegirl" => axum::Json(json!({
            "ok": true,
            "exact": false,
            "url": format!("https://zh.moegirl.org.cn/index.php?search={enc}"),
        }))
        .into_response(),
        other => axum::Json(json!({
            "ok": false,
            "error": format!("不认识的站点：{other}（只有 bangumi / imdb / moegirl）"),
        }))
        .into_response(),
    }
}

fn pct(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 目录名里的 `[bgm-N]` 要能抠出来（大小写不敏感）。
    #[test]
    fn bgm_sid_from_dir() {
        assert_eq!(bgm_sid_of("F:\\Anime\\某番 [bgm-554779]"), Some(554_779));
        assert_eq!(bgm_sid_of("D:\\x\\[BGM-123] y"), Some(123));
        assert_eq!(bgm_sid_of("F:\\Anime\\没有标记"), None);
        assert_eq!(bgm_sid_of(""), None);
        // 只有标记没有数字
        assert_eq!(bgm_sid_of("[bgm-]x"), None);
    }

    /// 日期换算：和 `date -u -d @1700000000` 对齐。
    #[test]
    fn civil_ok() {
        assert_eq!(civil(1_700_000_000), (2023, 11, 14));
        let t = today();
        assert_eq!(t.len(), 10, "{t}");
        assert_eq!(&t[4..5], "-");
    }

    /// URL 编码要能编码中文。
    #[test]
    fn pct_encodes_chinese() {
        let got = pct("命运石之门");
        assert!(!got.contains('命'), "{got}");
        assert!(got.starts_with("%"), "{got}");
    }
}
