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
use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use mh_core::store::{is_masked, mask_secret, S3_FIELDS, SECRET_FIELDS, TG_FIELDS};

use crate::state::AppState;

use mh_core::store::s;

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
        "defaultKey": state.store.default_store(),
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
        default = state.store.default_store();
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
