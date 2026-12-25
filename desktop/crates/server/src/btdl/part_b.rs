use super::*;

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

