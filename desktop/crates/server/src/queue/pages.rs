use super::*;

/// 逐页上传。已传过的页**秒过不重传**；取消/暂停在**两页之间**生效。
pub(super) async fn upload_missing(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: &Arc<dyn Driver>,
    p: &mut Progress,
) -> Result<(), Outcome> {
    if p.link_only {
        return Ok(());
    }
    if drv.provider() != "telegram" {
        return upload_missing_single(state, q, idx, item, drv, p).await;
    }
    upload_missing_tg(state, q, idx, item, drv, p).await
}

/// 非 Telegram 库保持原来的逐页串行路径（R2/S3 行为不变）。
async fn upload_missing_single(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: &Arc<dyn Driver>,
    p: &mut Progress,
) -> Result<(), Outcome> {
    let src = item.path.clone();
    let book = book_id_str(&src);
    for page in &p.refs {
        if q.cancelled() || q.paused() {
            save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
            q.update(idx, |it| it.status = "pending".into());
            return Err(if q.cancelled() {
                Outcome::Cancelled
            } else {
                Outcome::Paused
            });
        }
        if p.pf.contains_key(&page.no) {
            continue;
        }
        let Some(raw) = read_page(&p.root, &page.src) else {
            return Err(fail(q, idx, format!("第 {} 张读不出来：{}", page.no, page.name)));
        };
        let Some(data) = render::to_jpeg(&raw, render::UP_MAX, render::UP_QUALITY) else {
            return Err(fail(
                q,
                idx,
                format!("第 {} 张转不了 JPEG：{}", page.no, page.name),
            ));
        };
        let caption = if page.no == 1 { item.title.clone() } else { String::new() };
        q.update(idx, |it| it.stage = format!("上传第 {}/{} 张", page.no, p.total));
        q.set_current(&format!("{} · 第 {}/{} 张", item.name, page.no, p.total));
        match drv.put_page(data, &book, page.no, &caption).await {
            Ok(fid) => {
                p.pf.insert(page.no, fid);
                p.names.insert(page.no, page.name.clone());
                q.update(idx, |it| it.uploaded = p.pf.len());
                if p.pf.len() % 10 == 0 {
                    save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
                }
            }
            Err(e) => {
                save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
                return Err(fail(q, idx, format!("第 {} 张上传失败：{e}", page.no)));
            }
        }
    }
    save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
    Ok(())
}

/// 批次之间的节流等待：每 200ms 醒一次看取消/暂停，用户点移除不用空等半分钟。
/// 返回 true = 被取消或暂停。总时长仍严格等于 `secs`（0 秒不睡）。
async fn wait_between_batches(q: &Queue, secs: u64) -> bool {
    if secs == 0 {
        return q.cancelled() || q.paused();
    }
    let deadline = Instant::now() + std::time::Duration::from_secs(secs);
    loop {
        if q.cancelled() || q.paused() {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let left = deadline.saturating_duration_since(now);
        let step = left.min(std::time::Duration::from_millis(200));
        tokio::time::sleep(step).await;
    }
}

/// Telegram：未传页按 10 张一组打相册，整批成功后才写账本；批次间隔按张数节流。
async fn upload_missing_tg(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: &Arc<dyn Driver>,
    p: &mut Progress,
) -> Result<(), Outcome> {
    let src = item.path.clone();
    let book = book_id_str(&src);
    let gap = cfg_gap(state);
    let pending: Vec<&PageRef> = p
        .refs
        .iter()
        .filter(|page| !p.pf.contains_key(&page.no))
        .collect();
    let batches = pending.len().div_ceil(10);
    for (bi, chunk) in pending.chunks(10).enumerate() {
        if q.cancelled() || q.paused() {
            save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
            q.update(idx, |it| it.status = "pending".into());
            return Err(if q.cancelled() {
                Outcome::Cancelled
            } else {
                Outcome::Paused
            });
        }
        let first_no = chunk.first().map(|pg| pg.no).unwrap_or(0);
        let last_no = chunk.last().map(|pg| pg.no).unwrap_or(0);
        let mut batch_items: Vec<(usize, Vec<u8>)> = Vec::with_capacity(chunk.len());
        for page in chunk {
            let Some(raw) = read_page(&p.root, &page.src) else {
                save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
                return Err(fail(q, idx, format!("第 {} 张读不出来：{}", page.no, page.name)));
            };
            let Some(data) = render::to_jpeg(&raw, render::UP_MAX, render::UP_QUALITY) else {
                save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
                return Err(fail(
                    q,
                    idx,
                    format!("第 {} 张转不了 JPEG：{}", page.no, page.name),
                ));
            };
            batch_items.push((page.no, data));
        }
        let caption = if chunk.len() > 1 {
            format!("{} · 第 {}–{} 页 / 共 {} 页", item.title, first_no, last_no, p.total)
        } else {
            format!("{} · 第 {} 页 / 共 {} 页", item.title, first_no, p.total)
        };
        q.update(idx, |it| {
            it.stage = format!("上传相册 {}/{} 张", last_no, p.total)
        });
        q.set_current(&format!("{} · 第 {}/{} 张", item.name, last_no, p.total));
        let got = drv.put_pages_batch(batch_items, &book, &caption).await;
        let refs = match got {
            Ok(v) if v.len() == chunk.len() => v,
            Ok(v) => {
                save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
                let why = format!(
                    "第 {}–{} 张上传失败：返回 {} 条，期望 {} 条",
                    first_no,
                    last_no,
                    v.len(),
                    chunk.len()
                );
                return Err(fail(q, idx, why));
            }
            Err(e) => {
                save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
                return Err(fail(
                    q,
                    idx,
                    format!("第 {}–{} 张上传失败：{e}", first_no, last_no),
                ));
            }
        };
        for (page, rf) in chunk.iter().zip(refs.into_iter()) {
            p.pf.insert(page.no, rf.file_id);
            p.names.insert(page.no, page.name.clone());
            if let Some(mid) = rf.message_id {
                p.pm.insert(page.no, mid);
            }
        }
        save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
        q.update(idx, |it| it.uploaded = p.pf.len());
        if bi + 1 < batches && gap > 0 {
            let wait_secs = gap.saturating_mul(chunk.len() as u64);
            if wait_between_batches(q, wait_secs).await {
                save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
                q.update(idx, |it| it.status = "pending".into());
                return Err(if q.cancelled() {
                    Outcome::Cancelled
                } else {
                    Outcome::Paused
                });
            }
        }
    }
    save_progress_full(state, &src, &p.pf, &p.names, &p.pm, drv.key(), p.staged);
    Ok(())
}

pub(crate) async fn pages(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: Arc<dyn Driver>,
    cfg: &Map<String, Value>,
    link_only_mode: bool,
    root_override: Option<&Path>,
    mv: bool,
) -> Outcome {
    let mut p = match load_progress(state, item, link_only_mode, root_override, mv, drv.key()) {
        Ok(p) => p,
        Err(e) => return fail(q, idx, e),
    };
    // 半拉子进度的来源库与本次目标库不同：绝不能把旧库已传页号当成「已传过」
    // 跳过，否则会把 A 库前 10 页 + B 库后 218 页拼成一本错库书。换库即重头传。
    let part_store = state
        .index
        .get(&item.path)
        .map(|r| s_of(r.get("uploadingStore")))
        .unwrap_or_default();
    if !mv && !part_store.is_empty() && part_store != drv.key() {
        p.pf.clear();
        p.names.clear();
        p.pm.clear();
        q.update(idx, |it| it.uploaded = 0);
    }
    q.update(idx, |it| {
        it.count = p.total;
        it.uploaded = p.pf.len();
        it.archive_file = Path::new(&p.root).is_file();
        it.archive_images = if it.archive_file { p.total } else { 0 };
    });
    if let Err(outcome) = upload_missing(state, q, idx, item, &drv, &mut p).await {
        return outcome;
    }
    if q.cancelled() {
        return Outcome::Cancelled;
    }
    finish_pages(state, q, idx, item, &drv, cfg, &p).await
}

/// 建阅读页 + 落账本 + 收尾。
pub(super) async fn finish_pages(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: &Arc<dyn Driver>,
    cfg: &Map<String, Value>,
    p: &Progress,
) -> Outcome {
    let src = item.path.clone();
    let base = drv.public_base();
    let mut urls: Vec<Value> = Vec::new();
    if base.is_empty() {
        if p.mv {
            // 搬家不能把旧页面的图换成空地址：宁可这次不搬，也别丢用户的书签
            return fail(
                q,
                idx,
                format!(
                    "目标库「{}」没配「公开访问地址」，搬过去页面里的图会全是坏图",
                    drv.label()
                ),
            );
        }
        // 页图已经传成功了就不能报 error：没配公开阅读页地址只是建不了页面。
        // 统一走 done + 明确 note（TG 没填 Worker 地址也适用），空 pages 如实呈现。
        q.update(idx, |it| {
            it.note = "图已传至目标库；未配置公开阅读页地址，未生成阅读页（补好地址后可在队列里重试生成）".into()
        });
    } else {
        // 搬家/跨库重传：页面张数没变也得**改原页面**，把图地址换成新库前缀。
        // 不 force 的话 `make_pages` 会直接复用旧页面，图还指向源库。
        match make_pages(state, &src, &item.title, &p.pf, &base, cfg, p.staged).await {
            Ok(v) => urls = v,
            Err(e) => {
                if drv.provider() == "telegram" || p.staged {
                    // 搬家/换库时建页失败 = 页面里的图还是旧库地址、store 却要换 →
                    // 直接判失败，账本退回原样（旧库那份还留着，重试就行）
                    return fail(q, idx, format!("阅读页没建成：{e}"));
                }
                q.update(idx, |it| it.note = format!("图都传上去了，阅读页没建成：{e}"));
            }
        }
    }

    let mut rec_out = Map::new();
    rec_out.insert("title".into(), json!(item.title));
    rec_out.insert("channel".into(), json!(drv.channel()));
    rec_out.insert("store".into(), json!(drv.key()));
    rec_out.insert("kind".into(), json!("photo"));
    rec_out.insert("mode".into(), json!("pages"));
    rec_out.insert("pages".into(), Value::Array(urls.clone()));
    rec_out.insert("pageFiles".into(), str_map(&p.pf));
    rec_out.insert("pageNames".into(), str_map(&p.names));
    if !p.pm.is_empty() {
        rec_out.insert("pageMsgIds".into(), u64_map(&p.pm));
    }
    rec_out.insert("uploadedCount".into(), json!(p.pf.len()));
    rec_out.insert("totalCount".into(), json!(p.total));
    rec_out.insert("partial".into(), json!(false));
    rec_out.insert("uploadingStore".into(), Value::Null);
    if p.staged {
        // 暂存进度提交完了：`patch` 里 null = 删键，别留一堆
        // 已经换成正式引用的副本（下次搬家会把它当成"还没传"）。
        rec_out.insert("moveFiles".into(), Value::Null);
        rec_out.insert("moveNames".into(), Value::Null);
        rec_out.insert("moveMsgIds".into(), Value::Null);
    }
    if let Err(e) = state.index.patch(&src, rec_out) {
        return fail(q, idx, format!("账本写不进去：{e}"));
    }
    state.sync.mark_dirty(false);
    // 云端清单是锦上添花：只放书名和页数。**写失败不影响上传**（一次 300 字节
    // 的 PUT 失败就报"整本失败"，用户会以为几千张图白传了）。
    if let Err(e) = crate::cloud::meta::ensure(drv, &book_id_str(&src), &item.title, p.total).await
    {
        tracing::warn!(error = %e, "写云端清单失败（不影响上传）");
    }

    let urls_s: Vec<String> = urls
        .iter()
        .filter_map(|u| u.get("url").and_then(Value::as_str).map(str::to_string))
        .collect();
    q.update(idx, |it| {
        it.status = "done".into();
        it.pages = urls_s;
        it.uploaded = p.pf.len();
        it.stage = "完成".into();
        it.error.clear();
    });
    Outcome::Done
}
