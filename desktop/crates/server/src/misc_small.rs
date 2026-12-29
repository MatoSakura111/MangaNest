//! 杂项小端点：归档能力 / Worker 模板 / 阅读器内存提示。
//!
//! 这几条都不出网、不动用户数据，但前端确实在调 —— 缺了就是"按钮点了没反应"。
//!
//! ⚠ 有一条纪律：**不知道就说不认识，不许猜**。
//! `restore/scan` 仍**不实现**：口径未定或功能未移植，编一个数字出去比 404 更坏。
//!
//! PKG-13 起把 `index_counts` / `library/scan` / `library/scan/cancel` /
//! `library/claim` 补齐为**真实 handler**：`index_counts` 复用账本口径
//! `mh_core::index::uploaded_count` 报真实张数；扫描/取消如实回报桌面版
//! 「同步扫描、无后台状态机」的事实；认领因无云端记录可核对而逐本如实回报失败
//! —— 均不返回假成功 `{ok:true}`。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::state::AppState;

/// 配套件目录（`extras/`）。
///
/// 两边路径不同，别写死一个（现版原话）：
/// - 打包后：exe 旁边就是 `extras/`
/// - 源码态：`<repo>/extras/`
fn extras_dir(data_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("extras"));
            // 开发态：`target/<triple>/<profile>/xx.exe` → 回溯找仓库根的 extras
            let mut p = dir.to_path_buf();
            for _ in 0..4 {
                if p.join("extras").is_dir() {
                    out.push(p.join("extras"));
                    break;
                }
                if !p.pop() {
                    break;
                }
            }
        }
    }
    // 数据目录旁边也看一眼（便携版可能把 extras 放这儿）
    out.push(data_dir.join("extras"));
    out
}

fn find_extras(data_dir: &Path, parts: &[&str]) -> Option<PathBuf> {
    for d in extras_dir(data_dir) {
        let p = parts.iter().fold(d, |acc, x| acc.join(x));
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// `GET /api/archive/status` —— 归档能力的一次性汇总（生成页入队预检用）。
///
/// **故意不给 `archiveMode` / `filesChannels`**：本版频道模型只有单条
/// `tgChannelId`，没有原后端「多仓库 + kind=files」那套。硬给个 split/raw
/// 会让前端弹「去设置加一条只存文件频道」，而设置页里根本没这个选项 ——
/// 假警告比不提示更烦人（现版注释，照抄）。
///
/// 前端契约是「缺字段 = 这个后端不知道 = 不提示」，所以这里只报确实知道的事。
pub async fn get_archive_status(State(_st): State<Arc<AppState>>) -> Response {
    // 本版**没有 pdfium**：只有"一页一张 JPEG"的 PDF 能拆（见 `pdf.rs`）。
    // 所以 pdfEngine 一律 false —— 不装 pdfium 就不许说能拆。
    axum::Json(json!({
        "ok": true,
        "pdfEngine": false,
        "pdfToImages": false,
        "note": "本机没有 PDF 引擎（pdfium），PDF 拆不成图集，只能原样入库",
    }))
    .into_response()
}

/// `GET /api/worker_code` —— 把 Cloudflare Worker 模板原样给前端复制。
///
/// 前端要 `{code, chars}`（`ui-settings.js`）。模板在 `extras/worker/index.js`。
pub async fn get_worker_code(State(st): State<Arc<AppState>>) -> Response {
    let Some(path) = find_extras(&st.data_dir, &["worker", "index.js"]) else {
        return axum::Json(json!({
            "ok": false,
            "error": "包里没有 worker/index.js（extras/worker/index.js）"
        }))
        .into_response();
    };
    match std::fs::read_to_string(&path) {
        Ok(code) => {
            let chars = code.chars().count();
            axum::Json(json!({"ok": true, "code": code, "chars": chars})).into_response()
        }
        Err(e) => {
            axum::Json(json!({"ok": false, "error": format!("读不出来：{e}")})).into_response()
        }
    }
}

/// `POST /api/mem/reader {"on":bool}` —— 阅读器开/关的报告。
///
/// 阅读器开着时**一次都不收**：看图那会儿的内存是真在用，换出去等于让
/// 下一次翻页自己扛页错误（现版 2026-11-22 的教训）。`on=true` 是续租，
/// 前端每 3 分钟续一次；漏报关闭也会在 480 秒后自己过期。
pub async fn post_mem_reader(State(_st): State<Arc<AppState>>, body: Bytes) -> Response {
    let on = if body.is_empty() {
        false
    } else {
        serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.get("on").and_then(Value::as_bool))
            .unwrap_or(false)
    };
    mh_core::memtrim::set_reader(on);
    axum::Json(json!({"ok": true, "reader": on})).into_response()
}

/// `POST /api/store/provision` —— 一键准备 R2 桶。
///
/// ⚠ **故意只回一句人话，不做网络请求**：这条要打 Cloudflare API 建桶，
/// 属于"会写外网"的操作，交接文档明确要求不要自作主张跑。
/// 本版把明确的下一步告诉用户，而不是假装成功或静默 404。
pub async fn post_store_provision(body: Bytes) -> Response {
    let b = if body.is_empty() {
        Map::new()
    } else {
        serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    };
    let provider = b
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("r2")
        .to_lowercase();
    if provider != "r2" {
        return axum::Json(json!({
            "ok": false,
            "error": "只有 Cloudflare R2 能一键准备；B2 的密钥就是它的登录凭据，只能手动建一次"
        }))
        .into_response();
    }
    axum::Json(json!({
        "ok": false,
        "error": "本版还没有接 Cloudflare 建桶接口（会写外网，需要你明确同意后再做）",
        "next": "先在 Cloudflare 控制台建桶并开 r2.dev，然后把桶名/账号/Token 填进设置页的库设置",
    }))
    .into_response()
}

/// 从请求体里取一个「标量数组」（元素可能是字符串或数字）→ `Vec<String>`。
///
/// 前端 `batch.js` 传的是 `ids: sel.map(b => b.id)`（**数字**），
/// `ui-generate.js` 传的是 `paths: books.map(b => b.path)`（字符串）。
/// 两类都要收，**不能只认 `as_str`** —— 否则数字 id 全被丢掉，
/// 认领又会退回「静默 0 条」（FE-05 原病灶）。
fn scalar_strings(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| match x {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

fn scalar_strings_from_body(body: &Bytes, key: &str) -> Vec<String> {
    if body.is_empty() {
        return Vec::new();
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(v) => scalar_strings(&v, key),
        Err(_) => Vec::new(),
    }
}

/// `POST /api/index_counts {"paths":[...]}` —— 生成页卡片环形进度（FE-02）。
///
/// 每条路径回它**真的已经传上去的张数**，复用账本口径
/// `mh_core::index::uploaded_count`（与书架/上传页同一把尺子）。
/// 前端读 `d.counts[path]`（`ui-generate.js:133`），所以形状是
/// `{ok:true, counts:{path:number}}`。
pub async fn post_index_counts(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let paths = scalar_strings_from_body(&body, "paths");
    let mut counts = Map::new();
    for p in paths {
        let n = st
            .index
            .get(&p)
            .map(|rec| mh_core::index::uploaded_count(&rec))
            .unwrap_or(0);
        counts.insert(p, json!(n));
    }
    axum::Json(json!({"ok": true, "counts": Value::Object(counts)})).into_response()
}

/// `GET /api/library/scan` —— 扫描进度（FE-03）。
///
/// 桌面版扫描是**同步**的（随 `/api/library` 请求在 `library_service` 里跑完），
/// 没有网页版那套后台扫描状态机。这里如实回 `running:false` 并带上缓存里
/// 已知的书本数，**不谎报正在扫描**（前端 `if(!st.running) return` 自然不显示 dock，
/// 这与桌面版没有后台扫描的事实一致）。
pub async fn get_library_scan(State(st): State<Arc<AppState>>) -> Response {
    let cfg = st.store.config();
    let root = crate::library_service::root_of(&cfg).unwrap_or_default();
    let books = st.library.cached(&root).map(|s| s.books.len()).unwrap_or(0);
    axum::Json(json!({
        "ok": true,
        "running": false,
        "phase": "",
        "dirs": 0,
        "books": books,
        "current": "",
        "startedAt": 0,
        "finishedAt": 0,
    }))
    .into_response()
}

/// `POST /api/library/scan/cancel` —— 停止扫描（FE-04）。
///
/// 桌面版没有后台扫描可取消，如实回 `ok:false`（同 `/api/download/cancel`
/// 在无任务时的口径），**不假装停止成功**去误导前端「正在停止扫描」的 toast。
pub async fn post_library_scan_cancel() -> Response {
    axum::Json(json!({
        "ok": false,
        "cancelling": false,
        "error": "当前没有正在进行的后台扫描（桌面版扫描随 /api/library 同步完成，无法中途取消）",
    }))
    .into_response()
}

/// `POST /api/library/claim {"ids":[...]}` —— 批量「认领上传记录」（FE-05）。
///
/// 桌面版账本里没有可与本地文件核对的**云端上传记录**；这里逐本如实回报失败，
/// **绝不伪造 `claimed` 数字或回假成功**。返回 `{ok:true, items:[...]}`：
/// 每个 item 含 `ok/title/claimed/reason`，正是 `batch.js:429-435` 读取的字段，
/// 让用户看到「认领失败/原因」而不是静默「认领完成：0 本」。
pub async fn post_library_claim(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let ids = scalar_strings_from_body(&body, "ids");
    let mut items = Vec::with_capacity(ids.len());
    for id in ids {
        let title = find_book_title(&st, &id);
        items.push(json!({
            "ok": false,
            "id": id,
            "title": title,
            "claimed": 0,
            "reason": "本版后端没有可与本地文件核对的云端上传记录，不会伪造认领",
        }));
    }
    axum::Json(json!({"ok": true, "items": items, "added": 0, "skipped": []})).into_response()
}

/// 按书 id 在**缓存快照**里找书名（不触发重扫）。找不到回空串（前端会退回「第 N 本」）。
fn find_book_title(st: &AppState, id: &str) -> String {
    let Ok(bid) = id.trim().parse::<u64>() else {
        return String::new();
    };
    let cfg = st.store.config();
    for r in mh_core::library::scan_roots(&cfg) {
        let p = PathBuf::from(&r);
        if let Some(snap) = st.library.cached(&p) {
            if let Some(b) = snap.books.iter().find(|b| b.id == bid) {
                return b.title.clone();
            }
        }
    }
    String::new()
}

#[cfg(test)]
mod pkg13_tests {
    use super::*;

    #[test]
    fn scalar_strings_accepts_numbers_and_strings() {
        let v = json!({"ids": [12, "34", null, true, 5.0]});
        // 只收字符串与数字；null/true 丢弃；5.0 这类浮点以 number 形式保留为 "5.0"
        assert_eq!(scalar_strings(&v, "ids"), vec!["12", "34", "5.0"]);
    }

    #[test]
    fn scalar_strings_missing_or_wrong_type_is_empty() {
        assert!(scalar_strings(&json!({}), "paths").is_empty());
        assert!(scalar_strings(&json!({"paths": "not-array"}), "paths").is_empty());
    }

    #[test]
    fn scalar_strings_from_empty_body_is_empty() {
        let b = Bytes::new();
        assert!(scalar_strings_from_body(&b, "paths").is_empty());
    }

    #[test]
    fn unknown_api_maps_to_404() {
        use axum::http::{Method, StatusCode};
        for m in [Method::GET, Method::POST, Method::HEAD] {
            let resp = crate::not_impl_impl(&m, "/api/definitely-not-registered");
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "method {m} 必须 404");
        }
    }
}

/// 解析 POST JSON 对象体；空/非法体按空对象处理（字段缺失由具体 handler 报错）。
fn bind_body_map(body: &Bytes) -> Map<String, Value> {
    if body.is_empty() {
        return Map::new();
    }
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn bind_body_str(b: &Map<String, Value>, key: &str) -> String {
    b.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

/// `POST /api/anime/bind {"name","dir","sid"|"bgmSid"}` —— META-03 手动绑定 Bangumi sid。
///
/// 校验 `sid > 0`（非数字/0/负数回 `{ok:false,error}`），复用原子写盘；
/// 写失败回 `ok:false` 且不清理内存/派生缓存。成功后清旧映射与派生评分/封面缓存。
pub async fn post_anime_bind(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = bind_body_map(&body);
    let name = bind_body_str(&b, "name");
    let dir = bind_body_str(&b, "dir");
    let sid_val = b
        .get("sid")
        .or_else(|| b.get("bgmSid"))
        .cloned()
        .unwrap_or(Value::Null);
    let Some(sid) = crate::anime_scores::parse_bind_sid(&sid_val) else {
        return axum::Json(json!({"ok": false, "error": "sid/bgmSid 必须是大于 0 的整数"}))
            .into_response();
    };
    match crate::anime_scores::bind_manual(&st, &name, &dir, sid) {
        Ok(v) => axum::Json(v).into_response(),
        Err(e) => axum::Json(json!({"ok": false, "error": e})).into_response(),
    }
}

/// `POST /api/anime/unbind {"name","dir"}` —— META-03 解除 manual 绑定并清派生缓存。
pub async fn post_anime_unbind(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = bind_body_map(&body);
    let name = bind_body_str(&b, "name");
    let dir = bind_body_str(&b, "dir");
    if name.is_empty() && dir.is_empty() {
        return axum::Json(json!({"ok": false, "error": "缺少番名或目录"})).into_response();
    }
    match crate::anime_scores::unbind_manual(&st, &name, &dir) {
        Ok(v) => axum::Json(v).into_response(),
        Err(e) => axum::Json(json!({"ok": false, "error": e})).into_response(),
    }
}
