//! 共享状态。
//!
//! 现版是「173 个模块级可变容器 + 45 个 daemon 线程」。
//! 这里把它们收敛成一个显式的 `AppState`：每搬一个域就加**一个**服务字段，
//! 不许再冒出全局 `static mut`。
//!
//! P1 起 `store` 是真正的读写入口（P0 时只有一个只读的 `ConfigDoc`）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

use mh_core::index::Index;
use mh_core::store::Store;
use mh_core::thumbs::ThumbCache;

use crate::cloud;
use crate::host::HostOps;
use crate::library_service::LibraryService;
use crate::queue::Queue;

/// 在线播放的换源闸门：前端只上报"断了"，允不允许转、转几次由这里决定。
#[derive(Default)]
pub struct OnsrcGuard {
    pub manual_until: f64,
    pub opened_at: f64,
    /// 首帧回报时间；0 = 还没出画面。自动转源只认这个，不认 opened_at。
    pub playing_at: f64,
    pub last_auto_at: f64,
    pub auto_count: u8,
}

pub struct AppState {
    /// 前端静态根（`web/` 的绝对路径）。
    pub web_root: PathBuf,
    /// 用户数据目录（`data/`）。
    pub data_dir: PathBuf,
    /// 通用 HTTP 客户端。**无 TLS**（只连本机/局域网）；外网走各服务的专用客户端。
    pub http: reqwest::Client,
    /// 宿主能力（窗口/拖放/回收站）。无窗口模式下是 `NullHost`。
    pub host: Arc<dyn HostOps>,
    /// 配置与进度（P1 起由 Rust 真正读写）。
    ///
    /// 用 `Arc`：桌面壳的宿主（拖放登记书源）与 HTTP 层必须**共用同一份内存配置**，
    /// 否则宿主写完 `sources`，`/api/library` 还拿着旧快照，用户看到"登记成功但没书"。
    pub store: Arc<Store>,
    /// 书库扫描缓存（P2b 起）。
    pub library: Arc<LibraryService>,
    /// 动画库：索引缓存 + 扫描状态（P4a）
    pub anime: Arc<crate::anime_service::AnimeService>,
    /// 动画封面：缓存 / Bangumi / 图片代理 / 预热（P4b）
    pub covers: Arc<crate::anime_covers::CoverService>,
    /// 动画 BGM 评分：本地缓存 + 后台补（卡片左下角那枚角标）
    pub scores: Arc<crate::anime_scores::ScoreService>,
    /// PDF 页索引（扫一次，之后按页 seek）
    pub pdf: Arc<crate::pdf::PdfCache>,
    /// 云端账本 `index.json`（P2b 起）。
    pub index: Arc<Index>,
    /// 云端库驱动的工厂（P3b 起）。生产态是真网络，测试可注入假传输。
    pub cloud: cloud::Hub,
    /// 上传队列（P3c 起）。启动时从 `data/queue.json` 捞回未完成项，**不自动开跑**。
    pub queue: Arc<Queue>,
    /// 下载到本地。跑在独立线程，进度从 `/api/status.download` 出。
    pub downloads: Arc<crate::downloads::Downloads>,
    /// 在线漫画源：脚本存取 + 代发 HTTP + 代取图片。
    /// **不执行 JS** —— 源脚本在前端 `online-engine.js` 里跑。
    pub online: Arc<crate::online::Online>,
    /// 在线漫画一键下载入库的暂存任务。
    pub online_dl: Arc<crate::online_dl::OnlineDl>,
    /// 网页版的令牌认证。只监听回环时是关着的。
    pub auth: crate::auth::Auth,
    /// 封面缩略图磁盘缓存（P2c 起）。
    pub thumbs: ThumbCache,
    /// 阅读页降采样缓存（P2e 起）。over-READ_MAX 的页只缩一次。
    pub reads: ThumbCache,
    /// 进程启动时刻（`/api/status` 的 uptime 用，P3 起）。
    pub started_at: Instant,
    /// 少量"最近一次"的诊断信息，避免为此开一个全局 static。
    pub last_errors: RwLock<Vec<String>>,
    /// 最近一次在线源订阅拉取的结果（只读状态接口用）。
    pub sub_status: RwLock<Value>,
    /// 在线播放换源闸门（手动锁 / 稳定期 / 自动冷却与次数）。
    pub onsrc_guard: Mutex<OnsrcGuard>,
    /// 正在预热阅读页的书 id（防止同一本被反复排队）。
    pub warming: RwLock<std::collections::HashSet<u64>>,
    /// 实际监听的端口。在线看的中继地址
    /// （`http://127.0.0.1:<port>/api/anime/onsrc/hls/<token>/…`）要交给**外部播放器**，
    /// 必须是绝对地址，所以只能在 bind 之后回填（`serve()` 里做）。
    pub port: std::sync::atomic::AtomicU16,
    /// 跨电脑轻量云同步运行时（防抖落库 / 乐观锁 / 失败退避）。
    pub sync: Arc<crate::sync_api::SyncRuntime>,
    /// 安装包下载进度（检查更新 → 下载 → 交给 NSIS 安装）。
    /// 与插帧包同一套做法：下载在后台任务里跑，接口只读快照。
    pub update_job: crate::update_api::JobSlot,
}

impl AppState {
    pub fn new(
        web_root: PathBuf,
        data_dir: PathBuf,
        host: Arc<dyn HostOps>,
    ) -> Arc<Self> {
        Self::with_cloud(web_root, data_dir, host, cloud::Hub::real())
    }

    /// 同 `new`，但允许注入云端驱动工厂（单测用假传输跑全流程，不联网）。
    pub fn with_cloud(
        web_root: PathBuf,
        data_dir: PathBuf,
        host: Arc<dyn HostOps>,
        cloud: cloud::Hub,
    ) -> Arc<Self> {
        Self::with_home(web_root, data_dir, host, cloud, crate::online::user_base())
    }

    /// 再进一步：显式指定在线源的**用户级备份目录**。
    ///
    /// 单测必须走这条并传自己的临时目录 —— 否则 `kv_set` / `fav_cover_save`
    /// 会写进用户真实的 `%APPDATA%\MangaNest`（踩过一次：测试的键混进了
    /// 用户真 online-data.json）。
    pub fn with_home(
        web_root: PathBuf,
        data_dir: PathBuf,
        host: Arc<dyn HostOps>,
        cloud: cloud::Hub,
        online_home: PathBuf,
    ) -> Arc<Self> {
        // 默认不认证：只有 `mh-server --host 0.0.0.0` 那条路会换成
        // `with_auth` 造出来的 opener。库里写死关着，避免"忘了开监听却要求登录"。
        Self::with_auth(
            web_root,
            data_dir,
            host,
            cloud,
            online_home,
            crate::auth::Auth::disabled(),
        )
    }

    /// 全参版本：连认证状态一起注入（`mh-server --host` 用）。
    #[allow(clippy::too_many_arguments)]
    pub fn with_auth(
        web_root: PathBuf,
        data_dir: PathBuf,
        host: Arc<dyn HostOps>,
        cloud: cloud::Hub,
        online_home: PathBuf,
        auth: crate::auth::Auth,
    ) -> Arc<Self> {
        let store = open_store(&data_dir);
        Self::with_parts(
            web_root,
            data_dir,
            host,
            cloud,
            online_home,
            auth,
            store,
        )
    }

    /// 桌面壳与网页版共用：Store 在启动处先建好，**宿主与 HTTP 层共用同一份**。
    ///
    /// 拖放要往 `sources` 里登记；如果宿主自己读一遍 `config.json`、HTTP 层又
    /// 守着自己的内存副本，登记就永远不生效（"登记成功但书架一本没有"）。
    /// 共用同一个 `Arc<Store>` 从根上消掉这个问题。
    ///
    /// `auth` 由调用方给：桌面壳传 [`crate::auth::Auth::disabled`]（只监听回环），
    /// 网页版传 `mh-server` 按 `--host/--token` 造出来的那份。
    pub fn with_store(
        web_root: PathBuf,
        data_dir: PathBuf,
        host: Arc<dyn HostOps>,
        store: Arc<Store>,
        auth: crate::auth::Auth,
    ) -> Arc<Self> {
        Self::with_parts(
            web_root,
            data_dir,
            host,
            cloud::Hub::real(),
            crate::online::user_base(),
            auth,
            store,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn with_parts(
        web_root: PathBuf,
        data_dir: PathBuf,
        host: Arc<dyn HostOps>,
        cloud: cloud::Hub,
        online_home: PathBuf,
        auth: crate::auth::Auth,
        store: Arc<Store>,
    ) -> Arc<Self> {
        // 通用客户端：不自动跟随重定向（telegra.ph 的 302 语义由上层决定），
        // 不设全局超时（上传/下载都是长请求），连接池给够。
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .read_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(16)
            .build()
            // Client 实现了 Default：极端情况下退回默认配置，
            // 也比在启动路径上 panic 好（前端至少能看到一个连不上的错误）
            .unwrap_or_default();

        let queue = Queue::new(&data_dir);
        // 注意顺序：data_dir 在结构体初始化时会被 move，Index 必须先建
        let index = Arc::new(Index::new(&data_dir));
        // 内置源目录跟着 `web/` 走（exe 旁边 / repo 根）。测试里 `web` 是相对路径，
        // 找不到种子时 `Online` 会静默跳过，不报错。
        let seed_dir = web_root
            .parent()
            .unwrap_or_else(|| Path::new("web"))
            .join("online_seed");
        let online = crate::online::Online::with_home(&data_dir, seed_dir, online_home);
        let thumbs = ThumbCache::new(data_dir.join("cache").join("thumbs"));
        let reads = ThumbCache::new(data_dir.join("cache").join("read"));
        let sync = Arc::new(crate::sync_api::SyncRuntime::new(&data_dir));

        let online_dl = Arc::new(crate::online_dl::OnlineDl::new(&data_dir));
        let cfg_now = store.config();
        crate::onsrc_http::set_http_proxy(&mh_core::store::s(cfg_now.get("httpProxy")));
        Arc::new(Self {
            web_root,
            data_dir,
            http,
            host,
            store,
            library: Arc::new(LibraryService::new()),
            anime: Arc::new(crate::anime_service::AnimeService::new()),
            covers: Arc::new(crate::anime_covers::CoverService::new()),
            scores: Arc::new(crate::anime_scores::ScoreService::new()),
            pdf: Arc::new(crate::pdf::PdfCache::new()),
            index,
            cloud,
            queue,
            downloads: Arc::new(crate::downloads::Downloads::new()),
            online,
            online_dl,
            auth,
            thumbs,
            reads,
            started_at: Instant::now(),
            last_errors: RwLock::new(Vec::new()),
            sub_status: RwLock::new(serde_json::json!({
                "ok": null, "at": 0, "host": "", "applied": 0, "code": "", "error": ""
            })),
            onsrc_guard: Mutex::new(OnsrcGuard::default()),
            warming: RwLock::new(std::collections::HashSet::new()),
            port: std::sync::atomic::AtomicU16::new(0),
            sync,
            update_job: std::sync::Arc::new(std::sync::Mutex::new(
                crate::update_api::UpdateJob::default(),
            )),
        })
    }

    /// 缩略图/阅读页磁盘缓存默认上限（每个缓存目录 256 MiB）。
    pub const fn default_cache_max_bytes() -> u64 {
        256 * 1024 * 1024
    }

    /// 单个缓存目录上限：`config.cacheMaxBytes`（数字或数字字符串）优先，缺省/非法回 256 MiB，
    /// 过小值按 1 MiB 下限夹紧，避免误配置把缓存清成 0。
    pub fn cache_max_bytes(&self) -> u64 {
        const MIN_BYTES: u64 = 1024 * 1024;
        let raw = self
            .config()
            .get("cacheMaxBytes")
            .and_then(|v| match v {
                Value::Number(n) => n.as_u64(),
                Value::String(s) => s.trim().parse::<u64>().ok(),
                _ => None,
            });
        match raw {
            Some(n) if n > 0 => n.max(MIN_BYTES),
            _ => Self::default_cache_max_bytes(),
        }
    }

    /// 配置快照（含未知键）。**含明文密钥** —— 回前端时按端点语义决定是否打码。
    pub fn config(&self) -> Map<String, Value> {
        self.store.config()
    }

    pub fn config_path(&self) -> PathBuf {
        self.data_dir.join("config.json")
    }

    /// 记一条诊断（有界，最多 50 条）。给 `/api/diagnostics` 用。
    pub fn note_error(&self, msg: impl Into<String>) {
        let mut g = self.last_errors.write().unwrap_or_else(|e| e.into_inner());
        if g.len() >= 50 {
            g.remove(0);
        }
        g.push(msg.into());
    }

    pub fn recent_errors(&self) -> Vec<String> {
        self.last_errors
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

/// 建一份 Store 并补首次启动的默认漫画库。桌面壳与 HTTP 层共用。
pub fn open_store(data_dir: &Path) -> Arc<Store> {
    let store = Arc::new(Store::new(data_dir));
    // 首次启动给一个内置漫画库（<data>/manga），不让用户先选目录。
    ensure_default_manga_root(&store, data_dir);
    store
}

/// 首次启动自动启用**内置漫画库**：`<data>/manga`。
///
/// 默认应该是软件内部已经选好的本地路径，开箱即用；
/// 想读自己已有的漫画库，再去设置页点「选择」换成外部目录。
///
/// 只补首次启动（`wizardDone` 还没写、`mangaRoot` 为空）；老用户已经
/// 明确清空根目录时不强行塞回去。
fn ensure_default_manga_root(store: &Store, data_dir: &Path) {
    let cfg = store.config();
    let root = cfg
        .get("mangaRoot")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !root.is_empty() {
        return;
    }
    let done = match cfg.get("wizardDone") {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => matches!(s.as_str(), "yes" | "true" | "1"),
        _ => false,
    };
    if done {
        return;
    }
    let dir = data_dir.join("manga");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        tracing::warn!(error = %e, "默认漫画库目录建不出来");
        return;
    }
    let mut patch = Map::new();
    patch.insert(
        "mangaRoot".into(),
        Value::String(dir.to_string_lossy().to_string()),
    );
    store.save_config(&patch);
    tracing::info!(path = %dir.display(), "已启用内置漫画库");
}

/// 便携版目录约定：`exe` 旁边就是 `data/` 和 `web/`。
///
/// ⚠ 与现版一致：**数据永远落在 exe 旁边**，不落临时目录
/// （ARCHITECTURE「冻结态不能拿 HERE 存数据」）。
pub fn resolve_dirs(exe_dir: &Path, data_override: Option<&Path>) -> (PathBuf, PathBuf) {
    let web = if exe_dir.join("web").is_dir() {
        exe_dir.join("web")
    } else {
        // 开发态：`<repo>/target/<triple>/<profile>/xx.exe` → 回溯找 `web/`
        let mut p = exe_dir.to_path_buf();
        for _ in 0..4 {
            if p.join("web").is_dir() {
                return (
                    p.join("web"),
                    data_override
                        .map(Path::to_path_buf)
                        .unwrap_or_else(|| p.join("data")),
                );
            }
            if !p.pop() {
                break;
            }
        }
        exe_dir.join("web")
    };
    let data = data_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| exe_dir.join("data"));
    (web, data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mh-state-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn state_builds_without_window() {
        let dir = tmp("a");
        let state = AppState::new(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
        );
        // 空目录 → 出厂值（23 个键）
        assert_eq!(state.config().len(), 23);
        assert!(state.started_at.elapsed().as_secs() < 5);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn data_override_wins() {
        let (_, data) = resolve_dirs(Path::new("C:/nowhere"), Some(Path::new("D:/mydata")));
        assert_eq!(data, PathBuf::from("D:/mydata"));
    }

    #[test]
    fn error_ring_is_bounded() {
        let dir = tmp("b");
        let state = AppState::new(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
        );
        for i in 0..60 {
            state.note_error(format!("e{i}"));
        }
        let got = state.recent_errors();
        assert_eq!(got.len(), 50, "有界缓冲不该无限长");
        assert_eq!(got.last().map(String::as_str), Some("e59"), "保最新的");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_max_bytes_reads_config_with_default_and_floor() {
        let dir = tmp("cachecap");
        let state = AppState::new(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
        );
        assert_eq!(state.cache_max_bytes(), 256 * 1024 * 1024);
        let mut patch = Map::new();
        patch.insert("cacheMaxBytes".into(), Value::from(128u64 * 1024 * 1024));
        state.store.save_config(&patch);
        assert_eq!(state.cache_max_bytes(), 128 * 1024 * 1024);
        let mut patch = Map::new();
        patch.insert("cacheMaxBytes".into(), Value::String("2048".into()));
        state.store.save_config(&patch);
        assert_eq!(state.cache_max_bytes(), 1024 * 1024, "过小值夹到 1 MiB 下限");
        let mut patch = Map::new();
        patch.insert("cacheMaxBytes".into(), Value::String("bad".into()));
        state.store.save_config(&patch);
        assert_eq!(state.cache_max_bytes(), 256 * 1024 * 1024, "非法值回默认");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 首次启动：内置漫画库落在 `<data>/manga`，目录要真的建出来。
    #[test]
    fn default_manga_root_is_internal() {
        let dir = tmp("m");
        let store = Store::new(&dir);
        ensure_default_manga_root(&store, &dir);
        let root = store
            .config()
            .get("mangaRoot")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        assert_eq!(root, dir.join("manga").to_string_lossy());
        assert!(dir.join("manga").is_dir(), "默认库目录要自动建");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 老用户明确清空根目录后，不要每次启动又塞回默认值。
    #[test]
    fn default_manga_root_respects_explicit_empty_after_wizard() {
        let dir = tmp("n");
        let store = Store::new(&dir);
        let mut patch = Map::new();
        patch.insert("wizardDone".into(), Value::String("yes".into()));
        patch.insert("mangaRoot".into(), Value::String("".into()));
        store.save_config(&patch);
        ensure_default_manga_root(&store, &dir);
        let root = store
            .config()
            .get("mangaRoot")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        assert!(root.is_empty(), "已走完向导的空根目录不强行改");
        let _ = std::fs::remove_dir_all(&dir);
    }
}