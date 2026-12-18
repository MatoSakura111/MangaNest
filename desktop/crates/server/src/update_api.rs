//! 版本检查与安装包下载（GitHub Releases）。
//!
//! 为什么走 GitHub 而不是自建更新服务器：这个软件没有后端、没有域名预算，
//! Release 附件就是最省事的发布通道 —— 用户点一次「检查更新」，软件去问
//! `releases/latest`，拿到 `.exe` 的直链后自己下载并交给 NSIS 安装。
//!
//! 三条口径：
//! 1. **只在用户点击时查**。启动不自动查：首屏不该等一个外网请求，
//!    没网时更不该在启动路径上抛错。
//! 2. **同版本 / 更旧的版本一律不算「有更新」**。发布端回滚、用户装了 beta
//!    都不该被提示「升级」到更旧的包。
//! 3. **下载完只落盘，不自动执行**。执行安装是宿主的事（要关窗口、要退进程），
//!    由 `mh_update_install` 显式触发。
//!
//! 端点：
//!   GET  /api/update/check      → { ok, current, latest, hasUpdate, notes, pageUrl, asset }
//!   POST /api/update/download   → 启动后台下载，立即返回
//!   GET  /api/update/progress   → { phase, received, total, done, path, error }

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use mh_core::store::s;

use crate::state::AppState;

/// 发布仓库默认值（`owner/repo`）。**改这里一处就够**，也可以不改代码：
/// 1. 构建时设环境变量 `MH_GITHUB_REPO=你的用户名/MangaNest`（编译期固化）；
/// 2. 或运行后在 `data/config.json` 写 `"updateRepo": "你的用户名/MangaNest"`。
/// 前端与安装包都不硬编码 slug。
pub const GITHUB_OWNER: &str = "MatoSakura111";
pub const GITHUB_REPO: &str = "MangaNest";

/// 解析 `owner/repo`：只接受恰好两段、非空、无空白与斜杠的写法。
fn parse_slug(raw: &str) -> Option<String> {
    let s = raw.trim();
    let mut it = s.split('/');
    let owner = it.next()?;
    let repo = it.next()?;
    if it.next().is_some() || owner.is_empty() || repo.is_empty() {
        return None;
    }
    if s.chars().any(|c| c.is_whitespace() || c == '\\' || c == '?') {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

/// 当前生效的发布仓库：`config.updateRepo` > 编译期 `MH_GITHUB_REPO` > 常量默认。
fn repo_slug(state: &AppState) -> Option<String> {
    if let Some(v) = state
        .config()
        .get("updateRepo")
        .and_then(Value::as_str)
        .and_then(parse_slug)
    {
        return Some(v);
    }
    if let Some(v) = option_env!("MH_GITHUB_REPO").and_then(parse_slug) {
        return Some(v);
    }
    parse_slug(&format!("{GITHUB_OWNER}/{GITHUB_REPO}"))
}

/// GitHub API 的超时。它偶尔很慢，但 8 秒还没回就不该继续等。
const CHECK_TIMEOUT: Duration = Duration::from_secs(8);

/// 下载任务的进程内状态。下载在后台任务里跑，接口立即返回 ——
/// 70MB 在慢网下会超过任何 HTTP 超时（与插帧包同一套做法）。
#[derive(Default)]
pub struct UpdateJob {
    /// idle / download / done / error
    pub phase: String,
    pub received: u64,
    pub total: u64,
    pub path: String,
    pub error: String,
    /// 已下好的版本号；同版本重装时不必再下。
    pub version: String,
}

pub type JobSlot = Arc<Mutex<UpdateJob>>;
/// 把 `1.2.3` 拆成可比较的数字段。`1.2.3-beta.1` 的预发布段按 0 处理 ——
/// 本项目只发 `x.y.z`，不引 semver 依赖。
fn ver_parts(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches('v')
        .split('.')
        .map(|p| {
            let digits: String = p.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u64>().unwrap_or(0)
        })
        .collect()
}

/// `latest` 是否比 `current` 新。逐段比，缺的段按 0；完全相同返回 false。
fn is_newer(latest: &str, current: &str) -> bool {
    let (a, b) = (ver_parts(latest), ver_parts(current));
    let n = a.len().max(b.len());
    for i in 0..n {
        let (x, y) = (*a.get(i).unwrap_or(&0), *b.get(i).unwrap_or(&0));
        if x != y {
            return x > y;
        }
    }
    false
}

/// 出网客户端：**必须走用户配的代理**。
///
/// GitHub 在国内经常直连不通，而设置页的 `httpProxy` 与自动探测
/// （`cloud::proxy::resolve`）已经把「这台机器该怎么出网」算清楚了 ——
/// 这里不自己判，直接复用那条结论，与弹幕 / 在线源 / 云同步同一口径。
async fn client_for(state: &Arc<AppState>) -> reqwest::Client {
    let cfg = state.config();
    let route = crate::cloud::proxy::resolve(&s(cfg.get("httpProxy"))).await;
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("MangaNest/", env!("CARGO_PKG_VERSION")));
    let p = route.proxy.trim();
    b = if p.is_empty() {
        b.no_proxy()
    } else {
        match reqwest::Proxy::all(p) {
            Ok(pr) => b.proxy(pr),
            Err(_) => b.no_proxy(),
        }
    };
    b.build().unwrap_or_else(|_| reqwest::Client::new())
}

fn job_of(state: &Arc<AppState>) -> JobSlot {
    Arc::clone(&state.update_job)
}

fn set_job(state: &Arc<AppState>, f: impl FnOnce(&mut UpdateJob)) {
    let slot = job_of(state);
    let mut g = slot.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut g);
}

fn job_json(j: &UpdateJob) -> Value {
    json!({
        "phase": if j.phase.is_empty() { "idle" } else { j.phase.as_str() },
        "received": j.received,
        "total": j.total,
        "done": j.phase == "done",
        "path": j.path,
        "version": j.version,
        "error": j.error,
    })
}
/// `GET /api/update/check` —— 问 GitHub 有没有新版本。
///
/// 未配置仓库 slug 时回 `ok:false, error:"发布仓库未配置"`，前端据此把按钮
/// 显示成「打开发布页」而不是假装成功 —— 编一个空结果比报错更坏。
pub async fn get_check(State(state): State<Arc<AppState>>) -> Response {
    let Some(slug) = repo_slug(&state) else {
        return axum::Json(json!({
            "ok": false,
            "error": "发布仓库未配置",
            "current": mh_core::APP_VERSION,
        }))
        .into_response();
    };
    let url = format!("https://api.github.com/repos/{slug}/releases/latest");
    let cli = client_for(&state).await;
    let resp = match cli
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .timeout(CHECK_TIMEOUT)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return axum::Json(json!({
                "ok": false,
                "error": format!("无法连接 GitHub：{e}"),
                "current": mh_core::APP_VERSION,
            }))
            .into_response();
        }
    };
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return axum::Json(json!({
            "ok": false,
            "error": "发布仓库还没有 Release",
            "current": mh_core::APP_VERSION,
        }))
        .into_response();
    }
    if !status.is_success() {
        return axum::Json(json!({
            "ok": false,
            "error": format!("GitHub 返回 HTTP {status}"),
            "current": mh_core::APP_VERSION,
        }))
        .into_response();
    }
    // 不依赖 reqwest 的 json feature（工作区没开），自己解析回包文本。
    let raw = match resp.text().await {
        Ok(t) => t,
        Err(e) => {
            return axum::Json(json!({
                "ok": false,
                "error": format!("读 GitHub 回包失败：{e}"),
                "current": mh_core::APP_VERSION,
            }))
            .into_response();
        }
    };
    let body: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            return axum::Json(json!({
                "ok": false,
                "error": format!("GitHub 回包不是合法 JSON：{e}"),
                "current": mh_core::APP_VERSION,
            }))
            .into_response();
        }
    };
    let latest = body
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_start_matches('v')
        .to_string();
    let current = mh_core::APP_VERSION.to_string();
    let has = !latest.is_empty() && is_newer(&latest, &current);
    let page = body
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let notes = body
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let asset = pick_asset(&body);
    axum::Json(json!({
        "ok": true,
        "current": current,
        "latest": latest,
        "hasUpdate": has,
        "notes": notes,
        "pageUrl": page,
        "asset": asset,
    }))
    .into_response()
}
/// 取 Release 里那个安装包（`MangaNest_*_setup.exe`）。
///
/// 单独成函数的原因和 `check` 分开：`check` 已经够长（体积闸门 120 行硬线），
/// 而这段是纯解析、无 IO。
fn pick_asset(body: &Value) -> Value {
    let Some(list) = body.get("assets").and_then(Value::as_array) else {
        return Value::Null;
    };
    for a in list {
        let name = a.get("name").and_then(Value::as_str).unwrap_or("");
        let low = name.to_lowercase();
        // 只认安装包：附件里可能还有 zip / 便携版，随手取第一个会下错东西。
        if low.ends_with(".exe") && low.contains("setup") {
            return json!({
                "name": name,
                "url": a.get("browser_download_url").and_then(Value::as_str).unwrap_or(""),
                "size": a.get("size").and_then(Value::as_u64).unwrap_or(0),
            });
        }
    }
    Value::Null
}

/// `GET /api/update/progress` —— 下载进度（前端 500ms 轮询一次）。
pub async fn get_progress(State(state): State<Arc<AppState>>) -> Response {
    let slot = job_of(&state);
    let g = slot.lock().unwrap_or_else(|e| e.into_inner());
    axum::Json(json!({ "ok": true, "job": job_json(&g) })).into_response()
}

/// `POST /api/update/download {url, version}` —— 后台下载安装包。
///
/// 落 `%TEMP%\MangaNest-update\<name>.part`，下完原子改名成 `.exe`。
/// 先写 `.part` 是为了让「下到一半的包」永远不会被 `mh_update_install` 执行。
pub async fn post_download(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<serde_json::Map<String, Value>>,
) -> Response {
    let url = s(body.get("url"));
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return axum::Json(json!({ "ok": false, "error": "下载地址不是 http/https" }))
            .into_response();
    }
    let version = s(body.get("version"));
    {
        let slot = job_of(&state);
        let g = slot.lock().unwrap_or_else(|e| e.into_inner());
        if g.phase == "download" {
            return axum::Json(json!({ "ok": false, "error": "已经在下载了" }))
                .into_response();
        }
        // 同版本已经下好就直接复用，不重复拉 70MB。
        if g.phase == "done" && g.version == version && !g.path.is_empty() {
            let exists = std::path::Path::new(&g.path).is_file();
            if exists {
                return axum::Json(json!({ "ok": true, "job": job_json(&g) })).into_response();
            }
        }
    }
    set_job(&state, |j| {
        j.phase = "download".into();
        j.received = 0;
        j.total = 0;
        j.error.clear();
        j.path.clear();
        j.version = version.clone();
    });
    let st = Arc::clone(&state);
    tokio::spawn(async move {
        if let Err(e) = download_into(&st, &url, &version).await {
            set_job(&st, |j| {
                j.phase = "error".into();
                j.error = e;
            });
        }
    });
    axum::Json(json!({ "ok": true })).into_response()
}
/// 安装包落盘目录：`%TEMP%\MangaNest-update`。
///
/// 用 TEMP 而不是 data\：安装包是一次性的，卸载/清理时不该留在用户书库里；
/// 系统清理临时目录时顺手删掉也无所谓。
fn download_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("MangaNest-update")
}

/// 真下载。失败一律回人话，不把 reqwest 的英文错误直接甩给用户。
async fn download_into(
    state: &Arc<AppState>,
    url: &str,
    version: &str,
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let dir = download_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("建下载目录失败：{e}"))?;
    let name = url
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("MangaNest-setup.exe");
    let final_path = dir.join(name);
    let part = dir.join(format!("{name}.part"));
    let _ = std::fs::remove_file(&part);

    let cli = client_for(state).await;
    let mut resp = cli
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载返回 HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    set_job(state, |j| j.total = total);

    let mut f = tokio::fs::File::create(&part)
        .await
        .map_err(|e| format!("建下载文件失败：{e}"))?;
    let mut got: u64 = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载中断：{e}"))? {
        f.write_all(&chunk)
            .await
            .map_err(|e| format!("写盘失败：{e}"))?;
        got += chunk.len() as u64;
        set_job(state, |j| j.received = got);
    }
    f.flush().await.map_err(|e| format!("落盘失败：{e}"))?;
    drop(f);

    // 下完才改名：`.part` 存在期间永远不会被拿去执行。
    if final_path.is_file() {
        let _ = std::fs::remove_file(&final_path);
    }
    std::fs::rename(&part, &final_path).map_err(|e| format!("改名失败：{e}"))?;
    let size = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(got);
    if size < 1024 * 1024 {
        let _ = std::fs::remove_file(&final_path);
        return Err("下载到的文件太小，可能不是安装包".into());
    }
    set_job(state, |j| {
        j.phase = "done".into();
        j.received = size;
        j.total = size;
        j.path = final_path.to_string_lossy().to_string();
        j.version = version.to_string();
    });
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_accepts_owner_repo_only() {
        assert_eq!(parse_slug("alice/MangaNest").as_deref(), Some("alice/MangaNest"));
        assert_eq!(parse_slug("  alice/MangaNest  ").as_deref(), Some("alice/MangaNest"));
        assert!(parse_slug("alice").is_none());
        assert!(parse_slug("alice/MangaNest/extra").is_none());
        assert!(parse_slug("/MangaNest").is_none());
        assert!(parse_slug("alice/").is_none());
        assert!(parse_slug("alice/Manga Nest").is_none());
        assert!(parse_slug("").is_none());
    }

    #[test]
    fn version_compare_is_numeric_and_never_downgrades() {
        assert!(is_newer("0.10.0", "0.9.9"));
        assert!(is_newer("v0.2.1", "0.2.0"));
        assert!(!is_newer("0.2.0", "0.2.0"));
        assert!(!is_newer("0.1.9", "0.2.0"));
        assert!(!is_newer("", "0.2.0"));
    }
}
