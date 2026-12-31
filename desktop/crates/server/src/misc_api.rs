//! 基础杂项端点：状态心跳、界面偏好、背景图、生成页书单、继续阅读、开外链。
//!
//! 这批端点的共同点：前端**每一页都在用**，缺了就会到处报错。
//! 形状保持稳定，别自创字段。
//!
//! 三条边界：
//! 1. `openurl` 只放行 http/https —— 这**不是**通用 shell 通道（页面会加载在线源的 HTML）。
//! 2. 背景图契约是 JSON `{dataUrl}`，不是文件流（前端直接塞 CSS）。
//! 3. `manga` 不传 root 时回落到设置里的 mangaRoot（生成页平时就不传）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use serde_json::{json, Map, Value};

use mh_core::roots;

use crate::library_service::root_of;
use crate::state::AppState;

use mh_core::store::s;

/// `GET /api/status` —— 前端 700ms 一次的轮询心跳。
pub async fn get_status(State(state): State<Arc<AppState>>) -> Response {
    let q = state.queue.snapshot();
    let num = |k: &str| q.get(k).and_then(Value::as_u64).unwrap_or(0);
    axum::Json(json!({
        "platform": "windows",
        // 网页版（`mh-server`）为 true：前端据此决定"播放交给浏览器"而不是内嵌面板。
        // 用宿主的 `kind()` 而不是猜端口/UA —— 桌面壳也是同一个 HTTP 服务。
        "web": state.host.kind() == crate::host::HostKind::Web,
        "running": q.get("running").and_then(Value::as_bool).unwrap_or(false),
        "done": num("done"),
        "total": num("total"),
        // 现版这里是**字符串**（最后一条错误说明），不是条数
        "error": "",
        "message": q.get("message").cloned().unwrap_or(json!("")),
        // 下载到本地是另一条流水线：真快照，字段与现版 downloads.snapshot 一致
        "download": state.downloads.snapshot(),
        // 内存回收状态：后台线程的空闲回收（口径见 mh_core::memtrim）
        "mem": mh_core::memtrim::snapshot(),
    }))
    .into_response()
}

const PREF_KEYS: [&str; 3] = ["folder", "libView", "thumbSize"];

/// `GET /api/ui_pref` —— 界面偏好（就是 config 里那几个键，不是另一份存储）。
pub async fn get_ui_pref(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config();
    let mut out = Map::new();
    out.insert("ok".into(), json!(true));
    for k in PREF_KEYS {
        out.insert(k.into(), cfg.get(k).cloned().unwrap_or(Value::Null));
    }
    axum::Json(Value::Object(out)).into_response()
}

/// `POST /api/ui_pref {folder?, libView?, thumbSize?}` —— 合并写入。
pub async fn post_ui_pref(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let mut patch = Map::new();
    for k in PREF_KEYS {
        if let Some(v) = body.get(k) {
            patch.insert(k.to_string(), v.clone());
        }
    }
    if patch.is_empty() {
        return get_ui_pref(State(state)).await;
    }
    state.store.save_config(&patch);
    state.sync.mark_dirty(false);
    get_ui_pref(State(state)).await
}

fn bg_path(state: &AppState) -> PathBuf {
    state.data_dir.join("bg.jpg")
}

/// `GET /api/bg` —— 背景图（`{dataUrl}`；没有就是空串，不是 404）。
pub async fn get_bg(State(state): State<Arc<AppState>>) -> Response {
    let p = bg_path(&state);
    let Ok(raw) = std::fs::read(&p) else {
        return axum::Json(json!({"dataUrl": ""})).into_response();
    };
    if raw.is_empty() {
        return axum::Json(json!({"dataUrl": ""})).into_response();
    }
    let mime = crate::mime::sniff(&raw).unwrap_or("image/jpeg");
    /* 直接拼 JSON 字节串：避免 b64 String + format! + json! Value + 序列化 的多份整图拷贝。 */
    let mut out = String::with_capacity(24 + mime.len() + ((raw.len() + 2) / 3) * 4);
    out.push_str("{\"dataUrl\":\"data:");
    out.push_str(mime);
    out.push_str(";base64,");
    base64::engine::general_purpose::STANDARD.encode_string(&raw, &mut out);
    out.push_str("\"}");
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        out,
    )
        .into_response()
}

/// `POST /api/bg {dataUrl}` —— 存 / 清背景图（空串 = 恢复出厂）。
pub async fn post_bg(
    State(state): State<Arc<AppState>>,
    axum::Json(mut body): axum::Json<Map<String, Value>>,
) -> Response {
    let data_url = s(body.get("dataUrl"));
    let p = bg_path(&state);
    if data_url.is_empty() {
        if p.is_file() {
            if let Err(e) = std::fs::remove_file(&p) {
                return axum::Json(json!({"ok": false, "error": e.to_string()})).into_response();
            }
        }
        return axum::Json(json!({"ok": true, "dataUrl": ""})).into_response();
    }
    let Some((head, payload)) = data_url.split_once(',') else {
        return axum::Json(json!({"ok": false, "error": "dataUrl 不是 base64 图片"}))
            .into_response();
    };
    if !head.contains("base64") {
        return axum::Json(json!({"ok": false, "error": "dataUrl 不是 base64 图片"}))
            .into_response();
    }
    let raw = match base64::engine::general_purpose::STANDARD.decode(payload) {
        Ok(v) => v,
        Err(e) => {
            return axum::Json(json!({"ok": false, "error": format!("解码失败：{e}")}))
                .into_response()
        }
    };
    if raw.is_empty() {
        return axum::Json(json!({"ok": false, "error": "图片是空的"})).into_response();
    }
    // 背景图会整张塞进 CSS（每次启动都读），别让一个几十 MB 的图把内存和首屏拖死
    if raw.len() > 20 * 1024 * 1024 {
        return axum::Json(json!({"ok": false, "error": "背景图太大（上限 20MB）"}))
            .into_response();
    }
    let img = match crate::mime::sniff(&raw) {
        Some(_) => raw,
        None => {
            return axum::Json(json!({"ok": false, "error": "这不是图片"}))
                .into_response()
        }
    };
    if let Err(e) = mh_core::atomic::atomic_bytes(&p, &img) {
        return axum::Json(json!({"ok": false, "error": format!("写盘失败：{e}")}))
            .into_response();
    }
    /* 复用请求里已解析的 Map 回包：不再把整段 dataUrl 字符串克隆进新的 JSON 树。 */
    let bytes = img.len();
    body.insert("ok".into(), json!(true));
    body.insert("bytes".into(), json!(bytes));
    axum::Json(Value::Object(body)).into_response()
}

/// `GET /api/manga?root=&merge=` —— 扫目录列书（生成页用）。
pub async fn get_manga(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let cfg = state.config();
    let root = params
        .get("root")
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .or_else(|| {
            cfg.get("mangaRoot")
                .and_then(Value::as_str)
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty())
        })
        .unwrap_or_default();
    if root.is_empty() {
        return axum::Json(json!({"books": [], "root": "", "rootWarn": "还没设置漫画库目录"}))
            .into_response();
    }
    let rp = PathBuf::from(&root);
    let warn = roots::reject_reason(&root).unwrap_or_default();
    if !rp.is_dir() {
        return axum::Json(json!({"books": [], "root": root, "rootWarn": "这个目录不存在"}))
            .into_response();
    }
    let svc = Arc::clone(&state.library);
    let rp2 = rp.clone();
    let snap = tokio::task::spawn_blocking(move || svc.snapshot(&rp2, true)).await;
    let books = match snap {
        Ok(s) => serde_json::to_value(&*s.books).unwrap_or(Value::Array(Vec::new())),
        Err(e) => {
            state.note_error(format!("扫描目录失败（{root}）：{e}"));
            Value::Array(Vec::new())
        }
    };
    axum::Json(json!({"books": books, "root": root, "rootWarn": warn})).into_response()
}

/// `GET /api/reading/resume` —— 左栏「继续阅读」（最近在读，最多 50 本）。
pub async fn get_reading_resume(State(state): State<Arc<AppState>>) -> Response {
    let pg = state.store.progress();
    let Some(map) = pg.get("progress").and_then(Value::as_object) else {
        return axum::Json(json!({"items": []})).into_response();
    };
    // 「最近在读」是查询展示概念（固定最多 50 本），与存储层保留多少本书解耦。
    const RESUME_SIDEBAR_MAX: usize = 50;
    let mut rows: Vec<(f64, String, String, Value)> = map
        .iter()
        .filter_map(|(k, v)| {
            let total = v.get("total").and_then(Value::as_u64).unwrap_or(0);
            if total == 0 {
                return None;
            }
            let at_raw = v.get("at").cloned().unwrap_or(Value::Null);
            let at_str = at_raw.as_str().map(str::to_string).unwrap_or_else(|| at_raw.to_string());
            Some((
                mh_core::clock::parse_time_ms(&at_raw),
                at_str,
                k.clone(),
                v.clone(),
            ))
        })
        .collect();
    if rows.is_empty() {
        return axum::Json(json!({"items": []})).into_response();
    }
    rows.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    // 复用书架扫描缓存（不额外扫盘）；扫不出来就不给卡片（点了也打不开）
    let cfg = state.config();
    let by_id: HashMap<String, String> = match root_of(&cfg) {
        Some(root) if root.is_dir() => {
            let svc = Arc::clone(&state.library);
            match tokio::task::spawn_blocking(move || svc.snapshot(&root, true)).await {
                Ok(snap) => snap
                    .books
                    .iter()
                    .map(|b| (b.id.to_string(), b.title.clone()))
                    .collect(),
                Err(_) => HashMap::new(),
            }
        }
        _ => HashMap::new(),
    };
    let mut items = Vec::new();
    for (_, at, bid, v) in rows {
        let Some(title) = by_id.get(&bid) else {
            continue;
        };
        items.push(json!({
            "id": bid,
            "title": title,
            "page": v.get("page").and_then(Value::as_u64).unwrap_or(0),
            "total": v.get("total").and_then(Value::as_u64).unwrap_or(0),
            "at": at,
        }));
        if items.len() >= RESUME_SIDEBAR_MAX {
            break;
        }
    }
    axum::Json(json!({"items": items})).into_response()
}

/// `POST /api/openurl {url}` —— 用系统默认浏览器开外链（只放行 http/https）。
pub async fn post_openurl(
    State(_state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let u = s(body.get("url"));
    let low = u.to_lowercase();
    if !(low.starts_with("http://") || low.starts_with("https://")) {
        return axum::Json(json!({"ok": false, "error": "只支持 http/https 链接"}))
            .into_response();
    }
    /* explorer.exe 是文件管理器，不是 URL 协议处理器：把 http(s) 丢给它，
       常常只唤起资源管理器/文档目录，浏览器并不打开（用户看到的就是「点了跳文档」）。
       rundll32 的 FileProtocolHandler 是 Windows 标准的外链入口，且参数直接透传，
       URL 里的 `&` 不会被 shell 二次解析。 */
    match std::process::Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(&u)
        .spawn()
    {
        Ok(_) => axum::Json(json!({"ok": true})).into_response(),
        Err(e) => axum::Json(json!({"ok": false, "error": e.to_string()})).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;

    fn state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let d = std::env::temp_dir().join(format!(
            "mh-misc-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            d.clone(),
            Arc::new(NullHost),
            Hub::real());
        (st, d)
    }

    /// 1×1 PNG（够 `mime::sniff` 认出 png；背景图只要求是图片）
    const PNG_1PX: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    fn png() -> Vec<u8> {
        base64::engine::general_purpose::STANDARD
            .decode(PNG_1PX)
            .unwrap()
    }

    #[tokio::test]
    async fn status_has_heartbeat_shape() {
        let (st, d) = state("status");
        let v = body_json(get_status(State(st)).await).await;
        assert_eq!(v["platform"], "windows");
        for k in ["running", "done", "total", "message", "download", "mem"] {
            assert!(v.get(k).is_some(), "缺 {k}");
        }
        assert_eq!(v["download"]["running"], false);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn ui_pref_round_trips_through_config() {
        let (st, d) = state("pref");
        let mut b = Map::new();
        b.insert("libView".into(), json!("card"));
        b.insert("bs".into(), json!("不许写")); // 不在白名单的键要忽略
        let got = body_json(post_ui_pref(State(Arc::clone(&st)), axum::Json(b)).await).await;
        assert_eq!(got["ok"], true);
        assert_eq!(got["libView"], "card");
        assert!(got.get("bs").is_none(), "白名单外的键不许进 config");
        assert_eq!(st.config().get("libView"), Some(&json!("card")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn bg_saves_and_clears() {
        let (st, d) = state("bg");
        let raw = png();
        let url = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&raw)
        );
        let mut b = Map::new();
        b.insert("dataUrl".into(), json!(url));
        let got = body_json(post_bg(State(Arc::clone(&st)), axum::Json(b)).await).await;
        assert_eq!(got["ok"], true);
        assert!(d.join("bg.jpg").is_file());
        let back = body_json(get_bg(State(Arc::clone(&st))).await).await;
        assert!(back["dataUrl"].as_str().unwrap_or("").starts_with("data:image/png"));
        // 清空 = 删文件（恢复出厂）
        let mut b = Map::new();
        b.insert("dataUrl".into(), json!(""));
        let got = body_json(post_bg(State(Arc::clone(&st)), axum::Json(b)).await).await;
        assert_eq!(got["ok"], true);
        assert!(!d.join("bg.jpg").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    fn make_book(root: &std::path::Path, name: &str) -> PathBuf {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 1..=3 {
            std::fs::write(dir.join(format!("{i:03}.png")), png()).unwrap();
        }
        dir
    }

    #[tokio::test]
    async fn manga_lists_books_from_root() {
        let (st, d) = state("manga");
        let lib = d.join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        make_book(&lib, "某漫画");
        let mut q = HashMap::new();
        q.insert("root".to_string(), lib.to_string_lossy().to_string());
        let v = body_json(get_manga(State(st), Query(q)).await).await;
        assert_eq!(v["root"], lib.to_string_lossy().as_ref());
        let books = v["books"].as_array().cloned().unwrap_or_default();
        assert_eq!(books.len(), 1, "{v}");
        assert_eq!(books[0]["title"], "某漫画");
        assert_eq!(books[0]["count"], 3);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn reading_resume_returns_latest_books() {
        let d = std::env::temp_dir().join(format!("mh-misc-resume-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let lib = d.join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        let book = make_book(&lib, "在读的那本");
        let id = mh_core::bookid::book_id_str(&book.to_string_lossy());
        std::fs::write(
            d.join("config.json"),
            serde_json::to_vec(&json!({"mangaRoot": lib.to_string_lossy()})).unwrap(),
        )
        .unwrap();
        std::fs::write(
            d.join("progress.json"),
            serde_json::to_vec(&json!({"progress": {
                id.clone(): {"page": 3, "total": 10, "at": "2026-11-22T20:00:00"}
            }}))
            .unwrap(),
        )
        .unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            d.clone(),
            Arc::new(NullHost),
            Hub::real());
        let v = body_json(get_reading_resume(State(st)).await).await;
        let items = v["items"].as_array().cloned().unwrap_or_default();
        assert_eq!(items.len(), 1, "{v}");
        assert_eq!(items[0]["id"], id);
        assert_eq!(items[0]["title"], "在读的那本");
        assert_eq!(items[0]["page"], 3);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn openurl_rejects_non_http() {
        let (st, d) = state("url");
        for bad in ["file:///C:/Windows/win.ini", "javascript:alert(1)", "C:\\x.exe"] {
            let mut b = Map::new();
            b.insert("url".into(), json!(bad));
            let got = body_json(post_openurl(State(Arc::clone(&st)), axum::Json(b)).await).await;
            assert_eq!(got["ok"], false, "{bad} 必须拒绝");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap_or_default();
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    }
}
