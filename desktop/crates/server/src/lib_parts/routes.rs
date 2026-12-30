use super::*;

/// 动画相关的路由：本地账本 / qB 下载 / 缺集判定 / 资源搜索 / 在线看。
///
/// 再拆一层是因为 `tool_routes` 也顶到 120 行硬线了 —— 这一组全是"动画库 + 在线源"，
/// 和书库那堆没有关系，分开也更好找。
pub(super) fn anime_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r
        // ---- 动画库本地账本：在线追番登记 / 在线集隐藏 / 屏蔽目录 ----
        .route(
            "/api/anime/online/keep",
            post(anime_online::post_online_keep),
        )
        .route(
            "/api/anime/online/state",
            post(anime_online::post_online_state),
        )
        .route(
            "/api/anime/online/hide",
            post(anime_online::post_online_hide),
        )
        .route(
            "/api/anime/online/hidden",
            get(anime_online::get_online_hidden),
        )
        .route("/api/anime/block", post(anime_online::post_block))
        .route("/api/anime/delete", post(anime_online::post_delete))
        .route("/api/anime/purge", post(anime_online::post_purge))
        // ---- 杂项小端点：都只读本地 / 只回人话 ----
        .route("/api/archive/status", get(misc_small::get_archive_status))
        .route("/api/worker_code", get(misc_small::get_worker_code))
        .route("/api/mem/reader", post(misc_small::post_mem_reader))
        .route(
            "/api/store/provision",
            post(misc_small::post_store_provision),
        )
        // ---- qBittorrent 下载：把链接交给 qB，看进度，删任务 ----
        .route("/api/anime/qbt", get(qbt_api::get_qbt))
        .route("/api/anime/qbt/start", post(qbt_api::post_qbt_start))
        .route("/api/anime/dl", post(qbt_api::post_dl))
        .route("/api/anime/dl/list", get(qbt_api::get_dl_list))
        .route("/api/anime/task/remove", post(qbt_api::post_task_remove))
        .route("/api/anime/task/pause", post(qbt_api::post_task_pause))
        .route("/api/anime/torrent/peek", post(qbt_api::post_torrent_peek))
        .route(
            "/api/anime/torrent/forget",
            post(qbt_api::post_torrent_forget),
        )
        // ---- Bangumi 缺集判定 / 站外详情页----
        .route("/api/anime/aired", get(anime_aired::get_aired))
        // 首屏聚合：一次返回 subject + aired（并发拉取，短预算超时）+ 已缓存 onsrc。
        // 首屏聚合：subject + aired（并发/短预算）+ 已缓存 onsrc。
        .route("/api/anime/detail-bundle", get(anime_api::get_detail_bundle))
        .route("/api/anime/site", post(anime_aired::post_site))
        // ---- telegra.ph 导入：拆引用写账本，一张图都不下载 ----
        .route("/api/telegraph/import", post(telegraph_import::post_import))
        .route(
            "/api/telegraph/import/status",
            get(telegraph_import::get_import_status),
        )
        // ---- BT 资源搜索：五个 RSS 源，不依赖 BT 引擎 ----
        .route(
            "/api/anime/resources",
            post(anime_resources::post_resources),
        )
        // ---- 在线看：源注册表 + 本机 HLS 中继 ----
        .route("/api/anime/onsrc/sources", get(anime_onsrc::get_sources))
        .route("/api/anime/onsrc/search", post(anime_onsrc::post_search))
        .route("/api/anime/onsrc/suggest", post(anime_onsrc::post_suggest))
        .route("/api/anime/onsrc/titles", get(anime_onsrc::get_titles))
        .route("/api/anime/onsrc/detail", post(anime_onsrc::post_detail))
        .route("/api/anime/onsrc/prepare", post(onsrc_pick::post_prepare))
        .route("/api/anime/onsrc/play", post(anime_onsrc::post_play))
        .route("/api/anime/onsrc/probe", post(anime_onsrc::post_probe))
        .route("/api/anime/onsrc/switch", post(anime_onsrc::post_switch))
        .route("/api/anime/onsrc/auto", post(anime_onsrc_auto::post_auto))
        .route("/api/anime/onsrc/pick", post(anime_onsrc_auto::post_pick))
        .route(
            "/api/anime/onsrc/subscription/status",
            get(anime_onsrc_auto::get_subscription_status),
        )
        .route("/api/anime/onsrc/open", post(anime_onsrc::post_open))
        .route("/api/anime/onsrc/playing", post(anime_onsrc::post_playing))
        .route("/api/anime/onsrc/warm", post(anime_onsrc::post_warm))
        // 中继入口：播放器直接来要 m3u8 和分段
        .route(
            "/api/anime/onsrc/hls/{token}/{name}",
            get(anime_onsrc::get_hls),
        )
        // ---- 补缺集：BT 只用于下载，不做边下边播 ----
        .route("/api/anime/fill", post(anime_fill::post_fill))
        .route("/api/anime/fill/warm", post(anime_fill::post_fill_warm))
        .route("/api/anime/bt/prepare", post(anime_bt::post_prepare))
        .route("/api/anime/bt/open", post(anime_bt::post_open))
        .route("/api/anime/bt/scout", post(anime_bt::post_scout))
        .route("/api/anime/bt/cache", get(anime_bt::get_cache))
        .route(
            "/api/anime/bt/cache/clear",
            post(anime_bt::post_cache_clear),
        )
        // ---- 播放器增强模块：插帧 0 体积；超分 76KB 按需安装 ----
        .route("/api/anime/plugins", get(anime_plugins::get_plugins))
        .route(
            "/api/anime/plugins/toggle",
            post(anime_plugins::post_toggle),
        )
        .route(
            "/api/anime/plugins/superres/install",
            post(anime_plugins::post_superres_install),
        )
        .route(
            "/api/anime/plugins/superres/remove",
            post(anime_plugins::post_superres_remove),
        )
        // ---- 插帧包：主包不带引擎，按需下载/校验/原子替换 ----
        .route("/api/anime/enhance", get(anime_enhance::get_enhance))
        .route(
            "/api/anime/enhance/install",
            post(anime_enhance::post_install),
        )
        .route(
            "/api/anime/enhance/remove",
            post(anime_enhance::post_remove),
        )
}
