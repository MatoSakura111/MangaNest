use super::*;

pub(super) async fn download_zip_seq(
    http: &reqwest::Client,
    url: &str,
    part: &Path,
    base_done: u64,
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let mut start = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    if start > 0 {
        set_job(|j| {
            j.phase = format!("download(resume@{start})");
            j.done = base_done + start;
        });
    }
    let mut req = http.get(url);
    if start > 0 {
        req = req.header("Range", format!("bytes={start}-"));
    }
    let mut resp = req.send().await.map_err(|e| format!("下载失败：{e}"))?;
    let status = resp.status();
    if start > 0 && status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        return Ok(()); /* 已经下完了 */
    }
    if !status.is_success() {
        return Err(format!("下载返回 HTTP {status}"));
    }
    let append = start > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT;
    if !append {
        start = 0;
        let _ = std::fs::remove_file(part);
    }
    if let Some(len) = resp.content_length() {
        set_job(|j| {
            if j.total == 0 {
                j.total = base_done + start + len;
            }
        });
    }
    let mut f = if append {
        tokio::fs::OpenOptions::new()
            .append(true)
            .open(part)
            .await
            .map_err(|e| format!("打开断点文件失败：{e}"))?
    } else {
        tokio::fs::File::create(part)
            .await
            .map_err(|e| format!("建下载文件失败：{e}"))?
    };
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载中断：{e}"))? {
        f.write_all(&chunk)
            .await
            .map_err(|e| format!("写盘失败：{e}"))?;
        start += chunk.len() as u64;
        set_job(|j| j.done = base_done + start);
    }
    f.flush().await.map_err(|e| format!("落盘失败：{e}"))?;
    Ok(())
}

/// 把已有引擎目录递归复制进临时目录（增量安装时保留未重新下载的后端）。
pub(super) fn copy_dir_into(src: &Path, dst: &Path) -> Result<(), String> {
    let Ok(rd) = std::fs::read_dir(src) else {
        return Ok(());
    };
    for e in rd.flatten() {
        let p = e.path();
        let to = dst.join(e.file_name());
        if p.is_dir() {
            std::fs::create_dir_all(&to).map_err(|e| format!("建目录失败：{e}"))?;
            copy_dir_into(&p, &to)?;
        } else if p.is_file() {
            std::fs::copy(&p, &to)
                .map_err(|e| format!("复制 {} 失败（先关掉播放器再更新）：{e}", p.display()))?;
        }
    }
    Ok(())
}

pub(super) fn unzip_to(zip_path: &Path, dst: &Path) -> Result<(), String> {
    let f = std::fs::File::open(zip_path).map_err(|e| format!("打不开 zip：{e}"))?;
    let mut ar = zip::ZipArchive::new(f).map_err(|e| format!("zip 读不了：{e}"))?;
    for i in 0..ar.len() {
        let mut e = ar
            .by_index(i)
            .map_err(|e| format!("zip 第 {i} 项坏了：{e}"))?;
        if e.is_dir() {
            continue;
        }
        let name = e.name().to_string();
        let rel = enhance::safe_rel(&name).ok_or_else(|| format!("zip 里有不安全路径：{name}"))?;
        let out = dst.join(&rel);
        if let Some(p) = out.parent() {
            std::fs::create_dir_all(p).map_err(|e| format!("建目录失败：{e}"))?;
        }
        let mut w =
            std::fs::File::create(&out).map_err(|e| format!("写 {} 失败：{e}", rel.display()))?;
        std::io::copy(&mut e, &mut w).map_err(|e| format!("解压 {} 失败：{e}", rel.display()))?;
    }
    Ok(())
}

/// 若上次换名中断导致 `current/` 缺失而 `previous/` 仍在，先恢复 `previous/` → `current/`。
pub(super) fn recover_previous(root: &Path) {
    let cur = enhance::current_dir(root);
    let prev = enhance::previous_dir(root);
    if !cur.exists() && prev.exists() {
        match mh_core::atomic::atomic_rename(&prev, &cur) {
            Ok(()) => {
                tracing::warn!(path = %cur.display(), "检测到中断残留，已从 previous 恢复 current")
            }
            Err(e) => {
                tracing::warn!(prev = %prev.display(), cur = %cur.display(), error = %e, "从 previous 恢复 current 失败")
            }
        }
    }
}

/// 校验通过的临时目录换名成 `current/`。旧版本先改名到 `previous/` 保留一份，
/// 新版本换名失败就把 previous 换回 current。
pub(super) fn swap_in(root: &Path, tmp: &Path, version: &str) -> Result<(), String> {
    recover_previous(root);
    let cur = enhance::current_dir(root);
    let prev = enhance::previous_dir(root);
    if prev.exists() {
        if let Err(e) = std::fs::remove_dir_all(&prev) {
            tracing::warn!(path = %prev.display(), error = %e, "清理旧版本 previous 目录失败");
        }
    }
    if cur.exists() {
        mh_core::atomic::atomic_rename(&cur, &prev)
            .map_err(|e| format!("旧版本正在使用（先关掉播放器再更新）：{e}"))?;
    }
    if let Err(e) = mh_core::atomic::atomic_rename(tmp, &cur) {
        if prev.exists() {
            if let Err(rb_err) = mh_core::atomic::atomic_rename(&prev, &cur) {
                tracing::warn!(prev = %prev.display(), cur = %cur.display(), error = %rb_err, "换名失败后回滚 previous 失败");
            } else {
                tracing::warn!(path = %cur.display(), error = %e, "换名失败，已回滚到 previous");
            }
        }
        return Err(format!("换名失败（先关掉播放器再试）：{e}"));
    }
    let _ = version;
    Ok(())
}

pub(super) fn install_from_dir(dir: &Path, backend: &str) -> Result<String, String> {
    let mpath = dir.join("enhance.json");
    let bytes = std::fs::read(&mpath).map_err(|e| format!("读不了 {}：{e}", mpath.display()))?;
    let m = enhance::parse_manifest(&bytes)?;
    let target = resolve_backend(backend);
    let zips = m.zips_for(&target)?;
    let root = enhance::root_dir();
    std::fs::create_dir_all(&root).map_err(|e| format!("建不了目录：{e}"))?;
    let tmp = root.join(format!(".tmp-{}", m.version));
    if tmp.exists() {
        std::fs::remove_dir_all(&tmp).map_err(|e| format!("清不掉临时目录：{e}"))?;
    }
    std::fs::create_dir_all(&tmp).map_err(|e| format!("建临时目录失败：{e}"))?;
    /* 与在线安装同口径：已装后端先叠进来，再解压本次增量包。 */
    copy_dir_into(&enhance::current_dir(&root), &tmp)?;
    for z in &zips {
        let zip = dir.join(z);
        if !zip.is_file() {
            return Err(format!("离线目录缺 {}", zip.display()));
        }
        unzip_to(&zip, &tmp)?;
    }
    enhance::verify_selected(&tmp, &m, &target)?;
    std::fs::write(tmp.join("version.txt"), format!("{}\n", m.version))
        .map_err(|e| format!("写 version.txt 失败：{e}"))?;
    swap_in(&root, &tmp, &m.version)?;
    Ok(m.version)
}

/// `POST /api/anime/enhance/remove`
pub async fn post_remove(State(_state): State<Arc<AppState>>) -> Response {
    let root = enhance::root_dir();
    let cur = enhance::current_dir(&root);
    let prev = enhance::previous_dir(&root);
    let freed = enhance::dir_bytes(&cur) + enhance::dir_bytes(&prev);
    let mut err: Option<String> = None;
    for d in [&cur, &prev] {
        if d.is_dir() {
            if let Err(e) = std::fs::remove_dir_all(d) {
                err = Some(format!("删不掉（播放器可能正在用引擎，先关掉再试）：{e}"));
                break;
            }
        }
    }
    match err {
        None => {
            let mut doc = status_doc();
            if let Some(o) = doc.as_object_mut() {
                o.insert("freed".into(), json!(freed));
            }
            axum::Json(doc).into_response()
        }
        Some(e) => axum::Json(json!({"ok": false, "error": e})).into_response(),
    }
}

/// 下载器也可以脱离 HTTP 直接跑（排障用）：
/// `cargo run -p mh-server --example enhance_fetch -- <base|dir> [ncnn|ov]`
pub fn install_sync(base: &str) -> Result<String, String> {
    install_sync_with_backend(base, "auto")
}

pub fn install_sync_with_backend(base: &str, backend: &str) -> Result<String, String> {
    let p = Path::new(base);
    if p.is_dir() {
        return install_from_dir(p, backend);
    }
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(download_and_install(reqwest::Client::new(), base, backend))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn already_installed_blocks_existing_backend_only() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("mh-enh-already-{}-{stamp}", std::process::id()));
        let cur = root.join("current");
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join("version.txt"), "1.2.0\n").unwrap();
        std::fs::write(cur.join("mh_rife_ncnn.dll"), b"dll").unwrap();
        let hit = already_installed(&root, "ncnn").unwrap();
        assert_eq!(hit.0, "1.2.0");
        assert!(hit.1.contains(&"ncnn"));
        assert!(already_installed(&root, "rs").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn incremental_copy_keeps_existing_backends() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("mh-enh-copy-{}-{stamp}", std::process::id()));
        let src = root.join("current");
        let dst = root.join("tmp");
        std::fs::create_dir_all(src.join("models")).unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        std::fs::write(src.join("old.dll"), b"old").unwrap();
        std::fs::write(src.join("models").join("old.onnx"), b"m").unwrap();
        std::fs::write(dst.join("new.dll"), b"new").unwrap();
        copy_dir_into(&src, &dst).unwrap();
        assert_eq!(std::fs::read(dst.join("old.dll")).unwrap(), b"old");
        assert_eq!(
            std::fs::read(dst.join("models").join("old.onnx")).unwrap(),
            b"m"
        );
        assert_eq!(std::fs::read(dst.join("new.dll")).unwrap(), b"new");
        let _ = std::fs::remove_dir_all(&root);
    }
}
