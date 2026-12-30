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
    if dataguard::is_restore_in_progress(&state.data_dir) {
        return jerr("已有恢复在进行中，请稍候");
    }
    let data = state.data_dir.clone();
    let store = Arc::clone(&state.store);
    let name2 = name.clone();
    // 恢复全程持有 Store 写盘串行锁：与 save_config / set_progress_many 互斥，
    // 恢复期间并发的配置/进度写会排队，避免覆盖回滚依据（DS-17 写者冻结）。
    // 阻断4：restore 成功必须**在写锁临界区内**就地 mark_restored()，然后才释放锁；
    // 否则排队的 save_config 可能在释放锁后、mark 之前插入，用旧内存覆盖刚恢复的 config。
    let res = tokio::task::spawn_blocking(move || {
        store.with_write_lock(|| {
            let r = dataguard::restore_backup(&data, &name2);
            if r.as_ref()
                .map(|v| v.get("ok").and_then(Value::as_bool).unwrap_or(false))
                .unwrap_or(false)
            {
                store.mark_restored();
            }
            r
        })
    })
    .await;
    match res {
        Ok(Ok(v)) => axum::Json(v).into_response(),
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
    /// 清理守卫（保留字段，tmp 行孤儿扫描用它当 data 根）：路径必须真的落在缓存根下。
    pub(super) guard: PathBuf,
    /// 允许清理的精确根列表：待删路径必须位于其中某个根之内（目录边界比较，含等于）。
    /// 大多数行只有单根（= `guard`）；「临时文件」行有两个不同盘的根（data 与 `%TEMP%\MangaNest`）。
    pub(super) allowed_roots: Vec<PathBuf>,
}

/// 这一版真实的缓存落点。**六类固定全列**，不因本机有没有生成而增删。
pub(super) fn cache_rows(state: &AppState) -> Vec<CacheRow> {
    let d = &state.data_dir;
    let app_temp = mh_core::atomic::app_temp_root();
    vec![
        CacheRow {
            id: "thumbs",
            label: "漫画缩略图",
            hint: "书架封面；删了会按需重画",
            paths: vec![d.join("cache").join("thumbs")],
            guard: d.clone(),
            allowed_roots: vec![d.clone()],
        },
        CacheRow {
            id: "read",
            label: "阅读页缓存",
            hint: "漫画正文页图片；非缩略图，删后重翻会再取",
            paths: vec![d.join("cache").join("read")],
            guard: d.clone(),
            allowed_roots: vec![d.clone()],
        },
        CacheRow {
            id: "cloudimg",
            label: "云端与在线图缓存",
            hint: "云端与在线漫画正文图、书卡封面缓存",
            paths: vec![d.join("imgcache"), d.join("online").join("cache")],
            guard: d.clone(),
            allowed_roots: vec![d.clone()],
        },
        CacheRow {
            id: "acover",
            label: "动画封面",
            hint: "本地内嵌 / Bangumi 封面",
            paths: vec![d.join("anime_covers")],
            guard: d.clone(),
            allowed_roots: vec![d.clone()],
        },
        CacheRow {
            id: "tmp",
            label: "临时文件",
            hint: "软件专属临时目录与系统临时残留；自动清理超 24 小时残留，不影响书库",
            // data/tmp（解包/转码中间产物）+ 软件专属临时根（%TEMP%\MangaNest）。
            paths: vec![d.join("tmp"), app_temp.clone()],
            guard: d.clone(),
            allowed_roots: vec![d.clone(), app_temp],
        },
        CacheRow {
            id: "bt",
            label: "动画播放 / BT 缓存",
            hint: "未下完的 BT 残缺分片；清理只移除未完成分片，不影响已下完的正片",
            // 与 btdl 实际写入同一来源（<data>/bt）：downloads/ + 根目录种子分片。
            // get_cache_list 里还会补上「当前未完成 BT 任务」的真实落盘文件（在番剧目录里）。
            paths: crate::anime_bt::bt_cache_paths(state),
            guard: crate::anime_bt::bt_cache_root(state),
            allowed_roots: vec![crate::anime_bt::bt_cache_root(state)],
        },
    ]
}

/// 「`path` 是否位于 `root` 之内（目录边界比较，含等于）」。
///
/// 用 `components()` 逐段比较，杜绝 `%TEMP%\MangaNest_evil` 这种「前缀字符串相似但
/// 不是子目录」的绕过；`root` 的每一段都必须与 `path` 对应段完全相同。
pub(super) fn within_root(path: &Path, root: &Path) -> bool {
    let mut pc = path.components();
    for rc in root.components() {
        match pc.next() {
            Some(c) if c == rc => {}
            _ => return false,
        }
    }
    true
}

/// `path` 是否落在 `roots` 里任意一个根之内。
pub(super) fn within_any_root(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|r| within_root(path, r))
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

/// 「临时文件」这一行的完整口径：`<data>/tmp` 里的解包/转码中间产物**加上**
/// `<data>` 根目录下符合 `.tmp-<pid>-<seq>` 规则的陈旧孤儿临时文件
/// （atomic 硬崩溃残骸；以前页面上看不到、也点清理删不掉）。孤儿判定复用 `storage_hygiene` 同源纯函数。
fn tmp_row_totals(data: &Path, now_secs: u64) -> (u64, u64) {
    let mut size = 0u64;
    let mut files = 0u64;
    let (b, n) = usage(&data.join("tmp"));
    size += b;
    files += n;
    for p in crate::storage_hygiene::orphan_tmp_files(
        data,
        now_secs,
        crate::storage_hygiene::ORPHAN_TMP_MAX_AGE_SECS,
    ) {
        if let Ok(md) = std::fs::metadata(&p) {
            size += md.len();
            files += 1;
        }
    }
    (size, files)
}

/// 「临时文件」行的完整统计：`data/tmp` + `<data>` 根陈旧孤儿 + 额外根（软件专属临时根）。
/// 额外根可空；多根时逐根 `usage` 求和，方便纯函数单测「多根大小相加正确」。
fn tmp_size_with_extra(data: &Path, now_secs: u64, extra_roots: &[PathBuf]) -> (u64, u64) {
    let (mut size, mut files) = tmp_row_totals(data, now_secs);
    for r in extra_roots {
        let (b, n) = usage(r);
        size += b;
        files += n;
    }
    (size, files)
}

/// 「临时文件」行的**安全清理**（与展示口径分开，便于单测）。
///
/// 真正被遍历删除的目标**只有**：
/// 1. `data/tmp` 的子内容（目录留存）；
/// 2. 每个额外临时根（如 `%TEMP%/MangaNest`）的子内容（目录留存）；
/// 3. `data` 根下**精确 `.tmp-<pid>-<seq>` 命名且陈旧**的孤儿文件（按 [`crate::storage_hygiene::orphan_tmp_files`] 原规则）。
///
/// **绝不**把 `data` 根目录本身或其下其它文件（`sentinel.json`/`config.json` 等非临时命名）
/// 交给 `clear_dir`。`data` 只用于边界校验与孤儿扫描，绝不当清理目标。
pub(super) fn purge_tmp_row(data: &Path, extra_roots: &[PathBuf], now: u64) -> (u64, u64, Vec<String>) {
    let mut freed = 0u64;
    let mut files = 0u64;
    let mut errors: Vec<String> = Vec::new();

    // 1) 精确目录的子内容：data/tmp + 各额外临时根。目录本身留存，绝不碰 data 根其它文件。
    let data_tmp = data.join("tmp");
    let mut dir_targets: Vec<PathBuf> = vec![data_tmp.clone()];
    dir_targets.extend(extra_roots.iter().cloned());
    for t in &dir_targets {
        // 边界：data/tmp 必须落在 data 内；额外根必须落在其自身根内。两者都不得是 data 根本身。
        let allowed = if t == &data_tmp {
            within_root(t, data)
        } else {
            extra_roots.iter().any(|r| within_root(t, r))
        };
        if !allowed || t.as_path() == data {
            errors.push(format!("{}：不在允许清理的临时根内", t.to_string_lossy()));
            continue;
        }
        if !t.exists() {
            continue;
        }
        let (b, n) = usage(t);
        match clear_dir(t) {
            Ok(()) => {
                freed = freed.saturating_add(b);
                files = files.saturating_add(n);
            }
            Err(e) => errors.push(format!("{}：{e}", t.to_string_lossy())),
        }
    }

    // 2) data 根下精确 `.tmp-<pid>-<seq>` 命名且陈旧的孤儿文件（非此类命名一律不碰）。
    for p in crate::storage_hygiene::orphan_tmp_files(
        data,
        now,
        crate::storage_hygiene::ORPHAN_TMP_MAX_AGE_SECS,
    ) {
        if !within_root(&p, data) {
            continue;
        }
        let len = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        match std::fs::remove_file(&p) {
            Ok(()) => {
                freed = freed.saturating_add(len);
                files += 1;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => errors.push(format!("{}：{e}", p.to_string_lossy())),
        }
    }

    (freed, files, errors)
}

/// `GET /api/cache/list`
pub async fn get_cache_list(State(state): State<Arc<AppState>>) -> Response {
    let mut rows = cache_rows(&state);
    // 「bt」行：除 data/bt 缓存外，补上当前未完成 BT 任务真实落盘的选中文件（在番剧目录里）。
    // 引擎没启动就是空集合（绝不为此冷启动 DHT），此时显示 0 也是真实正确的。
    let bt_extra = if rows.iter().any(|r| r.id == "bt") {
        crate::anime_bt::unfinished_partial_paths(&state).await
    } else {
        Vec::new()
    };
    if let Some(bt) = rows.iter_mut().find(|r| r.id == "bt") {
        bt.paths.extend(bt_extra);
    }
    let data_dir = state.data_dir.clone();
    let doc = tokio::task::spawn_blocking(move || {
        let now = crate::storage_hygiene::now_secs();
        let mut items = Vec::new();
        for row in rows {
            let (size, files) = if row.id == "tmp" {
                // data/tmp + data 根陈旧孤儿 + 软件专属临时根（%TEMP%\MangaNest）。
                tmp_size_with_extra(&data_dir, now, &[mh_core::atomic::app_temp_root()])
            } else {
                let mut size = 0u64;
                let mut files = 0u64;
                for path in &row.paths {
                    let (b, n) = usage(path);
                    size += b;
                    files += n;
                }
                (size, files)
            };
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
    // BT 走专门的安全清理（要 async 触碰引擎：重算未完成任务、摘除任务、删残片）。
    // 先把结果算出来，再进阻塞线程做其它行的纯文件清理。
    let bt_res = if want.iter().any(|id| id == "bt") {
        Some(crate::anime_bt::purge_bt_cache(&state).await)
    } else {
        None
    };

    let res = tokio::task::spawn_blocking(move || {
        let mut freed = 0u64;
        let mut files = 0u64;
        let mut done = Vec::new();
        let mut failed = Vec::new();
        for id in want {
            if id == "bt" {
                match &bt_res {
                    Some(b) => {
                        freed += b.freed;
                        files += b.files;
                        if b.errors.is_empty() {
                            done.push(id);
                        } else {
                            for why in &b.errors {
                                failed.push(json!({"id": "bt", "why": why}));
                            }
                        }
                    }
                    None => failed.push(json!({"id": "bt", "why": "BT 清理未执行"})),
                }
                continue;
            }
            if id == "tmp" {
                // 临时文件行走专门的安全清理：只清 data/tmp、%TEMP%/MangaNest 的子内容 +
                // data 根下精确 .tmp-<pid>-<seq> 孤儿；**绝不**用 allowed_roots 里的 data 去 clear_dir。
                let data_dir = match rows.iter().find(|r| r.id == "tmp") {
                    Some(r) => r.guard.clone(),
                    None => {
                        failed.push(json!({"id": "tmp", "why": "没有这一组缓存"}));
                        continue;
                    }
                };
                let (b, n, errs) = purge_tmp_row(
                    &data_dir,
                    &[mh_core::atomic::app_temp_root()],
                    crate::storage_hygiene::now_secs(),
                );
                freed += b;
                files += n;
                if errs.is_empty() {
                    done.push(id);
                } else {
                    for why in errs {
                        failed.push(json!({"id": "tmp", "why": why}));
                    }
                }
                continue;
            }
            let Some(row) = rows.iter().find(|r| r.id == id) else {
                failed.push(json!({"id": id, "why": "没有这一组缓存"}));
                continue;
            };
            let mut freed_row = 0u64;
            let mut files_row = 0u64;
            let mut ok = true;
            for path in &row.paths {
                // 守卫：路径必须落在这一组允许清理的精确根之内（多根行逐个校验，越界一律拒）。
                if !within_any_root(path, &row.allowed_roots) {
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
            // 「临时文件」行的孤儿清理已在上面 tmp 分支走 purge_tmp_row，这里不再重复处理。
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

/// 删目录里的**内容**，目录留着；传进来的是单个文件（如 BT 种子分片）就直接删。
pub(super) fn clear_dir(dir: &Path) -> Result<(), String> {
    if dir.is_file() {
        return std::fs::remove_file(dir).map_err(|e| format!("删不掉 {}：{e}", dir.to_string_lossy()));
    }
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
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let id = N.fetch_add(1, Ordering::SeqCst);
        let d = std::env::temp_dir()
            .join(format!("mh-mnt-{}-{}-{}", tag, std::process::id(), id));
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

    /// 安全守卫：`%TEMP%\MangaNest` 根只放行自身/其子路径；拒绝 `%TEMP%` 根本身、
    /// 前缀相似但不同目录的 `%TEMP%\MangaNest_evil`（必须逐段比较）、以及盘外路径。
    #[test]
    fn within_root_rejects_prefix_bypass_and_parent() {
        let temp = std::env::temp_dir();
        let root = temp.join("MangaNest");
        let evil = temp.join("MangaNest_evil").join("x.zip");
        let inside = root.join("sub").join("a.zip");
        assert!(within_root(&root, &root), "根自身（含等于）必须放行");
        assert!(within_root(&inside, &root), "子路径必须放行");
        assert!(!within_root(&temp, &root), "%TEMP% 根目录本身必须拒绝");
        assert!(
            !within_root(&evil, &root),
            "MangaNest_evil 前缀相似但不是子目录，必须拒绝"
        );
        let data = temp.join("mn-data-guard");
        assert!(within_any_root(&inside, &[data.clone(), root.clone()]));
        assert!(within_any_root(&data.join("tmp").join("x"), &[data.clone(), root.clone()]));
        assert!(!within_any_root(&evil, &[data, root]));
    }

    /// `tmp` 多根统计：`data/tmp`（含根孤儿）与额外根的字节/文件数必须相加正确。
    #[test]
    fn tmp_multi_root_usage_sums_both_roots() {
        let a = tmp("tmpmulti-a");
        let b = tmp("tmpmulti-b");
        std::fs::create_dir_all(a.join("tmp")).unwrap();
        std::fs::write(a.join("tmp").join("x.part"), vec![1u8; 100]).unwrap();
        std::fs::write(a.join("config.json.tmp-9-9"), vec![2u8; 40]).unwrap();
        std::fs::create_dir_all(b.join("sub")).unwrap();
        std::fs::write(b.join("sub").join("y.zip"), vec![3u8; 25]).unwrap();
        // now 推后 2 小时：data 根的孤儿才被算作陈旧
        let now = crate::storage_hygiene::now_secs() + 2 * 3600;
        let (size, files) = tmp_size_with_extra(&a, now, &[b.clone()]);
        assert_eq!(size, 100 + 40 + 25, "tmp 100 + 孤儿 40 + 额外根 25：{size}");
        assert_eq!(files, 3, "{files}");
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }

    /// `tmp` 行安全清理：只清 `data/tmp` 子内容与精确 `.tmp-<pid>-<seq>` 孤儿 + 额外根子内容；
    /// `data` 根下 `sentinel.json` / `config.json` 等非临时命名文件、`data` 根本身都必须原样保留。
    #[test]
    fn purge_tmp_row_only_clears_tmp_and_precise_orphans() {
        let data = tmp("tmppurge");
        let extra = tmp("tmppurge-extra");
        std::fs::create_dir_all(data.join("tmp")).unwrap();
        std::fs::write(data.join("tmp").join("a.bin"), vec![1u8; 10]).unwrap();
        std::fs::write(data.join("sentinel.json"), b"keep").unwrap();
        std::fs::write(data.join("config.json"), b"cfg").unwrap();
        // 只有一个数字段：不是 `.tmp-<pid>-<seq>` 孤儿，必须保留
        std::fs::write(data.join("config.json.tmp-123"), b"x").unwrap();
        // 精确孤儿：`.tmp-<pid>-<seq>`，now 推后会判陈旧 → 应被清
        let orphan = data.join(format!("config.json.tmp-{}-9", std::process::id()));
        std::fs::write(&orphan, vec![2u8; 5]).unwrap();
        // 额外临时根内容：应被清，目录留存
        std::fs::write(extra.join("tmpfile.bin"), vec![3u8; 7]).unwrap();

        let now = crate::storage_hygiene::now_secs()
            + crate::storage_hygiene::ORPHAN_TMP_MAX_AGE_SECS
            + 1;
        let (_freed, _files, errs) = purge_tmp_row(&data, &[extra.clone()], now);
        assert!(errs.is_empty(), "不应有错误：{errs:?}");

        assert!(!data.join("tmp").join("a.bin").exists(), "data/tmp 内容应被清");
        assert!(data.join("tmp").is_dir(), "data/tmp 目录本身保留");
        assert!(data.join("sentinel.json").exists(), "根下普通文件绝不能被删");
        assert!(data.join("config.json").exists(), "根下 config.json 绝不能被删");
        assert!(
            data.join("config.json.tmp-123").exists(),
            "非精确孤儿命名 .tmp-123 不能被删"
        );
        assert!(!orphan.exists(), "精确 .tmp-<pid>-<seq> 孤儿应被清");
        assert!(data.is_dir(), "data 根目录本身必须保留");
        assert!(!extra.join("tmpfile.bin").exists(), "额外临时根内容应被清");
        assert!(extra.is_dir(), "额外根目录本身保留");
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&extra);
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
        // BT 一行 = <data>/bt/downloads + 根目录种子分片；本用例没造 bt，只剩 downloads 一项
        let bt = items.iter().find(|x| x["id"] == "bt").unwrap();
        assert_eq!(bt["paths"].as_array().unwrap().len(), 1, "{bt}");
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

    /// BT 行必须统计真实落盘目录 `<data>/bt`：downloads/ + 种子分片，
    /// 但 session.json / dht 是会话态与路由表、不是可再生媒体缓存，不能算进去。
    #[tokio::test]
    async fn bt_row_counts_real_bt_dir_not_session_or_dht() {
        let data = tmp("btrow");
        let st = state_at(&data);
        let bt = data.join("bt");
        std::fs::create_dir_all(bt.join("downloads")).unwrap();
        std::fs::write(bt.join("downloads").join("ep1.mkv"), vec![1u8; 1000]).unwrap();
        std::fs::write(bt.join("aaaa.torrent"), vec![2u8; 200]).unwrap();
        std::fs::write(bt.join("aaaa.bitv"), vec![3u8; 50]).unwrap();
        std::fs::write(bt.join("session.json"), vec![4u8; 999]).unwrap();
        std::fs::create_dir_all(bt.join("dht")).unwrap();
        std::fs::write(bt.join("dht").join("dht.json"), vec![5u8; 777]).unwrap();

        let r = body_of(get_cache_list(State(Arc::clone(&st)))).await;
        let bt_item = r["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == "bt")
            .cloned()
            .unwrap();
        assert_eq!(
            bt_item["size"], 1250,
            "downloads 1000 + torrent 200 + bitv 50：{bt_item}"
        );
        assert_eq!(bt_item["files"], 3, "{bt_item}");
        let paths: Vec<String> = bt_item["paths"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap().to_string())
            .collect();
        assert!(
            !paths.iter().any(|p| p.ends_with("session.json")),
            "session.json 不计入：{paths:?}"
        );
        assert!(
            !paths.iter().any(|p| p.contains("dht")),
            "dht 不计入：{paths:?}"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    /// BT 清理只清缓存：清掉 downloads 内容与种子分片，但 session.json 与动画库正片必须留着。
    #[tokio::test]
    async fn bt_purge_clears_cache_but_keeps_session_and_library() {
        let data = tmp("btpurge");
        let st = state_at(&data);
        let bt = data.join("bt");
        std::fs::create_dir_all(bt.join("downloads")).unwrap();
        std::fs::write(bt.join("downloads").join("ep1.mkv"), vec![1u8; 1000]).unwrap();
        std::fs::write(bt.join("x.torrent"), vec![2u8; 200]).unwrap();
        std::fs::write(bt.join("session.json"), b"{}").unwrap();
        // 模拟动画库正片（animeRoot/download）：清理绝不能碰
        let lib = data.join("anime_lib");
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(lib.join("E01.mkv"), vec![9u8; 5000]).unwrap();

        let r = body_of(post_cache_purge(
            State(Arc::clone(&st)),
            axum::Json(json!({"ids": ["bt"]}).as_object().cloned().unwrap()),
        ))
        .await;
        assert_eq!(r["freed"], 1200, "1000 + 200：{r}");
        assert_eq!(r["done"], json!(["bt"]), "{r}");
        let left = std::fs::read_dir(bt.join("downloads"))
            .map(|rd| rd.count())
            .unwrap_or(0);
        assert_eq!(left, 0, "downloads 内容应清空、目录留着");
        assert!(!bt.join("x.torrent").exists(), "种子分片应清掉");
        assert!(bt.join("session.json").is_file(), "会话续传态不能删");
        assert!(lib.join("E01.mkv").is_file(), "动画库正片绝不能碰");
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

    /// 把文件 mtime 倒推到 `age_secs` 秒前（用标准库 `File::set_times`，不引新依赖）。
    fn backdate(path: &Path, age_secs: u64) {
        use std::time::{Duration, SystemTime};
        let old = SystemTime::now() - Duration::from_secs(age_secs);
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(path) {
            let times = std::fs::FileTimes::new().set_modified(old);
            let _ = f.set_times(times);
        }
    }

    /// 「临时文件」统计口径：`<data>/tmp` 中间产物 + `<data>` 根目录陈旧孤儿 `.tmp-*` 都算，
    /// 正常 config.json 不算（复用 storage_hygiene 同源孤儿判定）。
    #[test]
    fn tmp_row_counts_tmp_dir_plus_stale_orphans_not_config() {
        let data = tmp("tmpsize");
        let tmpd = data.join("tmp");
        std::fs::create_dir_all(&tmpd).unwrap();
        std::fs::write(tmpd.join("unpack.part"), vec![1u8; 300]).unwrap();
        std::fs::write(data.join("config.json"), vec![9u8; 999]).unwrap();
        std::fs::write(data.join("config.json.tmp-10184-4"), vec![2u8; 40]).unwrap();
        std::fs::write(data.join("sync_state.json.tmp-1632-46"), vec![3u8; 60]).unwrap();
        // now 推后 2 小时，两个孤儿判为陈旧
        let now = crate::storage_hygiene::now_secs() + 2 * 3600;
        let (size, files) = tmp_row_totals(&data, now);
        assert_eq!(
            size,
            300 + 40 + 60,
            "tmp 300 + 孤儿 40 + 60；config.json 999 不算：{size}"
        );
        assert_eq!(files, 3, "1 个中间产物 + 2 个孤儿：{files}");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 「临时文件」清理：清空 `<data>/tmp` 内容 + 删掉陈旧孤儿 `.tmp-*`，config.json 完好保留。
    #[tokio::test]
    async fn tmp_purge_clears_tmp_and_stale_orphans_keeps_config() {
        let data = tmp("tmppurge");
        let st = state_at(&data);
        let tmpd = data.join("tmp");
        std::fs::create_dir_all(&tmpd).unwrap();
        std::fs::write(tmpd.join("unpack.part"), vec![1u8; 300]).unwrap();
        for (name, n) in [
            ("config.json.tmp-10184-4", 40usize),
            ("sync_state.json.tmp-1632-46", 60usize),
        ] {
            let p = data.join(name);
            std::fs::write(&p, vec![2u8; n]).unwrap();
            backdate(&p, 2 * 3600 + 60);
        }

        let r = body_of(post_cache_purge(
            State(Arc::clone(&st)),
            axum::Json(json!({"ids": ["tmp"]}).as_object().cloned().unwrap()),
        ))
        .await;
        assert_eq!(r["done"], json!(["tmp"]), "{r}");
        assert_eq!(r["freed"], 300 + 40 + 60, "{r}");
        assert_eq!(r["files"], 3, "{r}");
        assert!(!tmpd.join("unpack.part").exists(), "tmp 内容应清空");
        assert!(!data.join("config.json.tmp-10184-4").exists(), "陈旧孤儿应删除");
        assert!(!data.join("sync_state.json.tmp-1632-46").exists());
        assert!(data.join("config.json").is_file(), "正常配置必须完好");
        assert!(tmpd.is_dir(), "tmp 目录本身留着");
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

