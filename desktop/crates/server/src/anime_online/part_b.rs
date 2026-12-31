use super::*;

/// `POST /api/anime/online/state`
pub async fn post_online_state(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    axum::Json(online_state(&st.data_dir, &s_of(b.get("name")))).into_response()
}

/// `POST /api/anime/online/hide {"sid","name","eps":[...],"on"}`
pub async fn post_online_hide(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let eps: Vec<Value> = b
        .get("eps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let on = b.get("on").and_then(Value::as_bool).unwrap_or(true);
    let out = online_hide(
        &st.data_dir,
        &s_of(b.get("sid")),
        &s_of(b.get("name")),
        &eps,
        on,
    );
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        st.sync.mark_dirty(false);
    }
    axum::Json(out).into_response()
}

/// `GET /api/anime/online/hidden?sid=&name=`
pub async fn get_online_hidden(
    State(st): State<Arc<AppState>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let eps = online_hidden(&st.data_dir, &q1(&q, "sid"), &q1(&q, "name"));
    axum::Json(json!({"ok": true, "eps": eps})).into_response()
}

/// `POST /api/anime/block {"dir","on"}`
pub async fn post_block(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let on = b.get("on").and_then(Value::as_bool).unwrap_or(true);
    match anime_block(&st.store, &st.data_dir, &s_of(b.get("dir")), on) {
        Ok(v) => {
            st.sync.mark_dirty(false);
            if !on {
                // 解除屏蔽后补扫一次：索引已 ver=3 非 stale 时也能及时收录新下载/放回的文件。
                // begin_scan 内部按 running 去重，非阻塞；只在「取消屏蔽」显式触发一次，不会无限重扫。
                st.anime.start_scan(
                    st.config(),
                    st.data_dir.clone(),
                    None,
                    "解除屏蔽后补扫",
                );
            }
            axum::Json(v).into_response()
        }
        Err(e) => (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"ok": false, "error": e})),
        )
            .into_response(),
    }
}

/// 索引里"认识的视频"的归一集合（安全边界第 1 道）。
pub(super) fn known_paths(data_dir: &Path) -> std::collections::HashSet<String> {
    let idx = mh_core::anime::load_index(&data_dir.join("anime_index.json"));
    idx.files.iter().map(|f| norm_case(&f.path)).collect()
}

pub(super) fn is_video(p: &str) -> bool {
    let lower = p.to_lowercase();
    let ext = match lower.rfind('.') {
        Some(i) => &lower[i..],
        None => return false,
    };
    mh_core::anime::VIDEO_EXTS.contains(&ext)
}

/// `POST /api/anime/delete {"paths":[...]}` —— **真删**本地视频（进系统回收站）。
///
/// 与 `/api/anime/block` 分清楚：那个只是"不显示"，这个是真把文件删掉。
///
/// 安全边界（三道，缺一不可）：
/// 1. 只删**索引里认识的**视频文件 —— 不接任意路径；
/// 2. 必须是视频扩展名；
/// 3. 走 `send_to_recycle`（FOF_ALLOWUNDO），误删能从回收站还原，不是 `remove_file`。
///
/// 一次最多 100 个（和现版一致）。删完把索引里那几条去掉。
/// 若文件已在本地被删（`!path.exists()`），只要仍在索引里且是视频扩展名，
/// 仍会将其从索引中清理（记入 `pruned`），避免幽灵条目卡死。
pub fn anime_delete(data_dir: &Path, paths: &[Value]) -> Value {
    let list: Vec<String> = paths
        .iter()
        .map(|v| s_of(Some(v)))
        .filter(|s| !s.is_empty())
        .collect();
    if list.is_empty() {
        return json!({"ok": false, "error": "没给要删的文件"});
    }
    let known = known_paths(data_dir);
    let mut deleted: Vec<String> = Vec::new();
    let mut pruned: Vec<String> = Vec::new();
    let mut removed_paths: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for raw in list.iter().take(100) {
        let p = std::path::absolute(raw)
            .map(|b| b.to_string_lossy().to_string())
            .unwrap_or_else(|_| raw.clone());
        let key = norm_case(&p);
        if !known.contains(&key) {
            failed.push(json!({"path": p, "why": "不是索引里的动画文件"}));
            continue;
        }
        if !is_video(&p) {
            failed.push(json!({"path": p, "why": "不是视频文件"}));
            continue;
        }
        let path = Path::new(&p);
        if !path.exists() {
            // 文件已被本地删掉：直接清理索引里的幽灵记录，别把用户卡死。
            pruned.push(key);
            removed_paths.push(raw.clone());
            continue;
        }
        if !path.is_file() {
            failed.push(json!({"path": p, "why": "目标不是文件"}));
            continue;
        }
        match mh_core::recycle::send_to_recycle(path) {
            Ok(()) => {
                deleted.push(key);
                removed_paths.push(raw.clone());
            }
            Err(why) => failed.push(json!({"path": p, "why": why})),
        }
    }
    if !deleted.is_empty() || !pruned.is_empty() {
        let gone: std::collections::HashSet<&String> =
            deleted.iter().chain(pruned.iter()).collect();
        let idx_path = data_dir.join("anime_index.json");
        let idx = mh_core::anime::load_index(&idx_path);
        let keep: Vec<mh_core::anime::AnimeFile> = idx
            .files
            .into_iter()
            .filter(|f| !gone.contains(&norm_case(&f.path)))
            .collect();
        if let Err(e) = mh_core::anime::save_index(&idx_path, &keep) {
            tracing::warn!(path = %idx_path.display(), error = %e, "写 anime_index.json 失败");
        }
    }
    let total_removed = deleted.len() + pruned.len();
    json!({
        "ok": total_removed > 0,
        "deleted": deleted.len(),
        "pruned": pruned.len(),
        "removedPaths": removed_paths,
        "failed": failed
    })
}

/// 真删一部番前的**安全护栏**：目标必须是某个动画库扫描根的**直接子系列目录**
/// （深度恰为 1），不得是根自身 / 根的上级 / 更深层 / 盘根 / data、extras / 主目录，
/// 且路径不得含 `..`。全部走 canonicalize 双侧 + 组件级 `Path::starts_with`，
/// `D:\Manga` 不会误判 `D:\Manga2`。返回规范化后的目标路径，不满足即 Err（调用方拒回收）。
pub fn validate_purge_dir(
    dir: &Path,
    roots: &[String],
    protected: &[String],
) -> Result<std::path::PathBuf, String> {
    if mh_core::paths::has_dotdot(dir) {
        return Err("目标目录不能包含 ..".to_string());
    }
    let target = mh_core::paths::canonicalize_lenient(dir)
        .ok_or_else(|| "目标目录无法解析（不存在或路径非法）".to_string())?;
    if target.parent().is_none() {
        return Err("不能删除盘根目录".to_string());
    }
    // 用户主目录只做等值拒（temp 目录在 home 下，不能用包含判定）。
    for k in ["USERPROFILE", "HOME"] {
        if let Ok(h) = std::env::var(k) {
            if !h.trim().is_empty() {
                if let Some(hc) = mh_core::paths::canonicalize_lenient(Path::new(h.trim())) {
                    if target == hc {
                        return Err("不能删除用户主目录".to_string());
                    }
                }
            }
        }
    }
    for p in protected {
        let pc = match mh_core::paths::canonicalize_lenient(Path::new(p)) {
            Some(x) => x,
            None => continue,
        };
        // data_dir 等受保护目录只做等值拒（旧布局/测试里扫描根可能位于 data_dir 下，
        // 已通过「扫描根直接子目录」校验的系列目录不能被 data_dir 包含判定误杀）；
        // extras 仍额外拒绝其下任意子路径。
        let is_extras = pc
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("extras"));
        if target == pc || (is_extras && pc.parent().is_some() && target.starts_with(&pc)) {
            return Err("目标目录在受保护目录内，拒绝删除".to_string());
        }
    }
    let mut matched = false;
    for r in roots {
        let rc = match mh_core::paths::canonicalize_lenient(Path::new(r)) {
            Some(x) => x,
            None => continue,
        };
        if target == rc {
            return Err("不能删除动画库根本身".to_string());
        }
        if rc.starts_with(&target) {
            return Err("不能删除动画库根的上级目录".to_string());
        }
        if target.starts_with(&rc) {
            let depth = target
                .strip_prefix(&rc)
                .map(|p| p.components().count())
                .unwrap_or(0);
            if depth != 1 {
                return Err("只能删除动画库根下的直接子目录（系列目录）".to_string());
            }
            matched = true;
        }
    }
    if !matched {
        return Err("目标目录不在任何动画库扫描根内，拒绝删除".to_string());
    }
    Ok(target)
}

/// `anime_purge` 的合法扫描根：配置里的主目录 + 附加目录；配置完全未指定时
/// 兼容旧版默认的 `<data_dir>/Anime` 布局（仅此一种兜底，不扩大到任意父目录）。
fn purge_scan_roots(cfg: &Map<String, Value>, data_dir: &Path) -> Vec<String> {
    let mut roots = mh_core::anime::anime_scan_roots(cfg, data_dir);
    let has_explicit = cfg
        .get("animeRoot")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
        || cfg.get("animeSources").is_some_and(|v| match v {
            Value::Array(a) => !a.is_empty(),
            Value::String(s) => !s.trim().is_empty(),
            _ => false,
        })
        || cfg
            .get("animeRoots")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
    if !has_explicit {
        let legacy = data_dir.join("Anime").to_string_lossy().to_string();
        if !roots.iter().any(|x| x.eq_ignore_ascii_case(&legacy)) {
            roots.push(legacy);
        }
    }
    roots
}

/// 真删番时需排除的受保护目录（data / extras）。主目录在做等值拒，不在此列。
fn purge_protected_paths(data_dir: &Path) -> Vec<String> {
    let mut out = vec![data_dir.to_string_lossy().to_string()];
    if let Some(parent) = data_dir.parent() {
        out.push(parent.join("data").to_string_lossy().to_string());
        out.push(parent.join("extras").to_string_lossy().to_string());
    }
    out.push(data_dir.join("extras").to_string_lossy().to_string());
    out
}

/// `POST /api/anime/purge {"dir":"..."}` —— 真删一部：整个目录进回收站 + 索引。
///
/// 「我在库里删除了浪客剑心，为什么不删除任务和对应已下载内容？」
/// 以前右键「删除」只写 `animeBlocked`，qB 任务照跑、文件照下。
///
/// ⚠ 这条**不碰 qB 任务**：那个要 qbt 引擎。
/// 本地这一半先做扎实 —— 目录进回收站 + 索引清掉 + 屏蔽表清掉，
/// 并在响应里如实标 `task: "skipped"`，**不许假装删了任务**。
///
/// 安全边界：只接受**索引里认得的番目录**，或屏蔽表里已有的目录；不接任意路径。
pub fn anime_purge(
    store: &mh_core::store::Store,
    data_dir: &Path,
    dir: &str,
) -> Result<Value, String> {
    let d = dir.trim();
    if d.is_empty() || !Path::new(d).is_absolute() {
        return Err("需要一个绝对路径目录".to_string());
    }
    let abs = std::path::absolute(d)
        .map(|b| b.to_string_lossy().to_string())
        .unwrap_or_else(|_| d.to_string());
    let key = norm_case(&abs);

    // 必须是认识的目录：索引里有文件在它下面，或者屏蔽表里已经记过
    let idx = mh_core::anime::load_index(&data_dir.join("anime_index.json"));
    let in_index = idx
        .files
        .iter()
        .any(|f| norm_case(&f.path).starts_with(&format!("{key}\\")));
    let cfg = store.config();
    let in_blocked = cfg
        .get("animeBlocked")
        .and_then(Value::as_array)
        .map(|a| a.iter().any(|x| norm_case(s_of(Some(x)).as_str()) == key))
        .unwrap_or(false);
    /* 只在线上看的卡片：没有本地文件/索引，但 `anime_online.json` 里有登记 ——
       以前这里直接拒绝「不是动画库里的番」，前端点删除只弹报错、卡片永远还在。 */
    let online_name = online_name_for_dir(data_dir, &cfg, &abs);
    if !in_index && !in_blocked && online_name.is_none() {
        return Err("这个目录不是动画库里的番（拒绝删任意路径）".to_string());
    }

    // 1) 安全护栏 + 整个目录进回收站（可还原）
    //    必须是某个动画库扫描根的直接子系列目录；根/祖先/更深/盘根/data/extras/主目录/..
    //    一律拒。`anime_purge` 也供 `recycle_store::purge_one` 的 anime 分支调用，两边都过闸。
    //    目录不存在（仅线上登记卡/已被外部删掉）时只清账本记录，不碰回收站；
    //    真实存在的目录必须先过 validate_purge_dir，失败则拒绝且不回收。
    let target_path = Path::new(&abs);
    if target_path.exists() {
        let roots = purge_scan_roots(&cfg, data_dir);
        let protected = purge_protected_paths(data_dir);
        let target = validate_purge_dir(target_path, &roots, &protected)?;
        mh_core::recycle::send_to_recycle(target.as_path())?;
    }

    // 2) 索引里这个目录下的文件去掉
    let idx_path = data_dir.join("anime_index.json");
    let keep: Vec<mh_core::anime::AnimeFile> = idx
        .files
        .into_iter()
        .filter(|f| !norm_case(&f.path).starts_with(&format!("{key}\\")))
        .collect();
    if let Err(e) = mh_core::anime::save_index(&idx_path, &keep) {
        tracing::warn!(path = %idx_path.display(), error = %e, "写 anime_index.json 失败");
    }

    // 3) 屏蔽表里的旧记录清掉（它已经真删了，不该再挂在屏蔽表里）
    if in_blocked {
        let mut cur: Vec<String> = cfg
            .get("animeBlocked")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        cur.retain(|x| norm_case(x) != key);
        let mut patch = Map::new();
        patch.insert("animeBlocked".into(), json!(cur));
        store.save_config(&patch);
    }

    // 4) 在线登记一起摘掉（带 tombstone，避免同步/刷新把它又带回来）
    let mut online_removed = false;
    if let Some(name) = online_name {
        let mut rec = Map::new();
        rec.insert("name".into(), json!(name));
        let r = online_keep(store, data_dir, &rec, false);
        online_removed = r.get("ok").and_then(Value::as_bool).unwrap_or(false);
    }

    // 5) 真删（进系统回收站）后，清掉该目录可能残留的「回收站」记录，
    //    别让已经彻底删掉的番还留在动画页回收站里。
    crate::recycle_store::remove_trashed_by_path(data_dir, &abs);

    Ok(json!({
        "ok": true,
        "dir": abs,
        "files": if in_index { "recycled" } else { "none" },
        "online": online_removed,
        "note": "目录已进回收站；同名下载任务由调用方先摘掉",
    }))
}

/// `GET /api/anime/online/hidden` 的路由在下面；这里补 delete/purge 的路由。
pub async fn post_delete(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let paths = b
        .get("paths")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if paths.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"ok": false, "error": "没给要删的文件"})),
        )
            .into_response();
    }
    let res = anime_delete(&st.data_dir, &paths);
    if res.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        st.anime.invalidate_index();
    }
    axum::Json(res).into_response()
}

/// 任务落点是否在这部番的目录下（大小写、斜杠不敏感）。
pub(super) fn task_under(task_path: &str, dir_key: &str) -> bool {
    if dir_key.is_empty() {
        return false;
    }
    let p = norm_case(task_path);
    p == dir_key || p.starts_with(&format!("{dir_key}\\"))
}

/// 删番之前先把这部番的下载任务从引擎里摘掉（`forget`，**不删文件**）。
///
/// 不这么做：目录进回收站后任务还在跑，librqbit 会把目录重新建出来、
/// 继续写新文件 —— 界面看到的就是「删了还在下」。
pub(crate) async fn stop_tasks_under(st: &AppState, dir: &str) -> (u32, Vec<String>) {
    // 引擎都没起过 → 不可能有任务，也就别为了删番把 DHT 拉起来
    if !btdl::started() {
        return (0, Vec::new());
    }
    let key = norm_case(dir);
    let doc = btdl::tasks(st, 500).await;
    let items = doc
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut n = 0u32;
    let mut errs = Vec::new();
    for t in items {
        let path = t.get("path").and_then(Value::as_str).unwrap_or("");
        let hash = t.get("hash").and_then(Value::as_str).unwrap_or("");
        if hash.is_empty() || !task_under(path, &key) {
            continue;
        }
        let r = btdl::remove(st, hash, false).await;
        if r.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            n += 1;
        } else {
            errs.push(format!(
                "{hash}: {}",
                r.get("error").and_then(Value::as_str).unwrap_or("摘任务失败")
            ));
        }
    }
    (n, errs)
}

pub async fn post_purge(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let dir = s_of(b.get("dir"));
    // 先摘任务再删目录：顺序反了任务会把目录重新建出来
    let (tasks, task_errors) = stop_tasks_under(&st, &dir).await;
    match anime_purge(&st.store, &st.data_dir, &dir) {
        Ok(mut v) => {
            st.anime.invalidate_index();
            if let Some(o) = v.as_object_mut() {
                o.insert("tasks".into(), json!(tasks));
                if !task_errors.is_empty() {
                    o.insert("taskErrors".into(), json!(task_errors));
                }
            }
            axum::Json(v).into_response()
        }
        Err(e) => (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({
                "ok": false,
                "error": e,
                // 目录没删成时任务已经摘了：如实告诉前端，别让它以为还在下
                "tasks": tasks,
                "taskErrors": task_errors,
            })),
        )
            .into_response(),
    }
}

// ---------------------------------------------------------------------------
// 屏蔽表（`config.animeBlocked`）的写入校验与路径规范化。
//
// 背景：曾出现外部审计/测试脚本直接对运行中的实例 POST `/api/anime/block`，
// 把 `D:\DeepSeek\_audit\_probedata\...` 这类临时目录写进了正式 `config.json`；
// 旧逻辑对 body 路径**零校验**，死路径于是越积越多。这里补两道闸：
//   1. 写侧：只接受「磁盘上真实存在、且落在动画库扫描根内」的目录；
//   2. 规范：比较走 `norm_block_path`，斜杠 / 大小写 / 尾斜杠不再导致删不掉。
// ---------------------------------------------------------------------------

/// 屏蔽表比较用的统一规范化：反斜杠→正斜杠、去尾部斜杠、大小写不敏感。
///
/// 纯字符串函数（不碰 I/O），方便单测。block / unblock / under 判断共用同一套，
/// 避免「存进去一种写法、取消屏蔽用另一种写法匹配不上」导致永远屏蔽。
pub fn norm_block_path(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// 库扫描根：主目录 `animeRoot` + 附加目录 `animeSources`。
fn library_roots(cfg: &Map<String, Value>, data_dir: &Path) -> Vec<String> {
    let mut out = vec![mh_core::anime::anime_root(cfg, data_dir)];
    out.extend(mh_core::anime::anime_sources(cfg));
    out
}

/// `path` 是否等于库根之一或落在其下（目录边界，不让 `F:\动画` 命中 `F:\动画2`）。
fn under_library(path: &str, roots: &[String]) -> bool {
    let p = norm_block_path(path);
    !p.is_empty()
        && roots.iter().any(|r| {
            let r = norm_block_path(r);
            !r.is_empty() && (p == r || p.starts_with(&format!("{r}/")))
        })
}

/// `online:` 前缀（在线源/在线卡虚拟标识）：不落盘，屏蔽时跳过磁盘校验。
pub fn is_online_virtual(dir: &str) -> bool {
    dir.trim().to_ascii_lowercase().starts_with("online:")
}

/// 「加屏蔽」时的落点校验：绝对路径 + 磁盘存在 + 落在库根内。
///
/// 只用于 `on == true`；取消屏蔽永远放行（否则被污染的死人路径永远删不掉）。
/// `online:` 虚拟标识本来就不落盘，保持原有支持、直接放行。
pub fn validate_block_target(
    cfg: &Map<String, Value>,
    data_dir: &Path,
    dir: &str,
) -> Result<(), String> {
    let d = dir.trim();
    if is_online_virtual(d) {
        return Ok(());
    }
    if d.is_empty() || !Path::new(d).is_absolute() {
        return Err("需要一个绝对路径目录".to_string());
    }
    let abs = std::path::absolute(d)
        .map(|b| b.to_string_lossy().to_string())
        .unwrap_or_else(|_| d.to_string());
    if !Path::new(&abs).exists() {
        return Err("目标目录不存在，拒绝写入屏蔽表".to_string());
    }
    if !under_library(&abs, &library_roots(cfg, data_dir)) {
        return Err("目标目录不在动画库扫描根内，拒绝写入屏蔽表".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod block_guard_tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-blockguard-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 斜杠 / 大小写 / 尾斜杠统一。
    #[test]
    fn norm_block_path_unifies() {
        assert_eq!(norm_block_path(r"D:\Anime\Bad\"), "d:/anime/bad");
        assert_eq!(norm_block_path("D:/Anime/Bad///"), "d:/anime/bad");
        assert_eq!(norm_block_path("  d:\\anime\\BAD  "), "d:/anime/bad");
        assert_eq!(norm_block_path(""), "");
    }

    /// block 拒绝不存在的库外路径，且不写持久化。
    #[test]
    fn block_rejects_missing_and_outside() {
        let d = tmp("reject");
        let store = mh_core::store::Store::new(&d);
        let lib = d.join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        let mut patch = Map::new();
        patch.insert("animeRoot".into(), json!(lib.to_string_lossy()));
        store.save_config(&patch);

        // 不存在的路径 → 拒
        let ghost = lib.join("ghost");
        assert!(anime_block(&store, &d, &ghost.to_string_lossy(), true).is_err());
        // 存在但在库外 → 拒
        let outside = d.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        assert!(anime_block(&store, &d, &outside.to_string_lossy(), true).is_err());
        // 配置没被写脏
        assert!(store
            .config()
            .get("animeBlocked")
            .and_then(Value::as_array)
            .map(|a| a.is_empty())
            .unwrap_or(true));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 合法库内目录 block→unblock 能加上并移除（不再「加了删不掉」）。
    #[test]
    fn block_then_unblock_real_dir() {
        let d = tmp("roundtrip");
        let store = mh_core::store::Store::new(&d);
        let lib = d.join("lib");
        let show = lib.join("某番");
        std::fs::create_dir_all(&show).unwrap();
        let mut patch = Map::new();
        patch.insert("animeRoot".into(), json!(lib.to_string_lossy()));
        store.save_config(&patch);

        let r = anime_block(&store, &d, &show.to_string_lossy(), true).unwrap();
        assert_eq!(r["count"], 1, "{r}");
        assert_eq!(
            store
                .config()
                .get("animeBlocked")
                .and_then(Value::as_array)
                .map(|a| a.len()),
            Some(1),
            "应落库一条"
        );

        // 用不同写法取消（正斜杠 + 尾斜杠 + 大写盘符）
        let other = format!("{}/", show.to_string_lossy().replace('\\', "/")).to_uppercase();
        let r = anime_block(&store, &d, &other, false).unwrap();
        assert_eq!(r["count"], 0, "不同写法必须能取消：{r}");
        assert_eq!(
            store
                .config()
                .get("animeBlocked")
                .and_then(Value::as_array)
                .map(|a| a.len()),
            Some(0),
            "取消后应移除"
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 磁盘上不存在的旧 `animeBlocked` 残留不参与有效过滤，真实存在的仍保留。
    #[test]
    fn dead_residual_does_not_filter() {
        let live = std::env::temp_dir().join(format!("mh-block-live-{}-ok", std::process::id()));
        let _ = std::fs::remove_dir_all(&live);
        std::fs::create_dir_all(&live).unwrap();
        let missing = std::env::temp_dir()
            .join(format!("mh-block-dead-{}-nope", std::process::id()))
            .to_string_lossy()
            .to_string();
        let mut cfg = Map::new();
        cfg.insert(
            "animeBlocked".into(),
            json!([
                missing,
                r"D:\DeepSeek\_audit\_probedata\stream\学生会也有洞！",
                live.to_string_lossy()
            ]),
        );
        let kept = crate::anime_service::blocked_dirs(&cfg);
        assert_eq!(kept.len(), 1, "只剩真实存在的一条：{kept:?}");
        assert!(kept[0].contains("mh-block-live"), "{kept:?}");
        let _ = std::fs::remove_dir_all(&live);
    }
}

#[cfg(test)]
mod purge_guard_tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "mh-purgeguard-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn roots_of(lib: &Path) -> Vec<String> {
        vec![lib.to_string_lossy().to_string()]
    }

    #[test]
    fn purge_rejects_root_itself() {
        let d = tmp("root");
        let lib = d.join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        let protected = vec![d.join("data").to_string_lossy().to_string()];
        assert!(validate_purge_dir(&lib, &roots_of(&lib), &protected).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn purge_rejects_ancestor_of_root() {
        let d = tmp("anc");
        let lib = d.join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        // d 是 lib 的祖先，不得当系列目录删
        assert!(validate_purge_dir(&d, &roots_of(&lib), &[]).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn purge_rejects_depth_gt_1() {
        let d = tmp("deep");
        let lib = d.join("lib");
        let deeper = lib.join("cat").join("series");
        std::fs::create_dir_all(&deeper).unwrap();
        assert!(validate_purge_dir(&deeper, &roots_of(&lib), &[]).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn purge_accepts_direct_child_series() {
        let d = tmp("ok");
        let lib = d.join("lib");
        let series = lib.join("某番");
        std::fs::create_dir_all(&series).unwrap();
        let got = validate_purge_dir(&series, &roots_of(&lib), &[]);
        assert!(got.is_ok(), "{got:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn purge_rejects_dotdot_aliases() {
        let d = tmp("dot");
        let lib = d.join("lib");
        let series = lib.join("某番");
        std::fs::create_dir_all(&series).unwrap();
        let alias = lib.join("..").join("lib").join("某番");
        assert!(mh_core::paths::has_dotdot(&alias));
        assert!(validate_purge_dir(&alias, &roots_of(&lib), &[]).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod delete_tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-anidel-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 造一份索引，返回 (数据目录, 视频文件路径)。
    fn setup(tag: &str) -> (PathBuf, PathBuf) {
        let data = tmp(tag);
        let vid_dir = data.join("Anime").join("某番");
        std::fs::create_dir_all(&vid_dir).unwrap();
        let f = vid_dir.join("第01话.mkv");
        std::fs::write(&f, b"fake video bytes").unwrap();
        let idx = vec![mh_core::anime::AnimeFile {
            path: f.to_string_lossy().to_string(),
            name: "第01话.mkv".into(),
            size: 15,
            mtime: 1_700_000_000,
            tag: String::new(),
            series: String::new(),
        }];
        mh_core::anime::save_index(&data.join("anime_index.json"), &idx).unwrap();
        (data, f)
    }

    /// 索引外的路径必须拒（安全边界第 1 道）。
    #[test]
    fn delete_refuses_unknown_path() {
        let (data, _f) = setup("unknown");
        let outsider = data.join("outside.mkv");
        std::fs::write(&outsider, b"x").unwrap();
        let r = anime_delete(&data, &[json!(outsider.to_string_lossy())]);
        assert_eq!(r["ok"], false, "{r}");
        assert_eq!(r["deleted"], 0);
        assert!(outsider.exists(), "索引外的文件一个字节都不许动");
        assert_eq!(r["failed"][0]["why"], "不是索引里的动画文件");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 非视频扩展名必须拒（第 2 道）。
    #[test]
    fn delete_refuses_non_video() {
        let data = tmp("nonvideo");
        let f = data.join("note.txt");
        std::fs::write(&f, b"x").unwrap();
        let idx = vec![mh_core::anime::AnimeFile {
            path: f.to_string_lossy().to_string(),
            name: "note.txt".into(),
            size: 1,
            mtime: 0,
            tag: String::new(),
            series: String::new(),
        }];
        mh_core::anime::save_index(&data.join("anime_index.json"), &idx).unwrap();
        let r = anime_delete(&data, &[json!(f.to_string_lossy())]);
        assert_eq!(r["deleted"], 0);
        assert!(f.exists());
        assert_eq!(r["failed"][0]["why"], "不是视频文件");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 空列表要如实报错。
    #[test]
    fn delete_needs_paths() {
        let data = tmp("empty");
        let r = anime_delete(&data, &[]);
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap_or("").contains("没给"));
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 本地文件已被外部删掉时，anime_delete 仍应清理索引里的幽灵条目，不把用户卡死。
    #[test]
    fn delete_prunes_missing_indexed_video() {
        let (data, f) = setup("missing");
        std::fs::remove_file(&f).unwrap();
        let r = anime_delete(&data, &[json!(f.to_string_lossy())]);
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["deleted"], 0, "{r}");
        assert_eq!(r["pruned"], 1, "{r}");
        assert_eq!(r["failed"].as_array().map(|a| a.len()), Some(0), "{r}");
        assert_eq!(r["removedPaths"].as_array().map(|a| a.len()), Some(1), "{r}");
        let after = mh_core::anime::load_index(&data.join("anime_index.json"));
        assert!(after.files.is_empty(), "幽灵条目应从索引里清掉");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 删集改盘后调用 invalidate_index，list_payload 不得再吐出内存旧缓存。
    #[test]
    fn invalidate_index_drops_stale_cached_episode() {
        let (data, f) = setup("inv");
        let svc = crate::anime_service::AnimeService::new();
        let cfg = Map::new();
        assert_eq!(svc.list_payload(&cfg, &data)["indexed"], 1);

        std::fs::remove_file(&f).unwrap();
        let r = anime_delete(&data, &[json!(f.to_string_lossy())]);
        assert_eq!(r["ok"], true, "{r}");
        // 未失效前仍命中旧内存缓存，失效后重新读盘应归零
        assert_eq!(svc.list_payload(&cfg, &data)["indexed"], 1);
        svc.invalidate_index();
        assert_eq!(svc.list_payload(&cfg, &data)["indexed"], 0);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// purge 不认识的目录要拒；认识的目录要能把索引清掉。
    #[test]
    fn purge_guards_and_cleans_index() {
        let data = tmp("purge");
        let store = mh_core::store::Store::new(&data);

        // 任意路径 → 拒
        let outside = data.join("random");
        std::fs::create_dir_all(&outside).unwrap();
        let e = anime_purge(&store, &data, &outside.to_string_lossy());
        assert!(e.is_err(), "不许删任意路径");
        assert!(outside.exists(), "被拒时目录必须还在");

        // 相对路径 → 拒
        assert!(anime_purge(&store, &data, "relative/dir").is_err());

        // 建一个"认识"的番目录（索引里有文件在它下面）
        let series_dir = data.join("Anime").join("要删的番");
        std::fs::create_dir_all(&series_dir).unwrap();
        let f = series_dir.join("01.mkv");
        std::fs::write(&f, b"v").unwrap();
        let idx = vec![mh_core::anime::AnimeFile {
            path: f.to_string_lossy().to_string(),
            name: "01.mkv".into(),
            size: 1,
            mtime: 0,
            tag: String::new(),
            series: String::new(),
        }];
        mh_core::anime::save_index(&data.join("anime_index.json"), &idx).unwrap();

        let r = anime_purge(&store, &data, &series_dir.to_string_lossy()).unwrap();
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["files"], "recycled", "目录必须真的进回收站");
        // 任务由 post_purge 先摘掉；anime_purge 本身不再编造"任务已清"

        // 索引已清
        let after = mh_core::anime::load_index(&data.join("anime_index.json"));
        assert!(after.files.is_empty(), "索引里这条该没了");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 只在线上看的卡（没有本地目录/索引）：purge 必须摘掉 online 登记（带 tombstone），
    /// 不能再以「不是动画库里的番」拒绝，否则用户删多少次卡片都还在。
    #[test]
    fn purge_removes_online_only_card_record() {
        let data = tmp("purge-online");
        let store = mh_core::store::Store::new(&data);
        let root = data.join("Anime");
        let mut patch = Map::new();
        patch.insert("animeRoot".into(), json!(root.to_string_lossy()));
        store.save_config(&patch);

        std::fs::write(
            data.join("anime_online.json"),
            serde_json::to_vec(&json!({"items": {
                "链锯人剧场版：蕾塞篇": {"name": "链锯人剧场版：蕾塞篇", "eps": 1, "ts": 10.0}
            }}))
            .unwrap(),
        )
        .unwrap();
        let card_dir = root.join("链锯人剧场版：蕾塞篇");
        let r = anime_purge(&store, &data, &card_dir.to_string_lossy()).unwrap();
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["online"], true, "应摘掉在线登记：{r}");
        let doc: Value =
            serde_json::from_slice(&std::fs::read(data.join("anime_online.json")).unwrap()).unwrap();
        assert!(doc["items"].get("链锯人剧场版：蕾塞篇").is_none(), "登记应已删除");
        assert!(doc["tombstones"].get("链锯人剧场版：蕾塞篇").is_some(), "应留 tombstone");
        assert_eq!(
            doc["tombstones"]["链锯人剧场版：蕾塞篇"]["rec"]["eps"], 1,
            "tombstone 应保留原记录体：{doc}"
        );
        assert!(
            doc["tombstones"]["链锯人剧场版：蕾塞篇"].get("ts").is_none(),
            "顶层不得平铺 rec 的 ts：{doc}"
        );
        // 再删一次：登记已不在、目录也不存在 → 按不认识拒绝
        assert!(anime_purge(&store, &data, &card_dir.to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 任务落点与番目录的匹配：等于、在下面、大小写不同都算；像但不在不算。
    #[test]
    fn task_under_matches_only_the_same_series() {
        let dir = r"D:\Anime\某番";
        let key = norm_case(dir);
        assert!(task_under(dir, &key));
        assert!(task_under(r"D:\Anime\某番\第01集", &key));
        assert!(task_under(r"d:\anime\某番\sub", &key), "路径大小写不敏感");
        assert!(!task_under(r"D:\Anime\某番2", &key), "前缀像但不是同一部");
        assert!(!task_under(r"D:\Anime\另一部", &key));
        assert!(!task_under("", &key));
        assert!(!task_under(dir, ""));
    }

    #[test]
    fn online_keep_records_and_clears_tombstone() {
        let data = tmp("tomb");
        let store = mh_core::store::Store::new(&data);
        let rec = json!({"name": "葬送的芙莉莲", "sid": "s1"})
            .as_object()
            .cloned()
            .unwrap();
        assert_eq!(online_keep(&store, &data, &rec, true)["kept"], true);
        assert_eq!(online_keep(&store, &data, &rec, false)["kept"], false);
        let (items, tombs) = read_online_doc(&data);
        assert!(items.is_empty());
        let k = mh_core::anime::name_key("葬送的芙莉莲");
        assert!(tombs[&k]["deleted_at"].as_f64().unwrap_or(0.0) > 0.0);
        assert_eq!(online_keep(&store, &data, &rec, true)["kept"], true);
        let (items2, tombs2) = read_online_doc(&data);
        assert!(items2.contains_key(&k));
        assert!(!tombs2.contains_key(&k));
        let _ = std::fs::remove_dir_all(&data);
    }
}

