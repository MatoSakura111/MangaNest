//! 杂项小端点：归档能力 / Worker 模板 / 阅读器内存提示。
//!
//! 这几条都不出网、不动用户数据，但前端确实在调 —— 缺了就是"按钮点了没反应"。
//!
//! ⚠ 有一条纪律：**不知道就说不认识，不许猜**。
//! `index_counts` / `library/claim` / `restore/scan` 这三条故意**不实现**：
//! 口径未定或功能未移植，编一个数字出去比 404 更坏。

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
