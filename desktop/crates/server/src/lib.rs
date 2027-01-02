//! MangaNest HTTP 层（P0）。
//!
//! 职责边界：这一层**不依赖 tauri**，所以可以
//! `cargo test` 单测，也可以 `mh-server` 无窗口跑起来做黄金样本对比。
//!
//! 分发顺序是这份文件里唯一需要背下来的东西：
//!
//! ```text
//! /__mh_shim.js        → 垫片 JS（Rust 自己出）
//! /api/host/{method}   → 宿主桥（Rust 自己出）
//! /api/*               → 各业务模块（全部 Rust；未实现的回 ok:false）
//! /veil.js /cloudpack.js → 静态文件（web/）
//! 其它                 → 静态文件（web/），index.html 注入垫片
//! ```
//!
//! 发布包不带外部脚本运行时。未实现的 `/api/*` 回 `ok:false 本版未实现`，不许回 404。

pub mod anime_aired;
pub mod anime_api;
pub mod anime_bt;
pub mod anime_covers;
pub mod anime_danmaku;
pub mod anime_discover;
pub mod anime_enhance;
pub mod anime_fill;
pub mod anime_online;
pub mod anime_onsrc;
pub mod anime_onsrc_auto;
pub mod anime_onsrc_ipc;
pub mod anime_plugins;
pub mod anime_resources;
pub mod anime_scores;
pub mod anime_service;
pub mod auth;
pub mod bookmeta_api;
pub mod btdl;
pub mod catalog;
pub mod channels_api;
pub mod cloud;
pub mod cloud_api;
pub mod cloudimg;
pub mod cloudlist;
pub mod config_api;
pub mod diagnostics;
pub mod download_api;
pub mod downloads;
pub mod fs_api;
pub mod gen_missing;
pub mod host;
pub mod host_api;
pub mod host_web;
pub mod library_actions;
pub mod library_api;
pub mod library_service;
pub mod maintenance_api;
pub mod media_stream;
pub mod mime;
pub mod misc_api;
pub mod misc_small;
pub mod online;
pub mod online_api;
pub mod online_dl;
pub mod onsrc_busy;
pub mod onsrc_core;
pub mod onsrc_guard;
pub mod onsrc_http;
pub mod onsrc_pick;
pub mod onsrc_player;
pub mod onsrc_relay;
pub mod onsrc_resolve;
pub mod storage_hygiene;
pub mod onsrc_search;
pub mod onsrc_series;
pub mod onsrc_sites;
pub mod onsrc_store;
pub mod pages;
pub mod pdf;
pub mod port;

pub mod qbt_api;
pub mod queue;
pub mod queue_api;
pub mod queue_move;
pub mod reader_api;
pub mod recycle_store;
pub mod relocate_api;
pub mod selfcheck;
pub mod security;
pub mod state;
pub mod statics;
pub mod sync_api;
pub mod sync_snapshot;
pub mod telegraph_client;
pub mod telegraph_import;
pub mod thumb_api;
pub mod update_api;
pub mod webdav;
#[path = "lib_parts/routes.rs"]
mod routes;

#[cfg(test)]
mod anime_play_tests;

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use tokio::net::TcpListener;

use crate::state::AppState;

/// 组装错误 JSON 响应（带状态码）。
pub(crate) fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (
        status,
        axum::Json(serde_json::json!({"ok": false, "error": msg.into()})),
    )
        .into_response()
}

/// 组装 200 OK 的业务失败 JSON 响应（`{"ok": false, "error": ...}`）。
pub(crate) fn json_fail(msg: impl Into<String>) -> Response {
    json_err(StatusCode::OK, msg)
}

/// 仅放行本机回环或 Tauri 窗口来源，拦截跨站 CSRF 写操作。
pub(crate) fn is_allowed_origin(origin: &str) -> bool {
    let o = origin.trim();
    if o.eq_ignore_ascii_case("tauri://localhost")
        || o.eq_ignore_ascii_case("http://tauri.localhost")
        || o.eq_ignore_ascii_case("https://tauri.localhost")
    {
        return true;
    }
    let Some((scheme, rest)) = o.split_once("://") else {
        return false;
    };
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) {
        return false;
    }
    let port = if let Some(after) = rest.strip_prefix("[::1]") {
        if after.is_empty() {
            None
        } else if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else {
            return false;
        }
    } else {
        let (host, p) = match rest.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (rest, None),
        };
        if !(host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1") {
            return false;
        }
        p
    };
    match port {
        None => true,
        Some(p) => {
            !p.is_empty()
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u16>().is_ok_and(|n| n > 0)
        }
    }
}

/// 组装中间件与状态；具体接口按业务分组注册。
pub fn app(state: Arc<AppState>) -> Router {
    diagnostics::init();
    // 认证层需要 Arc<AppState>，必须在 with_state 固化路由类型之前安装。
    let auth_state = state.clone();
    routes()
        .layer(axum::middleware::from_fn_with_state(
            auth_state,
            auth::guard,
        ))
        .with_state(state)
        .layer(axum::middleware::from_fn(security::request_guard))
        .layer(axum::middleware::from_fn(diagnostics::track))
        .layer(tower_http::compression::CompressionLayer::new())
}

fn routes() -> Router<Arc<AppState>> {
    let routes = Router::new()
        .route(statics::SHIM_PATH, get(host_api::shim))
        .route("/api/host/{method}", post(host_api::call))
        // P1：这两条的 GET 与 POST 都由 Rust 自己服务（不再反代）。
        // 注意必须成对注册 —— 只挂 GET 会让前端保存配置时收到 405。
        .route(
            "/api/config",
            get(config_api::get_config).post(config_api::post_config),
        )
        .route(
            "/api/progress",
            get(config_api::get_progress).post(config_api::post_progress),
        )
        // P2b：书架主数据（只读，故只注册 GET）
        .route("/api/version", get(config_api::get_version))
        // 启动遮罩：config.json 的 look 直接生成同步脚本
        .route("/veil.js", get(config_api::get_veil_js))
        // P5a：基础件（心跳 / 界面偏好 / 背景图 / 生成页书单 / 继续阅读 / 开外链）
        .route("/api/status", get(misc_api::get_status))
        .route(
            "/api/ui_pref",
            get(misc_api::get_ui_pref).post(misc_api::post_ui_pref),
        )
        .route(
            "/api/bg",
            get(misc_api::get_bg)
                .post(misc_api::post_bg)
                .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route("/api/manga", get(misc_api::get_manga))
        .route(
            "/api/channels",
            get(channels_api::get_channels).post(channels_api::post_channels),
        )
        .route("/api/channels/tg_tidy", post(channels_api::post_tg_tidy))
        .route("/api/channels/default", post(channels_api::post_default_store))
        .route("/api/reading/resume", get(misc_api::get_reading_resume))
        .route("/api/openurl", post(misc_api::post_openurl))
        // 检查更新：只在用户点击时查 GitHub，启动不自动查。
        .route("/api/update/check", get(update_api::get_check))
        .route("/api/update/download", post(update_api::post_download))
        .route("/api/update/progress", get(update_api::get_progress))
        // P5c：文件系统（目录选择器 / 新建文件夹 / 打开所在目录 / 默认路径）
        .route("/api/browse", post(fs_api::post_browse))
        .route("/api/list_dir", get(fs_api::get_list_dir))
        .route("/api/mkdir", post(fs_api::post_mkdir))
        .route("/api/reveal", post(fs_api::post_reveal))
        .route("/api/paths/defaults", get(fs_api::get_paths_defaults))
        // P4a：动画库与发现主干路由
        .route("/api/library", get(library_api::get_library))
        // PKG-13：补齐网页版 shim 有、桌面后端缺的 4 条（FE-02..05）
        .route("/api/index_counts", post(misc_small::post_index_counts))
        .route("/api/library/scan", get(misc_small::get_library_scan))
        .route(
            "/api/library/scan/cancel",
            post(misc_small::post_library_scan_cancel),
        )
        .route("/api/library/claim", post(misc_small::post_library_claim))
        // P3f：整本搬到另一个云端库（前端「更多 → 搬到别的库」）
        .route(
            "/api/library/move_store",
            post(library_api::post_move_store),
        )
        // 下载到本地（图集目录 / zip / PDF）+ 取消 / 清已完成
        .route("/api/library/download", post(download_api::post_download))
        .route("/api/download/cancel", post(download_api::post_cancel))
        .route("/api/download/clear", post(download_api::post_clear))
        // 生成缺失链接（图已全传、只差阅读页 —— 一张都不重传）
        .route(
            "/api/library/gen_missing",
            post(gen_missing::post_gen_missing),
        )
        // P2c：封面（两条都是 GET）
        .route("/api/thumb/{id}", get(thumb_api::get_thumb))
        .route("/api/thumbfile", get(thumb_api::get_thumbfile))
        // P2d：阅读器三件套（全是 GET）
        .route("/api/reader/book", get(reader_api::get_book))
        .route("/api/reader/page", get(reader_api::get_page))
        .route("/api/reader/arch", get(reader_api::get_arch))
        // P3b：设置页的「测试这个库」与容量（一个 POST 一个 GET，别写成同一个）
        // P3d：云端清单 / 体检 / 放进书库 / 图片中转
        .route("/api/cloud/list", get(cloud_api::get_list))
        .route("/api/cloud/audit", get(cloud_api::get_audit))
        .route("/api/cloud/thumb", get(cloudimg::get_cloud_thumb))
        .route("/api/cloud/import", post(cloud_api::post_import))
        .route("/api/cloud/delete", post(cloud_api::post_delete))
        .route("/api/cloud/delete/status", get(cloud_api::get_delete_status))
        .route("/api/cloud/backfill", post(cloud_api::post_backfill))
        .route("/api/cloud/img/{store}/{*obj}", get(cloudimg::get_img))
        .route("/api/store/probe", post(cloud_api::post_probe))
        .route("/api/stores/usage", get(cloud_api::get_usage))
        // P3c：上传队列（GET 快照 + 一组 POST 动作，每个动作都回 queue 快照）
        .route("/api/queue", get(queue_api::get_queue))
        .route("/api/queue/", post(queue_api::post_start))
        .route("/api/queue/add", post(queue_api::post_add))
        .route("/api/queue/start", post(queue_api::post_start))
        .route("/api/queue/pause", post(queue_api::post_pause))
        .route("/api/queue/resume", post(queue_api::post_resume))
        .route("/api/queue/remove", post(queue_api::post_remove))
        .route("/api/queue/remove_many", post(queue_api::post_remove))
        .route("/api/queue/clear", post(queue_api::post_clear))
        .route(
            "/api/queue/retry_failed",
            post(queue_api::post_retry_failed),
        )
        // 书卡上的「上传 / 补缺」入口
        .route("/api/run", post(queue_api::post_run))
        .route("/api/retry", post(queue_api::post_retry))
        // 书卡/队列的「停止这本」与运行级暂停（前端这几处是一起拨的）
        .route("/api/cancel", post(queue_api::post_cancel))
        .route("/api/pause", post(queue_api::post_pause))
        .route("/api/resume", post(queue_api::post_resume))
        .fallback(dispatch);
    tool_routes(anime_core_routes(routes))
}

/// 动画主干、进度管理、弹幕、预览帧、发现与跨端同步路由。
fn anime_core_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/api/anime/list", get(anime_api::get_list))
        .route(
            "/api/recycle",
            get(recycle_store::get_recycle).post(recycle_store::post_recycle),
        )
        .route("/api/anime/scan", post(anime_api::post_scan))
        .route("/api/anime/player", get(anime_api::get_player))
        .route("/api/anime/open", post(anime_api::post_open))
        .route("/api/anime/stream", get(media_stream::get_stream))
        .route("/api/anime/cover", get(anime_covers::get_cover))
        .route("/api/anime/pic", get(anime_covers::get_pic))
        .route("/api/anime/resume", get(anime_api::get_resume))
        .route("/api/anime/progress", post(anime_api::post_progress))
        .route("/api/anime/bind", post(misc_small::post_anime_bind))
        .route("/api/anime/unbind", post(misc_small::post_anime_unbind))
        .route(
            "/api/anime/progress/manage",
            post(anime_api::post_progress_manage),
        )
        .route("/api/anime/danmaku", get(anime_danmaku::get_danmaku))
        .route("/api/anime/frame", get(anime_api::get_frame))
        .route("/api/sync/status", get(sync_api::get_status))
        .route("/api/sync/cloud", post(sync_api::post_cloud_sync))
        .route("/api/sync/clear", post(sync_api::post_cloud_clear))
        .route("/api/anime/season", get(anime_discover::get_season))
        .route("/api/anime/tag", post(anime_discover::post_tag))
        .route("/api/anime/subject", post(anime_discover::post_subject))
        .route("/api/anime/shelf", get(anime_discover::get_shelf))
        .route("/api/anime/updates", get(anime_discover::get_updates))
        .route(
            "/api/anime/updates/dismiss",
            post(anime_discover::post_updates_dismiss),
        )
}

/// 书库 / 维护 / 工具类路由：这一组接口会修改文件或队列。
fn tool_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    let r = r
        .route(
            "/api/book/meta",
            get(bookmeta_api::get_meta).post(bookmeta_api::post_meta),
        )
        .route("/api/book/meta/batch", post(bookmeta_api::post_batch))
        .route("/api/book/meta/plan", post(bookmeta_api::post_plan))
        .route("/api/diagnostics", get(maintenance_api::get_diagnostics))
        .route("/api/selftest", get(maintenance_api::get_selftest))
        .route(
            "/api/selfcheck",
            get(selfcheck::get_selfcheck).post(selfcheck::post_selfcheck),
        )
        // 库外登记书源（与 /api/library 并行拉，前端按路径去重）
        .route("/api/mh/sources", get(library_api::get_sources))
        // 目录/归档按路径现取首图（`thumbdir` 与 `thumbfile` 同一份实现）
        .route("/api/thumbdir", get(thumb_api::get_thumbfile))
        // 设置页：数据体检 / 备份 / 恢复 + 缓存清单
        .route("/api/data/health", get(maintenance_api::get_data_health))
        .route("/api/data/backup", post(maintenance_api::post_data_backup))
        .route("/api/snapshot/export", get(maintenance_api::get_snapshot_export))
        .route(
            "/api/snapshot/export_to",
            post(maintenance_api::post_snapshot_export_to),
        )
        .route("/api/snapshot/import", post(maintenance_api::post_snapshot_import))
        .route("/api/webdav/list", get(webdav::get_list))
        .route("/api/webdav/test", post(webdav::post_test))
        .route("/api/webdav/add", post(webdav::post_add))
        .route("/api/webdav/remove", post(webdav::post_remove))
        .route("/api/webdav/stream", get(webdav::get_stream))
        .route(
            "/api/data/restore",
            post(maintenance_api::post_data_restore),
        )
        .route("/api/cache/list", get(maintenance_api::get_cache_list))
        .route("/api/cache/purge", post(maintenance_api::post_cache_purge))
        // P6：书库动作（删上传记录 / 分类增删改 / 单本扫描 / 目录体检）
        .route("/api/library/delete", post(library_actions::post_delete))
        .route(
            "/api/library/category",
            post(library_actions::post_category_create),
        )
        .route(
            "/api/library/category/rename",
            post(library_actions::post_category_rename),
        )
        .route(
            "/api/library/category/delete",
            post(library_actions::post_category_delete),
        )
        .route("/api/library/stale", get(relocate_api::get_stale))
        .route("/api/library/relocate", post(relocate_api::post_relocate))
        .route("/api/scan-one", post(library_actions::post_scan_one))
        // ---- 在线漫画源：只搬运，不执行 JS ----
        .route("/api/online/sources", get(online_api::get_sources))
        .route("/api/online/seed", get(online_api::get_seed))
        .route(
            "/api/online/install_seed",
            post(online_api::post_install_seed),
        )
        .route("/api/online/src", get(online_api::get_src))
        .route("/api/online/install", post(online_api::post_install))
        .route("/api/online/dl/check", post(online_dl::post_check))
        .route("/api/online/dl/start", post(online_dl::post_start))
        .route(
            "/api/online/dl/page",
            post(online_dl::post_page).layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route("/api/online/dl/finish", post(online_dl::post_finish))
        .route("/api/online/dl/cancel", post(online_dl::post_cancel))
        .route("/api/online/dl/pending", get(online_dl::get_pending))
        .route(
            "/api/online/dl/subs",
            get(online_dl::get_subs).post(online_dl::post_subs),
        )
        // 文档契约路径（下划线别名，行为完全相同）
        .route("/api/online_dl/check", post(online_dl::post_check))
        .route("/api/online_dl/start", post(online_dl::post_start))
        .route(
            "/api/online_dl/page",
            post(online_dl::post_page).layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route("/api/online_dl/finish", post(online_dl::post_finish))
        .route("/api/online_dl/cancel", post(online_dl::post_cancel))
        .route("/api/online_dl/pending", get(online_dl::get_pending))
        .route(
            "/api/online_dl/subs",
            get(online_dl::get_subs).post(online_dl::post_subs),
        )
        .route("/api/online/remove", post(online_api::post_remove))
        .route(
            "/api/online/remove_many",
            post(online_api::post_remove_many),
        )
        .route("/api/online/fetch", post(online_api::post_fetch))
        .route("/api/online/probe", post(online_api::post_probe))
        .route(
            "/api/online/cookies/clear",
            post(online_api::post_clear_cookies),
        )
        .route(
            "/api/online/data",
            get(online_api::get_data).post(online_api::post_data),
        )
        .route(
            "/api/online/favcover",
            get(online_api::get_favcover).post(online_api::post_favcover),
        )
        .route("/api/online_img", get(online_api::get_img))
        // ---- 网页版认证：登录页 / 换令牌 ----
        .route("/api/auth/state", get(auth::get_state))
        .route("/api/auth/login", post(auth::post_login))
        .route("/api/auth/logout", post(auth::post_logout));

    routes::anime_routes(r)
}


/// 兜底分发：不是 shim、不是宿主桥的请求全到这里。
async fn dispatch(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();

    // 未注册的 API 端点：回 ok:false / {}，不许掉进静态文件变成 404（K9）。
    if path.starts_with("/api/") {
        return not_impl_path(&method, &path);
    }

    // 静态文件只处理 GET/HEAD；其它方法明确拒绝
    if method != Method::GET && method != Method::HEAD {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": format!("{method} 不支持该路径：{path}")
            })),
        )
            .into_response();
    }

    statics::serve(&state, &path, req.headers()).await
}

/// K9 / FE-01：未实现端点的应答。
///
/// 未注册的 `/api/*` 一律 **HTTP 404 + `{ok:false, error}`**：
/// 以前 GET 回 `200 {}` 会让前端 `api()` 把空对象当成功数据静默吞掉
/// （系统性「按钮有反应但功能静默失效」的根因，见 05 FE-01）。
/// 只走 `.fallback` 兜底，已注册路由不会被误伤（匹配到路径但方法不对是 405，
/// 到不了这里）。
pub fn not_impl_impl(method: &Method, path: &str) -> Response {
    if method == Method::GET || method == Method::HEAD {
        tracing::warn!(%path, "[NOT_IMPL] 后端未实现该 GET");
    }
    (
        StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({
            "ok": false,
            "error": format!("本版后端未实现：{path}")
        })),
    )
        .into_response()
}

/// 供 `proxy` 在没有上游时调用。
pub fn not_impl_path(method: &Method, path: &str) -> Response {
    not_impl_impl(method, path)
}

/// 起服务。
pub async fn serve(state: Arc<AppState>, listener: TcpListener) -> std::io::Result<()> {
    // 内存回收线程：开机 20 秒后才开始看，空闲 25 秒且工作集过水位才收
    // （口径见 mh_core::memtrim，过场/阅读器两条闸它自己再判一遍）。
    mh_core::memtrim::start();
    // 启动存储卫生：清理硬崩溃留下的陈旧 `.tmp-*` 孤儿、本软件旧崩溃转储与
    // WebView2 Crashpad 旧报告（详见 storage_hygiene）。放后台线程，IO 不阻断启动。
    {
        let hy_data = state.data_dir.clone();
        tokio::task::spawn_blocking(move || storage_hygiene::run_startup(&hy_data));
    }
    // 启动恢复（PKG-03）：上次同步快照应用中途崩溃遗留的 manifest/staging，后台线程回滚清理。
    // 失败只记日志，不阻断服务启动。
    {
        let rec_data = state.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            let r = crate::sync_snapshot::recover_sync_apply(&rec_data);
            if r.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
                tracing::warn!(result = %r, "启动恢复 sync_apply 未完全成功");
            } else if r.get("recovered").and_then(serde_json::Value::as_bool) == Some(true) {
                tracing::info!(result = %r, "启动恢复：已回滚遗留的同步快照应用");
            }
        });
    }
    // 自动备份周期任务（DS-15）：每 60 秒 tick 一次，状态仅存于本进程内存（与 dataguard 设计一致）。
    spawn_auto_backup(state.data_dir.clone());
    // 缩略图/阅读页磁盘缓存低频 GC：启动后跑一次，此后每 10 分钟检查上限。
    spawn_cache_gc(state.clone());
    // 必须带 ConnectInfo：认证按 **peer 地址** 判回环（`Host` 头能伪造，
    // 拿它判"是不是本机"等于把门开给任何会改头的人）。
    // 在线看的中继地址要交给**外部播放器**，必须是绝对地址 —— 端口只能在这里回填
    if let Ok(addr) = listener.local_addr() {
        anime_onsrc::set_port(&state, addr.port());
        host_api::MAIN_PORT.store(addr.port(), std::sync::atomic::Ordering::SeqCst);
        security::note_bind_ip(addr.ip());
    }
    spawn_control(state.clone());
    crate::sync_api::spawn_sync_loop(state.clone());
    tokio::spawn(anime_onsrc_auto::refresh_subscription(state.clone()));
    // 卡片预备：单 worker 等队列，不主动全库预热。
    onsrc_pick::init(state.clone());
    // 搜索联想的封面预热：开机 12 秒后自己跑，用户打开搜索页时图已经在磁盘上。
    // 走服务端而不是浏览器 <img>：几百张图会占满同源 6 条连接，把别的接口堵死。
    tokio::spawn(warm_pool_covers_later(state.clone()));
    // 动画发现（放送表/榜单/首屏封面）改为首次请求发现接口时按需预热，见 anime_discover。
    axum::serve(
        listener,
        app(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
}

/// 缩略图/阅读页缓存清理周期：启动后先跑一次，此后每 10 分钟低频检查。
const CACHE_GC_STARTUP_DELAY: std::time::Duration = std::time::Duration::from_secs(30);
const CACHE_GC_INTERVAL: std::time::Duration = std::time::Duration::from_secs(600);

/// 后台低频清理 `thumbs` / `reads` 磁盘缓存（总量超 `cacheMaxBytes` 删最旧）。
/// 扫描与删除是同步 IO，放 `spawn_blocking`，不阻塞 tokio worker；生命周期随 `serve()`。
fn spawn_cache_gc(state: Arc<AppState>) {
    tokio::spawn(async move {
        tokio::time::sleep(CACHE_GC_STARTUP_DELAY).await;
        loop {
            let max_bytes = state.cache_max_bytes();
            let thumbs = state.thumbs.clone();
            let reads = state.reads.clone();
            let res = tokio::task::spawn_blocking(move || {
                thumbs.gc(max_bytes);
                reads.gc(max_bytes);
            })
            .await;
            if let Err(e) = res {
                tracing::warn!(error = %e, "缓存清理任务异常");
            }
            tokio::time::sleep(CACHE_GC_INTERVAL).await;
        }
    });
}

/// 自动备份循环（DS-15）：每 60 秒 tick 一次 `dataguard::auto_backup_tick`，
/// 同步 zip 写入放 `spawn_blocking`；`AutoBackup` 状态仅本进程内存持有。
fn spawn_auto_backup(data: std::path::PathBuf) {
    tokio::spawn(async move {
        let st = Arc::new(std::sync::Mutex::new(mh_core::dataguard::AutoBackup::new()));
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let d = data.clone();
            let st2 = st.clone();
            let res = tokio::task::spawn_blocking(move || {
                let mut guard = match st2.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                mh_core::dataguard::auto_backup_tick(now, &d, &mut guard)
            })
            .await;
            match res {
                Ok(Some(Ok(v))) => tracing::info!(result = %v, "自动备份完成"),
                Ok(Some(Err(e))) => tracing::warn!(error = %e, "自动备份失败"),
                Ok(None) => {}
                Err(e) => tracing::warn!(error = %e, "自动备份任务异常"),
            }
        }
    });
}

/// 开机预热联想候选池的封面（失败不影响任何功能）。
async fn warm_pool_covers_later(st: Arc<AppState>) {
    tokio::time::sleep(std::time::Duration::from_secs(12)).await;
    let pool = onsrc_series::title_pool(&st.data_dir);
    let covers: Vec<String> = pool
        .get("items")
        .and_then(serde_json::Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|it| it.get("cover").and_then(serde_json::Value::as_str))
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();
    drop(pool);
    st.covers.warm_pool(&st, covers);
}

/// 起**控制端口**（窗口按钮专用，见 `host_api` 文件头）。
///
/// 单独一个 listener 的真正理由：浏览器的 6 条连接是按 origin 算的，
/// 同端口再开一条路由照样排在慢请求后面。换端口 = 换一份额度。
/// 绑 127.0.0.1（不触发防火墙，也不会被局域网访问）；绑不上就算了，
/// 垫片会退回同源，标题栏不会因此变哑。
fn spawn_control(state: Arc<AppState>) {
    tokio::spawn(async move {
        let listener = match TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(l) => l,
            Err(e) => {
                tracing::warn!(error = %e, "控制端口绑定失败，窗口按钮退回同源 HTTP");
                return;
            }
        };
        let port = match listener.local_addr() {
            Ok(a) => a.port(),
            Err(e) => {
                tracing::warn!(error = %e, "控制端口拿不到地址");
                return;
            }
        };
        host_api::CTL_PORT.store(port, std::sync::atomic::Ordering::SeqCst);
        tracing::info!(port, "控制端口已就绪（窗口按钮）");
        if let Err(e) = axum::serve(listener, host_api::control_app(state)).await {
            tracing::warn!(error = %e, "控制端口退出");
        }
    });
}

#[cfg(test)]
#[path = "lib_parts/tests.rs"]
mod tests;

#[cfg(test)]
mod origin_tests {
    use super::*;

    #[test]
    fn allowed_origin_matches_local_and_tauri_only() {
        for ok in [
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
            "http://127.0.0.1",
            "http://127.0.0.1:3200",
            "https://127.0.0.1:8443",
            "http://localhost",
            "http://localhost:3200",
            "https://LOCALHOST:3200",
            "http://[::1]",
            "http://[::1]:3200",
            "https://[::1]:8443",
        ] {
            assert!(is_allowed_origin(ok), "expected allowed: {ok}");
        }
        for bad in [
            "",
            "null",
            "https://evil.example",
            "http://127.0.0.1.evil.example",
            "http://localhost@evil.example",
            "http://127.0.0.1:3200/path",
            "http://[::1]:3200/path",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:",
            "http://tauri.localhost:3200",
            "ftp://localhost:3200",
        ] {
            assert!(!is_allowed_origin(bad), "expected rejected: {bad}");
        }
    }

    #[tokio::test]
    async fn origin_guard_blocks_cross_origin_mutating_api() {
        use tower::ServiceExt;

        let dir = std::env::temp_dir().join(format!("mh-csrf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::with_cloud(
            std::path::PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            cloud::Hub::real(),
        );
        let router = app(state);

        let evil = Request::builder()
            .method("POST")
            .uri("/api/library/move_store")
            .header("origin", "https://evil.example")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(r#"{"to":"","ids":[]}"#))
            .unwrap();
        let resp = router.clone().oneshot(evil).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        let no_origin = Request::builder()
            .method("POST")
            .uri("/api/library/move_store")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(r#"{"to":"","ids":[]}"#))
            .unwrap();
        let resp = router.oneshot(no_origin).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let _ = std::fs::remove_dir_all(&dir);
    }
}