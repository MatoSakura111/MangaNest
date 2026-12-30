use super::*;

/// 判定任务是否完成，并给出前端 `progress`。
///
/// 纯函数（不碰 librqbit 句柄），`map_task` 用它，表驱动单测覆盖。
/// - `finished`：引擎 `TorrentStats::finished`（已选文件全下完，做种/暂停态下仍为 true）。
/// - `state`：librqbit 序列化出的 `state` 字符串（initializing/live/paused/error）。
/// - `progress_bytes`/`total_bytes`：引擎给的字节数（Live/Paused 下均为所选文件口径，
///   见下方「口径」）。
///
/// 口径（以 librqbit 9.1.0 源码为准）：`TorrentStats` 在 Live/Paused 态取
/// `HaveNeededSelected`：`total_bytes = selected_bytes`、
/// `progress_bytes = selected_bytes - needed_bytes`、`finished = (needed_bytes == 0)`。
/// 三者都在**所选文件**口径内，故选中集下完时 `progress` 自然到 1.0 且 `finished` 翻真；
/// 只有 Initializing 态的 `total_bytes` 取整种元数据长度、`progress_bytes` 取已校验字节，
/// 比例偏低属瞬态。所以 **done 只认 `finished`，绝不借 `progress >= 1` 或 error 去判**。
///
/// 规则：`finished == true`（且非 error）→ `done = true` 且 `progress = 1.0`；
/// 其余（含 state == "error" 这个**失败终态**）→ `done = false`，
/// `progress = progress_bytes / total_bytes`（total 为 0 时 0.0）。
/// ⚠ error 绝不能算完成：下载出错必须让前端走失败清理，而不是当成 100% 入库。
pub(super) fn task_state(
    finished: bool,
    state: &str,
    progress_bytes: u64,
    total_bytes: u64,
) -> (bool, f64) {
    let is_error = state.trim().eq_ignore_ascii_case("error");
    // error 优先判「未完成」：即便 finished 意外为 true 也绝不放行完成分支。
    let done = finished && !is_error;
    if done {
        return (true, 1.0);
    }
    let prog = if total_bytes > 0 {
        (progress_bytes as f64 / total_bytes as f64).min(1.0)
    } else {
        0.0
    };
    (false, prog)
}

/// 这个文件名是不是视频（选集弹层只列视频）。
pub(super) fn is_video(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    let ext = low.rsplit('.').next().unwrap_or("");
    matches!(
        ext,
        "mkv" | "mp4" | "m4v" | "avi" | "rmvb" | "rm" | "webm" | "ts" | "mov" | "flv" | "wmv"
    )
}

/// `api_add_torrent` 的返回 → `{ok, hash, files, count, total}`。
///
/// ⚠ `files[].index` 是**引擎的文件下标**，选集时原样回传给 `only_files`。
/// 前端只能读这一个字段名；读错了会得到 `undefined` → `select` 被过滤成空 →
/// 引擎整包下载（选集静默失效）。
pub(super) fn peek_doc(doc: Value) -> Value {
    let files: Vec<Value> = doc
        .pointer("/details/files")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .enumerate()
                .map(|(i, f)| {
                    let name = f.get("name").and_then(Value::as_str).unwrap_or("");
                    json!({
                        "index": i,
                        "name": name,
                        // 集号给界面画 E01 那个小标；认不出来就是 0（界面显示「未标集」）
                        "ep": mh_core::anime::episode_of(name).1,
                        "size": f.get("length").and_then(Value::as_u64).unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    // 选集只关心视频：`.ass` / `.nfo` / `.txt` 混在列表里既占地方又会被误勾。
    // 一个视频都没有（图包那种）就退回全量 —— 弹层不能空着。
    let vids: Vec<Value> = files
        .iter()
        .filter(|f| is_video(f.get("name").and_then(Value::as_str).unwrap_or("")))
        .cloned()
        .collect();
    let files = if vids.is_empty() { files } else { vids };
    json!({
        "ok": true,
        "hash": doc.pointer("/details/info_hash").cloned().unwrap_or(Value::Null),
        "files": files,
        "count": files.len(),
        "total": files.len(),
        "engine": "librqbit",
    })
}

/// 路径归一化键：分隔符统一 `/`、去尾斜杠、小写（Windows 大小写不敏感）。
/// 与 `anime_fill` 侧同口径，仅用于把「任务落点」和「扫盘目录」对齐到同一个 key。
pub(super) fn norm_key(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// 取路径 / 文件名最后一段（去掉目录前缀）。btdl 侧只关心文件名本身。
fn base_name(p: &str) -> String {
    p.trim()
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(p)
        .trim()
        .to_string()
}

/// 单个待对账任务的纯数据快照（不依赖 librqbit 类型，便于表驱动单测）。
///
/// - `included`：`api_torrent_details` 里 `included==true` 的选中文件全名（含相对路径/扩展名）。
/// - `finished`：引擎 `TorrentStats::finished`（已选文件下完，做种/暂停态仍为 true）。
/// - `error`：`state == "error"` 失败终态。
pub(super) struct ReconcileTask {
    pub hash: String,
    pub name: String,
    pub path: String,
    pub included: Vec<String>,
    pub finished: bool,
    pub error: bool,
}

/// 单个任务的对账判定。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ReconcileAction {
    /// 全部目标集本地已完整存在 → forget（保留磁盘文件，仅移出任务列表）。
    Forget,
    /// 还有缺集 / 无法确认 → 保持任务（未完成恢复续下、完成保持暂停）。
    Keep,
    /// 无法解析目标集号（数据文件/选集解析不出集号）→ 保守只暂停，绝不 forget。
    PauseOnly,
    /// error 失败终态 → 原样保持，不暂停不对账（前端有失败清理逻辑）。
    Ignore,
}

/// 某个磁盘文件是不是「仍在下载任务的残片」。
///
/// 命中条件（任一）：文件名与任一未完成任务的选中文件全名相同（librqbit 预分配到最终名），
/// 或文件名与任一未完成任务名满足 `belongs_to_active_partial` 同口径（去扩展名相等 / 包含 / 长包含）。
/// 这样「任务自己的未完成残片」不会被当成「本地已有完整集」，避免误杀自己。
fn is_active_partial(
    file: &str,
    selected_names: &std::collections::BTreeSet<String>,
    torrent_names: &std::collections::BTreeSet<String>,
) -> bool {
    let fb = base_name(file);
    if fb.is_empty() {
        return false;
    }
    if selected_names.contains(&fb) {
        return true;
    }
    let stem = Path::new(&fb)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&fb);
    torrent_names.iter().any(|n| {
        let n = n.trim();
        !n.is_empty() && (stem == n || fb.contains(n) || (n.contains(stem) && stem.len() >= 8))
    })
}

/// 单个任务 → 对账动作。纯函数，无 IO、无 librqbit 句柄。
fn plan_one(
    t: &ReconcileTask,
    selected_names: &std::collections::BTreeSet<String>,
    torrent_names: &std::collections::BTreeSet<String>,
    disk: &std::collections::BTreeMap<String, Vec<String>>,
) -> ReconcileAction {
    if t.error {
        return ReconcileAction::Ignore;
    }
    // 目标集号：只认真值，解析不出任何集号 → 保守只暂停。
    let task_eps: std::collections::BTreeSet<i32> = t
        .included
        .iter()
        .map(|f| mh_core::anime::episode_of(f).1 as i32)
        .filter(|e| *e > 0)
        .collect();
    if task_eps.is_empty() {
        return ReconcileAction::PauseOnly;
    }
    let Some(files) = disk.get(&norm_key(&t.path)) else {
        // 拿不到该目录的扫盘结果 → 不冒险，保持任务。
        return ReconcileAction::Keep;
    };
    let mut disk_have: std::collections::BTreeSet<i32> = std::collections::BTreeSet::new();
    for f in files {
        if is_active_partial(f, selected_names, torrent_names) {
            continue; // 残片不算「本地已有」
        }
        let ep = mh_core::anime::episode_of(&base_name(f)).1 as i32;
        if ep > 0 {
            disk_have.insert(ep);
        }
    }
    if task_eps.iter().all(|e| disk_have.contains(e)) {
        ReconcileAction::Forget
    } else {
        ReconcileAction::Keep
    }
}

/// 恢复后 / 运行期对账的核心纯判定：给定任务快照与各目录扫盘文件名 → 每个任务的动作。
///
/// 判定表（见单测）：
/// - 全部目标集在「扣除未完成任务残片后的本地集号」里齐了 → Forget；
/// - 目标集只解析出空集 / 不可解析 → PauseOnly；
/// - 部分缺 / 目录未知 → Keep；
/// - error → Ignore。
///
/// `disk` 的 key 必须是 `norm_key(dir)`，value 是该目录扫到的视频文件名列表（与
/// `disk_episodes` 同一 `walk_dir` 口径）；残片扣除在函数内按 `selected_names`/`torrent_names` 完成，
/// 保证「任务自己的未完成文件」永远不被算成完整集。
pub(super) fn reconcile_plan(
    tasks: &[ReconcileTask],
    disk: &std::collections::BTreeMap<String, Vec<String>>,
) -> Vec<(String, ReconcileAction)> {
    let mut selected_names: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut torrent_names: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for t in tasks {
        if t.error || t.finished {
            continue; // 已完成/失败任务的产物是完整文件，不算残片
        }
        for f in &t.included {
            let b = base_name(f);
            if !b.is_empty() {
                selected_names.insert(b);
            }
        }
        let n = t.name.trim();
        if !n.is_empty() {
            torrent_names.insert(n.to_string());
        }
    }
    tasks
        .iter()
        .map(|t| (t.hash.clone(), plan_one(t, &selected_names, &torrent_names, disk)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 缓存 key 必须把同一个资源的两种写法归到一起：
    /// 磁力只认 btih（大小写无关），直链去掉 query。
    #[test]
    fn peek_key_normalizes_magnet_and_url() {
        assert_eq!(
            peek_key("magnet:?xt=urn:btih:0651A36393EABAF6AEE48624EFC951983EBD3156&dn=x"),
            "magnet:0651a36393eabaf6aee48624efc951983ebd3156"
        );
        assert_eq!(
            peek_key("https://a.test/x.torrent?token=1"),
            "https://a.test/x.torrent"
        );
        assert_eq!(
            peek_key("https://A.TEST/x.torrent"),
            "https://a.test/x.torrent"
        );
        // 两个磁力写法不同但 infohash 相同 → 同一个 key
        assert_eq!(
            peek_key("magnet:?dn=y&xt=urn:btih:0651a36393eabaf6aee48624efc951983ebd3156"),
            peek_key("magnet:?xt=urn:btih:0651A36393EABAF6AEE48624EFC951983EBD3156")
        );
    }

    /// 表驱动：`done` 只认 finished（error 是失败终态，绝不算 done），done 时强制 progress=1.0。
    #[test]
    fn task_state_table() {
        // (finished, state, progress_bytes, total_bytes, expect_done, expect_progress)
        let cases: &[(bool, &str, u64, u64, bool, f64)] = &[
            (true, "live", 100, 100, true, 1.0),
            (true, "paused", 99, 100, true, 1.0),
            (true, "live", 0, 0, true, 1.0),
            (false, "live", 50, 100, false, 0.5),
            (false, "paused", 50, 100, false, 0.5),
            (false, "initializing", 0, 100, false, 0.0),
            (false, "live", 0, 0, false, 0.0),
            // only_files 口径：Live/Paused 下 total 与 progress 都是所选文件口径，下完即 finished
            (true, "live", 99, 100, true, 1.0),
            // state=error 是失败终态：done 必须为 false，progress 保持真实比例（绝不 100%）
            (false, "error", 10, 100, false, 0.1),
            (false, "ERROR", 10, 100, false, 0.1),
            (false, "error", 99, 100, false, 0.99),
            // 兜底：即便 finished 与 error 同时出现，也以 error 优先判「未完成」
            (true, "error", 100, 100, false, 1.0),
            (false, "seeding", 99, 100, false, 0.99),
        ];
        for &(finished, state, got, total, done, prog) in cases {
            let (d, p) = task_state(finished, state, got, total);
            assert_eq!(d, done, "finished={finished} state={state}");
            assert!((p - prog).abs() < 1e-9, "finished={finished} state={state} got {p} expect {prog}");
        }
    }

    #[test]
    fn map_task_reads_librqbit_shape() {
        let t = json!({
            "info_hash": "abc123",
            "name": "某番 - 01.mkv",
            "output_folder": "D:/tmp/fill",
            "stats": {
                "state": "live",
                "progress_bytes": 50u64,
                "total_bytes": 100u64,
                "finished": false,
                "live": {"download_speed": {"mbps": 1.0}}
            }
        });
        let m = map_task(&t);
        assert_eq!(m["hash"], "abc123");
        assert_eq!(m["progress"], 0.5);
        assert_eq!(m["size"], 100);
        assert_eq!(m["left"], 50);
        assert_eq!(m["speed"], 1_048_576, "1 MiB/s → 1048576 B/s");
        assert_eq!(m["done"], false);
        assert_eq!(m["state"], "live");
        assert_eq!(m["path"], "D:/tmp/fill");
        assert_eq!(m["content_path"], "D:/tmp/fill", "content_path 回退番目录");
    }

    /// done=true 时即使 progress_bytes 停在 0.99（only_files 口径），
    /// 也必须 progress=1.0、left=0，前端据此收尾扫盘。
    #[test]
    fn map_task_done_forces_progress_one_and_left_zero() {
        let t = json!({
            "info_hash": "x", "name": "x", "output_folder": "D:/Anime/某番",
            "stats": {"state": "paused", "progress_bytes": 99u64, "total_bytes": 100u64, "finished": true}
        });
        let m = map_task(&t);
        assert_eq!(m["done"], true);
        assert_eq!(m["progress"], 1.0);
        assert_eq!(m["left"], 0);
        assert_eq!(m["content_path"], "D:/Anime/某番");
    }

    #[test]
    fn map_task_never_invents_finished() {
        let t = json!({
            "info_hash": "x", "name": "x", "output_folder": "",
            "stats": {"state": "live", "progress_bytes": 99u64, "total_bytes": 100u64, "finished": false}
        });
        assert_eq!(map_task(&t)["done"], false, "没 finished 就不算完成");
        let empty = json!({"info_hash": "x"});
        assert_eq!(map_task(&empty)["progress"], 0.0);
        assert_eq!(map_task(&empty)["done"], false);
    }

    /// 已存在错误文案（大小写无关）识别，其余错误不是幂等。
    #[test]
    fn already_managed_error_matches_case_insensitively() {
        assert!(is_already_managed_error("Error: torrent already managed for abc"));
        assert!(is_already_managed_error("ALREADY EXISTS"));
        assert!(!is_already_managed_error("invalid bencode"));
    }

    /// 选集契约：`index` 必须是**引擎的原始下标**（回传给 only_files 用的），
    /// 显示时剔掉非视频但不许重排下标 —— 重排会让勾中项与引擎下标错位。
    #[test]
    fn peek_doc_keeps_engine_index_and_skips_non_video() {
        let doc = json!({"details": {"info_hash": "abc", "files": [
            {"name": "某番 - 01.mkv", "length": 10},
            {"name": "某番 - 01.ass", "length": 1},
            {"name": "某番 - 02.mkv", "length": 20},
        ]}});
        let v = peek_doc(doc);
        assert_eq!(v["ok"], true);
        assert_eq!(v["hash"], "abc");
        let files = v["files"].as_array().expect("files");
        assert_eq!(files.len(), 2, "字幕要剔掉");
        assert_eq!(files[0]["index"], 0);
        assert_eq!(files[0]["ep"], 1);
        assert_eq!(files[1]["index"], 2, "下标不许因为剔文件而重排");
        assert_eq!(files[1]["ep"], 2);
        assert_eq!(v["count"], 2);
    }

    /// 一个视频都没有（图包 / 只有字幕的种子）→ 退回全量，弹层不能空着。
    #[test]
    fn peek_doc_falls_back_to_all_files() {
        let doc = json!({"details": {"info_hash": "x", "files": [
            {"name": "说明.txt", "length": 3},
        ]}});
        let v = peek_doc(doc);
        assert_eq!(v["files"].as_array().map(|a| a.len()), Some(1));
    }

    /// 启动后前端轮询状态/空列表属于纯查询：引擎未启动必须走空闲应答，不得冷启动引擎。
    #[test]
    fn query_status_does_not_start_engine_when_idle() {
        assert!(!query_ready(false), "未启动时查询不得触碰引擎");
        assert!(query_ready(true), "已启动时才允许查询读引擎");
        let st = idle_status();
        assert_eq!(st["ok"], true);
        assert_eq!(st["running"], false);
        assert_eq!(st["engine"], "librqbit");
        assert_eq!(st["started"], false);
        let tk = idle_tasks();
        assert_eq!(tk["ok"], true);
        assert_eq!(tk["engine"], "librqbit");
        assert_eq!(tk["items"].as_array().map(|a| a.len()), Some(0));
        assert_eq!(tk["engineStarted"], false);
        assert!(!started(), "空闲应答不得初始化 ENGINE");
    }

    #[test]
    fn folder_from_list_only_matches_real_folder() {
        let doc = json!({"torrents": [
            {"info_hash": "aa", "output_folder": "D:/Anime/某番"},
            {"info_hash": "bb", "output_folder": "  "},
        ]});
        assert_eq!(
            folder_from_list(&doc, "aa").as_deref(),
            Some("D:/Anime/某番")
        );
        assert_eq!(folder_from_list(&doc, "bb"), None, "空落点不算目录");
        assert_eq!(folder_from_list(&doc, "zz"), None, "不在列表里就没有");
        assert_eq!(folder_from_list(&json!({}), "aa"), None);
    }

    /// 删任务把空目录也删了 → 我们负责恢复；目录还在就什么都不做。
    #[test]
    fn keep_folder_restores_only_missing_dirs() {
        let base = std::env::temp_dir().join(format!(
            "mh-btdl-keep-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let dir = base.join("某番");
        std::fs::create_dir_all(&dir).expect("建测试目录");
        assert!(!keep_folder(Some(dir.to_string_lossy().as_ref())), "已存在不乱建");
        std::fs::remove_dir(&dir).expect("删测试目录");
        assert!(keep_folder(Some(dir.to_string_lossy().as_ref())), "缺了要补回");
        assert!(dir.is_dir());
        assert!(!keep_folder(None));
        assert!(!keep_folder(Some("  ")));
        let _ = std::fs::remove_dir_all(&base);
    }

    // ───────────────────────── reconcile_plan 表驱动 ─────────────────────────

    type DiskMap = std::collections::BTreeMap<String, Vec<String>>;

    fn disk(dir: &str, files: &[&str]) -> DiskMap {
        let mut m = DiskMap::new();
        m.insert(
            norm_key(dir),
            files.iter().map(|s| (*s).to_string()).collect(),
        );
        m
    }

    fn task(
        hash: &str,
        name: &str,
        path: &str,
        included: &[&str],
        finished: bool,
        error: bool,
    ) -> ReconcileTask {
        ReconcileTask {
            hash: hash.into(),
            name: name.into(),
            path: path.into(),
            included: included.iter().map(|s| (*s).to_string()).collect(),
            finished,
            error,
        }
    }

    const DIR: &str = "D:/Anime/某番";
    // 单集任务自己的选中文件名（残片会以这个名字落盘）
    const OWN11: &str = "某番 - 11 [1080p].mkv";
    // 同集的另一版本（异名完整文件）
    const ALT11: &str = "某番 - 11 [1080p][v2].mkv";
    const OWN12: &str = "某番 - 12 [1080p].mkv";
    const ALT12: &str = "某番 - 12 [1080p][v2].mkv";

    fn action_of(plan: &[(String, ReconcileAction)], hash: &str) -> ReconcileAction {
        plan.iter()
            .find(|(h, _)| h == hash)
            .map(|(_, a)| *a)
            .expect("plan 必须含该 hash")
    }

    /// a) 单集任务 ep11：目录已有完整 ep11（异名 / done 同名）→ Forget。
    #[test]
    fn reconcile_single_ep_complete_is_forget() {
        // 异名完整：任务还在下 OWN11，但目录里已有 ALT11 完整版 → 同集重复，Forget
        let tasks = vec![task("h1", "某番 S01", DIR, &[OWN11], false, false)];
        let d = disk(DIR, &[ALT11, OWN11]); // 含自己的残片，不影响 ALT11 被认完整
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "h1"), ReconcileAction::Forget);

        // 同名且任务已完成（finished）：自己下完的完整文件 → Forget
        let tasks = vec![task("h2", "某番 S01", DIR, &[OWN11], true, false)];
        let d = disk(DIR, &[OWN11]);
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "h2"), ReconcileAction::Forget);
    }

    /// b) 单集任务 ep11：目录只有它自己的未完成残片（同名）→ Keep（绝不误杀自己）。
    #[test]
    fn reconcile_own_partial_is_keep() {
        let tasks = vec![task("h1", "某番 S01", DIR, &[OWN11], false, false)];
        let d = disk(DIR, &[OWN11]); // 只有自己的残片
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "h1"), ReconcileAction::Keep);
    }

    /// c) 单集任务 ep11：异名完整 ep11 + 同名残片都在 → Forget（同集重复，合理）。
    #[test]
    fn reconcile_alt_complete_plus_own_partial_is_forget() {
        let tasks = vec![task("h1", "某番 S01", DIR, &[OWN11], false, false)];
        let d = disk(DIR, &[ALT11, OWN11]);
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "h1"), ReconcileAction::Forget);
    }

    /// d) 合集任务选中 ep11,12，本地只有 ep11 完整 → Keep（保留继续下 ep12）。
    #[test]
    fn reconcile_pack_partial_is_keep() {
        let tasks = vec![task("h1", "某番 S01", DIR, &[OWN11, OWN12], false, false)];
        let d = disk(DIR, &[ALT11, OWN11, OWN12]); // 只有 11 完整，12 只是自己的残片
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "h1"), ReconcileAction::Keep);
    }

    /// e) 合集任务选中 ep11,12，本地 11、12 都完整 → Forget。
    #[test]
    fn reconcile_pack_all_complete_is_forget() {
        let tasks = vec![task("h1", "某番 S01", DIR, &[OWN11, OWN12], false, false)];
        let d = disk(DIR, &[ALT11, ALT12, OWN11, OWN12]);
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "h1"), ReconcileAction::Forget);
    }

    /// f) 不可解析集号的任务 → PauseOnly（保守不删）。
    #[test]
    fn reconcile_unparsable_is_pause_only() {
        let tasks = vec![task("h1", "某番 特典", DIR, &["特典映像.mkv"], false, false)];
        let d = disk(DIR, &["特典映像.mkv"]);
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "h1"), ReconcileAction::PauseOnly);
    }

    /// g) 边界：error 任务 → Ignore；done 且齐全 → Forget；目录未知 → Keep。
    #[test]
    fn reconcile_boundaries() {
        // error 原样不动
        let tasks = vec![task("e1", "某番 S01", DIR, &[OWN11], false, true)];
        let d = disk(DIR, &[ALT11]);
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "e1"), ReconcileAction::Ignore);

        // done 且齐全 → Forget
        let tasks = vec![task("d1", "某番 S01", DIR, &[OWN11], true, false)];
        let d = disk(DIR, &[OWN11]);
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "d1"), ReconcileAction::Forget);

        // 目录未知（没扫到）→ Keep（不冒险）
        let tasks = vec![task("k1", "某番 S01", "D:/Elsewhere", &[OWN11], false, false)];
        let d = disk(DIR, &[OWN11]);
        assert_eq!(action_of(&reconcile_plan(&tasks, &d), "k1"), ReconcileAction::Keep);
    }

    /// 混合同目录多任务：一个完整冗余、一个正缺集，互不误伤。
    #[test]
    fn reconcile_mixed_tasks_same_dir() {
        let tasks = vec![
            task("done", "某番 S01", DIR, &[OWN11], true, false), // 11 已下完
            task("live", "某番 S01", DIR, &[OWN12], false, false), // 12 只自己的残片
        ];
        // 磁盘：11 完整（done 产物）+ 12 残片
        let d = disk(DIR, &[OWN11, OWN12]);
        let plan = reconcile_plan(&tasks, &d);
        assert_eq!(action_of(&plan, "done"), ReconcileAction::Forget);
        assert_eq!(action_of(&plan, "live"), ReconcileAction::Keep, "12 只有自己残片，不能被 done 任务的产物误判");
    }
}

