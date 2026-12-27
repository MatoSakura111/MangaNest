use super::*;

pub(crate) async fn pack(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: Arc<dyn Driver>,
    root_override: Option<&Path>,
    mv: bool,
) -> Outcome {
    let src = item.path.clone();
    // `src` 是"记在谁名下"，`root` 才是"从哪读"：搬家时整包可能刚从源库取回到 tmp
    let root = match root_override {
        Some(r) => r.to_string_lossy().to_string(),
        None => src.split('#').next().unwrap_or(&src).to_string(),
    };
    let root_p = Path::new(&root);
    if !root_p.exists() {
        return fail(q, idx, format!("本地文件不在了：{root}"));
    }
    let mut tmp: Option<PathBuf> = None;
    let mut total = 1usize;
    let send: PathBuf = if root_p.is_dir() {
        let dir = state.data_dir.join("tmp");
        let _ = std::fs::create_dir_all(&dir);
        let dest = dir.join(format!("up_{}.zip", book_id_str(&src)));
        match media::zip_dir(root_p, &dest) {
            Ok(n) => {
                total = n.max(1);
                tmp = Some(dest.clone());
                dest
            }
            Err(e) => return fail(q, idx, format!("打包失败：{e}")),
        }
    } else {
        if root.to_lowercase().ends_with(".pdf") {
            total = media::pdf_pages(root_p).max(1);
        }
        root_p.to_path_buf()
    };
    q.update(idx, |it| {
        it.stage = "上传整包".into();
        it.count = total;
    });
    q.set_current(&format!("{} · 上传整包", item.name));
    let got = drv.put_pack(&send, &book_id_str(&src), &item.title).await;
    if let Some(p) = &tmp {
        let _ = std::fs::remove_file(p);
    }
    let got = match got {
        Ok(g) => g,
        Err(e) => return fail(q, idx, format!("整包上传失败：{e}")),
    };

    let mut rec = Map::new();
    rec.insert("title".into(), json!(item.title));
    rec.insert("fileId".into(), json!(got.file_id));
    rec.insert("size".into(), json!(got.size));
    rec.insert("channel".into(), json!(drv.channel()));
    rec.insert("store".into(), json!(drv.key()));
    rec.insert("kind".into(), json!(got.kind));
    rec.insert("mode".into(), json!("pack"));
    rec.insert("pages".into(), json!([]));
    rec.insert("uploadedCount".into(), json!(1));
    rec.insert("totalCount".into(), json!(total));
    if mv {
        // 搬家收尾：上一次没搬完留下的进度副本必须清掉（null = 删键）
        rec.insert("moveFiles".into(), Value::Null);
        rec.insert("moveNames".into(), Value::Null);
    }
    if let Err(e) = state.index.patch(&src, rec) {
        return fail(q, idx, format!("账本写不进去：{e}"));
    }
    state.sync.mark_dirty(false);
    if let Err(e) = crate::cloud::meta::ensure(&drv, &book_id_str(&src), &item.title, total).await {
        tracing::warn!(error = %e, "写云端清单失败（不影响上传）");
    }
    q.update(idx, |it| {
        it.status = "done".into();
        it.file_id = got.file_id.clone();
        it.size = got.size;
        it.uploaded = 1;
        it.count = total;
        it.stage = "完成".into();
        it.error.clear();
    });
    Outcome::Done
}
