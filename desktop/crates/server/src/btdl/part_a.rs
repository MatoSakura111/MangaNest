use super::*;
use std::path::PathBuf;

/// 界面上要报的引擎版本。librqbit 没有把 crate 版本导出成常量，升级依赖时改这一处。
pub(super) const ENGINE_VERSION: &str = "librqbit 9.1.0";

pub(super) static ENGINE: OnceCell<Arc<Api>> = OnceCell::const_new();

/// 引擎初始化失败冷却截止时刻：失败后 60s 内 `tasks()` 直接返回空/错误，不再同步重试
/// `Session::new_with_opts`（恢复 `data_dir/bt` 持久化会话可能耗时数秒）。否则引擎故障时
/// 前端每 2s 轮询都会同步初始化一次，把 server runtime 拖死。`get_or_try_init` 保证
/// 「并发只初始化一次、失败不缓存」，但失败不缓存正是需要这层冷却来兜住反复重试的原因。
static ENGINE_FAIL_UNTIL: std::sync::Mutex<Option<std::time::Instant>> =
    std::sync::Mutex::new(None);

/// 引擎有没有在这个进程里启动过。
///
/// 列表 / 缓存统计这类只读请求**不该顺手把 DHT 拉起来**：没下过东西的机器
/// 打开动画页不应该多一个 DHT 端口和一份 session。只有真正用过下载才返回 true。
pub fn started() -> bool {
    ENGINE.get().is_some()
}

/// 引擎在第一次用到时启动（不拖慢进程启动）。
/// 每个种子都会并入的公共 tracker。
///
/// 2026-11-26 实测（UDP 握手 + announce）：opentrackr / open.demonii /
/// open.stealth.si / tracker.torrent.eu.org / open.tracker.cl / 104.143.10.61
/// 都能在 1 秒内回 15~25 个 peer；而 tracker.openbittorrent / exodus.desync /
/// tr.bangumi.moe 全部超时 —— 别把超时的放进来拖慢 announce。
/// 同一个站尽量给 UDP + HTTP 两条，UDP 被 QoS 时还能走 HTTP。
pub const TRACKERS: &[&str] = &[
    "udp://tracker.opentrackr.org:1337/announce",
    "http://tracker.opentrackr.org:1337/announce",
    "udp://open.demonii.com:1337/announce",
    "http://open.demonii.com:1337/announce",
    "udp://open.stealth.si:80/announce",
    "http://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "https://tracker.torrent.eu.org/announce",
    "udp://open.tracker.cl:1337/announce",
    "http://open.tracker.cl:1337/announce",
    "udp://104.143.10.61:8000/announce",
    "http://104.143.10.61:8000/announce",
];

/// DHT 引导节点。librqbit 内置的两个都在墙外；多给三个常见的，谁先回话算谁。
pub(super) const DHT_BOOTSTRAP: &[&str] = &[
    "dht.transmissionbt.com:6881",
    "dht.libtorrent.org:25401",
    "router.bittorrent.com:6881",
    "router.utorrent.com:6881",
    "dht.aelitis.com:6881",
];

pub(super) async fn engine(state: &AppState) -> Result<Arc<Api>, String> {
    ENGINE
        .get_or_try_init(|| async {
            let root = state.data_dir.join("bt");
            let out = root.join("downloads");
            let dht = root.join("dht");
            for d in [&root, &out, &dht] {
                std::fs::create_dir_all(d).map_err(|e| format!("BT 目录建不出来：{e}"))?;
            }
            // 会话级 tracker：librqbit 在每次 add_torrent_internal 里把它并进
            // 种子的 announce 列表（连 `announce` 为空的裸磁力也吃）。
            let mut trackers = std::collections::HashSet::new();
            for t in TRACKERS {
                match url::Url::parse(t) {
                    Ok(u) => {
                        trackers.insert(u);
                    }
                    Err(e) => tracing::warn!(tracker = t, error = %e, "tracker 地址解析失败，跳过"),
                }
            }
            let opts = SessionOptions {
                // 任务列表 / only_files / 落点落盘，重启后接着下
                persistence: Some(SessionPersistenceConfig::Json { folder: Some(root) }),
                fastresume: true,
                trackers,
                // 入站监听：以前完全不监听，只能主动连出去，peer 永远连不进来。
                // 绑定 0.0.0.0:0（随机端口）+ UPnP 自动开端口；路由器不支持
                // UPnP 时最多是"没开成"，不影响主动连接。
                listen: Some(ListenerOptions {
                    mode: ListenerMode::TcpOnly,
                    listen_addr: std::net::SocketAddr::from(([0, 0, 0, 0], 0)),
                    enable_upnp_port_forwarding: true,
                    ipv4_only: true,
                    ..Default::default()
                }),
                // DHT 路由表别落到系统缓存 / 当前工作目录：跟着 data 走，
                // 换机器、换实例都不会串，也不会在程序目录留 dht.json。
                dht: Some(DhtSessionConfig {
                    bootstrap_addrs: Some(DHT_BOOTSTRAP.iter().map(|s| s.to_string()).collect()),
                    persistence: Some(DhtPersistenceConfig {
                        config_filename: Some(dht.join("dht.json")),
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            };
            let session = Session::new_with_opts(out, opts)
                .await
                .map_err(|e| format!("BT 引擎起不来：{e:#}"))?;
            let api = Arc::new(Api::new(session, None));
            // 恢复持久化会话后立刻对账清理：上次卡 99%/关闭的冗余任务会被续下、旧会话留下的
            // 已完成做种任务会一直挂着。这里先全量暂停止血，再判定「目标集本地已完整→forget」
            // 的冗余任务、恢复真正缺集的任务续下（详见 reconcile_api）。单条失败只 warn 不影响引擎。
            reconcile_api(&api, true).await;
            Ok::<_, String>(api)
        })
        .await
        .cloned()
}

/// 扫一个目录，收集其中视频文件名（与 `anime_fill::part_b::disk_episodes` 同一 `walk_dir` 口径：
/// 只收视频、跳过 junction/体积不足项）。供恢复后对账判定「本地已有集」用。
pub(super) fn scan_file_names(dir: &str) -> Vec<String> {
    let mut out = Vec::new();
    let root = Path::new(dir);
    if !root.is_dir() {
        return out;
    }
    mh_core::anime::walk_dir(
        root,
        &[] as &[String],
        &[] as &[String],
        &|| false,
        &mut |f| out.push(f.name),
        &mut || {},
    );
    out
}

/// 一个待对账任务的运行时快照（librqbit 侧收集、纯函数侧消费）。
struct ReconcileRow {
    idx: usize,
    hash: String,
    name: String,
    path: String,
    included: Vec<String>,
    finished: bool,
}

/// 一次「恢复后 / 运行期对账」：暂停（可选）→ 取每个任务选中文件 → 扫各落点目录 →
/// 纯函数 `reconcile_plan` 判定 → 执行 forget / 恢复续下。返回被清理的冗余任务数。
///
/// - `pause_first = true`（引擎启动恢复场景）：先全量暂停止血再比对；完成后把仍缺集的
///   `Keep` 任务 unpause 恢复续下，已 done 的保持暂停不做种。
/// - `pause_first = false`（运行期节流场景）：不动正在下的任务，只把「全部目标集本地已完整」
///   的冗余任务 forget 掉。
pub(super) async fn reconcile_api(api: &Api, pause_first: bool) -> usize {
    let list = api.api_torrent_list_ext(ApiTorrentListOpts { with_stats: true });
    let mut rows: Vec<ReconcileRow> = Vec::new();
    for t in &list.torrents {
        let Some(idx) = t.id else { continue };
        let (state, finished) = match &t.stats {
            Some(s) => (format!("{}", s.state), s.finished),
            None => (String::new(), false),
        };
        // error 失败终态保持原样：不暂停、不对账（前端有失败清理逻辑）。
        if state.eq_ignore_ascii_case("error") {
            continue;
        }
        if pause_first {
            if let Err(e) = api.api_torrent_action_pause(TorrentIdOrHash::Id(idx)).await {
                tracing::warn!(idx, error = %format!("{e:#}"), "对账：暂停任务失败，跳过");
                continue;
            }
        }
        let included = match api.api_torrent_details(TorrentIdOrHash::Id(idx)) {
            Ok(d) => d
                .files
                .map(|fs| {
                    fs.into_iter()
                        .filter(|f| f.included)
                        .map(|f| f.name)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
            Err(e) => {
                tracing::warn!(idx, error = %format!("{e:#}"), "对账：取任务文件列表失败，仅保守暂停");
                Vec::new()
            }
        };
        rows.push(ReconcileRow {
            idx,
            hash: t.info_hash.clone(),
            name: t.name.clone().unwrap_or_default(),
            path: t.output_folder.clone(),
            included,
            finished,
        });
    }
    // 扫盘：每个落点目录一次，阻塞 IO 丢 spawn_blocking，避免拖住 runtime。
    let mut disk: std::collections::BTreeMap<String, Vec<String>> = std::collections::BTreeMap::new();
    let mut seen: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for r in &rows {
        let key = norm_key(&r.path);
        if key.is_empty() || !seen.insert(key.clone()) {
            continue;
        }
        let p = r.path.clone();
        let names = tokio::task::spawn_blocking(move || scan_file_names(&p))
            .await
            .unwrap_or_default();
        disk.insert(key, names);
    }
    let tasks: Vec<ReconcileTask> = rows
        .iter()
        .map(|r| ReconcileTask {
            hash: r.hash.clone(),
            name: r.name.clone(),
            path: r.path.clone(),
            included: r.included.clone(),
            finished: r.finished,
            error: false,
        })
        .collect();
    let plan = reconcile_plan(&tasks, &disk);
    let mut forgotten = 0usize;
    for (row, (_h, action)) in rows.iter().zip(plan.iter()) {
        match action {
            ReconcileAction::Forget => {
                match api.api_torrent_action_forget(TorrentIdOrHash::Id(row.idx)).await {
                    Ok(_) => {
                        forgotten += 1;
                        tracing::info!(hash = %row.hash, "对账：目标集本地已完整，移出冗余任务（保留文件）");
                    }
                    Err(e) => tracing::warn!(hash = %row.hash, error = %format!("{e:#}"), "对账：forget 失败，保留任务"),
                }
            }
            ReconcileAction::Keep if pause_first && !row.finished => {
                if let Err(e) = api.api_torrent_action_start(TorrentIdOrHash::Id(row.idx)).await {
                    tracing::warn!(hash = %row.hash, error = %format!("{e:#}"), "对账：恢复续下失败，保持暂停");
                }
            }
            _ => {}
        }
    }
    forgotten
}

/// 运行期对账节流时间戳：前端 1.8s 轮询时最多 ~9s 跑一次，避免每次轮询都扫盘。
static RECONCILE_AT: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);

/// 运行期低开销节流对账：节流到 ~9s 一次，清掉「本地已完整却还挂在列表里一直显示下载中」的
/// 冗余任务。`get_dl_list` 每次轮询调用；引擎没起 / 冷却中直接跳过，绝不冷启动。
pub async fn maybe_reconcile(state: &AppState) {
    if !started() {
        return;
    }
    {
        let mut at = RECONCILE_AT.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if let Some(prev) = *at {
            if now.saturating_duration_since(prev) < Duration::from_secs(9) {
                return;
            }
        }
        *at = Some(now);
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(_) => return,
    };
    reconcile_api(&api, false).await;
}

/// 纯查询类接口（状态 / 任务列表）只在引擎已启动时才允许触碰引擎。
pub(super) fn query_ready(engine_started: bool) -> bool {
    engine_started
}

/// 引擎未启动时的状态应答：纯查询不得借机冷启动 DHT / UPnP 会话。
pub(super) fn idle_status() -> Value {
    json!({
        "ok": true,
        "running": false,
        "started": false,
        "engine": "librqbit",
        "version": ENGINE_VERSION,
        "base": "",
    })
}

/// 引擎未启动时的任务列表应答。
pub(super) fn idle_tasks() -> Value {
    json!({"ok": true, "engine": "librqbit", "items": [], "engineStarted": false})
}

/// 引擎已启动时的成功状态应答。
fn status_ok_doc() -> Value {
    json!({
        "ok": true,
        "running": true,
        "started": true,
        "engine": "librqbit",
        "version": ENGINE_VERSION,
        "base": "",
    })
}

fn status_err_doc(e: String) -> Value {
    json!({
        "ok": false,
        "running": false,
        "engine": "librqbit",
        "error": e,
    })
}

/// `GET /api/anime/qbt` —— 引擎状态。名字保留，前端不用改；未启动时只回未运行态。
pub async fn status(state: &AppState) -> Value {
    if !query_ready(started()) {
        return idle_status();
    }
    match engine(state).await {
        Ok(_) => status_ok_doc(),
        Err(e) => status_err_doc(e),
    }
}

/// `POST /api/anime/qbt/start` —— 显式启动引擎（含恢复持久化任务）并回状态。
pub async fn start(state: &AppState) -> Value {
    match engine(state).await {
        Ok(_) => status_ok_doc(),
        Err(e) => status_err_doc(e),
    }
}

/// `GET /api/anime/dl/list` —— 任务列表。
///
/// 前端轮询这条接口：**引擎没起来时也要把会话拉起来**（librqbit 的 JSON
/// 会话持久化会在 `engine` 里恢复上次的任务），否则重启后已持久化的任务
/// 在列表里永远看不到。`engine()` 用 `OnceCell::get_or_try_init` 保证只
/// 初始化一次，失败不缓存；DHT/UPnP 的冷启动代价由前端 2 秒一次轮询在
/// 首帧之后承担，不再由只读的 `status` 触发。初始化失败后由 `ENGINE_FAIL_UNTIL`
/// 做 60s 冷却，冷却期内直接返回，绝不每 2s 轮询都同步重试恢复会话（否则引擎
/// 故障会把 server runtime 拖死）。
///
/// ⚠ 必须用 `api_torrent_list_ext { with_stats: true }`：不带 stats 的列表里
/// `stats` 是 `None`，前端会看到进度恒 0、状态恒 initializing（真机踩过）。
pub async fn tasks(state: &AppState, limit: usize) -> Value {
    // 失败冷却：最近一次初始化失败后 60s 内直接返回，不再每个 2s 轮询都同步重试恢复会话。
    if let Some(until) = *ENGINE_FAIL_UNTIL.lock().unwrap_or_else(|e| e.into_inner()) {
        if std::time::Instant::now() < until {
            return json!({
                "ok": false,
                "error": "BT 引擎初始化失败冷却中，60 秒后自动重试",
                "items": [],
                "engineStarted": false,
            });
        }
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(e) => {
            *ENGINE_FAIL_UNTIL.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(std::time::Instant::now() + std::time::Duration::from_secs(60));
            tracing::warn!(error = %e, "BT 引擎启动失败，任务列表暂不可用（60s 内不再重试）");
            return json!({"ok": false, "error": e, "items": [], "engineStarted": false});
        }
    };
    // 成功启动：清掉失败冷却。
    *ENGINE_FAIL_UNTIL.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let doc = serde_json::to_value(
        api.api_torrent_list_ext(ApiTorrentListOpts { with_stats: true }),
    )
    .unwrap_or_default();
    // 不过滤任何状态：done / error / paused 的任务也要留在列表里给前端收尾。
    let items: Vec<Value> = doc
        .get("torrents")
        .and_then(Value::as_array)
        .map(|a| a.iter().take(limit).map(map_task).collect())
        .unwrap_or_default();
    json!({"ok": true, "engine": "librqbit", "items": items, "engineStarted": true})
}

/// 去掉空白的字符串字段。
fn trimmed_field(v: Option<&Value>) -> String {
    v.and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

/// 一条 librqbit 任务 → 前端要的形状。
///
/// 字段名是前端契约（`hash/name/progress/size/speed/state/eta/path/content_path/
/// done/downloaded/left/seeds/peers/swarm/swarm_peers/availability/added/engine`），
/// 只填值不增删。`done` 只认真值：librqbit 的 `finished`（已选文件下完，做种/暂停
/// 态下仍为 true）。**state == "error" 是失败终态，绝不算 done**（前端据此清理而非入库）。
/// `only_files` 选集时 `progress_bytes/total_bytes` 都是「所选文件」口径（`stats()` 用
/// `HaveNeededSelected`：`total = selected_bytes`、`progress = selected - needed`），
/// 选中集下完 `progress` 即到 1.0、`finished` 翻真；因此 done 只看 `finished`，
/// done 时把 progress 强制成 1.0、left 归 0，error 时保持真实比例（通常为 0）。
pub(super) fn map_task(t: &Value) -> Value {
    let st = t.get("stats").cloned().unwrap_or(Value::Null);
    let total = st.get("total_bytes").and_then(Value::as_u64).unwrap_or(0);
    let got = st
        .get("progress_bytes")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let state = st
        .get("state")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| "initializing".to_string());
    let finished = st.get("finished").and_then(Value::as_bool).unwrap_or(false);
    let (done, prog) = crate::btdl::task_state(finished, &state, got, total);
    let left = if done { 0 } else { total.saturating_sub(got) };
    // Speed 序列化成 `{"mbps": 1.5}`；librqbit 的 Speed::as_bytes 是
    // mbps * 1024 * 1024（这里叫 Mbps 实际是 MiB/s），照它的口径换算成 bytes/s。
    let speed = st
        .get("live")
        .and_then(|l| l.get("download_speed"))
        .and_then(|s| s.get("mbps"))
        .and_then(Value::as_f64)
        .map(|m| (m * 1_048_576.0).max(0.0) as u64)
        .unwrap_or(0);
    let folder = trimmed_field(t.get("output_folder"));
    // `content_path` 与 `path` 同值（番目录）：librqbit 列表项不吐单文件内容路径，
    // 补集直接下在番目录内，前端按目录前缀匹配任务。
    json!({
        "hash": t.get("info_hash").and_then(Value::as_str).unwrap_or(""),
        "name": t.get("name").and_then(Value::as_str).unwrap_or(""),
        "progress": prog,
        "size": total,
        "speed": speed,
        "state": state,
        "eta": 0,
        "path": folder,
        "content_path": folder,
        "done": done,
        "downloaded": got,
        "left": left,
        // librqbit 不提供 swarm 明细：0 = 未知，不是"没种"（见模块注释）
        "seeds": 0,
        "peers": 0,
        "swarm": 0,
        "swarm_peers": 0,
        "availability": 0.0,
        "added": 0,
        "engine": "librqbit",
    })
}

pub(super) fn add_opts(
    save: &str,
    only_files: Option<Vec<usize>>,
    overwrite: bool,
) -> AddTorrentOptions {
    AddTorrentOptions {
        output_folder: Some(save.to_string()),
        only_files,
        // DS-20 F7：默认不覆盖已存在的同名文件，避免静默冲掉用户已整理好的文件。
        // 断点续传/显式覆盖只能由上层在完成「预检 + 备份 + 用户确认」后传入 true。
        overwrite,
        paused: false,
        ..Default::default()
    }
}

#[cfg(test)]
mod overwrite_tests {
    use super::*;

    #[test]
    fn add_opts_defaults_to_no_overwrite() {
        let o = add_opts("D:/x", None, false);
        assert!(!o.overwrite, "默认不得静默覆盖同名文件");
    }

    /// 种子内文件相对路径绝不允许逃出 output_folder：`..` / 绝对路径 / 盘符全部拒绝。
    #[test]
    fn safe_join_rel_rejects_escapes() {
        assert!(safe_join_rel("D:/Anime/某番", "E01.mkv").is_some());
        assert!(safe_join_rel("D:/Anime/某番", "sub/E01.mkv").is_some());
        assert!(
            safe_join_rel("D:/Anime/某番", "../evil.mkv").is_none(),
            ".. 逃逸必须拒绝"
        );
        assert!(
            safe_join_rel("D:/Anime/某番", "a/../../b.mkv").is_none(),
            "中间 .. 逃逸必须拒绝"
        );
        assert!(
            safe_join_rel("D:/Anime/某番", "/abs/evil.mkv").is_none(),
            "绝对路径必须拒绝"
        );
        assert!(safe_join_rel("D:/Anime/某番", "").is_none());
    }
}

/// `add_*` 对「已存在」的统一判定：librqbit 的 `add_torrent` 对同 infohash 会
/// 返回 `AlreadyManaged`（`api_add_torrent` 里走 `Ok` 分支，带 `id` 与
/// `details.info_hash`），但个别路径（并发/持久化竞争）可能抛 400 文本错误。
/// 这里两层都兜：成功应答原样按 `add_doc` 规则出文档；报错文案里含
/// 「already managed / already exists」时按幂等处理——按 seed 只重取 hash 补回
/// `Ok(已存在 hash)`，语义是「没新增，但任务确实在会话里」，不是致命失败。
/// 其余错误（种子坏、引擎起不来）照旧 `ok:false`。上层（`qbt_api::post_dl` /
/// `anime_fill`）按 `ok:true` 计数，故重复提交不会再虚报成新任务。
pub(super) fn is_already_managed_error(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    m.contains("already managed") || m.contains("already exists")
}

/// 把「已管理」错误映射为 `Ok(已存在任务的 hash)`：拿到错误时手里只有原始
/// 输入（url 或字节），用同一输入再走一次 `list_only` 解析拿 infohash
/// （不落盘、不进列表）；拿不到就照实报原来的错。
async fn already_managed_doc(api: &Api, add: AddTorrent<'_>) -> Value {
    let parsed = api
        .api_add_torrent(
            add,
            Some(AddTorrentOptions {
                list_only: true,
                ..Default::default()
            }),
        )
        .await
        .ok()
        .and_then(|resp| serde_json::to_value(&resp).ok());
    let pick = |p: &str| {
        parsed
            .as_ref()
            .and_then(|d| d.pointer(p).cloned())
            .unwrap_or(Value::Null)
    };
    json!({
        "ok": true,
        "exists": true,
        "id": Value::Null,
        "hash": pick("/details/info_hash"),
        "name": pick("/details/name"),
        "engine": "librqbit",
    })
}

/// 加 magnet / http 种子直链。
/// http(s) 种子先经代理感知客户端下载成字节再 `add_bytes`，避免 librqbit 绕过系统 VPN 直连超时。
/// 同 infohash 已在会话里时返回 `Ok(已存在 hash)`（见 `already_managed_doc`），不重复新增。
pub async fn add_link(
    state: &AppState,
    link: &str,
    save: &str,
    only_files: Option<Vec<usize>>,
) -> Value {
    let u = link.trim();
    if u.is_empty() {
        return json!({"ok": false, "error": "没有链接"});
    }
    if u.starts_with("http://") || u.starts_with("https://") {
        return match fetch_torrent(state, u).await {
            Some(bytes) => add_bytes(state, bytes, save, only_files).await,
            None => json!({
                "ok": false,
                "error": "种子文件下载超时（已尝试代理与直连），可改用磁力链接或换源重试"
            }),
        };
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    match api
        .api_add_torrent(AddTorrent::from_url(u), Some(add_opts(save, only_files, false)))
        .await
    {
        Ok(resp) => add_doc!(Ok::<librqbit::api::ApiAddTorrentResponse, String>(resp)),
        Err(e) if is_already_managed_error(&format!("{e:#}")) => {
            already_managed_doc(&api, AddTorrent::from_url(u)).await
        }
        Err(e) => json!({"ok": false, "error": format!("{e:#}")}),
    }
}

/// 加种子字节（mikan 的直链会挡外部下载器，必须我们自己带 UA/Referer 下好）。
/// 同 infohash 已在会话里时返回 `Ok(已存在 hash)`（见 `already_managed_doc`），不重复新增。
pub async fn add_bytes(
    state: &AppState,
    bytes: Vec<u8>,
    save: &str,
    only_files: Option<Vec<usize>>,
) -> Value {
    if bytes.is_empty() {
        return json!({"ok": false, "error": "种子是空的"});
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    match api
        .api_add_torrent(
            AddTorrent::from_bytes(bytes.clone()),
            Some(add_opts(save, only_files, false)),
        )
        .await
    {
        Ok(resp) => add_doc!(Ok::<librqbit::api::ApiAddTorrentResponse, String>(resp)),
        Err(e) if is_already_managed_error(&format!("{e:#}")) => {
            // 已管理的报错里拿不到 hash，用同一份字节走 list_only 补 hash
            already_managed_doc(&api, AddTorrent::from_bytes(bytes)).await
        }
        Err(e) => json!({"ok": false, "error": format!("{e:#}")}),
    }
}

/// 从任务列表里找某个 hash 的落点目录。
pub(super) fn folder_from_list(doc: &Value, hash: &str) -> Option<String> {
    doc.get("torrents")
        .and_then(Value::as_array)?
        .iter()
        .find(|t| t.get("info_hash").and_then(Value::as_str) == Some(hash))
        .and_then(|t| t.get("output_folder").and_then(Value::as_str))
        .map(str::to_string)
        .filter(|s| !s.trim().is_empty())
}

/// 一个 BT 任务当前选中文件的落盘快照（只读，不改变引擎状态）。
pub struct BtTaskFiles {
    pub hash: String,
    pub done: bool,
    pub output_folder: PathBuf,
    /// 选中文件（相对路径安全过滤后）拼出的完整落盘路径；是否真在盘上要再查 metadata。
    pub files: Vec<PathBuf>,
}

/// `folder + rel` 拼完整路径；`rel` 里只要出现 `..`(ParentDir) / 根 / 盘符前缀就判为
/// 逃逸并丢弃（防种子把文件写到 `output_folder` 之外）。`rel` 为空也丢弃。
pub(super) fn safe_join_rel(folder: &str, rel: &str) -> Option<PathBuf> {
    let relp = Path::new(rel);
    if relp.as_os_str().is_empty() {
        return None;
    }
    for comp in relp.components() {
        if !matches!(comp, std::path::Component::Normal(_)) {
            return None;
        }
    }
    Some(Path::new(folder).join(relp))
}

/// 只读列出全部 BT 任务（含 done 标记）与其选中文件的完整落盘路径。
///
/// 引擎没启动就回空（**绝不**为此冷启动 DHT）。error 失败终态跳过。
/// 文件路径经 [`safe_join_rel`] 防逃逸。供「未完成 BT 残片」统计与安全清理共用。
pub async fn task_file_lists(state: &AppState) -> Vec<BtTaskFiles> {
    if !started() {
        return Vec::new();
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(_) => return Vec::new(),
    };
    let list = api.api_torrent_list_ext(ApiTorrentListOpts { with_stats: true });
    let mut out = Vec::new();
    for t in &list.torrents {
        let Some(idx) = t.id else { continue };
        let st = t.stats.as_ref();
        let state_s = st.map(|s| format!("{}", s.state)).unwrap_or_default();
        if state_s.eq_ignore_ascii_case("error") {
            continue;
        }
        let done = st.map(|s| s.finished).unwrap_or(false);
        let folder = t.output_folder.clone();
        let files = match api.api_torrent_details(TorrentIdOrHash::Id(idx)) {
            Ok(d) => d
                .files
                .map(|fs| {
                    fs.into_iter()
                        .filter(|f| f.included)
                        .filter_map(|f| safe_join_rel(&folder, &f.name))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        out.push(BtTaskFiles {
            hash: t.info_hash.clone(),
            done,
            output_folder: PathBuf::from(&folder),
            files,
        });
    }
    out
}

/// 只读列出**未下完**任务（`done != true`）的选中文件；供缓存统计/清理使用。
pub async fn unfinished_task_files(state: &AppState) -> Vec<BtTaskFiles> {
    task_file_lists(state)
        .await
        .into_iter()
        .filter(|t| !t.done)
        .collect()
}

/// 删任务时 librqbit 会对 `output_folder` 调 `remove_directory_if_empty("")` ——
/// 这个目录是我们传进去的番目录 / 下载目录，不是种子名那一层；空了也要留住，
/// 否则「删一个任务」会把整部番的目录一起删掉（真机已踩）。
pub(super) fn keep_folder(folder: Option<&str>) -> bool {
    let Some(f) = folder else { return false };
    if f.trim().is_empty() {
        return false;
    }
    let p = Path::new(f);
    if p.exists() {
        return false;
    }
    std::fs::create_dir_all(p).is_ok()
}

/// 暂停 / 继续（`paused=true` 暂停，`false` 继续）。
///
/// 暂停是引擎态：保留任务与已下字节，继续时接着下，不重新校验整包；
/// 与 `remove` 是两件事，别拿删除当暂停用。
pub async fn set_paused(state: &AppState, hash: &str, paused: bool) -> Value {
    let h = hash.trim();
    if h.is_empty() {
        return json!({"ok": false, "error": "没有任务 hash"});
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let Ok(idx) = TorrentIdOrHash::parse(h) else {
        return json!({"ok": false, "error": "任务 hash 不对"});
    };
    let r = if paused {
        api.api_torrent_action_pause(idx).await
    } else {
        api.api_torrent_action_start(idx).await
    };
    match r {
        Ok(_) => json!({"ok": true, "paused": paused}),
        // 任务刚好自己下完 / 被删了：状态已经是用户想要的那一头，不算失败
        Err(e) if format!("{e:#}").contains("not found") => json!({"ok": true, "gone": true}),
        Err(e) => json!({"ok": false, "error": format!("{e:#}")}),
    }
}

/// 删除任务（`files=true` 连已下载文件一起删）。
pub async fn remove(state: &AppState, hash: &str, files: bool) -> Value {
    let h = hash.trim();
    if h.is_empty() {
        return json!({"ok": false, "error": "没有任务 hash"});
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let Ok(idx) = TorrentIdOrHash::parse(h) else {
        return json!({"ok": false, "error": "任务 hash 不对"});
    };
    // 删除前先记住落点：删完可能已经被引擎顺手 remove 掉了
    let folder = if files {
        folder_from_list(&serde_json::to_value(api.api_torrent_list()).unwrap_or_default(), h)
    } else {
        None
    };
    let r = if files {
        api.api_torrent_action_delete(idx).await
    } else {
        api.api_torrent_action_forget(idx).await
    };
    match r {
        Ok(_) => {
            let kept = keep_folder(folder.as_deref());
            json!({"ok": true, "keptDir": kept})
        }
        // 已经不在列表里：删除是幂等的，不报错
        Err(e) if format!("{e:#}").contains("not found") => json!({"ok": true}),
        Err(e) => json!({"ok": false, "error": format!("{e:#}")}),
    }
}

pub(super) async fn fetch_torrent_once(url: &str, proxy: &str, timeout_secs: u64) -> Option<Vec<u8>> {
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(timeout_secs));
    let p = proxy.trim();
    if p.is_empty() {
        b = b.no_proxy();
    } else if let Ok(pr) = reqwest::Proxy::all(p) {
        b = b.proxy(pr);
    } else {
        return None;
    }
    let client = b.build().ok()?;
    let referer = if url.contains("nyaa.si") {
        "https://nyaa.si/"
    } else if url.contains("comicat") {
        "https://www.comicat.org/"
    } else {
        "https://mikanime.tv/"
    };
    let resp = client
        .get(url)
        .header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36")
        .header("referer", referer)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    // 合法的 .torrent 必为 bencode 字典（以 'd' 开头），拦截反爬 HTML 页
    if bytes.is_empty() || bytes.len() > 4 * 1024 * 1024 || bytes[0] != b'd' {
        return None;
    }
    Some(bytes.to_vec())
}

/// 自己下 .torrent（走指定代理，失败时自动回退直连）。
pub async fn fetch_torrent_with_proxy(url: &str, proxy: &str) -> Option<Vec<u8>> {
    let u = url.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return None;
    }
    if !proxy.trim().is_empty() {
        if let Some(b) = fetch_torrent_once(u, proxy, 10).await {
            return Some(b);
        }
    }
    fetch_torrent_once(u, "", 8).await
}

/// 自己下 .torrent（自动探路系统 VPN / httpProxy，失败回退直连）。
pub async fn fetch_torrent(state: &AppState, url: &str) -> Option<Vec<u8>> {
    let cfg = state.config();
    let configured = mh_core::store::s(cfg.get("httpProxy"));
    let route = crate::cloud::proxy::resolve(&configured).await;
    fetch_torrent_with_proxy(url, &route.proxy).await
}

/// `POST /api/anime/torrent/peek {"url"}` —— 只解析文件列表，不启动下载。
///
/// 和 qB 版的契约一致：返回 `{ok, hash, files:[{index,name,size}], count, total}`。
///
/// 磁力也能列：部分源只发磁力，没有文件列表就谈不上选集。这里用引擎的
/// `list_only` 把元信息从 DHT / tracker 取回来 —— 只解析、不落盘、
/// 也不在任务列表里留条目。
/// 选集解析的进程内缓存。
///
/// 同一个资源连着点几次「下载」（或者关掉弹层又点开）不该反复打 DHT：
/// 实测一条热门磁力 **1.2 秒**、冷门种要等到 45 秒超时，而文件列表在
/// 一次会话里是不变的。`Value` 全量缓存，命中时零出网。
///
/// - 成功 10 分钟；失败 30 秒（负结果也缓存，避免连点时反复打 DHT）
/// - 容量 32，超了淘汰最旧的
/// - key 归一化：磁力只取 `btih`（大小写无关），直链去掉 query
pub(super) const PEEK_OK_TTL: Duration = Duration::from_secs(600);

pub(super) const PEEK_ERR_TTL: Duration = Duration::from_secs(30);

pub(super) const PEEK_MAX: usize = 32;

pub(super) type PeekCache = Mutex<Vec<(String, Instant, Value)>>;

pub(super) fn peek_cache() -> &'static PeekCache {
    static C: OnceLock<PeekCache> = OnceLock::new();
    C.get_or_init(|| Mutex::new(Vec::new()))
}

/// 缓存 key：磁力按 infohash，直链按去 query 的 URL。
pub(super) fn peek_key(u: &str) -> String {
    if let Some(rest) = u.strip_prefix("magnet:") {
        for part in rest.trim_start_matches('?').split('&') {
            if let Some(v) = part.strip_prefix("xt=urn:btih:") {
                return format!("magnet:{}", v.to_ascii_lowercase());
            }
        }
        return format!("magnet:{}", rest.to_ascii_lowercase());
    }
    u.split('?').next().unwrap_or(u).to_ascii_lowercase()
}

pub(super) fn peek_cached(key: &str) -> Option<Value> {
    let now = Instant::now();
    let mut c = peek_cache().lock().unwrap_or_else(|e| e.into_inner());
    c.retain(|(_, at, v)| {
        let ok = v.get("ok").and_then(Value::as_bool).unwrap_or(false);
        now.duration_since(*at) < if ok { PEEK_OK_TTL } else { PEEK_ERR_TTL }
    });
    c.iter().find(|(k, _, _)| k == key).map(|(_, _, v)| v.clone())
}

pub(super) fn peek_store(key: String, v: &Value) {
    let mut c = peek_cache().lock().unwrap_or_else(|e| e.into_inner());
    c.retain(|(k, _, _)| k != &key);
    c.push((key, Instant::now(), v.clone()));
    while c.len() > PEEK_MAX {
        let oldest = c
            .iter()
            .enumerate()
            .min_by_key(|(_, (_, at, _))| *at)
            .map(|(i, _)| i)
            .unwrap_or(0);
        c.remove(oldest);
    }
}

pub async fn peek(state: &AppState, url: &str) -> Value {
    let key = peek_key(url.trim());
    if let Some(hit) = peek_cached(&key) {
        return hit;
    }
    let out = peek_uncached(state, url).await;
    peek_store(key, &out);
    out
}

pub(super) async fn peek_uncached(state: &AppState, url: &str) -> Value {
    let u = url.trim();
    if u.is_empty() {
        return json!({"ok": false, "error": "没给地址"});
    }
    if u.starts_with("magnet:") {
        let api = match engine(state).await {
            Ok(a) => a,
            Err(e) => return json!({"ok": false, "error": e}),
        };
        let opts = AddTorrentOptions {
            list_only: true,
            ..Default::default()
        };
        let fut = api.api_add_torrent(AddTorrent::from_url(u), Some(opts));
        // 冷门种可能一个 peer 都没有：给 45 秒，超时就如实说，别让弹层一直转圈。
        return match tokio::time::timeout(Duration::from_secs(45), fut).await {
            Ok(Ok(resp)) => peek_doc(serde_json::to_value(&resp).unwrap_or_default()),
            Ok(Err(e)) => json!({"ok": false, "error": format!("{e:#}")}),
            Err(_) => json!({
                "ok": false,
                "error": "磁力等了 45 秒也没取到文件列表（没人做种 / DHT 没回话）"
            }),
        };
    }
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return json!({"ok": false, "error": "只支持 http / https / magnet"});
    }
    let Some(bytes) = fetch_torrent(state, u).await else {
        return json!({"ok": false, "error": "种子文件下不下来（站方可能挡了或代理未通）"});
    };
    peek_bytes(state, bytes).await
}

/// 已经拿到种子字节时的解析入口（fill 用：同一次下载既解析又加种）。
pub async fn peek_bytes(state: &AppState, bytes: Vec<u8>) -> Value {
    if bytes.is_empty() {
        return json!({"ok": false, "error": "种子是空的"});
    }
    let api = match engine(state).await {
        Ok(a) => a,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let opts = AddTorrentOptions {
        list_only: true,
        ..Default::default()
    };
    match api
        .api_add_torrent(AddTorrent::from_bytes(bytes), Some(opts))
        .await
    {
        Ok(resp) => peek_doc(serde_json::to_value(&resp).unwrap_or_default()),
        Err(e) => json!({"ok": false, "error": format!("{e:#}")}),
    }
}

