use super::*;

pub(crate) fn write_meta(job: &Job) -> Result<(), String> {
    let pages: Map<String, Value> = job
        .pages
        .iter()
        .map(|(k, v)| (k.to_string(), json!(v)))
        .collect();
    let done_pages: Vec<usize> = job.pages.keys().copied().collect();
    let zip_name = chapter_zip_name(&job.comic_title, job.chapter_index, &job.chapter_title);
    let doc = json!({
        "id": job.id,
        "taskId": job.id,
        "source": job.source,
        "comicId": job.comic_id,
        "comicTitle": job.comic_title,
        "title": job.comic_title,
        "chapterId": job.chapter_id,
        "chapterTitle": job.chapter_title,
        "chapterIndex": job.chapter_index,
        "chapterNo": job.chapter_index,
        "total": job.total,
        "totalPages": job.total,
        "zipName": zip_name,
        "destDir": job.dest_dir.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "donePages": done_pages,
        "pages": pages,
        "status": job.status,
    });
    atomic::atomic_json(&job.meta_path(), &doc, Some(2))
        .map_err(|e| format!("写 meta 失败：{e}"))
}

fn ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/avif" => "avif",
        "image/bmp" => "bmp",
        _ => "",
    }
}

fn is_valid_page(raw: &[u8]) -> bool {
    if raw.is_empty() || raw.len() > 32 * 1024 * 1024 {
        return false;
    }
    if !crate::online::is_image_bytes(raw) || ext_for_mime(crate::online::sniff_mime(raw)).is_empty() {
        return false;
    }
    matches!(mh_core::render::decode_dims(raw), Some((w, h)) if w >= 8 && h >= 8)
}

/// 扫描 pages/ 里已落盘且能解码的页（续传秒过用）；顺手清掉越界残留页。
pub(crate) fn scan_existing_pages(pages_dir: &Path, total: usize) -> BTreeMap<usize, String> {
    let mut out = BTreeMap::new();
    let Ok(rd) = std::fs::read_dir(pages_dir) else {
        return out;
    };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some((stem, ext)) = name.split_once('.') else { continue };
        let Ok(no) = stem.parse::<usize>() else { continue };
        let ext = ext.to_ascii_lowercase();
        if stem.len() != 4 || !matches!(ext.as_str(), "jpg" | "png") {
            continue;
        }
        if no == 0 || no > total {
            let _ = std::fs::remove_file(e.path());
            continue;
        }
        if out.contains_key(&no) {
            continue;
        }
        if let Ok(raw) = std::fs::read(e.path()) {
            if is_valid_page(&raw) {
                out.insert(no, ext);
            }
        }
    }
    out
}

/// 写一页：校验是真图 → 原子落盘 → 原子更新 meta。同页重传覆盖，不增加计数。
pub(crate) fn write_page(dl: &OnlineDl, job_id: &str, no: usize, raw: &[u8]) -> Result<Value, String> {
    if raw.is_empty() {
        return Err(format!("第 {no} 页是空文件"));
    }
    if raw.len() > 32 * 1024 * 1024 {
        return Err(format!("第 {no} 页超过 32MB"));
    }
    let mime = crate::online::sniff_mime(raw);
    if !crate::online::is_image_bytes(raw) || ext_for_mime(mime).is_empty() {
        return Err(format!("第 {no} 页不是有效图片（可能遇到防盗链或页面错误）"));
    }
    let Some((w, h)) = mh_core::render::decode_dims(raw) else {
        return Err(format!("第 {no} 页图片解码失败（可能是假图）"));
    };
    if w < 8 || h < 8 {
        return Err(format!("第 {no} 页尺寸过小（{w}x{h}），不是有效正文页"));
    }
    // JPEG/PNG 原字节直存；webp/gif/avif/bmp 统一转 95 质量 JPEG。
    let (ext, bytes): (&str, Vec<u8>) = if mime == "image/jpeg" {
        ("jpg", raw.to_vec())
    } else if mime == "image/png" {
        ("png", raw.to_vec())
    } else {
        let Some(conv) = mh_core::render::reencode_jpeg(raw, 95) else {
            return Err(format!("第 {no} 页转 JPEG 失败"));
        };
        ("jpg", conv)
    };
    let mut guard = dl.jobs.lock().unwrap_or_else(|e| e.into_inner());
    let job = guard
        .get_mut(job_id)
        .ok_or_else(|| "下载任务不存在或已结束".to_string())?;
    if no == 0 || no > job.total {
        return Err(format!("页号越界：{no}/{}", job.total));
    }
    let old = job.pages.get(&no).cloned();
    let dest = job.pages_dir().join(format!("{no:04}.{ext}"));
    atomic::atomic_bytes(&dest, &bytes).map_err(|e| format!("第 {no} 页落盘失败：{e}"))?;
    if let Some(prev) = old {
        if prev != ext {
            let _ = std::fs::remove_file(job.pages_dir().join(format!("{no:04}.{prev}")));
        }
    }
    job.pages.insert(no, ext.to_string());
    job.status = "running".into();
    write_meta(job)?;
    Ok(json!({"ok": true, "page": no, "doneCount": job.pages.len(), "done": job.pages.len(), "total": job.total}))
}

fn norm_slash(s: &str) -> String {
    mh_core::paths::norm_path(s).trim_end_matches('/').replace('\\', "/").to_lowercase()
}

fn under_or_eq(dnorm: &str, rnorm: &str) -> bool {
    !rnorm.is_empty() && (dnorm == rnorm || dnorm.starts_with(&format!("{rnorm}/")))
}

/// 落点白名单：mangaRoot 或已登记 sources 附加目录之内；拒绝 ..、盘根、主目录、
/// data/、extras/、cacheRoot、downloadRoot。
pub fn validate_dest_dir(
    cfg: &Map<String, Value>,
    manga_root: &Path,
    raw: &str,
    data_dir: &Path,
) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("目标目录为空".to_string());
    }
    if raw.contains("..") {
        return Err("目标目录不能包含 ..".to_string());
    }
    let dest = Path::new(raw);
    if !dest.is_absolute() || dest.file_name().is_none() {
        return Err("目标目录必须是合法绝对目录，不能直接落到盘根".to_string());
    }
    let dnorm = norm_slash(raw);
    let mut allowed = vec![norm_slash(&manga_root.to_string_lossy())];
    if let Some(rows) = cfg.get("sources").and_then(Value::as_array) {
        for r in rows {
            let p = match r {
                Value::String(x) => x.trim().to_string(),
                Value::Object(o) => s(o.get("path")),
                _ => String::new(),
            };
            if !p.is_empty() {
                allowed.push(norm_slash(&p));
            }
        }
    }
    if !allowed.iter().any(|r| under_or_eq(&dnorm, r)) {
        return Err("目标目录必须在漫画根目录或已登记的附加目录之内".to_string());
    }
    let data_norm = norm_slash(&data_dir.to_string_lossy());
    if under_or_eq(&dnorm, &data_norm) {
        return Err("不能下载到 data/ 或 extras/".to_string());
    }
    for key in ["cacheRoot", "downloadRoot"] {
        let b = s(cfg.get(key));
        if !b.trim().is_empty() && under_or_eq(&dnorm, &norm_slash(&b)) {
            return Err(format!("不能下载到 {key} 目录之内"));
        }
    }
    for home_key in ["USERPROFILE", "HOME"] {
        if let Ok(h) = std::env::var(home_key) {
            if !h.is_empty() && dnorm == norm_slash(&h) {
                return Err("不能直接落到用户主目录".to_string());
            }
        }
    }
    Ok(PathBuf::from(raw))
}

fn missing_pages(job: &Job) -> Vec<usize> {
    let mut missing = Vec::new();
    for no in 1..=job.total {
        let ok = job
            .pages
            .get(&no)
            .map(|ext| {
                let p = job.pages_dir().join(format!("{no:04}.{ext}"));
                std::fs::read(&p).map(|b| is_valid_page(&b)).unwrap_or(false)
            })
            .unwrap_or(false);
        if !ok {
            missing.push(no);
        }
    }
    missing
}

pub(crate) fn missing_for_job(dl: &OnlineDl, job_id: &str) -> Vec<usize> {
    let guard = dl.jobs.lock().unwrap_or_else(|e| e.into_inner());
    guard.get(job_id).map(missing_pages).unwrap_or_default()
}

/// 齐页后出 zip：先写目标目录同卷 `.part` → fsync → 原子改名（Windows 支持覆盖同话旧包）。
pub(crate) fn finish_job(
    dl: &OnlineDl,
    manga_root: &Path,
    job_id: &str,
    cfg: &Map<String, Value>,
) -> Result<Value, String> {
    let job = {
        let guard = dl.jobs.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(job_id)
            .cloned()
            .ok_or_else(|| "下载任务不存在或已结束".to_string())?
    };
    let missing = missing_pages(&job);
    if !missing.is_empty() {
        return Err(format!("还缺 {} 页（{:?}）未完成", missing.len(), missing));
    }
    let dir = match &job.dest_dir {
        Some(d) => resolve_final_dir(cfg, manga_root, &d.to_string_lossy(), &job.comic_title, &dl.data_dir)?,
        None => online_root(manga_root, &job.comic_title),
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目标目录失败：{e}"))?;
    let zip_name = chapter_zip_name(&job.comic_title, job.chapter_index, &job.chapter_title);
    let existing = find_existing_chapter_zip(
        &dir,
        &ChapInfo {
            comic_title: &job.comic_title,
            no: Some(&job.chapter_index.to_string()),
            index: job.chapter_index,
            title: &job.chapter_title,
        },
    );
    let final_name = existing
        .as_ref()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .unwrap_or_else(|| zip_name.clone());
    let final_path = dir.join(&final_name);
    let part = dir.join(format!("{final_name}.part"));
    let _ = std::fs::remove_file(&part);
    let n = match media::zip_dir(&job.pages_dir(), &part) {
        Ok(n) => n,
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            return Err(format!("打包失败：{e}"));
        }
    };
    if n != job.total {
        let _ = std::fs::remove_file(&part);
        return Err(format!("打包页数不符：{n}/{}", job.total));
    }
    if let Ok(f) = std::fs::OpenOptions::new().read(true).write(true).open(&part) {
        let _ = f.sync_all();
    }
    if let Err(e) = atomic::atomic_rename(&part, &final_path) {
        let _ = std::fs::remove_file(&part);
        return Err(format!("zip 改名失败：{e}"));
    }
    let bytes = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
    let _ = std::fs::remove_dir_all(&job.dir);
    dl.jobs.lock().unwrap_or_else(|e| e.into_inner()).remove(job_id);
    Ok(json!({
        "ok": true,
        "zip": final_path.to_string_lossy(),
        "zipPath": final_path.to_string_lossy(),
        "path": final_path.to_string_lossy(),
        "name": final_name,
        "dir": dir.to_string_lossy(),
        "pages": n,
        "count": n,
        "bytes": bytes,
    }))
}

pub(crate) fn cancel_job(dl: &OnlineDl, job_id: &str, cleanup: bool) {
    if cleanup {
        let job = dl.jobs.lock().unwrap_or_else(|e| e.into_inner()).remove(job_id);
        if let Some(j) = job {
            let _ = std::fs::remove_dir_all(&j.dir);
        }
        return;
    }
    // 默认保留任务与暂存目录，方便续传秒过已落盘页。
    let mut guard = dl.jobs.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(j) = guard.get_mut(job_id) {
        j.status = "paused".into();
        let _ = write_meta(j);
    }
}

/// 列出未完成任务（内存 + 重启后从 meta/job.json 找回）。
/// 重启后磁盘上遗留的 running 状态实际已无进程在跑，交给前端按 paused 续传。
pub(crate) fn pending_jobs(dl: &OnlineDl) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    let guard = dl.jobs.lock().unwrap_or_else(|e| e.into_inner());
    for j in guard.values() {
        seen.insert(j.id.clone());
        out.push(json!({
            "taskId": j.id,
            "title": j.comic_title,
            "comicTitle": j.comic_title,
            "source": j.source,
            "comicId": j.comic_id,
            "chapterId": j.chapter_id,
            "chapterTitle": j.chapter_title,
            "chapterIndex": j.chapter_index,
            "chapterNo": j.chapter_index,
            "destDir": j.dest_dir.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
            "zipName": chapter_zip_name(&j.comic_title, j.chapter_index, &j.chapter_title),
            "status": j.status,
            "totalPages": j.total,
            "doneCount": j.pages.len(),
        }));
    }
    drop(guard);
    if let Ok(rd) = std::fs::read_dir(dl.tmp_root()) {
        for e in rd.flatten() {
            let meta = e.path().join("meta").join("job.json");
            let Ok(raw) = std::fs::read(&meta) else { continue };
            let Ok(v) = serde_json::from_slice::<Value>(&raw) else { continue };
            let id = v.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            if id.is_empty() || seen.contains(&id) {
                continue;
            }
            seen.insert(id.clone());
            out.push(json!({
                "taskId": id,
                "title": v.get("comicTitle").or_else(|| v.get("title")).cloned().unwrap_or(json!("")),
                "comicTitle": v.get("comicTitle").or_else(|| v.get("title")).cloned().unwrap_or(json!("")),
                "source": v.get("source").cloned().unwrap_or(json!("")),
                "comicId": v.get("comicId").cloned().unwrap_or(json!("")),
                "chapterId": v.get("chapterId").cloned().unwrap_or(json!("")),
                "chapterTitle": v.get("chapterTitle").cloned().unwrap_or(json!("")),
                "chapterIndex": v.get("chapterIndex").or_else(|| v.get("chapterNo")).cloned().unwrap_or(json!(0)),
                "chapterNo": v.get("chapterNo").or_else(|| v.get("chapterIndex")).cloned().unwrap_or(json!(0)),
                "destDir": v.get("destDir").cloned().unwrap_or(json!("")),
                "zipName": v.get("zipName").cloned().unwrap_or(json!("")),
                "status": "paused",
                "totalPages": v.get("total").or_else(|| v.get("totalPages")).and_then(Value::as_u64).unwrap_or(0),
                "doneCount": v.get("pages").and_then(Value::as_object).map(|m| m.len()).unwrap_or(0),
            }));
        }
    }
    out
}
