use super::*;

/// `GET /api/selftest` —— 本机自检清单。
///
/// ⚠ 与「连接自检」（/api/selfcheck）不是一回事：这条**只查本机文件**，
/// 不联网、不碰云端，所以能立刻回。云端那套要扫代理、问 bot、试桶，另做。
pub async fn get_selftest(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.store.config();
    let root = root_of(&cfg);
    let root_s = root
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let root_ok = root.as_ref().map(|p| p.is_dir()).unwrap_or(false);

    // 书库：**只读已有快照**，没有就不扫。自检不该把机械盘从头扫一遍
    // （65 本的库实测 6.7 秒；用户打着游戏时更不能这么干）。
    let mut books = 0usize;
    let mut archive = 0usize;
    let mut scanned = false;
    if let Some(r) = root.as_ref().filter(|p| p.is_dir()) {
        if let Some(snap) = state.library.cached(r) {
            books = snap.books.len();
            archive = snap.books.iter().filter(|b| b.archive_file).count();
            scanned = true;
        }
    }

    let data = state.data_dir.clone();
    let dg = tokio::task::spawn_blocking(move || dataguard::health(&data))
        .await
        .unwrap_or_else(|_| json!({}));
    let data_ok = dg.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let issues: Vec<String> = dg
        .get("issues")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let thumbs_files = state.thumbs.count();
    let thumbs_bytes = state.thumbs.size();
    let records = state.index.len();

    let mut checks = Vec::new();
    checks.push(json!({
        "ok": !root_s.is_empty() && root_ok,
        "name": "漫画主目录",
        "detail": if root_s.is_empty() {
            "还没设置（设置页「本地漫画目录」）".to_string()
        } else if root_ok && scanned {
            format!("{root_s}（{books} 本）")
        } else if root_ok {
            root_s.clone()
        } else {
            format!("{root_s} 不存在或不是目录")
        },
    }));
    checks.push(json!({
        "ok": books > 0 || !scanned,
        "name": "书库能扫出书",
        "detail": if books > 0 {
            format!("{books} 本，其中归档 {archive} 本")
        } else if !root_ok {
            "根目录不可用，没法扫".to_string()
        } else if scanned {
            "目录里没扫到书（放几本进去，或在设置页确认目录）".to_string()
        } else {
            "先打开一次书架再自检（这里只读已有结果，不会现场扫盘）".to_string()
        },
    }));
    checks.push(json!({
        "ok": data_ok,
        "name": "数据文件可读",
        "detail": if data_ok {
            format!("config / index / progress 都能解析（账本 {records} 条）")
        } else {
            format!("{} —— 在设置页「数据体检」里看详情", issues.join("；"))
        },
    }));
    checks.push(json!({
        "ok": true,
        "name": "缩略图缓存",
        "detail": if thumbs_files > 0 {
            format!("{thumbs_files} 个，{:.1} MB", thumbs_bytes as f64 / 1048576.0)
        } else {
            "还没有生成（第一次打开书架时会按需生成）".to_string()
        },
        "hidden": thumbs_files == 0,
    }));

    let bad = checks
        .iter()
        .filter(|c| !c["ok"].as_bool().unwrap_or(true) && !c["hidden"].as_bool().unwrap_or(false))
        .count();
    axum::Json(json!({
        "ok": bad == 0,
        "hint": "这些是本机文件检查；网络与云端请到「设置 → 连接自检」。",
        "mangaRoot": root_s,
        "rootExists": root_ok,
        "books": books,
        "archive": archive,
        "scanned": scanned,
        "thumbs": {"files": thumbs_files, "bytes": thumbs_bytes},
        "index": {"records": records},
        "checks": checks,
    }))
    .into_response()
}

/// `GET /api/snapshot/export` —— 导出便携单文件配置快照（外观、进度、追番、在线番库与 WebDAV 挂载）。
pub async fn get_snapshot_export(State(state): State<Arc<AppState>>) -> Response {
    let mut doc = crate::sync_snapshot::build_snapshot(&state, None);
    if let Some(o) = doc.as_object_mut() {
        o.insert("ok".into(), json!(true));
    }
    axum::Json(doc).into_response()
}

/// 默认导出文件名：`manganest-snapshot-YYYY-MM-DD.json`（UTC 日期，与旧前端命名一致）。
pub fn snapshot_name_for_days(days: i64) -> String {
    /* civil_from_days（Howard Hinnant）：不引日期库，纯函数可单测。 */
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("manganest-snapshot-{y:04}-{m:02}-{d:02}.json")
}

pub fn snapshot_default_name() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    snapshot_name_for_days(secs.div_euclid(86_400))
}

/// `POST /api/snapshot/export_to` —— 弹宿主原生保存对话框，把配置快照写到用户选的位置。
///
/// ⚠ 必须独立 `spawn_blocking`：原生保存框会阻塞到用户关掉窗口，而前端宿主桥
/// `/api/host/*` 有 5 秒 abort 上限，不能走那条路。无桌面宿主（网页版/NullHost）
/// 回 `ok:false + unsupported:true`，前端自动回退浏览器 `<a download>`。
pub async fn post_snapshot_export_to(State(state): State<Arc<AppState>>) -> Response {
    let mut doc = crate::sync_snapshot::build_snapshot(&state, None);
    if let Some(o) = doc.as_object_mut() {
        o.insert("ok".into(), json!(true));
    }
    let text = match serde_json::to_string_pretty(&doc) {
        Ok(t) => t,
        Err(e) => {
            return axum::Json(json!({
                "ok": false, "saved": false,
                "error": format!("快照序列化失败：{e}"),
            }))
            .into_response()
        }
    };
    let default_name = snapshot_default_name();
    let unsupported_host = !matches!(
        state.host.kind(),
        crate::host::HostKind::Desktop
    );
    let host = state.host.clone();
    let got = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let picked = host.call("mh_pick_save", &[json!(default_name)])?;
        let path = picked
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if path.is_empty() {
            return Ok(json!({"ok": true, "saved": false, "canceled": true}));
        }
        std::fs::write(&path, text.as_bytes()).map_err(|e| format!("写入失败：{e}"))?;
        Ok(json!({"ok": true, "saved": true, "canceled": false, "path": path}))
    })
    .await;

    match got {
        Ok(Ok(v)) => axum::Json(v).into_response(),
        Ok(Err(e)) => axum::Json(json!({
            "ok": false, "saved": false,
            "unsupported": unsupported_host,
            "error": e,
        }))
        .into_response(),
        Err(e) => axum::Json(json!({
            "ok": false, "saved": false,
            "error": format!("保存任务失败：{e}"),
        }))
        .into_response(),
    }
}

/// `POST /api/snapshot/import` —— 导入单文件配置快照（导入前自动备份当前 data/，按条目合并，不覆盖本机路径与密钥）。
pub async fn post_snapshot_import(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let data = state.data_dir.clone();
    let _ = tokio::task::spawn_blocking(move || dataguard::make_backup(&data, "before-snapshot"))
        .await;

    let local = crate::sync_snapshot::build_snapshot(&state, None);
    let remote = crate::sync_snapshot::normalize_incoming_snapshot(&Value::Object(body));
    let merged = crate::sync_snapshot::merge_snapshots(&local, &remote);
    let rep = crate::sync_snapshot::apply_snapshot(&state, &merged, None);

    axum::Json(json!({
        "ok": true,
        "imported": {
            "configKeys": rep.config_keys,
            "progressCount": rep.progress_count,
            "animeCount": rep.anime_count,
            "bookCount": rep.book_count,
        }
    }))
    .into_response()
}

#[cfg(test)]
mod meta_route_tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use serde_json::json;
    use tower::ServiceExt;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-mrt-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn state_at(data: &Path) -> Arc<AppState> {
        // cacheRoot 指到临时目录：BT 行的统计/清理不许碰宿主机的真实缓存
        let cfg = json!({"mangaRoot": "D:/lib", "cacheRoot": data.join("btcache")});
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        AppState::with_cloud(
            PathBuf::from("web"),
            data.to_path_buf(),
            Arc::new(NullHost),
            Hub::real(),)
    }

    async fn call(st: Arc<AppState>, method: &str, uri: &str, body: Option<Value>) -> Value {
        let payload = body.map(|b| b.to_string()).unwrap_or_default();
        let mut req = axum::http::Request::builder()
            .method(method)
            .uri(uri);
        if !payload.is_empty() {
            req = req.header("content-type", "application/json");
        }
        let resp = crate::app(st)
            .oneshot(req.body(axum::body::Body::from(payload)).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        let mut v: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
        if let Some(o) = v.as_object_mut() {
            o.insert("__status".into(), json!(status.as_u16()));
        }
        v
    }

    #[test]
    fn snapshot_name_for_days_formats_utc_date() {
        assert_eq!(snapshot_name_for_days(0), "manganest-snapshot-1970-01-01.json");
        assert_eq!(snapshot_name_for_days(10957), "manganest-snapshot-2000-01-01.json");
        assert_eq!(snapshot_name_for_days(19782), "manganest-snapshot-2024-02-29.json");
    }

    struct FakeSaveHost {
        path: String,
    }

    impl crate::host::HostOps for FakeSaveHost {
        fn kind(&self) -> crate::host::HostKind {
            crate::host::HostKind::Desktop
        }
        fn call(&self, method: &str, args: &[Value]) -> crate::host::HostResult {
            assert_eq!(method, "mh_pick_save", "只应调用保存框方法");
            let name = args[0].as_str().unwrap_or("");
            assert!(name.starts_with("manganest-snapshot-") && name.ends_with(".json"), "{name}");
            Ok(json!({"ok": true, "path": self.path}))
        }
    }

    fn state_with_host(data: &Path, host: Arc<FakeSaveHost>) -> Arc<AppState> {
        let cfg = json!({"mangaRoot": "D:/lib", "cacheRoot": data.join("btcache")});
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        AppState::with_cloud(PathBuf::from("web"), data.to_path_buf(), host, Hub::real())
    }

    #[tokio::test]
    async fn snapshot_export_to_writes_chosen_path_or_reports_canceled() {
        let data = tmp("export-save");
        let out = data.join("chosen.json");
        let host = Arc::new(FakeSaveHost { path: out.to_string_lossy().to_string() });
        let st = state_with_host(&data, host);
        let r = call(Arc::clone(&st), "POST", "/api/snapshot/export_to", Some(json!({}))).await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["saved"], true, "{r}");
        assert_eq!(r["canceled"], false, "{r}");
        assert_eq!(r["path"], out.to_string_lossy().as_ref(), "{r}");
        let doc: Value = serde_json::from_slice(&std::fs::read(&out).unwrap()).unwrap();
        assert_eq!(doc["ok"], true, "{doc}");
        assert!(doc.as_object().unwrap().len() > 1, "快照内容不应为空：{doc}");
        let _ = std::fs::remove_dir_all(&data);

        let data2 = tmp("export-cancel");
        let host2 = Arc::new(FakeSaveHost { path: String::new() });
        let st2 = state_with_host(&data2, host2);
        let r2 = call(Arc::clone(&st2), "POST", "/api/snapshot/export_to", Some(json!({}))).await;
        assert_eq!(r2["ok"], true, "{r2}");
        assert_eq!(r2["saved"], false, "{r2}");
        assert_eq!(r2["canceled"], true, "{r2}");
        let _ = std::fs::remove_dir_all(&data2);
    }

    #[tokio::test]
    async fn snapshot_export_to_reports_unsupported_without_native_host() {
        let data = tmp("export-to-none");
        let st = state_at(&data);
        let r = call(Arc::clone(&st), "POST", "/api/snapshot/export_to", Some(json!({}))).await;
        assert_eq!(r["ok"], false, "{r}");
        assert_eq!(r["saved"], false, "{r}");
        assert_eq!(r["unsupported"], true, "{r}");
        assert!(r["error"].as_str().unwrap_or("").contains("没有窗口宿主"), "{r}");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 元数据四条：读 → 写 → 批量 → 预演，走真路由。
    #[tokio::test]
    async fn book_meta_routes_work() {
        let data = tmp("meta");
        let st = state_at(&data);
        let path = "D:/lib/[作者甲] 书一";

        // 第一次读：文件名能猜出作者，来源标 filename
        let r = call(
            Arc::clone(&st),
            "GET",
            &format!("/api/book/meta?path={}", urlencode(path)),
            None,
        )
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["meta"]["author"], "作者甲");
        assert_eq!(r["source"], "filename");

        // 手填覆盖
        let r = call(
            Arc::clone(&st),
            "POST",
            "/api/book/meta",
            Some(json!({"path": path, "meta": {"author": "手填乙", "tags": "战斗,日常"}})),
        )
        .await;
        assert_eq!(r["ok"], true, "{r}");
        let r = call(
            Arc::clone(&st),
            "GET",
            &format!("/api/book/meta?path={}", urlencode(path)),
            None,
        )
        .await;
        assert_eq!(r["meta"]["author"], "手填乙");
        assert_eq!(r["source"], "manual");

        // 批量：不覆盖已有手填；overwrite=true 才盖
        let r = call(
            Arc::clone(&st),
            "POST",
            "/api/book/meta/batch",
            Some(json!({"paths": [path], "set": {"author": "猜的人"}})),
        )
        .await;
        assert_eq!(r["saved"], 0, "{r}");
        assert_eq!(r["details"][0]["code"], "blocked");
        let r = call(
            Arc::clone(&st),
            "POST",
            "/api/book/meta/batch",
            Some(json!({"paths": [path], "set": {"author": "猜的人"}, "overwrite": true})),
        )
        .await;
        assert_eq!(r["saved"], 1, "{r}");

        // 预演：当前被手填占着 → blocked
        let r = call(
            Arc::clone(&st),
            "POST",
            "/api/book/meta/plan",
            Some(json!({"paths": [path]})),
        )
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["matched"], 1);
        assert_eq!(r["blocked"], 1);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 诊断与自检必须由 Rust 接住，且自检给的是核查过的清单。
    #[tokio::test]
    async fn diagnostics_and_selftest_report_real_facts() {
        let data = tmp("diag");
        let st = state_at(&data);

        // 先打一条别的接口：诊断快照是在请求**内**生成的，
        // 这条请求要等中间件收尾才记进去（所以不能指望它统计自己）。
        let _ = call(Arc::clone(&st), "GET", "/api/version", None).await;
        let d = call(Arc::clone(&st), "GET", "/api/diagnostics", None).await;
        assert_eq!(d["ok"], true, "{d}");
        assert!(d["counts"]["requests"].as_u64().unwrap() >= 1, "{d}");
        assert!(
            d["recent"].as_array().unwrap().iter().any(|r| r["path"] == "/api/version"),
            "最近请求里应当看到刚才那条：{d}"
        );

        let r = call(Arc::clone(&st), "GET", "/api/selftest", None).await;
        assert_eq!(r["__status"], 200);
        let checks = r["checks"].as_array().expect("要有 checks 数组");
        assert!(checks.len() >= 3, "{r}");
        for c in checks {
            assert!(c.get("ok").is_some(), "每项都要有 ok：{c}");
            assert!(c.get("name").is_some(), "每项都要有 name：{c}");
            assert!(c.get("detail").is_some(), "每项都要有 detail：{c}");
        }
        // 根目录 D:/lib 不存在 → 第一项必须判失败（不许假通过）
        assert_eq!(r["rootExists"], false);
        assert_eq!(checks[0]["ok"], false, "{r}");
        let _ = std::fs::remove_dir_all(&data);
    }

    fn urlencode(s: &str) -> String {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    (b as char).to_string()
                }
                _ => format!("%{b:02X}"),
            })
            .collect()
    }
}

