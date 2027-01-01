use super::*;

pub(crate) struct ChapterRow {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) index: u64,
    pub(crate) no: Option<String>,
}

fn opt_chapter_no(o: &Map<String, Value>) -> Option<String> {
    let v = o.get("chapterNo").or_else(|| o.get("no"));
    match v {
        Some(Value::String(x)) => normalize_num_str(x),
        Some(Value::Number(n)) => normalize_num_str(&n.to_string()),
        _ => None,
    }
}

pub(crate) fn chapter_rows(body: &Map<String, Value>) -> Vec<ChapterRow> {
    body.get("chapters")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let o = e.as_object()?;
                    let id = value_id(o.get("id"));
                    let title = s(o.get("title"));
                    let index = o
                        .get("index")
                        .and_then(Value::as_u64)
                        .or_else(|| o.get("index").and_then(Value::as_str).and_then(|x| x.parse().ok()))
                        .unwrap_or(0);
                    if index == 0 {
                        None
                    } else {
                        Some(ChapterRow {
                            id,
                            title,
                            index,
                            no: opt_chapter_no(o),
                        })
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn value_id(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

/// `POST /api/online/dl/check` —— 算落点、逐话看 zip 是否已存在（不落盘）。
pub async fn post_check(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Map<String, Value>>,
) -> Response {
    let cfg = state.config();
    let Some(root) = root_of(&cfg) else {
        return crate::json_fail("先设置漫画根目录，再下载入库");
    };
    let title = {
        let a = s(body.get("comicTitle"));
        if a.trim().is_empty() { s(body.get("title")) } else { a }
    };
    if title.trim().is_empty() {
        return crate::json_fail("缺少书名");
    }
    let chapters = chapter_rows(&body);
    if chapters.is_empty() {
        return crate::json_fail("没有选中的章节");
    }
    let raw_dest = s(body.get("destDir"));
    let dir = match resolve_final_dir(&cfg, &root, &raw_dest, &title, &state.data_dir) {
        Ok(d) => d,
        Err(e) => return crate::json_fail(e),
    };
    let rows: Vec<Value> = chapters
        .into_iter()
        .map(|row| {
            let eff_index = row
                .no
                .as_deref()
                .and_then(|x| x.split('.').next())
                .and_then(|x| x.parse::<u64>().ok())
                .filter(|n| *n > 0)
                .unwrap_or(row.index);
            let info = ChapInfo {
                comic_title: &title,
                no: row.no.as_deref(),
                index: row.index,
                title: &row.title,
            };
            let found = find_existing_chapter_zip(&dir, &info);
            let expected = chapter_zip_name(&title, eff_index, &row.title);
            let (name, exists, bytes) = match found {
                Some(p) => {
                    let n = p
                        .file_name()
                        .map(|x| x.to_string_lossy().to_string())
                        .unwrap_or_else(|| expected.clone());
                    let b = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    (n, true, b)
                }
                None => (expected, false, 0),
            };
            json!({
                "id": row.id, "title": row.title, "index": row.index,
                "chapterNo": row.no, "name": name, "exists": exists, "bytes": bytes
            })
        })
        .collect();
    Json(json!({
        "ok": true,
        "dir": dir.to_string_lossy(),
        "chapters": rows,
    }))
    .into_response()
}

fn body_u64(body: &Map<String, Value>, a: &str, b: &str, dflt: u64) -> u64 {
    body.get(a)
        .and_then(Value::as_u64)
        .or_else(|| body.get(b).and_then(Value::as_u64))
        .unwrap_or(dflt)
}

fn chapter_index_of(body: &Map<String, Value>) -> u64 {
    let from_no = match body.get("chapterNo") {
        Some(Value::String(x)) => normalize_num_str(x),
        Some(Value::Number(n)) => normalize_num_str(&n.to_string()),
        _ => None,
    }
    .and_then(|x| x.split('.').next().and_then(|h| h.parse::<u64>().ok()))
    .filter(|n| *n > 0);
    from_no.unwrap_or_else(|| body_u64(body, "chapterIndex", "chapterIndex", 1).max(1))
}

fn adopt_from_disk(dl: &OnlineDl, dest_text: &str, zip_name: &str) -> Option<PathBuf> {
    let rd = std::fs::read_dir(dl.tmp_root()).ok()?;
    for e in rd.flatten() {
        let p = e.path().join("meta").join("job.json");
        let Ok(raw) = std::fs::read(&p) else { continue };
        let Ok(v) = serde_json::from_slice::<Value>(&raw) else { continue };
        let d = s(v.get("destDir"));
        if s(v.get("zipName")) == zip_name && d == dest_text {
            if e.path().file_name().map(|n| n.to_string_lossy().len()).unwrap_or(0) < 64 {
                return Some(e.path());
            }
        }
    }
    None
}

enum StartSlot {
    Conflict(String),
    Reuse(String),
    Fresh,
}

fn find_start_slot(
    guard: &HashMap<String, Job>,
    target: &Path,
    zip_name: &str,
    manga_root: &Path,
) -> StartSlot {
    let mut same_running = false;
    let mut other_running = false;
    let mut reuse: Option<String> = None;
    for (id, j) in guard.iter() {
        let same = j.target_dir(manga_root) == target
            && chapter_zip_name(&j.comic_title, j.chapter_index, &j.chapter_title) == zip_name;
        if j.status == "running" {
            if same {
                same_running = true;
            } else {
                other_running = true;
            }
        } else if same {
            reuse = Some(id.clone());
        }
    }
    if same_running {
        return StartSlot::Conflict("该目标正在下载中，请等待完成或先取消".to_string());
    }
    if other_running {
        return StartSlot::Conflict("已有在线下载任务进行中，可等它完成或先取消".to_string());
    }
    match reuse {
        Some(id) => StartSlot::Reuse(id),
        None => StartSlot::Fresh,
    }
}

fn conflict_response(msg: &str) -> Response {
    Json(json!({"ok": false, "error": msg, "conflict": true})).into_response()
}

/// `POST /api/online/dl/start` —— 建暂存任务；同落点暂停任务幂等复用，运行中冲突明确报错。
pub async fn post_start(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Map<String, Value>>,
) -> Response {
    let total = body_u64(&body, "total", "totalPages", 0) as usize;
    if total == 0 || total > 2000 {
        return crate::json_fail("页数不合法");
    }
    let comic_title = {
        let a = s(body.get("comicTitle"));
        if a.trim().is_empty() { s(body.get("title")) } else { a }
    };
    if comic_title.trim().is_empty() {
        return crate::json_fail("缺少书名");
    }
    let cfg = state.config();
    let root = root_of(&cfg);
    let raw_dest = s(body.get("destDir"));
    let (target, dest_dir) = match root.as_ref() {
        Some(r) => match resolve_final_dir(&cfg, r, &raw_dest, &comic_title, &state.data_dir) {
            Ok(t) => (t.clone(), Some(t)),
            Err(e) => return crate::json_fail(e),
        },
        None => {
            if !raw_dest.trim().is_empty() {
                return crate::json_fail("先设置漫画根目录，再下载入库");
            }
            (online_root(Path::new("."), &comic_title), None)
        }
    };
    let chapter_title = s(body.get("chapterTitle"));
    let chapter_index = chapter_index_of(&body);
    let zip_name = chapter_zip_name(&comic_title, chapter_index, &chapter_title);
    let manga_root = root.unwrap_or_else(|| PathBuf::from("."));

    let reuse = {
        let mut guard = state.online_dl.jobs.lock().unwrap_or_else(|e| e.into_inner());
        match find_start_slot(&guard, &target, &zip_name, &manga_root) {
            StartSlot::Conflict(msg) => return conflict_response(&msg),
            StartSlot::Reuse(id) => guard.get_mut(&id).map(|job| {
                job.total = total;
                job.status = "running".into();
                job.pages = scan_existing_pages(&job.pages_dir(), total);
                (id, job.pages.keys().copied().collect::<Vec<usize>>())
            }),
            StartSlot::Fresh => None,
        }
    };
    if let Some((id, already)) = reuse {
        if let Err(e) = persist_meta_latest(&state.online_dl, &id) {
            return crate::json_fail(e);
        }
        return Json(json!({
            "ok": true, "taskId": id, "jobId": id, "zipName": zip_name,
            "alreadyDone": already, "total": total,
        }))
        .into_response();
    }

    let adopt_dir = adopt_from_disk(
        &state.online_dl,
        &dest_dir.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        &zip_name,
    );
    let id = state.online_dl.next_id();
    let dir = adopt_dir.unwrap_or_else(|| state.online_dl.tmp_root().join(&id));
    let job_id = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| n.starts_with("od"))
        .unwrap_or(id);
    if let Err(e) = std::fs::create_dir_all(dir.join("meta"))
        .and_then(|_| std::fs::create_dir_all(dir.join("pages")))
    {
        return crate::json_fail(format!("建暂存目录失败：{e}"));
    }
    let pages = scan_existing_pages(&dir.join("pages"), total);
    let already: Vec<usize> = pages.keys().copied().collect();
    let job = Job {
        id: job_id.clone(),
        source: s(body.get("source")),
        comic_id: value_id(body.get("comicId")),
        comic_title,
        chapter_id: value_id(body.get("chapterId")),
        chapter_title,
        chapter_index,
        total,
        dest_dir,
        dir,
        pages,
        status: "running".into(),
    };
    if let Err(e) = write_meta(&job) {
        let _ = std::fs::remove_dir_all(&job.dir);
        return crate::json_fail(e);
    }
    state.online_dl.jobs.lock().unwrap_or_else(|e| e.into_inner()).insert(job_id.clone(), job);
    Json(json!({
        "ok": true, "taskId": job_id, "jobId": job_id, "zipName": zip_name,
        "alreadyDone": already, "total": total,
    }))
    .into_response()
}

/// `POST /api/online/dl/page?job=&no=`（body = 原始图片字节）。
pub async fn post_page(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
    raw: axum::body::Bytes,
) -> Response {
    let job_id = q
        .get("job")
        .or_else(|| q.get("taskId"))
        .map(String::as_str)
        .unwrap_or("");
    let no = q
        .get("no")
        .or_else(|| q.get("page"))
        .and_then(|x| x.parse::<usize>().ok())
        .unwrap_or(0);
    match write_page(&state.online_dl, job_id, no, &raw) {
        Ok(v) => Json(v).into_response(),
        Err(e) => crate::json_fail(e),
    }
}

/// `POST /api/online/dl/finish` —— 齐页才出包；.part 写完原子改名并触发书库刷新。
pub async fn post_finish(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Map<String, Value>>,
) -> Response {
    let job_id = {
        let a = s(body.get("jobId"));
        if a.is_empty() { s(body.get("taskId")) } else { a }
    };
    let cfg = state.config();
    let Some(root) = root_of(&cfg) else {
        return crate::json_fail("先设置漫画根目录，再下载入库");
    };
    match finish_job(&state.online_dl, &root, &job_id, &cfg) {
        Ok(v) => {
            state.library.invalidate_all();
            state.covers.invalidate_all(&state);
            Json(v).into_response()
        }
        Err(e) => {
            let missing = missing_for_job(&state.online_dl, &job_id);
            Json(json!({"ok": false, "error": e, "missing": missing})).into_response()
        }
    }
}

/// `POST /api/online/dl/cancel` —— 放弃任务并清掉暂存目录（默认保留进度置 paused）。
pub async fn post_cancel(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Map<String, Value>>,
) -> Response {
    let job_id = {
        let a = s(body.get("jobId"));
        if a.is_empty() { s(body.get("taskId")) } else { a }
    };
    let cleanup = body.get("cleanup").and_then(Value::as_bool).unwrap_or(false);
    cancel_job(&state.online_dl, &job_id, cleanup);
    Json(json!({"ok": true})).into_response()
}

/// `GET /api/online/dl/pending` —— 未完成的暂存任务列表。
pub async fn get_pending(State(state): State<Arc<AppState>>) -> Response {
    Json(json!({"ok": true, "items": pending_jobs(&state.online_dl)})).into_response()
}

/// `GET /api/online/dl/subs` —— 读取本机追新账本（绝不进云同步快照）。
pub async fn get_subs(State(state): State<Arc<AppState>>) -> Response {
    let _g = SUBS_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let doc = load_subs(&state.data_dir);
    Json(json!({"ok": true, "doc": doc})).into_response()
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn check_manual_action(state: &Arc<AppState>) -> Response {
    let mut doc = load_subs(&state.data_dir);
    let now = now_secs();
    match apply_manual_gate(&mut doc, now, MANUAL_COOLDOWN_SECS) {
        Ok(()) => {
            if let Err(e) = save_subs(&state.data_dir, &doc) {
                return crate::json_fail(e);
            }
            Json(json!({"ok": true, "lastManualAt": now})).into_response()
        }
        Err(retry) => Json(json!({
            "ok": false, "cooldown": true, "retryAfterSec": retry, "lastManualAt": now - (MANUAL_COOLDOWN_SECS - retry)
        }))
        .into_response(),
    }
}

/// `POST /api/online/dl/subs` —— `{subs:[...]}` 整表替换或 `{sub:{...}}` 按 id 合并；
/// 带 `action:"checkManual"` 时执行 30s 手动检查防抖守卫。
pub async fn post_subs(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Map<String, Value>>,
) -> Response {
    let _g = SUBS_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if s(body.get("action")) == "checkManual" {
        return check_manual_action(&state);
    }
    let mut doc = load_subs(&state.data_dir);
    let cfg = state.config();
    let root = root_of(&cfg);
    let check_sub = |sub: &Map<String, Value>| -> Result<(), String> {
        let raw = s(sub.get("destDir"));
        if raw.trim().is_empty() {
            return Ok(());
        }
        let Some(root) = root.as_ref() else {
            return Err("先设置漫画根目录，再保存追新账本".to_string());
        };
        validate_dest_dir(&cfg, root, &raw, &state.data_dir).map(|_| ())
    };
    if let Some(arr) = body.get("subs").and_then(Value::as_array) {
        let old: Vec<Value> = doc
            .get("subs")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::new();
        for v in arr {
            let Some(sub) = v.as_object() else { continue };
            if s(sub.get("id")).trim().is_empty() {
                return crate::json_fail("订阅缺少 id");
            }
            if let Err(e) = check_sub(sub) {
                return crate::json_fail(e);
            }
            let existing = old
                .iter()
                .find(|x| s(x.get("id")) == s(sub.get("id")))
                .and_then(Value::as_object);
            out.push(Value::Object(merge_sub_patch(existing, sub)));
        }
        doc = json!({"version": 1, "subs": out, "_meta": doc.get("_meta").cloned().unwrap_or(json!({}))});
    } else if let Some(sub) = body.get("sub").and_then(Value::as_object) {
        let id = s(sub.get("id"));
        if id.trim().is_empty() {
            return crate::json_fail("订阅缺少 id");
        }
        if let Err(e) = check_sub(sub) {
            return crate::json_fail(e);
        }
        let Some(subs) = doc.get_mut("subs").and_then(Value::as_array_mut) else {
            return crate::json_fail("追新账本结构异常");
        };
        if let Some(pos) = subs.iter().position(|x| s(x.get("id")) == id) {
            let existing = subs[pos].as_object();
            let merged = merge_sub_patch(existing, sub);
            subs[pos] = Value::Object(merged);
        } else {
            subs.push(Value::Object(sub.clone()));
        }
    } else {
        return crate::json_fail("缺 sub 或 subs");
    }
    if let Err(e) = save_subs(&state.data_dir, &doc) {
        return crate::json_fail(e);
    }
    Json(json!({"ok": true, "doc": doc})).into_response()
}
