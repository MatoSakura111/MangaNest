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

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use tokio::sync::OnceCell;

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

/// Bangumi episodes 每页条数（接口上限 100）。
const EP_PAGE_LIMIT: usize = 100;

/// 分页安全阀：最多拉 20 页（2000 集），防接口 total/offset 异常导致死循环。
const EP_MAX_PAGES: usize = 20;

fn ep_page_url(sid: u64, offset: usize) -> String {
    format!(
        "https://api.bgm.tv/v0/episodes?subject_id={sid}&type=0&limit={EP_PAGE_LIMIT}&offset={offset}"
    )
}

/// 给定本页原始条数、当前 offset、接口返回的 total，算下一页 offset；
/// `None` 表示已到末页应停止（空页 / 不满一页 / 已覆盖 total）。
fn next_page_offset(page_len: usize, offset: usize, api_total: u64) -> Option<usize> {
    if page_len == 0 || page_len < EP_PAGE_LIMIT {
        return None;
    }
    let next = offset.saturating_add(page_len);
    if api_total > 0 && next as u64 >= api_total {
        return None;
    }
    Some(next)
}

/// 把一页 `parse_eps` 结果按 `e` 去重并入 `acc`（重复集号保留先到的），
/// 合并后按 e 升序，返回是否有新增条目。
fn merge_page_eps(acc: &mut Vec<Value>, seen: &mut HashSet<u64>, page: &[Value]) -> bool {
    let mut added = false;
    for ep in page {
        let Some(e) = ep.get("e").and_then(Value::as_u64) else {
            continue;
        };
        if seen.insert(e) {
            acc.push(ep.clone());
            added = true;
        }
    }
    acc.sort_by_key(|ep| ep.get("e").and_then(Value::as_u64).unwrap_or(0));
    added
}

/// 已放送集号：`date <= today`（空日期视为未播，不算已放送）。
fn aired_from_eps(eps: &[Value], today: &str) -> u32 {
    eps.iter()
        .filter(|e| {
            let d = e.get("date").and_then(Value::as_str).unwrap_or("");
            let day: String = d.chars().take(10).collect();
            !day.is_empty() && day.as_str() <= today
        })
        .filter_map(|e| e.get("e").and_then(Value::as_u64))
        .max()
        .unwrap_or(0) as u32
}

/// 已放送几集 / 共几集 / 每集元数据。
///
/// 分页拉全 Bangumi `type=0` 正片表（每页 100，offset 递增直到末页/覆盖 total/无新条目/达页数上限）；
/// 各页 `parse_eps` 后按 `e` 去重合并排序，不再被单页 100 条截断。
/// 只数 `date <= 今天` 的（还没播的不算"缺"）；`eps` 与 `total` 同一口径（合并后全集）。
async fn aired_episodes(state: &Arc<AppState>, sid: u64) -> (u32, u32, Vec<Value>) {
    let mut eps: Vec<Value> = Vec::new();
    let mut seen: HashSet<u64> = HashSet::new();
    let mut api_total: u64 = 0;
    let mut offset: usize = 0;
    for page_no in 0..EP_MAX_PAGES {
        let url = ep_page_url(sid, offset);
        let Ok(doc) = bgm_json_pub(state, &url, 10).await else {
            // 任一页失败都按整次失败处理（不缓存残页，下次可重试）。
            return (0, 0, Vec::new());
        };
        if page_no == 0 {
            api_total = doc.get("total").and_then(Value::as_u64).unwrap_or(0);
        }
        let arr = doc
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let page_eps = parse_eps(&arr);
        let added = merge_page_eps(&mut eps, &mut seen, &page_eps);
        let Some(next) = next_page_offset(arr.len(), offset, api_total) else {
            break;
        };
        if !added {
            // 服务端忽略 offset 反复返回同一页时止损。
            break;
        }
        offset = next;
    }
    if eps.is_empty() {
        return (0, 0, Vec::new());
    }
    let t = today();
    let aired = aired_from_eps(&eps, &t);
    let total = if api_total > 0 {
        api_total.max(eps.len() as u64) as u32
    } else {
        eps.len() as u32
    };
    (aired, total, eps)
}

fn ep_no_of(e: &Value, fallback: u64) -> u64 {
    e.get("ep")
        .and_then(Value::as_f64)
        .map(|f| f.round() as u64)
        .or_else(|| e.get("sort").and_then(Value::as_f64).map(|f| f.round() as u64))
        .unwrap_or(fallback)
}

/// 单集元数据纯函数：`e` 取 `ep`（无则 `sort` 四舍五入、兜底 1..n），
/// `name` 优先 `name_cn` 否则 `name`，`date` 取 `airdate` 原文，按集号升序。
fn parse_eps(arr: &[Value]) -> Vec<Value> {
    let mut tmp: Vec<(u64, Value)> = arr
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let ep = ep_no_of(e, i as u64 + 1);
            let name_cn = e.get("name_cn").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let name = e.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let display = if name_cn.is_empty() { name } else { name_cn.clone() };
            let date = e.get("airdate").and_then(Value::as_str).unwrap_or("").trim().to_string();
            (ep, json!({"e": ep, "name": display, "nameCn": name_cn, "date": date}))
        })
        .collect();
    tmp.sort_by_key(|(ep, _)| *ep);
    tmp.into_iter().map(|(_, v)| v).collect()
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
    // 第一兜底：复用联想下拉同一搜索源（BGMI 镜像，支持 name_cn 中文别名），
    // 与前端联想下拉同源，实测能按中文名搜到条目。带防串季挑选，外层限时 7s。
    match tokio::time::timeout(
        Duration::from_secs(7),
        crate::onsrc_series::suggest_of(name.trim()),
    )
    .await
    {
        Ok(cands) => {
            if let Some(sid) = pick_bgm_id_by_name(&cands, name.trim()) {
                return Some(sid);
            }
        }
        Err(_) => tracing::warn!(name, "onsrc_series 联想搜索兜底超时（7s）"),
    }
    // 第二兜底：本周放送表/联想都没有（老番/非当季）→ 复用评分模块的 Bangumi 关键词搜索兜底解析条目号。
    // 外层限时 5s，冷查太久直接放弃返回 None（不 panic），避免拖慢 aired 请求。
    match tokio::time::timeout(
        Duration::from_secs(5),
        state.scores.sid_for_lookup(state, name),
    )
    .await
    {
        Ok(sid) => sid.filter(|&s| s > 0),
        Err(_) => {
            tracing::warn!(name, "sid 名称搜索兜底超时（5s）");
            None
        }
    }
}

// ---------------------------------------------------------------- 名称兜底：候选 → Bangumi id 纯函数（防串季）

/// 名字归一：折叠空白、去首尾、小写（用于比较相等/前缀/包含）。
fn norm_name(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// 中文/阿拉伯数字转季号（只处理常见的一~二十几，够用且稳）。
fn season_num(s: &str) -> Option<u32> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(n) = s.parse::<u32>() {
        return Some(n);
    }
    let digit = |c: char| -> Option<u32> {
        Some(match c {
            '一' => 1,
            '二' => 2,
            '三' => 3,
            '四' => 4,
            '五' => 5,
            '六' => 6,
            '七' => 7,
            '八' => 8,
            '九' => 9,
            '零' | '〇' => 0,
            _ => return None,
        })
    };
    match s.chars().collect::<Vec<char>>().as_slice() {
        [c] if *c == '十' => Some(10),
        [c] => digit(*c),
        [a, '十'] => digit(*a).map(|n| n * 10),
        ['十', b] => digit(*b).map(|n| 10 + n),
        [a, '十', b] => digit(*a).and_then(|a| digit(*b).map(|b| a * 10 + b)),
        _ => None,
    }
}

/// 从字符串里抠出季度标记，统一成季号字符串（"1"/"2"/"3"…）。
/// 支持：第X季 / 第X期 / Season N / S0N(S00N) / 结尾罗马数字（II~XII）。
fn season_tag_of(s: &str) -> Option<String> {
    // 第X季 / 第X期
    if let Some(i) = s.find('第') {
        let rest = &s[i + '第'.len_utf8()..];
        if let Some(end) = rest.find(|c| c == '季' || c == '期') {
            if let Some(n) = season_num(&rest[..end]) {
                return Some(n.to_string());
            }
        }
    }
    let lower = s.to_lowercase();
    // Season N / SeasonN
    if let Some(pos) = lower.find("season") {
        let rest = lower[pos + 6..].trim_start();
        let num: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = num.parse::<u32>() {
            return Some(n.to_string());
        }
    }
    // S2 / S02 / S002（前面不能是字母数字，避免吃到正常单词里的 s）
    let b = lower.as_bytes();
    for i in 0..b.len() {
        if b[i] == b's' && (i == 0 || !b[i - 1].is_ascii_alphanumeric()) {
            let mut j = i + 1;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            if j > i + 1 {
                if let Ok(n) = lower[i + 1..j].parse::<u32>() {
                    return Some(n.to_string());
                }
            }
        }
    }
    // 结尾罗马数字（II~XII，长度≥2 更保守，避免误伤普通英文尾巴）
    let tail: String = lower
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphabetic() || *c == ' ')
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let token = tail.split_whitespace().last().unwrap_or("");
    let roman = match token {
        "ii" => Some(2),
        "iii" => Some(3),
        "iv" => Some(4),
        "vi" => Some(6),
        "vii" => Some(7),
        "viii" => Some(8),
        "ix" => Some(9),
        "xi" => Some(11),
        "xii" => Some(12),
        _ => None,
    };
    roman.map(|n| n.to_string())
}

/// 从搜索候选里挑出与 `q` 对应的 Bangumi 条目 id，重点防"串季"。
///
/// `cands` 为 `onsrc_series::suggest_of` 返回的候选数组（元素含 `id`/`name`/`name_cn`，
/// 已按相关度排序）。规则：
/// 1. 只收 `id` 为正整数的条目；
/// 2. 若 `q` 带季度标记，候选标题必须含相同季号，否则跳过（防「第二季」挑中「第三季」/裸名第一季）；
/// 3. 优先级：① 归一后完全相等 → ② 不含季号时裸名主标题前缀相等 → ③ 不含季号冲突的包含匹配（取靠前）。
fn pick_bgm_id_by_name(cands: &[Value], q: &str) -> Option<u64> {
    let qn = norm_name(q);
    if qn.is_empty() {
        return None;
    }
    let q_season = season_tag_of(q);
    // (id, name_cn, name)
    let mut items: Vec<(u64, String, String)> = Vec::new();
    for it in cands {
        let id = it
            .get("id")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok())));
        let id = match id {
            Some(n) if n > 0 => n,
            _ => continue,
        };
        let cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let jp = it.get("name").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if cn.is_empty() && jp.is_empty() {
            continue;
        }
        items.push((id, cn, jp));
    }
    let season_ok = |cn: &str, jp: &str| match &q_season {
        None => true,
        Some(qs) => season_tag_of(&format!("{cn} {jp}")).as_deref() == Some(qs.as_str()),
    };
    // ① 完全相等（归一后）
    for (id, cn, jp) in &items {
        if !season_ok(cn, jp) {
            continue;
        }
        if (!cn.is_empty() && norm_name(cn) == qn) || (!jp.is_empty() && norm_name(jp) == qn) {
            return Some(*id);
        }
    }
    // ② q 不带季号：裸名主标题前缀相等（保守；带季号的候选跳过，避免裸名串到某季）
    if q_season.is_none() {
        for (id, cn, jp) in &items {
            if season_tag_of(&format!("{cn} {jp}")).is_some() {
                continue;
            }
            for t in [cn, jp] {
                let nt = norm_name(t);
                if !nt.is_empty() && (nt == qn || nt.starts_with(&qn)) {
                    return Some(*id);
                }
            }
        }
    }
    // ③ 标题包含完整 q（受季号约束；裸名查询优先不带季号的候选）
    for want_untagged in [true, false] {
        for (id, cn, jp) in &items {
            if !season_ok(cn, jp) {
                continue;
            }
            let tagged = season_tag_of(&format!("{cn} {jp}")).is_some();
            if q_season.is_none() {
                if want_untagged && tagged {
                    continue;
                }
                if !want_untagged && !tagged {
                    continue;
                }
            }
            if norm_name(cn).contains(&qn) || norm_name(jp).contains(&qn) {
                return Some(*id);
            }
        }
    }
    None
}

// ---------------------------------------------------------------- aired：缓存 + 单飞 + stale 回退

/// 新鲜缓存有效期：6 小时内直接回缓存副本（剧集表按天变，不必频繁外网）。
const AIRED_TTL: Duration = Duration::from_secs(6 * 60 * 60);

/// 外网失败后的最短退避：这期间再请求直接回 stale，不反复撞外网。
const AIRED_STALE_RETRY: Duration = Duration::from_secs(60);

/// 缓存与落盘最多留几条（超出按最旧时间淘汰）。
const AIRED_MAX: usize = 600;

/// 内存热层高水位：到这条就收缩回 `AIRED_MAX/4` 条（数据已在磁盘），避免几百条 eps 常驻。
/// 取 3/4 上限（450），收缩后回到该上限 1/4（150），是现有「按最旧淘汰」的自然扩展。
const AIRED_HOT_HIGH: usize = AIRED_MAX - AIRED_MAX / 4;

/// 是否发生过内存热层收缩：仅在收缩后才走「内存 miss → 读磁盘回填」，避免未收缩前
/// 每次冷抓都白读一遍磁盘（未收缩时内存与磁盘等量，miss 就等于磁盘也没有）。
static AIRED_HOT_TRIMMED: AtomicBool = AtomicBool::new(false);

/// 磁盘缓存文件（剧集列表 + 计数 + 查到 sid 的映射一起落盘）。
const AIRED_FILE: &str = "anime_aired_cache.json";

/// 磁盘缓存结构版本：v2 起 eps 为分页拉全结果；v1（单页 ≤100 截断）与无版本文件自动作废 entries 重拉。
const AIRED_CACHE_VERSION: u64 = 2;

/// 后台批量预热候选上限（超出下一轮再补）。
const WARM_MAX_SIDS: usize = 500;

/// 后台预热每次请求之间的间隔（Bangumi 限流友好）。
const WARM_GAP: Duration = Duration::from_millis(350);

/// 同轮额外真抓了 subject 元数据后的追加间隔（与集数间隔叠加，总间隔仍温和）。
const WARM_SUBJECT_GAP: Duration = Duration::from_millis(250);

/// 后台预热单条失败后的退避（不在单条上死循环重试）。
const WARM_FAIL_BACKOFF: Duration = Duration::from_secs(15);

/// aired 缓存项：成功值 + 产生时间 + 最近一次失败刷新时间。
struct AiredEntry {
    at: Instant,
    value: Value,
    failed_at: Option<Instant>,
}

/// 缓存主键：解析出 Bangumi sid 时统一 `sid:{N}`（同番不同查询方式共享同一份），
/// 未解析出时退回 `q:{dir}|{name}` 临时键。不同 sid 必不同 key，不串季。
type AiredKey = String;

fn aired_cache_key(sid: Option<u64>, dir: &str, name: &str) -> AiredKey {
    match sid.filter(|&s| s > 0) {
        Some(s) => format!("sid:{s}"),
        None => format!("q:{}|{}", dir.trim(), name.trim()),
    }
}

/// 解析 sid 的优先级：显式 sid > 目录 `[bgm-N]` > 已缓存映射 > 按名兜底。
fn pick_sid(
    explicit: Option<u64>,
    dir_sid: Option<u64>,
    cached: Option<u64>,
    name_sid: Option<u64>,
) -> Option<u64> {
    explicit
        .filter(|&s| s > 0)
        .or(dir_sid.filter(|&s| s > 0))
        .or(cached.filter(|&s| s > 0))
        .or(name_sid.filter(|&s| s > 0))
}

/// 名字/目录归一：trim + 折叠连续空白（含全角空格）+ 小写。
/// 保留完整串（含「第二季」「S2」等季度词），不截断 → 不同季绝不串键。
fn norm_token(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn identity_key(dir: &str, name: &str) -> String {
    format!("{}|{}", norm_token(dir), norm_token(name))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn aired_cache() -> &'static Mutex<HashMap<AiredKey, AiredEntry>> {
    static M: OnceLock<Mutex<HashMap<AiredKey, AiredEntry>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn aired_inflight() -> &'static Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>> {
    static M: OnceLock<Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 查询身份 (dir,name) → 已解析出的 sid，跨重启复用，避免只按名字时反复搜。
fn aired_resolve() -> &'static Mutex<HashMap<String, u64>> {
    static M: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 内存/映射有更新待落盘（真正写盘在请求尾部，避免每次 store 都写盘）。
static AIRED_DIRTY: AtomicBool = AtomicBool::new(false);

fn lookup_resolve(dir: &str, name: &str) -> Option<u64> {
    let ident = identity_key(dir, name);
    aired_resolve()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&ident)
        .copied()
        .filter(|&s| s > 0)
}

fn note_resolve(dir: &str, name: &str, sid: u64) {
    let ident = identity_key(dir, name);
    if ident == "|" || sid == 0 {
        return;
    }
    let mut rm = aired_resolve().lock().unwrap_or_else(|e| e.into_inner());
    if rm.get(&ident) != Some(&sid) {
        rm.insert(ident, sid);
        AIRED_DIRTY.store(true, Ordering::SeqCst);
    }
}

fn aired_fresh(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) -> Option<Value> {
    let g = cache.lock().ok()?;
    let e = g.get(key)?;
    if e.at.elapsed() < AIRED_TTL {
        Some(e.value.clone())
    } else {
        None
    }
}

fn aired_stale(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) -> Option<Value> {
    let g = cache.lock().ok()?;
    g.get(key).map(|e| e.value.clone())
}

fn aired_backoff_stale(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) -> Option<Value> {
    let g = cache.lock().ok()?;
    let e = g.get(key)?;
    match e.failed_at {
        Some(t) if t.elapsed() < AIRED_STALE_RETRY && e.at.elapsed() >= AIRED_TTL => Some(e.value.clone()),
        _ => None,
    }
}

fn aired_store(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey, value: Value) {
    let over_hot;
    {
        let Ok(mut g) = cache.lock() else { return };
        if !g.contains_key(key) && g.len() >= AIRED_MAX {
            if let Some(old) = g.iter().min_by_key(|(_, e)| e.at).map(|(k, _)| k.clone()) {
                g.remove(&old);
            }
        }
        g.insert(key.clone(), AiredEntry { at: Instant::now(), value, failed_at: None });
        over_hot = g.len() >= AIRED_HOT_HIGH;
    }
    AIRED_DIRTY.store(true, Ordering::SeqCst);
    // 到高水位就把内存热层收缩回 1/4（数据在磁盘，miss 时回填）。锁必须已释放再调。
    if over_hot {
        trim_memory_hot();
    }
}

/// 纯逻辑：把一张内存缓存表按 `at` 最新保留 `keep` 条，其余丢弃。
fn trim_hot(g: &mut HashMap<AiredKey, AiredEntry>, keep: usize) {
    let keep = keep.max(1);
    if g.len() <= keep {
        return;
    }
    let mut order: Vec<(AiredKey, Instant)> = g.iter().map(|(k, e)| (k.clone(), e.at)).collect();
    order.sort_by(|a, b| b.1.cmp(&a.1));
    for (k, _) in order.into_iter().skip(keep) {
        g.remove(&k);
    }
}

/// 内存热层收缩：保留最近写入的 `AIRED_MAX/4` 条，其余出内存（磁盘 `anime_aired_cache.json` 仍有）。
/// 幂等、与缓存同一把锁安全收缩。被 `aired_store` 到高水位时自动调用。
pub(crate) fn trim_memory_hot() {
    let cache = aired_cache();
    let mut g = cache.lock().unwrap_or_else(|e| e.into_inner());
    trim_hot(&mut g, (AIRED_MAX / 4).max(1));
    AIRED_HOT_TRIMMED.store(true, Ordering::SeqCst);
}

/// 纯函数：从 aired 磁盘文档里按 key 取 `(值, 年龄秒)`；不存在返回 None。不触网。
fn disk_fresh_entry(doc: &Value, key: &str, now_s: u64) -> Option<(Value, u64)> {
    if doc.get("version").and_then(Value::as_u64).unwrap_or(0) < AIRED_CACHE_VERSION {
        return None;
    }
    let e = doc.get("entries")?.get(key)?;
    let value = e.get("value")?.clone();
    let at_s = e.get("at").and_then(Value::as_u64).unwrap_or(0);
    Some((value, now_s.saturating_sub(at_s)))
}

/// 内存热层 miss 时，从磁盘缓存读回该 key 的新鲜条目并回填内存（SSD 读，不触网）。
/// `ttl` 内视为新鲜；过期或不存在返回 None，交回正常抓取/退避。
fn backfill_fresh_from_disk(
    data_dir: &Path,
    cache: &Mutex<HashMap<AiredKey, AiredEntry>>,
    key: &AiredKey,
    ttl: Duration,
) -> Option<Value> {
    let (doc, _issue) =
        mh_core::atomic::read_json(&data_dir.join(AIRED_FILE), json!({}), |x| x.is_object());
    let (value, age_s) = disk_fresh_entry(&doc, key, now_secs())?;
    if age_s as f64 > ttl.as_secs_f64() {
        return None;
    }
    let at = Instant::now()
        .checked_sub(Duration::from_secs(age_s))
        .unwrap_or_else(Instant::now);
    if let Ok(mut g) = cache.lock() {
        g.insert(key.clone(), AiredEntry { at, value: value.clone(), failed_at: None });
    }
    Some(value)
}

fn aired_note_fail(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) {
    let Ok(mut g) = cache.lock() else { return };
    if let Some(e) = g.get_mut(key) {
        e.failed_at = Some(Instant::now());
    }
}

fn aired_fresh_sid(sid: u64) -> bool {
    aired_fresh(aired_cache(), &aired_cache_key(Some(sid), "", "")).is_some()
}

/// 把一次成功的 aired 结果按 sid 主键存进内存缓存（后台预热用，与前台共享）。
fn store_aired_sid(sid: u64, value: Value) {
    aired_store(aired_cache(), &aired_cache_key(Some(sid), "", ""), value);
}

/// 磁盘文档：`{version, entries:{key:{at,value}}, resolve:{ident:sid}}`，entries 有界按 at 淘汰。
fn build_aired_doc(
    cache: &HashMap<AiredKey, AiredEntry>,
    resolve: &HashMap<String, u64>,
    now_s: u64,
) -> Value {
    let mut rows: Vec<(String, u64, Value)> = cache
        .iter()
        .map(|(k, e)| (k.clone(), now_s.saturating_sub(e.at.elapsed().as_secs()), e.value.clone()))
        .collect();
    if rows.len() > AIRED_MAX {
        rows.sort_by(|a, b| b.1.cmp(&a.1));
        rows.truncate(AIRED_MAX);
    }
    let mut entries = Map::new();
    for (k, at_s, value) in rows {
        entries.insert(k, json!({"at": at_s, "value": value}));
    }
    let mut res = Map::new();
    for (k, sid) in resolve {
        res.insert(k.clone(), json!(sid));
    }
    json!({"version": AIRED_CACHE_VERSION, "entries": entries, "resolve": res})
}

fn parse_aired_doc(v: &Value, now_s: u64) -> (HashMap<AiredKey, AiredEntry>, HashMap<String, u64>) {
    let mut cache: HashMap<AiredKey, AiredEntry> = HashMap::new();
    let ver = v.get("version").and_then(Value::as_u64).unwrap_or(0);
    // 旧版本（v1/无版本）entries 可能是 100 条截断结果，直接丢弃让前台重新拉；resolve 映射仍保留。
    let entries_opt = if ver >= AIRED_CACHE_VERSION {
        v.get("entries").and_then(Value::as_object)
    } else {
        None
    };
    if let Some(entries) = entries_opt {
        for (k, e) in entries {
            let Some(val) = e.get("value") else { continue };
            let at_s = e.get("at").and_then(Value::as_u64).unwrap_or(0);
            let elapsed = now_s.saturating_sub(at_s);
            let at = Instant::now()
                .checked_sub(Duration::from_secs(elapsed))
                .unwrap_or_else(Instant::now);
            cache.insert(k.clone(), AiredEntry { at, value: val.clone(), failed_at: None });
        }
    }
    let mut resolve: HashMap<String, u64> = HashMap::new();
    if let Some(res) = v.get("resolve").and_then(Value::as_object) {
        for (k, sid) in res {
            if let Some(s) = sid.as_u64().filter(|&s| s > 0) {
                resolve.insert(k.clone(), s);
            }
        }
    }
    (cache, resolve)
}

/// 启动后首次访问懒加载磁盘缓存进内存（一次性）。
fn ensure_aired_loaded(data_dir: &Path) {
    static LOADED: OnceLock<()> = OnceLock::new();
    LOADED.get_or_init(|| {
        let (v, _issue) =
            mh_core::atomic::read_json(&data_dir.join(AIRED_FILE), json!({}), |x| x.is_object());
        let (cache, resolve) = parse_aired_doc(&v, now_secs());
        {
            let mut g = aired_cache().lock().unwrap_or_else(|e| e.into_inner());
            for (k, e) in cache {
                g.insert(k, e);
            }
        }
        {
            let mut g = aired_resolve().lock().unwrap_or_else(|e| e.into_inner());
            for (k, s) in resolve {
                g.insert(k, s);
            }
        }
    });
}

/// 把当前内存缓存与映射合并落盘（原子写；失败只留痕不 panic）。
fn aired_disk_save(data_dir: &Path) {
    let now_s = now_secs();
    let doc = {
        let cache = aired_cache().lock().unwrap_or_else(|e| e.into_inner());
        let resolve = aired_resolve().lock().unwrap_or_else(|e| e.into_inner());
        build_aired_doc(&cache, &resolve, now_s)
    };
    if let Err(e) = mh_core::atomic::atomic_json(&data_dir.join(AIRED_FILE), &doc, Some(1)) {
        tracing::warn!(error = %e, "anime_aired 缓存写盘失败");
    }
}

/// 通用单飞（与 resources 侧同一思路，各自私有实现，避免跨模块改公共文件）。
///
/// 绝不持 `MutexGuard` 跨 `.await`：只在短作用域里取/插 `Arc<OnceCell>` 后立刻放锁。
pub(super) async fn once_shared<K, T, F, Fut>(
    map: &Mutex<HashMap<K, Arc<OnceCell<T>>>>,
    key: K,
    f: F,
) -> T
where
    K: std::hash::Hash + Eq + Clone,
    T: Clone,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = T>,
{
    let cell: Arc<OnceCell<T>> = {
        let mut g = map.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        g.entry(key.clone())
            .or_insert_with(|| Arc::new(OnceCell::new()))
            .clone()
    };
    let value = cell.get_or_init(f).await.clone();
    {
        let mut g = map.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if g.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, &cell)) {
            g.remove(&key);
        }
    }
    value
}

/// 带 TTL / 单飞 / stale 回退的解析核心。`fetch` 返回 `Ok(成功 doc)`（可缓存）
/// 或 `Err(失败 doc)`（不缓存，下次可重试）。失败且有旧值则回退旧值并记退避。
async fn resolve_cached<F, Fut>(
    cache: &Mutex<HashMap<AiredKey, AiredEntry>>,
    inflight: &Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>>,
    key: AiredKey,
    fetch: F,
) -> Value
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Value, Value>>,
{
    if let Some(v) = aired_fresh(cache, &key) {
        return v;
    }
    once_shared(inflight, key.clone(), || async move {
        if let Some(v) = aired_fresh(cache, &key) {
            return v;
        }
        if let Some(v) = aired_backoff_stale(cache, &key) {
            return v;
        }
        match fetch().await {
            Ok(val) => {
                aired_store(cache, &key, val.clone());
                val
            }
            Err(fail) => match aired_stale(cache, &key) {
                Some(stale) => {
                    aired_note_fail(cache, &key);
                    stale
                }
                None => fail,
            },
        }
    })
    .await
}

/// 外网抓取结果：成功值 / 没找到条目 / 条目在但取不到放送进度。
enum AiredFetch {
    Ok(Value),
    NoSid,
    NoAired(u64),
}

/// 抓一个 sid 的剧集表并组装 aired 成功响应（含 `sid` 与 `eps`）。前台与后台预热共用。
async fn fetch_eps_value(state: &Arc<AppState>, sid: u64, name: &str) -> Result<Value, AiredFetch> {
    let (aired, total, eps) = aired_episodes(state, sid).await;
    if aired == 0 {
        return Err(AiredFetch::NoAired(sid));
    }
    // 被「单纯删」掉的集不再冒出来（见 anime_online 的隐藏账本）
    let hidden = crate::anime_online::online_hidden(&state.data_dir, &sid.to_string(), name);
    let hidden_set: HashSet<u64> = hidden.iter().copied().collect();
    let missing: Vec<u64> = (1..=aired as u64)
        .filter(|n| !hidden_set.contains(n))
        .collect();
    Ok(json!({
        "ok": true,
        "id": sid,
        "sid": sid,
        "aired": aired,
        "total": total,
        "url": format!("https://bgm.tv/subject/{sid}"),
        "missing": missing,
        "hidden": hidden,
        "eps": eps,
    }))
}

/// 有 sid 就抓；没解析出 sid 直接回 NoSid（sid 解析在 `get_aired` 里统一做）。
async fn fetch_aired(state: &Arc<AppState>, sid: Option<u64>, name: &str) -> AiredFetch {
    let Some(sid) = sid.filter(|&s| s > 0) else {
        return AiredFetch::NoSid;
    };
    match fetch_eps_value(state, sid, name).await {
        Ok(v) => AiredFetch::Ok(v),
        Err(e) => e,
    }
}

fn no_sid_json() -> Value {
    json!({
        "ok": false,
        "error": "没找到 Bangumi 条目",
        "id": 0, "sid": 0, "aired": 0, "total": 0,
        "url": "", "missing": [], "hidden": [], "eps": [],
    })
}

fn no_aired_json(sid: u64) -> Value {
    json!({
        "ok": false,
        "error": "Bangumi 那边取不到放送进度",
        "id": sid, "sid": sid, "aired": 0, "total": 0,
        "url": format!("https://bgm.tv/subject/{sid}"),
        "missing": [], "hidden": [], "eps": [],
    })
}

/// `GET /api/anime/aired?q=<番名>&dir=<目录>&sid=<Bangumi id>`
pub async fn get_aired(
    State(st): State<Arc<AppState>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let name = q1(&q, "q");
    let dir = q1(&q, "dir");
    let explicit = q1(&q, "sid").trim().parse::<u64>().ok().filter(|&s| s > 0);
    axum::Json(load_aired_json(&st, &name, &dir, explicit).await).into_response()
}

/// aired 响应核心：解析 sid → 内存新鲜命中 / 磁盘热层回填 / TTL 单飞抓取 三段。
/// HTTP 处理 [`get_aired`] 与首屏聚合 `detail-bundle` 共用这一份实现（不复制逻辑）。
pub(crate) async fn load_aired_json(
    st: &Arc<AppState>,
    name: &str,
    dir: &str,
    explicit: Option<u64>,
) -> Value {
    ensure_aired_loaded(&st.data_dir);
    // sid 优先级：显式 > 目录 [bgm-N] > 已缓存映射 > 按名兜底（仅这一步可能出网）。
    let mut sid_opt = pick_sid(explicit, bgm_sid_of(dir), lookup_resolve(dir, name), None);
    if sid_opt.is_none() {
        sid_opt = sid_by_name(st, name).await.filter(|&s| s > 0);
    }
    if let Some(sid) = sid_opt {
        note_resolve(dir, name, sid);
    }
    let key = aired_cache_key(sid_opt, dir, name);
    // 内存热层收缩过：miss 时先回填磁盘里仍新鲜的条目（一次文件读，避免为一条老番又打外网）。
    if AIRED_HOT_TRIMMED.load(Ordering::SeqCst) && aired_fresh(aired_cache(), &key).is_none() {
        if let Some(v) = backfill_fresh_from_disk(&st.data_dir, aired_cache(), &key, AIRED_TTL) {
            return v;
        }
    }
    let st_fetch = Arc::clone(st);
    let value = resolve_cached(aired_cache(), aired_inflight(), key, || async move {
        match fetch_aired(&st_fetch, sid_opt, name).await {
            AiredFetch::Ok(v) => Ok(v),
            AiredFetch::NoSid => Err(no_sid_json()),
            AiredFetch::NoAired(sid) => Err(no_aired_json(sid)),
        }
    })
    .await;
    if AIRED_DIRTY.swap(false, Ordering::SeqCst) {
        aired_disk_save(&st.data_dir);
    }
    value
}

// ---------------------------------------------------------------- 后台批量预热 Bangumi 集数

/// 同一时刻只跑一个预热 worker。
static WARM_RUNNING: AtomicBool = AtomicBool::new(false);

struct WarmGuard;
impl Drop for WarmGuard {
    fn drop(&mut self) {
        WARM_RUNNING.store(false, Ordering::SeqCst);
    }
}

/// 库内目录与已缓存 subject 行里的 sid + 预烤榜唯一 id 合并去重、保序、过滤 0，取前 `WARM_MAX_SIDS`。
fn merge_warm_order(lib: Vec<u64>, cached: Vec<u64>, prebaked: Vec<u64>) -> Vec<u64> {
    let mut out: Vec<u64> = Vec::new();
    let mut seen: HashSet<u64> = HashSet::new();
    for sid in lib.into_iter().chain(cached).chain(prebaked) {
        if sid > 0 && seen.insert(sid) {
            out.push(sid);
            if out.len() >= WARM_MAX_SIDS {
                break;
            }
        }
    }
    out
}

/// `anime_index.json` 里各集文件路径中的 `[bgm-N]`（库内番优先）。
fn library_sids(data_dir: &Path) -> Vec<u64> {
    let (v, _issue) =
        mh_core::atomic::read_json(&data_dir.join("anime_index.json"), json!({}), |x| x.is_object());
    v.get("files")
        .and_then(Value::as_array)
        .map(|files| {
            files
                .iter()
                .filter_map(|f| f.get("path").and_then(Value::as_str).and_then(bgm_sid_of))
                .collect()
        })
        .unwrap_or_default()
}

/// 已缓存 subject 行里的数字 sid（本地 `anime_scores.json`）。
fn cached_subject_sids(data_dir: &Path) -> Vec<u64> {
    let (v, _issue) =
        mh_core::atomic::read_json(&data_dir.join("anime_scores.json"), json!({}), |x| x.is_object());
    v.as_object()
        .map(|m| {
            m.values()
                .filter_map(|row| row.get("sid").and_then(Value::as_u64))
                .filter(|&s| s > 0)
                .collect()
        })
        .unwrap_or_default()
}

/// 从预烤当季/三榜文档提取所有唯一数字 id（去重保序，过滤 0/非数字）。
pub(crate) fn prebaked_ids(doc: &Value) -> Vec<u64> {
    let mut out: Vec<u64> = Vec::new();
    let mut seen: HashSet<u64> = HashSet::new();
    let push = |it: &Value, out: &mut Vec<u64>, seen: &mut HashSet<u64>| {
        if let Some(id) = it.get("id").and_then(Value::as_u64).filter(|&v| v > 0) {
            if seen.insert(id) {
                out.push(id);
            }
        }
    };
    if let Some(days) = doc.get("days").and_then(Value::as_array) {
        for d in days {
            if let Some(items) = d.get("items").and_then(Value::as_array) {
                for it in items {
                    push(it, &mut out, &mut seen);
                }
            }
        }
    }
    if let Some(groups) = doc.get("groups").and_then(Value::as_object) {
        for k in ["recommend", "classic", "top"] {
            if let Some(items) = groups
                .get(k)
                .and_then(|g| g.get("items"))
                .and_then(Value::as_array)
            {
                for it in items {
                    push(it, &mut out, &mut seen);
                }
            }
        }
    }
    out
}

fn collect_warm_sids(state: &Arc<AppState>) -> Vec<u64> {
    let mut prebaked: Vec<u64> = Vec::new();
    for fname in ["bgm-season.json", "bgm-shelf.json"] {
        if let Some(doc) = crate::anime_discover::prebaked_doc(state, fname) {
            prebaked.extend(prebaked_ids(&doc));
        }
    }
    merge_warm_order(
        library_sids(&state.data_dir),
        cached_subject_sids(&state.data_dir),
        prebaked,
    )
}

/// 后台预热单步规划：给定「集数是否新鲜」「subject 是否新鲜」，返回
/// `(是否需补 subject, 是否需补集数)`。纯函数，覆盖「集数新鲜但 subject 缺缓存也要补」的边界。
fn warm_plan(eps_fresh: bool, subject_fresh: bool) -> (bool, bool) {
    (!subject_fresh, !eps_fresh)
}

/// 后台逐条预热（跳过已有新鲜缓存；成功 350ms 间隔、失败退避 15s；每 20 条落盘一次）。
///
/// 每个候选 sid 都顺带确保 subject 元数据已缓存：`scores.subject` 内部先查新鲜度，
/// 新鲜即 1ms 内存返回不出网，只有缺缓存才真抓；真抓后额外 sleep `WARM_SUBJECT_GAP` 节流。
/// subject 抓失败不中断集数循环（`subject` 自身不返回 Err，只会回 stale/ok:false）。
async fn run_bgm_eps_warm(state: &Arc<AppState>) {
    ensure_aired_loaded(&state.data_dir);
    let sids = collect_warm_sids(state);
    let mut n = 0usize;
    for sid in sids {
        let (need_subject, need_eps) = warm_plan(
            aired_fresh_sid(sid),
            state.scores.subject_sid_fresh(&state.data_dir, sid),
        );
        if need_subject {
            let _ = state.scores.subject(state, "", Some(sid)).await;
            tokio::time::sleep(WARM_SUBJECT_GAP).await;
        }
        if !need_eps {
            continue;
        }
        match fetch_eps_value(state, sid, "").await {
            Ok(v) => {
                store_aired_sid(sid, v);
                tokio::time::sleep(WARM_GAP).await;
            }
            Err(_) => tokio::time::sleep(WARM_FAIL_BACKOFF).await,
        }
        n += 1;
        if n % 20 == 0 {
            aired_disk_save(&state.data_dir);
        }
    }
    aired_disk_save(&state.data_dir);
}

/// 触发一次后台批量预热（同刻只有一个 worker；立即返回，不阻塞请求）。
pub async fn kick_bgm_eps_warm(state: &Arc<AppState>) {
    if WARM_RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let st = Arc::clone(state);
    tokio::spawn(async move {
        let _guard = WarmGuard;
        run_bgm_eps_warm(&st).await;
    });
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

    fn mock_cands() -> Vec<Value> {
        vec![
            json!({"id": 1, "name": "水星领航员", "name_cn": "水星领航员"}),
            json!({"id": 2, "name": "水星领航员 第二季", "name_cn": "水星领航员 第二季"}),
            json!({"id": 3, "name": "水星领航员 第三季", "name_cn": "水星领航员 第三季"}),
        ]
    }

    /// 裸名查询命中第一季，不许串去「第二季/第三季」。
    #[test]
    fn pick_bare_name_does_not_drift_to_season() {
        assert_eq!(pick_bgm_id_by_name(&mock_cands(), "水星领航员"), Some(1));
    }

    /// 「第二季」只命中第二季，不串第一季或第三季。
    #[test]
    fn pick_season_two_not_third() {
        assert_eq!(
            pick_bgm_id_by_name(&mock_cands(), "水星领航员 第二季"),
            Some(2)
        );
    }

    /// 不存在的「第四季」→ None，不被模糊匹配误配。
    #[test]
    fn pick_missing_season_returns_none() {
        assert_eq!(pick_bgm_id_by_name(&mock_cands(), "水星领航员 第四季"), None);
    }

    /// 候选只有 name 没 name_cn 时，用 name 匹配。
    #[test]
    fn pick_uses_name_when_no_name_cn() {
        let c = vec![json!({"id": 2, "name": "水星领航员 第二季"})];
        assert_eq!(pick_bgm_id_by_name(&c, "水星领航员 第二季"), Some(2));
    }

    /// id 为 0 / 非数字要跳过，取第一个合法 id。
    #[test]
    fn pick_skips_zero_and_non_numeric_id() {
        let c = vec![
            json!({"id": 0, "name_cn": "水星领航员"}),
            json!({"id": "abc", "name_cn": "水星领航员"}),
            json!({"id": 7, "name_cn": "水星领航员"}),
        ];
        assert_eq!(pick_bgm_id_by_name(&c, "水星领航员"), Some(7));
    }

    /// 季度标记提取：多种写法都要归一到同一季号。
    #[test]
    fn season_tag_extracts_common_forms() {
        assert_eq!(season_tag_of("水星领航员 第二季").as_deref(), Some("2"));
        assert_eq!(season_tag_of("某番 第3期").as_deref(), Some("3"));
        assert_eq!(season_tag_of("Foo Season 2").as_deref(), Some("2"));
        assert_eq!(season_tag_of("Foo S02").as_deref(), Some("2"));
        assert_eq!(season_tag_of("水星领航员").as_deref(), None);
    }
}

#[cfg(test)]
mod perf_aired_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn cache() -> Mutex<HashMap<AiredKey, AiredEntry>> {
        Mutex::new(HashMap::new())
    }
    fn inflight() -> Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>> {
        Mutex::new(HashMap::new())
    }
    fn key(name: &str) -> AiredKey {
        aired_cache_key(None, "D:/某番", name)
    }

    /// 新鲜缓存命中不触发 fetch（同一 key 第二次调用直接回缓存）。
    #[tokio::test]
    async fn fresh_cache_hit_skips_fetch() {
        let cache = cache();
        let inflight = inflight();
        let calls = Arc::new(AtomicUsize::new(0));
        let k = key("n");
        let c = calls.clone();
        let v1 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "v": 1}))
        })
        .await;
        let c = calls.clone();
        let v2 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "v": 2}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1, "TTL 内应命中缓存不再 fetch");
        assert_eq!(v1, v2);
    }

    /// 同番不同季（不同目录/番名）走各自 key，互不串缓存。
    #[tokio::test]
    async fn different_keys_are_isolated() {
        let cache = cache();
        let inflight = inflight();
        let calls = Arc::new(AtomicUsize::new(0));
        let ka = aired_cache_key(Some(1), "D:/某番 [bgm-1]", "某番 第一季");
        let kb = aired_cache_key(Some(2), "D:/某番 [bgm-2]", "某番 第二季");
        let c = calls.clone();
        let va = resolve_cached(&cache, &inflight, ka, || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "which": "a"}))
        })
        .await;
        let c = calls.clone();
        let vb = resolve_cached(&cache, &inflight, kb, || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "which": "b"}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2, "不同 key 各自 fetch");
        assert_eq!(va["which"], json!("a"));
        assert_eq!(vb["which"], json!("b"));
    }

    /// 缓存过期 + fetch 失败 → 回退旧值；且失败后进入 60s 退避，不再打外网。
    #[tokio::test]
    async fn expired_and_failure_falls_back_to_stale() {
        let cache = cache();
        let inflight = inflight();
        let k = key("n");
        {
            let mut g = cache.lock().unwrap();
            g.insert(
                k.clone(),
                AiredEntry {
                    at: Instant::now() - AIRED_TTL - Duration::from_secs(5),
                    value: json!({"ok": true, "old": true}),
                    failed_at: None,
                },
            );
        }
        let v = resolve_cached(&cache, &inflight, k.clone(), || async move {
            Err::<Value, Value>(json!({"ok": false, "error": "boom", "aired": 0, "missing": []}))
        })
        .await;
        assert_eq!(v["old"], json!(true), "过期且抓取失败要回退旧值");
        let calls = Arc::new(AtomicUsize::new(0));
        let c = calls.clone();
        let v2 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "new": true}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 0, "退避窗口内不应再 fetch");
        assert_eq!(v2["old"], json!(true));
    }

    /// 过期后 fetch 成功 → 刷新缓存，之后立即命中新值不再出网。
    #[tokio::test]
    async fn success_refreshes_cache() {
        let cache = cache();
        let inflight = inflight();
        let k = key("n");
        {
            let mut g = cache.lock().unwrap();
            g.insert(
                k.clone(),
                AiredEntry {
                    at: Instant::now() - AIRED_TTL - Duration::from_secs(5),
                    value: json!({"ok": true, "old": true}),
                    failed_at: None,
                },
            );
        }
        let v = resolve_cached(&cache, &inflight, k.clone(), || async move {
            Ok::<Value, Value>(json!({"ok": true, "new": true}))
        })
        .await;
        assert_eq!(v["new"], json!(true), "抓取成功应刷新缓存");
        let calls = Arc::new(AtomicUsize::new(0));
        let c = calls.clone();
        let v2 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "newer": true}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 0, "刷新后应立即命中缓存");
        assert_eq!(v2["new"], json!(true));
    }

    /// 并发同 key 只打一次 fetch（mock 计数闭包，不碰真实网络）。
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_singleflight_runs_fetch_once() {
        let cache: Arc<Mutex<HashMap<AiredKey, AiredEntry>>> = Arc::new(cache());
        let inflight: Arc<Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>>> = Arc::new(inflight());
        let calls = Arc::new(AtomicUsize::new(0));
        let k = key("n");
        let mut handles = Vec::new();
        for _ in 0..8 {
            let cache = cache.clone();
            let inflight = inflight.clone();
            let calls = calls.clone();
            let k = k.clone();
            handles.push(tokio::spawn(async move {
                resolve_cached(cache.as_ref(), inflight.as_ref(), k, || async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Ok::<Value, Value>(json!({"ok": true, "shared": true}))
                })
                .await
            }));
        }
        for h in handles {
            let v = h.await.unwrap();
            assert_eq!(v["shared"], json!(true));
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "并发同 key 只应 fetch 一次");
        assert!(inflight.lock().unwrap().is_empty(), "在途表应清空");
    }

    /// 内存热层收缩：只保留最近写入的 keep 条，其余出内存（数据在磁盘）。
    #[test]
    fn trim_hot_keeps_newest_entries() {
        let mut g: HashMap<AiredKey, AiredEntry> = HashMap::new();
        let base = Instant::now();
        for i in 0..10u64 {
            let at = base
                .checked_sub(Duration::from_secs(100 - i * 10))
                .unwrap();
            g.insert(
                format!("sid:{i}"),
                AiredEntry { at, value: json!({"ok": true, "i": i}), failed_at: None },
            );
        }
        trim_hot(&mut g, 3);
        assert_eq!(g.len(), 3, "收缩到 3 条");
        assert!(g.contains_key("sid:9") && g.contains_key("sid:8") && g.contains_key("sid:7"));
        assert!(!g.contains_key("sid:0"), "最旧的应被清出内存");
    }

    /// 内存清空后能从磁盘缓存读回（不触网）：write doc → 空内存 → backfill 命中并回填。
    #[test]
    fn backfill_reads_fresh_entry_from_disk_after_memory_cleared() {
        let dir = std::env::temp_dir().join(format!(
            "mh-aired-bf-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let now_s = now_secs();
        let mut entries = Map::new();
        entries.insert(
            "sid:100".to_string(),
            json!({"at": now_s, "value": {"ok": true, "sid": 100, "aired": 3}}),
        );
        entries.insert(
            "sid:200".to_string(),
            json!({"at": now_s.saturating_sub(AIRED_TTL.as_secs() + 60), "value": {"ok": true, "sid": 200}}),
        );
        let doc = json!({"version": AIRED_CACHE_VERSION, "entries": entries, "resolve": {}});
        mh_core::atomic::atomic_json(&dir.join(AIRED_FILE), &doc, Some(1)).unwrap();

        let cache: Mutex<HashMap<AiredKey, AiredEntry>> = Mutex::new(HashMap::new());
        let got = backfill_fresh_from_disk(&dir, &cache, &"sid:100".to_string(), AIRED_TTL);
        assert_eq!(
            got.as_ref().and_then(|v| v.get("sid")).and_then(Value::as_u64),
            Some(100),
            "内存清空后应从磁盘读回新鲜条目"
        );
        assert!(
            cache.lock().unwrap().contains_key("sid:100"),
            "读回后应回填内存热层"
        );
        assert!(
            backfill_fresh_from_disk(&dir, &cache, &"sid:200".to_string(), AIRED_TTL).is_none(),
            "过期条目不算新鲜命中"
        );
        assert!(
            backfill_fresh_from_disk(&dir, &cache, &"sid:999".to_string(), AIRED_TTL).is_none(),
            "不存在返回 None"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod meta_tests {
    use super::*;

    #[test]
    fn cache_key_separates_sids_and_falls_back_to_dir_name() {
        assert_eq!(aired_cache_key(Some(1), "", ""), "sid:1");
        assert_ne!(aired_cache_key(Some(1), "", ""), aired_cache_key(Some(2), "", ""));
        assert_eq!(
            aired_cache_key(Some(1), "D:/a", "x"),
            aired_cache_key(Some(1), "D:/b", "y"),
            "同一 sid 不同查询方式必须共享同一 key"
        );
        assert_ne!(aired_cache_key(None, "D:/a", "x"), aired_cache_key(None, "D:/a", "y"));
        assert_eq!(aired_cache_key(None, " D:/a ", " x "), "q:D:/a|x");
    }

    #[test]
    fn pick_sid_priority() {
        assert_eq!(pick_sid(Some(5), Some(6), Some(7), Some(8)), Some(5));
        assert_eq!(pick_sid(None, Some(6), Some(7), Some(8)), Some(6));
        assert_eq!(pick_sid(None, None, Some(7), Some(8)), Some(7));
        assert_eq!(pick_sid(None, None, None, Some(8)), Some(8));
        assert_eq!(pick_sid(Some(0), None, None, None), None);
        assert_eq!(pick_sid(None, None, None, None), None);
    }

    /// resolve 缓存键：空白/大小写归一，但绝不截断季度词 → 不同季不串键。
    #[test]
    fn resolve_key_normalizes_and_keeps_season() {
        // trim + 大小写/空白折叠后等价
        assert_eq!(identity_key("", " 水星领航员 "), identity_key("", "水星领航员"));
        assert_eq!(identity_key(" D:/A ", "Steins;Gate"), identity_key("d:/a", "steins;gate"));
        assert_eq!(
            identity_key("", "水星领航员  第二季"),
            identity_key("", "水星领航员 第二季"),
            "多空格与单空格归一"
        );
        // 季度词不同不能串键（防串季）
        assert_ne!(identity_key("", "水星领航员"), identity_key("", "水星领航员 第二季"));
        assert_ne!(identity_key("", "某番"), identity_key("", "某番 S2"));
    }

    /// `resolve` 映射读写往返：名字→sid 能完整落盘再读回，且不同季各自独立。
    #[test]
    fn resolve_map_roundtrip_via_doc() {
        let now = 1000u64;
        let mut resolve: HashMap<String, u64> = HashMap::new();
        let k1 = identity_key("", "水星领航员");
        let k2 = identity_key("", "水星领航员 第二季");
        resolve.insert(k1.clone(), 111);
        resolve.insert(k2.clone(), 222);
        let doc = build_aired_doc(&HashMap::new(), &resolve, now);
        let (cache, r2) = parse_aired_doc(&doc, now);
        assert!(cache.is_empty());
        assert_eq!(r2.get(&k1), Some(&111));
        assert_eq!(r2.get(&k2), Some(&222));
        assert_ne!(r2.get(&k1), r2.get(&k2), "不同季映射不串");
    }

    /// 后台预热分步规划：集数新鲜但 subject 缺缓存也要补 subject；都新鲜则完全不出网。
    #[test]
    fn warm_plan_handles_stale_subject_with_fresh_eps() {
        assert_eq!(warm_plan(true, false), (true, false), "集数新鲜但 subject 缺：只补 subject");
        assert_eq!(warm_plan(false, true), (false, true), "subject 新鲜但集数过期：只补集数");
        assert_eq!(warm_plan(true, true), (false, false), "都新鲜：跳过不出网");
        assert_eq!(warm_plan(false, false), (true, true), "都缺：两个都补");
    }

    #[test]
    fn parse_eps_name_fallback_date_and_float_sort() {
        let arr = vec![
            json!({"ep": 2.0, "name": "第二话", "name_cn": "第二集", "airdate": "2024-01-02"}),
            json!({"ep": 1.0, "name": "第一话", "name_cn": "", "airdate": null}),
            json!({"sort": 3.4, "name": "第三话", "name_cn": "", "airdate": ""}),
        ];
        let eps = parse_eps(&arr);
        assert_eq!(eps.len(), 3, "eps 长度与输入一致（eps.len()==total）");
        assert_eq!(eps[0]["e"], json!(1));
        assert_eq!(eps[0]["name"], json!("第一话"), "name_cn 空回落 name");
        assert_eq!(eps[0]["date"], json!(""), "airdate null 给空串");
        assert_eq!(eps[1]["e"], json!(2));
        assert_eq!(eps[1]["name"], json!("第二集"), "优先 name_cn");
        assert_eq!(eps[1]["nameCn"], json!("第二集"));
        assert_eq!(eps[2]["e"], json!(3), "无 ep 用 sort 四舍五入");
        assert_eq!(eps[2]["date"], json!(""));
    }

    #[test]
    fn build_parse_aired_doc_roundtrip_and_bound() {
        let now = 10_000u64;
        let mut cache: HashMap<AiredKey, AiredEntry> = HashMap::new();
        cache.insert(
            "sid:1".to_string(),
            AiredEntry {
                at: Instant::now() - Duration::from_secs(5),
                value: json!({"ok": true, "sid": 1, "eps": [{"e": 1}]}),
                failed_at: None,
            },
        );
        let mut resolve: HashMap<String, u64> = HashMap::new();
        resolve.insert("D:/a|x".to_string(), 1);
        let doc = build_aired_doc(&cache, &resolve, now);
        let (c2, r2) = parse_aired_doc(&doc, now);
        assert_eq!(c2.len(), 1);
        assert_eq!(r2.get("D:/a|x"), Some(&1));
        assert!(c2.contains_key("sid:1"));
        assert!(c2["sid:1"].at.elapsed() >= Duration::from_secs(4));

        // 损坏/空文档 → 空表、不 panic
        let (c3, r3) = parse_aired_doc(&json!({}), now);
        assert!(c3.is_empty() && r3.is_empty());

        // 有界：超过 AIRED_MAX 只留最新 AIRED_MAX 条
        let mut big: HashMap<AiredKey, AiredEntry> = HashMap::new();
        for i in 0..(AIRED_MAX as u64 + 5) {
            big.insert(
                format!("sid:{i}"),
                AiredEntry {
                    at: Instant::now() - Duration::from_secs(1000 - i),
                    value: json!({"ok": true, "sid": i}),
                    failed_at: None,
                },
            );
        }
        let bd = build_aired_doc(&big, &HashMap::new(), now);
        assert_eq!(bd["entries"].as_object().unwrap().len(), AIRED_MAX);
    }

    #[test]
    fn prebaked_ids_dedup_filter_and_merge_priority() {
        let doc = json!({
            "days": [{"items": [{"id": 11}, {"id": 12}, {"id": 0}, {"id": "x"}]}],
            "groups": {
                "recommend": {"items": [{"id": 12}, {"id": 13}]},
                "classic": {"items": [{"id": 13}, {"id": 14}]},
                "top": {"items": [{"id": 15}]}
            }
        });
        assert_eq!(prebaked_ids(&doc), vec![11, 12, 13, 14, 15], "去重保序、过滤 0/非数字");

        let merged = merge_warm_order(vec![3, 1, 0, 3], vec![2, 3], vec![2, 4, 5]);
        assert_eq!(merged, vec![3, 1, 2, 4, 5], "库内优先且去重保序");
        let huge: Vec<u64> = (1..=(WARM_MAX_SIDS as u64 + 50)).collect();
        assert_eq!(merge_warm_order(huge, vec![], vec![]).len(), WARM_MAX_SIDS);
    }

    /// 分页合并：跨页按 e 去重、排序；重复页不产生新条目。
    #[test]
    fn ep_pages_merge_dedup_sort_and_no_new() {
        let p1 = parse_eps(&[
            json!({"ep": 2.0, "name": "b", "airdate": "2024-01-02"}),
            json!({"ep": 1.0, "name": "a", "airdate": "2024-01-01"}),
        ]);
        let p2 = parse_eps(&[
            json!({"ep": 2.0, "name": "dup", "airdate": "2024-01-02"}),
            json!({"ep": 3.0, "name": "c", "airdate": "2099-01-01"}),
        ]);
        let mut acc = Vec::new();
        let mut seen = HashSet::new();
        assert!(merge_page_eps(&mut acc, &mut seen, &p1));
        assert!(merge_page_eps(&mut acc, &mut seen, &p2));
        let es: Vec<u64> = acc.iter().filter_map(|v| v["e"].as_u64()).collect();
        assert_eq!(es, vec![1, 2, 3], "合并后去重且升序");
        assert_eq!(acc[1]["name"], json!("b"), "重复集号保留先到的");
        assert!(!merge_page_eps(&mut acc, &mut seen, &p2), "全重复页返回无新增");
        assert_eq!(acc.len(), 3);
    }

    /// 分页终止条件表驱动：不满一页/空页/覆盖 total 停止；满页且未覆盖才翻页。
    #[test]
    fn ep_page_next_offset_termination_table() {
        let cases: &[(usize, usize, u64, Option<usize>)] = &[
            (100, 0, 170, Some(100)),
            (100, 100, 170, None), // 100+100>=170
            (70, 100, 170, None),  // 不满一页
            (100, 0, 100, None),   // 一页即覆盖 total
            (100, 0, 0, Some(100)), // total 缺失：满页继续
            (0, 0, 170, None),      // 空页
            (99, 0, 0, None),
            (100, 100, 0, Some(200)),
        ];
        for &(len, off, total, want) in cases {
            assert_eq!(
                next_page_offset(len, off, total),
                want,
                "len={len} off={off} total={total}"
            );
        }
        // 页数安全阀：最多 20 页
        assert_eq!(EP_MAX_PAGES, 20);
    }

    /// aired 只数 date 非空且 <= today 的最大集号。
    #[test]
    fn aired_from_eps_respects_today_and_empty_date() {
        let eps = parse_eps(&[
            json!({"ep": 1.0, "name": "a", "airdate": "2024-01-01"}),
            json!({"ep": 2.0, "name": "b", "airdate": "2024-06-01"}),
            json!({"ep": 3.0, "name": "c", "airdate": "2099-01-01"}),
            json!({"ep": 4.0, "name": "d", "airdate": null}),
        ]);
        assert_eq!(aired_from_eps(&eps, "2024-12-31"), 2);
        assert_eq!(aired_from_eps(&eps, "2024-01-01"), 1);
        assert_eq!(aired_from_eps(&[], "2024-12-31"), 0);
    }

    /// 缓存版本：v1/无版本 entries 作废（保留 resolve），v2 正常读取；backfill 拒收 v1。
    #[test]
    fn old_cache_version_invalidates_entries_keeps_resolve() {
        let v1 = json!({
            "version": 1,
            "entries": {"sid:202880": {"at": 100, "value": {"ok": true, "sid": 202880, "aired": 100, "total": 100, "eps": []}}},
            "resolve": {"D:/a|b": 202880}
        });
        let (c1, r1) = parse_aired_doc(&v1, 100);
        assert!(c1.is_empty(), "v1 截断缓存必须作废重新拉取");
        assert_eq!(r1.get("D:/a|b"), Some(&202_880), "resolve 映射保留");
        assert!(disk_fresh_entry(&v1, "sid:202880", 100).is_none(), "磁盘回填拒收 v1");

        let nover = json!({"entries": {"sid:1": {"at": 100, "value": {"ok": true}}}, "resolve": {}});
        assert!(parse_aired_doc(&nover, 100).0.is_empty(), "无版本字段按旧缓存作废");

        let mut cache: HashMap<AiredKey, AiredEntry> = HashMap::new();
        cache.insert(
            "sid:202880".to_string(),
            AiredEntry {
                at: Instant::now(),
                value: json!({"ok": true, "sid": 202880, "aired": 170, "total": 170}),
                failed_at: None,
            },
        );
        let doc = build_aired_doc(&cache, &HashMap::new(), 100);
        assert_eq!(doc["version"], json!(AIRED_CACHE_VERSION));
        let (c2, _) = parse_aired_doc(&doc, 100);
        assert_eq!(c2.get("sid:202880").map(|e| e.value["total"].clone()), Some(json!(170)));
        assert!(disk_fresh_entry(&doc, "sid:202880", 100).is_some());
    }
}
