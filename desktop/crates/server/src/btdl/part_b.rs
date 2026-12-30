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
}

