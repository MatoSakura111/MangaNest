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

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Query, State};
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
    if s.chars()
        .any(|c| c.is_whitespace() || c == '\\' || c == '?')
    {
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

/// 允许的更新安装包来源主机（含 GitHub Release 重定向 CDN）。
const ALLOWED_RELEASE_HOSTS: [&str; 3] = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

/// 校验更新下载 URL：仅允许无凭据、默认 443 端口、白名单主机的 https 链接。
fn validate_download_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "下载地址格式无效".to_string())?;
    if parsed.scheme() != "https" {
        return Err("下载地址必须是 https".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("下载地址不允许包含凭据".into());
    }
    if parsed.port().is_some() {
        return Err("下载地址不允许非默认端口".into());
    }
    let Some(url::Host::Domain(host)) = parsed.host() else {
        return Err("下载地址主机不受信任".into());
    };
    if !ALLOWED_RELEASE_HOSTS
        .iter()
        .any(|h| host.eq_ignore_ascii_case(h))
    {
        return Err("下载地址主机不在白名单中".into());
    }
    Ok(parsed)
}

/// 从 URL 提取并校验安全的 `.exe` 安装包文件名（拒绝路径穿越与非安全字符）。
fn sanitize_installer_name(raw_url: &str) -> Result<String, String> {
    let no_frag = raw_url.split('#').next().unwrap_or("");
    let no_query = no_frag.split('?').next().unwrap_or("");
    let seg = no_query.rsplit('/').next().unwrap_or("");
    let decoded = percent_encoding::percent_decode_str(seg).decode_utf8_lossy();
    let name = decoded.trim();
    if name.is_empty() || name.len() > 128 || name.starts_with('.') {
        return Err("安装包文件名无效".into());
    }
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return Err("安装包文件名包含非法路径字符".into());
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return Err("安装包文件名包含不支持的字符".into());
    }
    if !name.to_ascii_lowercase().ends_with(".exe") {
        return Err("安装包文件名必须以 .exe 结尾".into());
    }
    Ok(name.to_string())
}

/// 解析 SHA-256 校验值（支持 `sha256:<hex>` 或裸 64 位十六进制）。
fn parse_sha256(raw: &str) -> Option<String> {
    let s = raw.trim();
    let hex = s
        .strip_prefix("sha256:")
        .or_else(|| s.strip_prefix("SHA256:"))
        .unwrap_or(s)
        .trim();
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// 出网客户端：**必须走用户配的代理**。
///
/// GitHub 在国内经常直连不通，而设置页的 `httpProxy` 与自动探测
/// （`cloud::proxy::resolve`）已经把「这台机器该怎么出网」算清楚了 ——
/// 这里不自己判，直接复用那条结论，与弹幕 / 在线源 / 云同步同一口径。
async fn client_for_with_redirect(
    state: &Arc<AppState>,
    restrict_redirects: bool,
) -> reqwest::Client {
    let cfg = state.config();
    let route = crate::cloud::proxy::resolve(&s(cfg.get("httpProxy"))).await;
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("MangaNest/", env!("CARGO_PKG_VERSION")));
    if restrict_redirects {
        b = b.redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("重定向次数过多");
            }
            match validate_download_url(attempt.url().as_str()) {
                Ok(_) => attempt.follow(),
                Err(e) => attempt.error(e),
            }
        }));
    }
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

async fn client_for(state: &Arc<AppState>) -> reqwest::Client {
    client_for_with_redirect(state, false).await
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
pub async fn get_check(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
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
    let edition = q.get("edition").map(String::as_str).unwrap_or("");
    let asset = pick_asset_for(&body, edition);
    let portable_asset = pick_portable_asset(&body);
    axum::Json(json!({
        "ok": true,
        "current": current,
        "latest": latest,
        "hasUpdate": has,
        "notes": notes,
        "pageUrl": page,
        "asset": asset,
        "portableAsset": portable_asset,
    }))
    .into_response()
}

/// 从 edition 文案判断是否便携/自用渠道（发布端同时提供自用版 zip 与安装版 setup）。
fn is_portable_edition(raw: &str) -> bool {
    let low = raw.to_ascii_lowercase();
    raw.contains("自用") || raw.contains("便携") || raw.contains("纯净") || low.contains("portable")
}

fn asset_json(a: &Value, name: &str) -> Value {
    let digest = a
        .get("digest")
        .and_then(Value::as_str)
        .and_then(parse_sha256)
        .unwrap_or_default();
    json!({
        "name": name,
        "url": a.get("browser_download_url").and_then(Value::as_str).unwrap_or(""),
        "size": a.get("size").and_then(Value::as_u64).unwrap_or(0),
        "sha256": digest,
    })
}

/// 取 Release 里那个安装版安装包（`MangaNest_*_setup.exe`）。
///
/// 单独成函数的原因和 `check` 分开：`check` 已经够长（体积闸门 120 行硬线），
/// 而这段是纯解析、无 IO。
fn pick_asset(body: &Value) -> Value {
    let Some(list) = body.get("assets").and_then(Value::as_array) else {
        return Value::Null;
    };
    for a in list {
        let name = a.get("name").and_then(Value::as_str).unwrap_or("");
        let low = name.to_ascii_lowercase();
        // 安装版只认 setup.exe：附件里还有 zip / 便携版，随手取第一个会下错东西。
        if low.ends_with(".exe") && low.contains("setup") {
            return asset_json(a, name);
        }
    }
    Value::Null
}

/// 取自用版/便携版 zip（按 edition 分渠道，UPD-01/05）。
fn pick_portable_asset(body: &Value) -> Value {
    let Some(list) = body.get("assets").and_then(Value::as_array) else {
        return Value::Null;
    };
    for a in list {
        let name = a.get("name").and_then(Value::as_str).unwrap_or("");
        let low = name.to_ascii_lowercase();
        let portable_name = low.contains("portable")
            || name.contains("自用")
            || name.contains("便携")
            || name.contains("绿色");
        if low.ends_with(".zip") && portable_name {
            return asset_json(a, name);
        }
    }
    Value::Null
}

fn pick_asset_for(body: &Value, edition: &str) -> Value {
    if is_portable_edition(edition) {
        pick_portable_asset(body)
    } else {
        pick_asset(body)
    }
}

/// `GET /api/update/progress` —— 下载进度（前端 500ms 轮询一次）。
pub async fn get_progress(State(state): State<Arc<AppState>>) -> Response {
    let slot = job_of(&state);
    let g = slot.lock().unwrap_or_else(|e| e.into_inner());
    axum::Json(json!({ "ok": true, "job": job_json(&g) })).into_response()
}

/// 占坑结果：同一把锁内完成「检查 + 置 phase=download」，防并发请求同时通过检查。
enum ClaimResult {
    Claimed,
    Busy,
    Reuse(Value),
}

fn claim_download_slot(slot: &JobSlot, version: &str) -> ClaimResult {
    let mut g = slot.lock().unwrap_or_else(|e| e.into_inner());
    if g.phase == "download" {
        return ClaimResult::Busy;
    }
    // 同版本已经下好就直接复用，不重复拉 70MB。
    if g.phase == "done" && g.version == version && !g.path.is_empty() {
        let exists = std::path::Path::new(&g.path).is_file();
        if exists {
            return ClaimResult::Reuse(job_json(&g));
        }
    }
    g.phase = "download".into();
    g.received = 0;
    g.total = 0;
    g.error.clear();
    g.path.clear();
    g.version = version.to_string();
    ClaimResult::Claimed
}

/// `POST /api/update/download {url, version}` —— 后台下载安装包。
///
/// 落 `%TEMP%\MangaNest-update\<name>.<unique>.part`，下完校验 SHA-256 后原子改名成 `.exe`。
/// 先写 `.part` 是为了让「下到一半的包」永远不会被 `mh_update_install` 执行；
/// 临时名带进程/序号/时间戳，并发或残留任务之间不会互删同一个文件。
pub async fn post_download(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<serde_json::Map<String, Value>>,
) -> Response {
    let url = s(body.get("url"));
    let parsed_url = match validate_download_url(&url) {
        Ok(u) => u,
        Err(e) => return crate::json_err(axum::http::StatusCode::BAD_REQUEST, e),
    };
    let name = match sanitize_installer_name(parsed_url.as_str()) {
        Ok(n) => n,
        Err(e) => return crate::json_err(axum::http::StatusCode::BAD_REQUEST, e),
    };
    let raw_digest = s(body.get("sha256")).trim().to_string();
    let raw_digest = if raw_digest.is_empty() {
        s(body.get("digest")).trim().to_string()
    } else {
        raw_digest
    };
    // UPD-02：完整性不 fail-open —— 缺校验值直接拒绝下载。
    if raw_digest.is_empty() {
        return crate::json_err(
            axum::http::StatusCode::BAD_REQUEST,
            "安装包缺校验值，已拒绝",
        );
    }
    let expected_sha256 = match parse_sha256(&raw_digest) {
        Some(h) => h,
        None => {
            return crate::json_err(
                axum::http::StatusCode::BAD_REQUEST,
                "sha256 校验值格式无效",
            );
        }
    };
    let version = s(body.get("version"));
    match claim_download_slot(&job_of(&state), &version) {
        ClaimResult::Busy => {
            return axum::Json(json!({ "ok": false, "error": "已经在下载了" })).into_response();
        }
        ClaimResult::Reuse(job) => {
            return axum::Json(json!({ "ok": true, "job": job })).into_response();
        }
        ClaimResult::Claimed => {}
    }
    // UPD-03：下载/安装前先做一次数据安全备份；备份失败直接取消更新，不静默放行。
    if let Err(e) = mh_core::dataguard::make_backup(&state.data_dir, "before-update") {
        let msg = format!("更新前备份失败，已取消更新：{e}");
        set_job(&state, |j| {
            j.phase = "error".into();
            j.error = msg.clone();
        });
        return crate::json_err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, msg);
    }
    let st = Arc::clone(&state);
    let url_str = parsed_url.to_string();
    tokio::spawn(async move {
        if let Err(e) =
            download_into(&st, &url_str, &name, &version, &expected_sha256).await
        {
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
    mh_core::atomic::app_temp_dir().join("MangaNest-update")
}

static PART_SEQ: AtomicU64 = AtomicU64::new(0);

/// 每次下载生成唯一 `.part` 路径，避免并发/残留任务互相删除或写花同一文件。
fn unique_part_path(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let seq = PART_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    dir.join(format!("{name}.{pid}.{seq}.{nanos}.part"))
}

/// 真下载。失败一律清理自己的 `.part` 并回人话，不把 reqwest 的英文错误直接甩给用户。
async fn download_into(
    state: &Arc<AppState>,
    url: &str,
    name: &str,
    version: &str,
    expected_sha256: &str,
) -> Result<(), String> {
    let dir = download_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("建下载目录失败：{e}"))?;
    let final_path = dir.join(name);
    let part = unique_part_path(&dir, name);

    let res = download_stream_to_part(state, url, &part, expected_sha256).await;
    let size = match res {
        Ok(sz) => sz,
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            return Err(e);
        }
    };
    // 同目录直接 rename（Windows 上 MoveFileExW 原子覆盖，不预删旧文件）。
    if let Err(e) = mh_core::atomic::atomic_rename(&part, &final_path) {
        let _ = std::fs::remove_file(&part);
        return Err(format!("改名失败：{e}"));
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

async fn download_stream_to_part(
    state: &Arc<AppState>,
    url: &str,
    part: &std::path::Path,
    expected_sha256: &str,
) -> Result<u64, String> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;

    let cli = client_for_with_redirect(state, true).await;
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

    let mut f = tokio::fs::File::create(part)
        .await
        .map_err(|e| format!("建下载文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut got: u64 = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载中断：{e}"))? {
        f.write_all(&chunk)
            .await
            .map_err(|e| format!("写盘失败：{e}"))?;
        hasher.update(&chunk);
        got += chunk.len() as u64;
        set_job(state, |j| j.received = got);
    }
    f.flush().await.map_err(|e| format!("落盘失败：{e}"))?;
    f.sync_all()
        .await
        .map_err(|e| format!("同步落盘失败：{e}"))?;
    drop(f);

    if got < 1024 * 1024 {
        return Err("下载到的文件太小，可能不是安装包".into());
    }
    // UPD-02：必须严格匹配 expected_sha256（缺失校验值已在 post_download 拒绝）。
    let actual = sha256_hex(&hasher.finalize());
    if actual != expected_sha256 {
        return Err("安装包 SHA-256 校验失败，已丢弃".into());
    }
    Ok(got)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_accepts_owner_repo_only() {
        assert_eq!(
            parse_slug("alice/MangaNest").as_deref(),
            Some("alice/MangaNest")
        );
        assert_eq!(
            parse_slug("  alice/MangaNest  ").as_deref(),
            Some("alice/MangaNest")
        );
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

    #[test]
    fn download_url_allows_github_https_only() {
        for ok in [
            "https://github.com/MatoSakura111/MangaNest/releases/download/v0.1.3/MangaNest_0.1.3_x64-setup.exe",
            "https://objects.githubusercontent.com/github-production-release-asset/1/MangaNest-setup.exe?sp=r",
            "https://release-assets.githubusercontent.com/a/b/MangaNest-setup.exe",
        ] {
            assert!(validate_download_url(ok).is_ok(), "expected ok: {ok}");
        }
        for bad in [
            "http://github.com/a/b/releases/download/v1/setup.exe",
            "https://evil.example/setup.exe",
            "https://github.com.evil.example/setup.exe",
            "https://user:pass@github.com/a/b/setup.exe",
            "https://github.com:8443/a/b/setup.exe",
            "https://127.0.0.1/setup.exe",
            "file:///C:/Windows/System32/cmd.exe",
        ] {
            assert!(validate_download_url(bad).is_err(), "expected err: {bad}");
        }
    }

    #[test]
    fn installer_name_strips_query_and_rejects_traversal() {
        assert_eq!(
            sanitize_installer_name(
                "https://github.com/o/r/releases/download/v1/MangaNest_0.1.3_x64-setup.exe?sig=1#frag"
            )
            .as_deref(),
            Ok("MangaNest_0.1.3_x64-setup.exe")
        );
        for bad in [
            "https://github.com/o/r/releases/download/v1/",
            "https://github.com/o/r/releases/download/v1/..",
            "https://github.com/o/r/releases/download/v1/..%2f..%2fevil.exe",
            "https://github.com/o/r/releases/download/v1/a%5cb.exe",
            "https://github.com/o/r/releases/download/v1/a..b.exe",
            "https://github.com/o/r/releases/download/v1/.exe",
            "https://github.com/o/r/releases/download/v1/setup.msi",
            "https://github.com/o/r/releases/download/v1/bad%20name.exe",
        ] {
            assert!(sanitize_installer_name(bad).is_err(), "expected err: {bad}");
        }
    }

    #[test]
    fn sha256_parser_accepts_prefixed_or_bare_hex() {
        let h = "a".repeat(64);
        assert_eq!(parse_sha256(&h).as_deref(), Some(h.as_str()));
        assert_eq!(
            parse_sha256(&format!("sha256:{}", "A".repeat(64))).as_deref(),
            Some(h.as_str())
        );
        assert!(parse_sha256("sha256:1234").is_none());
        assert!(parse_sha256(&"z".repeat(64)).is_none());
        assert!(parse_sha256("").is_none());
    }

    #[test]
    fn asset_picker_splits_installer_and_portable_channels() {
        let digest = format!("sha256:{}", "b".repeat(64));
        let body = json!({
            "assets": [
                {"name": "MangaNest_0.1.7_自用版.zip", "browser_download_url": "https://github.com/o/r/releases/download/v0.1.7/portable.zip", "size": 50, "digest": digest},
                {"name": "MangaNest_0.1.7_x64-setup.exe", "browser_download_url": "https://github.com/o/r/releases/download/v0.1.7/setup.exe", "size": 70, "digest": digest}
            ]
        });
        let inst = pick_asset_for(&body, "clean");
        assert_eq!(inst["name"], "MangaNest_0.1.7_x64-setup.exe");
        assert_eq!(inst["sha256"], "b".repeat(64));
        let portable = pick_asset_for(&body, "自用版");
        assert_eq!(portable["name"], "MangaNest_0.1.7_自用版.zip");
        assert!(is_portable_edition("自用版"));
        assert!(!is_portable_edition("clean"));
        let no_digest = json!({"assets": [{"name": "MangaNest_0.1.7_x64-setup.exe", "browser_download_url": "https://github.com/o/r/releases/download/v0.1.7/setup.exe"}]});
        assert_eq!(pick_asset(&no_digest)["sha256"], "");
    }

    #[test]
    fn concurrent_second_download_claim_is_rejected() {
        let slot: JobSlot = Arc::new(Mutex::new(UpdateJob::default()));
        assert!(matches!(
            claim_download_slot(&slot, "1.2.3"),
            ClaimResult::Claimed
        ));
        {
            let mut g = slot.lock().unwrap();
            assert_eq!(g.phase, "download");
            assert_eq!(g.version, "1.2.3");
            g.received = 42;
        }
        // 第二个请求在 phase=download 时必须被拒，且不能重置第一个任务的状态。
        assert!(matches!(
            claim_download_slot(&slot, "1.2.3"),
            ClaimResult::Busy
        ));
        let g = slot.lock().unwrap();
        assert_eq!(g.phase, "download");
        assert_eq!(g.received, 42, "被拒请求不得覆盖进行中的下载状态");
    }

    #[test]
    fn completed_same_version_is_reused_but_other_version_reclaims() {
        let dir = std::env::temp_dir().join(format!("mh-upd-claim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("setup.exe");
        std::fs::write(&exe, b"x").unwrap();
        let slot: JobSlot = Arc::new(Mutex::new(UpdateJob {
            phase: "done".into(),
            version: "1.2.3".into(),
            path: exe.to_string_lossy().to_string(),
            ..Default::default()
        }));
        assert!(matches!(
            claim_download_slot(&slot, "1.2.3"),
            ClaimResult::Reuse(_)
        ));
        assert!(matches!(
            claim_download_slot(&slot, "1.2.4"),
            ClaimResult::Claimed
        ));
        assert_eq!(slot.lock().unwrap().version, "1.2.4");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_part_paths_do_not_collide_or_delete_each_other() {
        let dir = std::env::temp_dir().join(format!("mh-upd-part-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let name = "MangaNest_1.2.3_x64-setup.exe";
        let p1 = unique_part_path(&dir, name);
        let p2 = unique_part_path(&dir, name);
        assert_ne!(p1, p2, "并发下载必须落不同临时文件");
        let p3 = unique_part_path(&dir, name);
        assert_ne!(p3, p1);
        assert_ne!(p3, p2);
        let shared = dir.join(format!("{name}.part"));
        assert_ne!(p1, shared, "不得再共用固定 .part 文件名");
        assert_ne!(p2, shared);
        std::fs::write(&p1, b"first").unwrap();
        std::fs::write(&p2, b"second").unwrap();
        // 模拟任务一失败清理自己的 part：不能把任务二的 part 删掉。
        std::fs::remove_file(&p1).unwrap();
        assert!(!p1.exists());
        assert!(p2.exists(), "清理自己的 part 不得误删别的任务");
        assert_eq!(std::fs::read(&p2).unwrap(), b"second");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
