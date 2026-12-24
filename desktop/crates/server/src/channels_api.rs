//! `/api/channels` —— 设置页「多仓库」的读与存。
//!
//! 三条规矩（都是被坑出来的，别改成"更聪明"的）：
//! 1. **打码值 / 留空 = 不改动**：界面拿到 `abc123…wxyz`，原样送回来表示"我没动它"，
//!    这里凭 `…` 认出来，保留磁盘上的真密钥。
//! 2. **key 是主键**：它是 `channelRules` 与账本里的引用，改了等于新建一条。
//! 3. **还有书挂在这个库上就不许删**：删了那些书就再也取不回来。
//!
//! 另外 `main` 的三件套要同步回旧键（`tgChannelId/tgBotToken/workersBase`）——
//! 向导、自检、老前端都还在读它们。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use mh_core::paths::norm_path;
use mh_core::store::{is_masked, mask_secret, S3_FIELDS, SECRET_FIELDS, TG_FIELDS};

use crate::state::AppState;

use mh_core::store::s;

/// `POST /api/channels/default {key}` —— 切换默认上传库（没匹配分类规则的书都进它）。
/// 同时清掉 `runStore` 的旧手动选择，避免上次记住的库继续压过默认库。
pub async fn post_default_store(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let key = s(body.get("key")).trim().to_string();
    if key.is_empty() {
        return crate::json_fail("缺少库 key");
    }
    let rows = state.store.stores();
    if !rows.iter().any(|r| s(r.get("key")) == key) {
        return crate::json_fail(format!("库不存在：{key}"));
    }
    let mut patch = Map::new();
    patch.insert("defaultStore".into(), json!(key));
    patch.insert("runStore".into(), json!(""));
    state.store.save_config(&patch);
    axum::Json(json!({ "ok": true, "defaultKey": key })).into_response()
}

static TIDY_BUSY: AtomicBool = AtomicBool::new(false);

struct TidyGuard;

impl Drop for TidyGuard {
    fn drop(&mut self) {
        TIDY_BUSY.store(false, Ordering::Release);
    }
}

fn tidy_begin() -> Option<TidyGuard> {
    if TIDY_BUSY
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        Some(TidyGuard)
    } else {
        None
    }
}

/// 队列里只要还有待跑/运行中的搬家任务，就拒绝再建新仓库（防重复点出一堆孤儿库）。
fn tidy_has_active_move(state: &AppState) -> bool {
    let snap = state.queue.snapshot();
    let Some(items) = snap.get("items").and_then(Value::as_array) else {
        return false;
    };
    items.iter().any(|it| {
        it.get("move").and_then(Value::as_bool).unwrap_or(false)
            && matches!(s(it.get("status")).as_str(), "pending" | "running")
    })
}

fn tidy_queue_paths(state: &AppState) -> HashSet<String> {
    let snap = state.queue.snapshot();
    snap.get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|it| {
                    let p = s(it.get("path"));
                    if p.is_empty() {
                        None
                    } else {
                        Some(norm_path(&p))
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn tidy_paths(state: &AppState, from: &str) -> (Vec<String>, Map<String, Value>) {
    let mut paths: Vec<String> = Vec::new();
    let mut titles = Map::new();
    for rec in state.index.all() {
        if s(rec.get("store")) != from {
            continue;
        }
        let has_pages = rec
            .get("pageFiles")
            .and_then(Value::as_object)
            .map(|m| !m.is_empty())
            .unwrap_or(false);
        if !has_pages {
            continue;
        }
        let path = s(rec.get("path"));
        if path.is_empty() {
            continue;
        }
        let title = {
            let t = s(rec.get("title"));
            if t.is_empty() { "未命名".to_string() } else { t }
        };
        titles.insert(path.clone(), json!(title));
        paths.push(path);
    }
    (paths, titles)
}

/// `POST /api/channels/tg_tidy` —— 新建同 Bot 的新 TG 频道库，并把旧库里的书全部搬过去。
///
/// 只支持「沿用旧仓库的 Bot Token / Worker 地址」：换 Bot 会让旧 file_id 失效。
pub async fn post_tg_tidy(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let Some(_guard) = tidy_begin() else {
        return crate::json_fail("已有整理任务正在进行");
    };
    if tidy_has_active_move(&state) {
        return crate::json_fail("已有整理任务正在进行");
    }
    let cfg = state.config();
    let from = match tidy_source_key(&state, &body) {
        Ok(v) => v,
        Err(e) => return crate::json_fail(e),
    };
    let Some(old) = state.store.store(&from) else {
        return crate::json_fail(format!("旧仓库不存在：{from}"));
    };
    if s(old.get("provider")) != "telegram" {
        return crate::json_fail("只能整理 Telegram 仓库");
    }
    let chat_id = s(body.get("chatId")).trim().to_string();
    if chat_id.is_empty() {
        return crate::json_fail("请填写新频道 ID（-100… 或 @频道名）");
    }
    if chat_id == s(old.get("chatId")) {
        return crate::json_fail("新频道不能和旧仓库是同一个频道");
    }
    let token = s(old.get("botToken"));
    if token.is_empty() {
        return crate::json_fail("旧仓库没有 Bot Token，无法沿用同一个 Bot");
    }
    let workers = {
        let w = s(old.get("workersBase"));
        if w.is_empty() { s(cfg.get("workersBase")) } else { w }
    };
    if workers.trim().is_empty() {
        return crate::json_fail("旧仓库没配 Worker 出图地址，搬过去页面会全是坏图");
    }
    if let Err(e) = tidy_check_admin(&state, &cfg, &from, &chat_id).await {
        return crate::json_fail(e);
    }
    let rows = state.store.stores();
    let key = tidy_new_key(&rows);
    let label = {
        let l = s(body.get("label")).trim().to_string();
        if l.is_empty() { "TG 相册库".to_string() } else { l }
    };
    let mut new_row = Map::new();
    new_row.insert("key".into(), json!(key));
    new_row.insert("label".into(), json!(label));
    new_row.insert("provider".into(), json!("telegram"));
    new_row.insert("kind".into(), json!("pages"));
    new_row.insert("chatId".into(), json!(chat_id));
    new_row.insert("botToken".into(), json!(token));
    new_row.insert("workersBase".into(), json!(workers));
    let mut all: Vec<Value> = rows.into_iter().map(Value::Object).collect();
    all.push(Value::Object(new_row));
    let (paths, titles) = tidy_paths(&state, &from);
    let total = paths.len();
    let before = tidy_queue_paths(&state);
    let fresh: Vec<String> = paths
        .iter()
        .filter(|p| !before.contains(&norm_path(p)))
        .cloned()
        .collect();
    let expected = fresh.len();
    let mut cfg_add = cfg.clone();
    cfg_add.insert("stores".into(), Value::Array(all.clone()));
    let added = state.queue.add_move(&paths, &titles, &key, &cfg_add);
    if added != expected {
        state.queue.remove(&fresh);
        return crate::json_fail(format!(
            "整理任务入队失败：成功 {added} / 预期 {expected}，新仓库未保存"
        ));
    }
    let mut patch = Map::new();
    patch.insert("stores".into(), Value::Array(all));
    patch.insert("defaultStore".into(), json!(key));
    patch.insert("runStore".into(), json!(""));
    state.store.save_config(&patch);
    let started = if added > 0 {
        state.queue.start(Arc::clone(&state))
    } else {
        false
    };
    axum::Json(json!({
        "ok": true,
        "storeKey": key,
        "label": label,
        "total": total,
        "added": added,
        "skipped": total - added,
        "started": started,
        "defaultStore": key,
        "defaultChanged": true,
        "paths": paths,
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

fn tidy_source_key(state: &AppState, body: &Map<String, Value>) -> Result<String, String> {
    let want = s(body.get("from")).trim().to_string();
    if !want.is_empty() {
        return Ok(want);
    }
    let rows = state.store.stores();
    rows.iter()
        .find(|r| s(r.get("provider")) == "telegram" && !s(r.get("botToken")).is_empty())
        .map(|r| s(r.get("key")))
        .ok_or_else(|| "没有可用的 Telegram 仓库".to_string())
}

async fn tidy_check_admin(
    state: &Arc<AppState>,
    cfg: &Map<String, Value>,
    from: &str,
    chat_id: &str,
) -> Result<(), String> {
    let drv = state
        .cloud
        .driver(cfg, from)
        .await
        .map_err(|e| format!("旧仓库现在用不了：{e}"))?;
    let Some(cli) = drv.tg_client() else {
        return Err("旧仓库没有 Telegram 客户端".to_string());
    };
    let me = cli.get_me().await.map_err(|e| format!("查机器人身份失败：{e}"))?;
    let bot_id = me.get("id").and_then(Value::as_i64).unwrap_or(0);
    if bot_id <= 0 {
        return Err("查不到机器人 ID，无法确认新频道管理员身份".to_string());
    }
    cli.get_chat(chat_id)
        .await
        .map_err(|_| "找不到新频道：请确认频道 ID 正确，且已把机器人设为管理员".to_string())?;
    let mem = cli
        .get_chat_member(chat_id, bot_id)
        .await
        .map_err(|e| format!("查新频道管理员身份失败：{e}"))?;
    let st = s(mem.get("status"));
    if st != "administrator" && st != "creator" {
        return Err("机器人不是新频道管理员：请在频道设置里设为管理员并开启「发送消息」".to_string());
    }
    Ok(())
}

fn tidy_new_key(rows: &[Map<String, Value>]) -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut key = format!("tg_album_{secs}");
    let mut n = 2u32;
    while rows.iter().any(|r| s(r.get("key")) == key) {
        key = format!("tg_album_{secs}_{n}");
        n += 1;
    }
    key
}

fn channels_body(state: &AppState) -> Value {
    let cfg = state.config();
    let channels: Vec<Value> = state
        .store
        .stores()
        .into_iter()
        .map(|mut r| {
            for f in SECRET_FIELDS {
                if let Some(v) = r.get(*f).and_then(Value::as_str) {
                    r.insert((*f).to_string(), json!(mask_secret(v)));
                }
            }
            Value::Object(r)
        })
        .collect();
    json!({
        "ok": true,
        "channels": channels,
        "defaultKey": crate::cloud::default_key(&cfg),
        "channelRules": cfg.get("channelRules").cloned().unwrap_or(json!({})),
        "apiBase": cfg
            .get("tgApiBase")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("https://api.telegram.org"),
    })
}

/// `GET /api/channels` —— 密钥只出打码值。
pub async fn get_channels(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(channels_body(&state)).into_response()
}

/// `POST /api/channels` —— 保存整份库列表（含删除与分类规则）。
pub async fn post_channels(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    // 旧调用方（只发 id / apiBase / token）：保留原语义，别让老脚本炸
    if !body.contains_key("channels") {
        legacy_save(&state, &body);
        return get_channels(State(state)).await;
    }
    let Some(incoming) = body.get("channels").and_then(Value::as_array) else {
        return crate::json_fail("channels 必须是数组");
    };
    let cur: HashMap<String, Map<String, Value>> = state
        .store
        .stores()
        .into_iter()
        .map(|r| (s(r.get("key")), r))
        .collect();
    let out = match build_rows(incoming, &cur) {
        Ok(v) => v,
        Err(e) => return crate::json_fail(e),
    };
    if out.is_empty() {
        return crate::json_fail("至少要留一个库（全删了就没有地方存图了）");
    }
    let kept: HashSet<String> = out
        .iter()
        .filter_map(|r| r.get("key").and_then(Value::as_str).map(str::to_string))
        .collect();

    let want_del: Vec<String> = body
        .get("delete")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    if let Err(e) = check_deletions(&state, &kept, &want_del) {
        return crate::json_fail(e);
    }

    let (rules, dropped) = build_rules(body.get("channelRules"), &kept);
    let default = pick_default(&state, &body, &kept, &out);
    state
        .store
        .save_config(&sync_patch(&out, rules, default));

    let mut res = channels_body(&state);
    if let Some(o) = res.as_object_mut() {
        if !dropped.is_empty() {
            o.insert("droppedRules".into(), Value::Array(dropped));
        }
        let no_base = out.iter().any(|r| {
            r.get("provider").and_then(Value::as_str) == Some("s3")
                && s(r.get("publicBase")).is_empty()
        });
        if no_base {
            o.insert(
                "note".into(),
                json!("有 S3 库没填「公开访问地址」，建阅读页时会报错（图没有公开地址）"),
            );
        }
    }
    axum::Json(res).into_response()
}

/// 老调用方：只发 id / apiBase / token 时改旧键。
fn legacy_save(state: &AppState, body: &Map<String, Value>) {
    let mut patch = Map::new();
    if body.contains_key("id") || body.contains_key("channel") {
        let a = s(body.get("id"));
        let v = if a.is_empty() { s(body.get("channel")) } else { a };
        patch.insert("tgChannelId".into(), json!(v));
    }
    if body.contains_key("apiBase") {
        patch.insert("tgApiBase".into(), json!(s(body.get("apiBase"))));
    }
    if body.contains_key("token") {
        patch.insert("tgBotToken".into(), json!(s(body.get("token"))));
    }
    if !patch.is_empty() {
        state.store.save_config(&patch);
    }
}

/// 前端每一条 → 落到配置里的一行（密钥打码/留空保留旧值）。
fn build_rows(
    incoming: &[Value],
    cur: &HashMap<String, Map<String, Value>>,
) -> Result<Vec<Value>, String> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for e in incoming {
        let Some(e) = e.as_object() else { continue };
        let key = s(e.get("key"));
        if key.is_empty() {
            return Err("有频道的 key 是空的，先填上".into());
        }
        if !seen.insert(key.clone()) {
            return Err(format!("频道 key 重复：{key}"));
        }
        let old = cur.get(&key).cloned().unwrap_or_default();
        let provider = {
            let a = s(e.get("provider"));
            let p = if a.is_empty() { s(old.get("provider")) } else { a };
            if p == "s3" { "s3" } else { "telegram" }
        };
        let label = {
            let l = s(e.get("label"));
            if l.is_empty() { key.clone() } else { l }
        };
        let mut row = Map::new();
        row.insert("key".into(), json!(key));
        row.insert("label".into(), json!(label));
        row.insert("provider".into(), json!(provider));
        row.insert(
            "kind".into(),
            json!(if s(e.get("kind")) == "files" { "files" } else { "pages" }),
        );
        let fields = if provider == "s3" { S3_FIELDS } else { TG_FIELDS };
        for f in fields {
            let mut v = s(e.get(*f));
            if SECRET_FIELDS.contains(f) && (v.is_empty() || is_masked(&v)) {
                v = s(old.get(*f)); // 打码/留空 = 不改动
            }
            row.insert((*f).to_string(), json!(v));
        }
        if provider == "s3" {
            let r = s(row.get("region"));
            row.insert(
                "region".into(),
                json!(if r.is_empty() { "auto".to_string() } else { r }),
            );
            let prefix = row
                .get("prefix")
                .and_then(Value::as_str)
                .unwrap_or("mh")
                .trim_matches('/')
                .to_string();
            row.insert(
                "prefix".into(),
                json!(if prefix.is_empty() { "mh".to_string() } else { prefix }),
            );
            let q = e
                .get("quotaGB")
                .or_else(|| old.get("quotaGB"))
                .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|x| x.parse().ok())))
                .unwrap_or(0.0);
            row.insert("quotaGB".into(), json!(q));
        }
        out.push(Value::Object(row));
    }
    Ok(out)
}

/// 删除前拦"库里还有书"的：删了记录就再也取不回来。
fn check_deletions(
    state: &AppState,
    kept: &HashSet<String>,
    want: &[String],
) -> Result<(), String> {
    for key in want {
        if kept.contains(key) {
            continue;
        }
        let n = state
            .index
            .all()
            .iter()
            .filter(|rec| s(rec.get("store")) == *key)
            .count();
        if n > 0 {
            return Err(format!(
                "库「{key}」里还有 {n} 本书的记录，先把它们「删除记录」再删这个库"
            ));
        }
    }
    Ok(())
}

/// 分类规则：指向不存在的库就丢掉，并如实报告（静默丢 = 用户以为存上了）。
fn build_rules(
    rules_in: Option<&Value>,
    kept: &HashSet<String>,
) -> (Map<String, Value>, Vec<Value>) {
    let mut rules = Map::new();
    let mut dropped = Vec::new();
    if let Some(r_in) = rules_in.and_then(Value::as_object) {
        for (cat, key) in r_in {
            let cat = cat.trim();
            let key = s(Some(key));
            if cat.is_empty() {
                continue;
            }
            if kept.contains(&key) {
                rules.insert(cat.to_string(), json!(key));
            } else {
                dropped.push(json!({"category": cat, "channel": key}));
            }
        }
    }
    (rules, dropped)
}

fn pick_default(
    state: &AppState,
    body: &Map<String, Value>,
    kept: &HashSet<String>,
    out: &[Value],
) -> String {
    let mut default = s(body.get("defaultKey"));
    if default.is_empty() {
        default = crate::cloud::default_key(&state.config());
    }
    if !kept.contains(&default) {
        default = out
            .first()
            .and_then(|r| r.get("key"))
            .and_then(Value::as_str)
            .unwrap_or("main")
            .to_string();
    }
    default
}

/// 落盘补丁：`main` 的三件套同步回旧键（向导/自检/老前端都还在读）。
fn sync_patch(
    out: &[Value],
    rules: Map<String, Value>,
    default: String,
) -> Map<String, Value> {
    let mut patch = Map::new();
    patch.insert("stores".into(), Value::Array(out.to_vec()));
    patch.insert("channelRules".into(), Value::Object(rules));
    patch.insert("defaultStore".into(), json!(default));
    if let Some(main) = out.iter().find(|r| {
        r.get("key").and_then(Value::as_str) == Some("main")
            && r.get("provider").and_then(Value::as_str) == Some("telegram")
    }) {
        for (dst, src) in [
            ("tgChannelId", "chatId"),
            ("tgBotToken", "botToken"),
            ("workersBase", "workersBase"),
        ] {
            patch.insert(dst.into(), main.get(src).cloned().unwrap_or(json!("")));
        }
    }
    patch
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use std::path::PathBuf;

    fn state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let d = std::env::temp_dir().join(format!("mh-chan-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(
            d.join("config.json"),
            serde_json::to_vec(&json!({
                "stores": [
                    {"key": "main", "label": "TG", "provider": "telegram",
                     "chatId": "-100", "botToken": "1234567890123", "workersBase": "https://w/i"},
                    {"key": "cloud", "label": "R2", "provider": "s3",
                     "endpoint": "https://e.r2.cloudflarestorage.com", "region": "auto",
                     "bucket": "b", "accessKey": "A".repeat(32), "secretKey": "SECRETKEY",
                     "prefix": "mh", "publicBase": "https://pub.example.com"}
                ],
                "defaultStore": "main"
            }))
            .unwrap(),
        )
        .unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            d.clone(),
            Arc::new(NullHost),
            Hub::real());
        (st, d)
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap_or_default();
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    }

    #[tokio::test]
    async fn default_store_can_be_switched_and_clears_run_override() {
        let (st, d) = state("defswitch");
        let mut old = Map::new();
        old.insert("runStore".into(), json!("main"));
        st.store.save_config(&old);
        let mut body = Map::new();
        body.insert("key".into(), json!("cloud"));
        let v = body_json(post_default_store(State(Arc::clone(&st)), axum::Json(body)).await).await;
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["defaultKey"], "cloud");
        assert_eq!(st.store.default_store(), "cloud");
        assert_eq!(s(st.store.config().get("runStore")), "", "旧 runStore 要清掉");
        let mut bad = Map::new();
        bad.insert("key".into(), json!("nope"));
        let v = body_json(post_default_store(State(Arc::clone(&st)), axum::Json(bad)).await).await;
        assert_eq!(v["ok"], false, "{v}");
        assert_eq!(st.store.default_store(), "cloud", "不存在的库不能改默认");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn tg_tidy_rejects_while_another_move_is_active() {
        let (st, d) = state("tidyrun");
        let cfg = st.config();
        let path = r"D:\lib\bookA".to_string();
        let added = st.queue.add_move(&[path], &Map::new(), "main", &cfg);
        assert_eq!(added, 1);
        let mut body = Map::new();
        body.insert("from".into(), json!("main"));
        body.insert("chatId".into(), json!("-100999"));
        let v = body_json(post_tg_tidy(State(Arc::clone(&st)), axum::Json(body)).await).await;
        assert_eq!(v["ok"], json!(false), "{v}");
        assert!(s(v.get("error")).contains("已有整理任务正在进行"), "{v}");
        assert_eq!(st.store.stores().len(), 2, "已有整理任务时不能新建孤儿仓库");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn tg_tidy_rejects_bad_input_before_network() {
        let (st, d) = state("tidycheck");
        let mut empty_chat = Map::new();
        empty_chat.insert("chatId".into(), json!(""));
        let v = body_json(post_tg_tidy(State(Arc::clone(&st)), axum::Json(empty_chat)).await).await;
        assert_eq!(v["ok"], json!(false));

        let mut same_chat = Map::new();
        same_chat.insert("from".into(), json!("main"));
        same_chat.insert("chatId".into(), json!("-100"));
        let v = body_json(post_tg_tidy(State(Arc::clone(&st)), axum::Json(same_chat)).await).await;
        assert_eq!(v["ok"], json!(false));
        assert!(s(v.get("error")).contains("同一个频道"), "{v}");

        let mut not_tg = Map::new();
        not_tg.insert("from".into(), json!("cloud"));
        not_tg.insert("chatId".into(), json!("-100999"));
        let v = body_json(post_tg_tidy(State(Arc::clone(&st)), axum::Json(not_tg)).await).await;
        assert_eq!(v["ok"], json!(false));
        assert!(s(v.get("error")).contains("Telegram"), "{v}");
        assert_eq!(st.store.stores().len(), 2, "失败时不能多出半成品库");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn get_masks_secrets_only() {
        let (st, d) = state("get");
        let v = body_json(get_channels(State(st)).await).await;
        let rows = v["channels"].as_array().unwrap();
        let main = rows.iter().find(|r| r["key"] == "main").unwrap();
        assert!(main["botToken"].as_str().unwrap().contains('…'));
        assert_eq!(main["chatId"], "-100", "非密钥字段要原样");
        let cloud = rows.iter().find(|r| r["key"] == "cloud").unwrap();
        assert!(cloud["secretKey"].as_str().unwrap().contains('…'));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn masked_or_empty_secret_keeps_disk_value() {
        let (st, d) = state("keep");
        let mut body = Map::new();
        body.insert(
            "channels".into(),
            json!([
                {"key": "main", "label": "改个名字", "provider": "telegram",
                 "chatId": "-100", "botToken": "12345…0123", "workersBase": "https://w/i"},
                {"key": "cloud", "provider": "s3", "bucket": "b", "secretKey": "",
                 "endpoint": "https://e", "publicBase": "https://pub.example.com"}
            ]),
        );
        let v = body_json(post_channels(State(Arc::clone(&st)), axum::Json(body)).await).await;
        assert_eq!(v["ok"], true, "{v}");
        let cfg = st.config();
        let rows = cfg["stores"].as_array().unwrap();
        let main = rows.iter().find(|r| r["key"] == "main").unwrap();
        assert_eq!(main["label"], "改个名字");
        assert_eq!(main["botToken"], "1234567890123", "打码值不许覆盖真 token");
        let cloud = rows.iter().find(|r| r["key"] == "cloud").unwrap();
        assert_eq!(cloud["secretKey"], "SECRETKEY", "留空 = 不改动");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn cannot_delete_store_that_still_has_books() {
        let (st, d) = state("del");
        let mut rec = Map::new();
        rec.insert("store".into(), json!("cloud"));
        st.index.put("F:/lib/a", rec).unwrap();
        let mut body = Map::new();
        body.insert(
            "channels".into(),
            json!([{"key": "main", "provider": "telegram", "chatId": "-100", "botToken": "t"}]),
        );
        body.insert("delete".into(), json!(["cloud"]));
        let v = body_json(post_channels(State(Arc::clone(&st)), axum::Json(body)).await).await;
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap().contains("还有 1 本书"), "{v}");
        // 没书的库可以删
        let mut body = Map::new();
        body.insert(
            "channels".into(),
            json!([{"key": "main", "provider": "telegram", "chatId": "-100", "botToken": "t"}]),
        );
        body.insert("delete".into(), json!(["cloud"]));
        st.index.remove("F:/lib/a").unwrap();
        let v = body_json(post_channels(State(Arc::clone(&st)), axum::Json(body)).await).await;
        assert_eq!(v["ok"], true, "{v}");
        assert!(v["channels"].as_array().unwrap().iter().all(|r| r["key"] != "cloud"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn rules_to_missing_store_are_dropped_and_reported() {
        let (st, d) = state("rules");
        let mut body = Map::new();
        body.insert(
            "channels".into(),
            json!([{"key": "main", "provider": "telegram", "chatId": "-100", "botToken": "t"}]),
        );
        body.insert("channelRules".into(), json!({"科幻": "cloud", "日常": "main"}));
        let v = body_json(post_channels(State(Arc::clone(&st)), axum::Json(body)).await).await;
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["channelRules"]["日常"], "main");
        assert!(v["channelRules"].get("科幻").is_none());
        assert_eq!(v["droppedRules"][0]["category"], "科幻");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn empty_channels_is_refused() {
        let (st, d) = state("empty");
        let mut body = Map::new();
        body.insert("channels".into(), json!([]));
        let v = body_json(post_channels(State(Arc::clone(&st)), axum::Json(body)).await).await;
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap().contains("至少要留一个库"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
