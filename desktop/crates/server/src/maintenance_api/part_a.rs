use super::*;

pub(super) fn jerr(msg: impl Into<String>) -> Response {
    axum::Json(json!({"ok": false, "error": msg.into()})).into_response()
}

/// `GET /api/data/health`
pub async fn get_data_health(State(state): State<Arc<AppState>>) -> Response {
    let data = state.data_dir.clone();
    let doc = tokio::task::spawn_blocking(move || dataguard::health(&data))
        .await
        .unwrap_or_else(|e| json!({"ok": false, "issues": [format!("体检任务失败：{e}")]}));
    axum::Json(doc).into_response()
}

/// `POST /api/data/backup {note?}`
pub async fn post_data_backup(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let note = {
        let n = s(body.get("note"));
        if n.is_empty() {
            "manual".to_string()
        } else {
            n
        }
    };
    let data = state.data_dir.clone();
    let data2 = data.clone();
    let made = tokio::task::spawn_blocking(move || dataguard::make_backup(&data2, &note)).await;
    match made {
        Ok(Ok(row)) => axum::Json(json!({
            "ok": true,
            "backup": row,
            "backups": dataguard::list_backups(&data),
        }))
        .into_response(),
        Ok(Err(e)) => jerr(format!("备份失败：{e}")),
        Err(e) => jerr(format!("备份失败：{e}")),
    }
}

/// `POST /api/data/restore {name, apply, confirm}`
///
/// 两段式：`apply` 不带只回 `needConfirm`，带 `confirm: "RESTORE"` 才真写盘。
pub async fn post_data_restore(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let name = s(body.get("name"));
    if name.is_empty() {
        return jerr("缺少备份文件名");
    }
    if !body.get("apply").and_then(Value::as_bool).unwrap_or(false) {
        return axum::Json(json!({
            "ok": true, "needConfirm": true, "name": name, "restartRequired": true,
            "message": "将覆盖 config/index/progress/meta；请确认后再提交 apply=true"
        }))
        .into_response();
    }
    if s(body.get("confirm")) != "RESTORE" {
        return jerr("确认串不正确");
    }
    // 队列还在跑的时候恢复 = 上传进度和账本对不上
    if state.queue.snapshot()["running"].as_bool().unwrap_or(false) {
        return jerr("上传仍在运行，停止后再恢复");
    }
    let data = state.data_dir.clone();
    let res = tokio::task::spawn_blocking(move || dataguard::restore_backup(&data, &name)).await;
    match res {
        Ok(Ok(v)) => {
            if v.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                state.store.mark_restored();
            }
            axum::Json(v).into_response()
        }
        Ok(Err(e)) => jerr(e),
        Err(e) => jerr(format!("恢复失败：{e}")),
    }
}

/// 一行缓存清单：一个 id 可以对应多个目录（BT 缓存 = bt + stream）。
pub(super) struct CacheRow {
    pub(super) id: &'static str,
    pub(super) label: &'static str,
    pub(super) hint: &'static str,
    pub(super) paths: Vec<PathBuf>,
    /// 清理守卫：路径必须真的落在这个根下（配置写坏也不许删外面）
    pub(super) guard: PathBuf,
}

/// 这一版真实的缓存落点。**六类固定全列**，不因本机有没有生成而增删。
pub(super) fn cache_rows(state: &AppState) -> Vec<CacheRow> {
    let d = &state.data_dir;
    let bt_root = crate::anime_bt::cache_root(state);
    vec![
        CacheRow {
            id: "thumbs",
            label: "漫画缩略图",
            hint: "书架封面；删了会按需重画",
            paths: vec![d.join("cache").join("thumbs")],
            guard: d.clone(),
        },
        CacheRow {
            id: "read",
            label: "阅读页缓存",
            hint: "翻过的页；删了重翻会再取一次",
            paths: vec![d.join("cache").join("read")],
            guard: d.clone(),
        },
        CacheRow {
            id: "cloudimg",
            label: "云端与在线图缓存",
            hint: "云端书页、书卡封面与在线源缓存",
            paths: vec![d.join("imgcache"), d.join("online").join("cache")],
            guard: d.clone(),
        },
        CacheRow {
            id: "acover",
            label: "动画封面",
            hint: "本地内嵌 / Bangumi 封面",
            paths: vec![d.join("anime_covers")],
            guard: d.clone(),
        },
        CacheRow {
            id: "tmp",
            label: "临时文件",
            hint: "解包/转码中间产物",
            paths: vec![d.join("tmp")],
            guard: d.clone(),
        },
        CacheRow {
            id: "bt",
            label: "动画播放 / BT 缓存",
            hint: "种子分片与临时媒体；清空不影响动画库",
            paths: vec![
                bt_root.join("anime").join("bt"),
                bt_root.join("anime").join("stream"),
            ],
            guard: bt_root,
        },
    ]
}

/// 目录占用：`(字节, 文件数)`。优先复用目录项自带元数据，避免逐文件二次系统调用。
pub(super) fn usage(p: &Path) -> (u64, u64) {
    let Ok(md) = std::fs::metadata(p) else {
        return (0, 0);
    };
    if md.is_file() {
        return (md.len(), 1);
    }
    let mut bytes = 0u64;
    let mut files = 0u64;
    let Ok(rd) = std::fs::read_dir(p) else {
        return (0, 0);
    };
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            let (b, n) = usage(&e.path());
            bytes += b;
            files += n;
        } else if ft.is_file() {
            let len = e.metadata().map(|m| m.len()).unwrap_or(0);
            bytes += len;
            files += 1;
        }
    }
    (bytes, files)
}

/// `GET /api/cache/list`
pub async fn get_cache_list(State(state): State<Arc<AppState>>) -> Response {
    let rows = cache_rows(&state);
    let data_dir = state.data_dir.clone();
    let doc = tokio::task::spawn_blocking(move || {
        let mut items = Vec::new();
        for row in rows {
            let mut size = 0u64;
            let mut files = 0u64;
            for path in &row.paths {
                let (b, n) = usage(path);
                size += b;
                files += n;
            }
            // 不 continue：没生成的那类也占一行，显示 0 B / 0 个文件。
            items.push(json!({
                "id": row.id, "label": row.label, "hint": row.hint,
                "size": size, "files": files,
                "parts": [],
                "paths": row.paths.iter()
                    .map(|p| p.to_string_lossy().to_string())
                    .collect::<Vec<_>>(),
            }));
        }
        let total: u64 = items
            .iter()
            .map(|x| x["size"].as_u64().unwrap_or(0))
            .sum();
        json!({
            "ok": true,
            "items": items,
            "total": total,
            "roots": [{"kind": "数据目录", "path": data_dir.to_string_lossy(),
                       "note": "本版缓存都在 data 下（还没有独立缓存根）"}],
            "data": data_dir.to_string_lossy(),
        })
    })
    .await
    .unwrap_or_else(|e| json!({"ok": false, "error": format!("统计失败：{e}")}));
    axum::Json(doc).into_response()
}

/// `POST /api/cache/purge {ids: [...]}`
///
/// 只删**白名单里的那几个目录的内容**（目录本身留着，省得每次重建）。
/// ids 是前端给的，绝不能当路径用。
pub async fn post_cache_purge(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let want: Vec<String> = body
        .get("ids")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(|x| x.trim().to_string())
                .collect()
        })
        .unwrap_or_default();
    if want.is_empty() {
        return jerr("没选要清理的缓存");
    }
    let rows = cache_rows(&state);

    let res = tokio::task::spawn_blocking(move || {
        let mut freed = 0u64;
        let mut files = 0u64;
        let mut done = Vec::new();
        let mut failed = Vec::new();
        for id in want {
            let Some(row) = rows.iter().find(|r| r.id == id) else {
                failed.push(json!({"id": id, "why": "没有这一组缓存"}));
                continue;
            };
            let mut freed_row = 0u64;
            let mut files_row = 0u64;
            let mut ok = true;
            for path in &row.paths {
                // 守卫：路径必须真的落在这一组的缓存根下（配置坏了也不许删外面）
                if !path.starts_with(&row.guard) {
                    failed.push(json!({"id": id, "why": "路径不在缓存根内"}));
                    ok = false;
                    continue;
                }
                if !path.exists() {
                    continue; // 空项：不建目录、freed=0，仍算清理成功
                }
                let (b, n) = usage(path);
                match clear_dir(path) {
                    Ok(()) => {
                        freed_row += b;
                        files_row += n;
                    }
                    Err(e) => {
                        failed.push(json!({"id": id, "why": e}));
                        ok = false;
                    }
                }
            }
            if ok {
                freed += freed_row;
                files += files_row;
                done.push(id);
            }
        }
        json!({"ok": failed.is_empty(), "freed": freed, "files": files,
               "done": done, "failed": failed})
    })
    .await;
    match res {
        Ok(v) => axum::Json(v).into_response(),
        Err(e) => jerr(format!("清理失败：{e}")),
    }
}

/// 删目录里的**内容**，目录留着。
pub(super) fn clear_dir(dir: &Path) -> Result<(), String> {
    let rd = std::fs::read_dir(dir).map_err(|e| format!("读不出来：{e}"))?;
    for e in rd.flatten() {
        let p = e.path();
        let r = if p.is_dir() {
            std::fs::remove_dir_all(&p)
        } else {
            std::fs::remove_file(&p)
        };
        if let Err(e) = r {
            return Err(format!("删不掉 {}：{e}", p.to_string_lossy()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-mnt-{}-{}", tag, std::process::id()));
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

    async fn body_of<F: std::future::Future<Output = Response>>(f: F) -> Value {
        let resp = f.await;
        let b = axum::body::to_bytes(resp.into_body(), 1 << 22).await.unwrap();
        serde_json::from_slice(&b).unwrap()
    }

    #[tokio::test]
    async fn cache_list_lists_all_rows_even_when_empty() {
        let data = tmp("cache");
        let st = state_at(&data);
        // 只造一份缩略图缓存；其余五类都没生成 —— 也必须占一行
        std::fs::create_dir_all(data.join("cache").join("thumbs")).unwrap();
        std::fs::write(data.join("cache").join("thumbs").join("a.img"), b"12345").unwrap();

        let r = body_of(get_cache_list(State(Arc::clone(&st)))).await;
        assert_eq!(r["ok"], true, "{r}");
        let items = r["items"].as_array().unwrap();
        let ids: Vec<&str> = items.iter().filter_map(|x| x["id"].as_str()).collect();
        assert_eq!(
            ids,
            vec!["thumbs", "read", "cloudimg", "acover", "tmp", "bt"],
            "{ids:?}"
        );
        assert_eq!(items[0]["size"], 5);
        assert_eq!(items[0]["files"], 1);
        for it in &items[1..] {
            assert_eq!(it["size"], 0, "未生成的项也要显示 0 B：{it}");
            assert_eq!(it["files"], 0, "未生成的项也要显示 0 个文件：{it}");
        }
        // BT 一行覆盖 bt + stream 两个目录
        let bt = items.iter().find(|x| x["id"] == "bt").unwrap();
        assert_eq!(bt["paths"].as_array().unwrap().len(), 2, "{bt}");
        // 全选/总计按 6 行求和
        assert_eq!(r["total"], 5, "{r}");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn cache_purge_only_touches_whitelisted_dirs() {
        let data = tmp("purge");
        let st = state_at(&data);
        let thumbs = data.join("cache").join("thumbs");
        std::fs::create_dir_all(&thumbs).unwrap();
        std::fs::write(thumbs.join("a.img"), b"12345").unwrap();
        let keep = data.join("index.json");
        std::fs::write(&keep, b"{\"books\":{}}").unwrap();

        let r = body_of(post_cache_purge(
            State(Arc::clone(&st)),
            axum::Json(
                json!({"ids": ["thumbs", "../../etc"]})
                    .as_object()
                    .cloned()
                    .unwrap(),
            ),
        ))
        .await;
        assert_eq!(r["freed"], 5, "{r}");
        assert_eq!(r["done"], json!(["thumbs"]));
        assert_eq!(r["failed"].as_array().unwrap().len(), 1, "野 id 必须被拒绝：{r}");
        assert!(thumbs.is_dir(), "目录本身要留着");
        assert!(keep.is_file(), "不许碰白名单外的东西");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 路由级：这几条以前落到 NOT_IMPL（GET 回 `{}`），现在必须由 Rust 接住。
    #[tokio::test]
    async fn maintenance_routes_are_wired() {
        use tower::ServiceExt;

        let data = tmp("routes");
        let st = state_at(&data);
        let get = |uri: &str| {
            let st = Arc::clone(&st);
            let u = uri.to_string();
            async move {
                let resp = crate::app(st)
                    .oneshot(
                        axum::http::Request::builder()
                            .uri(u.as_str())
                            .body(axum::body::Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap_or_default())
            }
        };

        // thumbdir 与 thumbfile 同一份实现：缺 path 时是 400，而不是"未实现"的 200 {}
        let (s, v) = get("/api/thumbdir").await;
        assert_eq!(s, 400);
        assert!(v["error"].as_str().unwrap_or("").contains("path"), "{v}");

        let (s, v) = get("/api/mh/sources").await;
        assert_eq!(s, 200);
        assert!(v["books"].is_array(), "{v}");
        assert_eq!(v["degraded"], false);

        let (s, v) = get("/api/cache/list").await;
        assert_eq!(s, 200);
        assert_eq!(v["ok"], true, "{v}");

        let (s, v) = get("/api/data/health").await;
        assert_eq!(s, 200);
        assert!(v["files"].is_array(), "{v}");

        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn backup_and_health_over_http() {
        let data = tmp("bk");
        let st = state_at(&data);
        std::fs::write(data.join("progress.json"), br#"{"progress":{}}"#).unwrap();

        let h = body_of(get_data_health(State(Arc::clone(&st)))).await;
        assert_eq!(h["ok"], true, "{h}");
        assert!(h["backupCount"].as_u64().unwrap() == 0);

        let r = body_of(post_data_backup(
            State(Arc::clone(&st)),
            axum::Json(json!({"note": "ui"}).as_object().cloned().unwrap()),
        ))
        .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["backups"].as_array().unwrap().len(), 1);

        // 恢复必须两段式：不带 confirm 不给写
        let name = r["backup"]["name"].as_str().unwrap().to_string();
        let bad = body_of(post_data_restore(
            State(Arc::clone(&st)),
            axum::Json(
                json!({"name": name, "apply": true, "confirm": "nope"})
                    .as_object()
                    .cloned()
                    .unwrap(),
            ),
        ))
        .await;
        assert_eq!(bad["ok"], false);
        let ok = body_of(post_data_restore(
            State(Arc::clone(&st)),
            axum::Json(
                json!({"name": name, "apply": true, "confirm": "RESTORE"})
                    .as_object()
                    .cloned()
                    .unwrap(),
            ),
        ))
        .await;
        assert_eq!(ok["ok"], true, "{ok}");
        let _ = std::fs::remove_dir_all(&data);
    }
}

/// `GET /api/diagnostics?limit=` —— 最近请求、每个路由的耗时、错误。
///
/// 顺带附一份数据体检，但**去掉绝对路径**：诊断包可能会被贴到公开 issue 上。
pub async fn get_diagnostics(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Response {
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(80);
    let mut doc = crate::diagnostics::snapshot(limit);
    let data = state.data_dir.clone();
    let mut dg = tokio::task::spawn_blocking(move || dataguard::health(&data))
        .await
        .unwrap_or_else(|_| json!({}));
    if let Some(o) = dg.as_object_mut() {
        o.remove("dataDir");
        for r in o
            .get_mut("files")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if let Some(ro) = r.as_object_mut() {
                ro.remove("path");
            }
        }
    }
    if let Some(o) = doc.as_object_mut() {
        o.insert("dataguard".into(), dg);
    }
    axum::Json(doc).into_response()
}

