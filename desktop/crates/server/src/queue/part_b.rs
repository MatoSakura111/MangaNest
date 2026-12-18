use super::*;

pub(crate) fn fail(q: &Queue, idx: u64, why: impl Into<String>) -> Outcome {
    let why = why.into();
    q.update(idx, |it| {
        it.status = "error".into();
        it.error = why.clone();
        it.stage.clear();
    });
    Outcome::Failed
}

pub(super) async fn process(state: &Arc<AppState>, q: &Arc<Queue>, idx: u64, item: &Item) -> Outcome {
    let t0 = Instant::now();
    let cfg = state.config();
    let mode = if item.mode.is_empty() {
        let m = s_of(cfg.get("uploadMode"));
        if m.is_empty() { "pages".to_string() } else { m }
    } else {
        item.mode.clone()
    };
    let drv = match state.cloud.driver(&cfg, &item.store).await {
        Ok(d) => d,
        Err(e) => return fail(q, idx, e),
    };

    // 搬家：整条路自己管账本（先把新库那份传完，再改账本、删源库），
    // 所以必须**绕开**下面那条"不能跨库"的检查 —— 它拦的正是这件事。
    if item.mv {
        return crate::queue_move::move_book(state, q, idx, item, drv, &cfg).await;
    }

    // 一本书的页不能一半在 A 库、一半在 B 库（引用只在各自的库里有效）
    let rec = state.index.get(&item.path).unwrap_or_default();
    let prev = s_of(rec.get("store"));
    let has_refs = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| !m.is_empty())
        .unwrap_or(false)
        || !s_of(rec.get("fileId")).is_empty();
    if !prev.is_empty() && prev != drv.key() && has_refs {
        return fail(
            q,
            idx,
            format!(
                "这本书的图已经在「{prev}」库里了，不能接着传到「{}」；要换库请先「删除记录」重传",
                drv.key()
            ),
        );
    }

    let outcome = if item.path.contains('#') || mode != "pack" {
        pages(state, q, idx, item, drv, &cfg, mode == "link", None, false).await
    } else {
        pack(state, q, idx, item, drv, None, false).await
    };
    q.update(idx, |it| {
        it.seconds = (t0.elapsed().as_millis() as f64) / 1000.0
    });
    outcome
}

pub(super) struct Progress {
    pub(super) root: String,
    pub(super) link_only: bool,
    pub(super) refs: Vec<PageRef>,
    pub(super) pf: BTreeMap<usize, String>,
    pub(super) names: BTreeMap<usize, String>,
    pub(super) total: usize,
    /// 这是「搬家」：进度记在 `moveFiles/moveNames`，老引用一个都不动
    pub(super) mv: bool,
}

/// 读账本里的进度 + 盘上的页清单。**不联网**。
///
/// `root_override` 是搬家用的读图来源（盘上的真路径 / 源库取回的 tmp）；
/// 账本键仍按 `item.path` 取 —— "从哪读"和"记在谁名下"不是同一个路径。
pub(super) fn load_progress(
    state: &Arc<AppState>,
    item: &Item,
    link_only_mode: bool,
    root_override: Option<&Path>,
    mv: bool,
) -> Result<Progress, String> {
    let src = item.path.clone();
    let root = match root_override {
        Some(r) => r.to_string_lossy().to_string(),
        None => src.split('#').next().unwrap_or(&src).to_string(),
    };
    let rec = state.index.get(&src).unwrap_or_default();
    let (files_key, names_key) = if mv {
        ("moveFiles", "moveNames")
    } else {
        ("pageFiles", "pageNames")
    };
    let pf: BTreeMap<usize, String> = rec
        .get(files_key)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    let no = k.parse::<usize>().ok()?;
                    let fid = v.as_str()?.to_string();
                    if fid.is_empty() { None } else { Some((no, fid)) }
                })
                .collect()
        })
        .unwrap_or_default();
    let names: BTreeMap<usize, String> = rec
        .get(names_key)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| Some((k.parse::<usize>().ok()?, v.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();

    let mut link_only = link_only_mode;
    if !Path::new(&root).exists() {
        if mv {
            // 搬家绝不"只补链接"：那会把页面指向源库，store 却换成了目标库。
            return Err(format!("本地文件不在了：{src}（搬家必须先把图取回来）"));
        }
        if pf.is_empty() {
            return Err(format!("本地文件不在了：{src}"));
        }
        link_only = true; // 本地没了但云端有：只补链接，不取回、不上传
    }
    let refs = if link_only {
        Vec::new()
    } else {
        page_list(&root, &item.range, &src)?
    };
    // 已有引用的最大**页号**（不是 max+1）：重跑时 pf 里是 1..n，页数就是 n
    let total = refs
        .len()
        .max(pf.keys().next_back().copied().unwrap_or(0));
    if total == 0 {
        return Err("这本书里没有可上传的图片".to_string());
    }
    Ok(Progress {
        root,
        link_only,
        refs,
        pf,
        names,
        total,
        mv,
    })
}

/// 逐页上传。已传过的页**秒过不重传**；取消/暂停在**两页之间**生效。
pub(super) async fn upload_missing(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: &Arc<dyn Driver>,
    p: &mut Progress,
) -> Result<(), Outcome> {
    let src = item.path.clone();
    if p.link_only {
        return Ok(());
    }
    let book = book_id_str(&src);
    // Telegram 逐页发**必须留间隔**：频道的 sendPhoto 限得很死（默认 1 秒/张），
    // 一口气发 60 张会一路 429。对象存储没有这个限制，白等只是变慢。
    let gap = if drv.provider() == "telegram" {
        cfg_gap(state)
    } else {
        0
    };
    for page in &p.refs {
        if q.cancelled() || q.paused() {
            save_progress(state, &src, &p.pf, &p.names, p.mv);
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
                    save_progress(state, &src, &p.pf, &p.names, p.mv);
                }
                if gap > 0 {
                    tokio::time::sleep(std::time::Duration::from_secs(gap)).await;
                }
            }
            Err(e) => {
                save_progress(state, &src, &p.pf, &p.names, p.mv);
                return Err(fail(q, idx, format!("第 {} 张上传失败：{e}", page.no)));
            }
        }
    }
    save_progress(state, &src, &p.pf, &p.names, p.mv);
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
    let mut p = match load_progress(state, item, link_only_mode, root_override, mv) {
        Ok(p) => p,
        Err(e) => return fail(q, idx, e),
    };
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
        if drv.provider() == "telegram" {
            return fail(
                q,
                idx,
                format!(
                    "库「{}」没填「出图 Worker 地址」，页面里的图会全是坏图，所以先不建页",
                    drv.label()
                ),
            );
        }
        q.update(idx, |it| {
            it.note = "图都传上去了，但这个库没配公开访问地址，建不了阅读页".into()
        });
    } else {
        // 搬家：页面张数没变也得**改原页面**，把图地址换成新库前缀。
        // 不 force 的话 `make_pages` 会直接复用旧页面，图还指向源库。
        match make_pages(state, &src, &item.title, &p.pf, &base, cfg, p.mv).await {
            Ok(v) => urls = v,
            Err(e) => {
                if drv.provider() == "telegram" || p.mv {
                    // 搬家时建页失败 = 页面里的图还是源库地址、store 却要换 →
                    // 直接判失败，账本退回原样（源库那份还留着，重试就行）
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
    rec_out.insert("uploadedCount".into(), json!(p.pf.len()));
    rec_out.insert("totalCount".into(), json!(p.total));
    rec_out.insert("partial".into(), json!(false));
    if p.mv {
        // 搬完了：进度字段没用了。`patch` 里 null = 删键，别留一堆
        // 已经换成正式引用的副本（下次搬家会把它当成"还没传"）。
        rec_out.insert("moveFiles".into(), Value::Null);
        rec_out.insert("moveNames".into(), Value::Null);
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

pub(super) fn str_map(m: &BTreeMap<usize, String>) -> Value {
    let mut out = Map::new();
    for (k, v) in m {
        out.insert(k.to_string(), json!(v));
    }
    Value::Object(out)
}

pub(super) fn save_progress(
    state: &Arc<AppState>,
    src: &str,
    pf: &BTreeMap<usize, String>,
    names: &BTreeMap<usize, String>,
    mv: bool,
) {
    // 搬家传到一半：**只存进度**。store / channel / pageFiles 一个都不许动 ——
 // 书还挂在原来的库上，读起来跟没搬过一样（就是这里出了事）。
    let (files_key, names_key) = if mv {
        ("moveFiles", "moveNames")
    } else {
        ("pageFiles", "pageNames")
    };
    let mut rec = Map::new();
    rec.insert(files_key.into(), str_map(pf));
    rec.insert(names_key.into(), str_map(names));
    rec.insert("partial".into(), json!(true));
    if let Err(e) = state.index.patch(src, rec) {
        tracing::warn!(error = %e, "上传进度落盘失败");
    }
}

pub(super) async fn make_pages(
    state: &Arc<AppState>,
    src: &str,
    title: &str,
    pf: &BTreeMap<usize, String>,
    base: &str,
    cfg: &Map<String, Value>,
    force: bool,
) -> Result<Vec<Value>, String> {
    let pairs: Vec<(usize, String)> = pf.iter().map(|(k, v)| (*k, v.clone())).collect();
    if pairs.is_empty() {
        return Err("一张图都没有引用，建不了页面".to_string());
    }
    let max_images = cfg_usize(cfg, "maxImagesPerPage", telegraph::DEFAULT_MAX_IMAGES);
    let budget = cfg_usize(cfg, "pageBudgetBytes", telegraph::DEFAULT_BUDGET);
    let chunks = telegraph::plan_chunks(&pairs, max_images, budget, base);

    let token = ensure_token(state).await?;
    let transport = state.cloud.transport(cfg, 30).await;
    let cli = TelegraphClient::new(transport);
    let author = telegraph::author_of(cfg);
    let old = state
        .index
        .get(src)
        .and_then(|r| r.get("pages").and_then(Value::as_array).cloned())
        .unwrap_or_default();

    let mut out = Vec::new();
    for (i, chunk) in chunks.iter().enumerate() {
        let page_title = if chunks.len() == 1 {
            title.to_string()
        } else {
            format!("{title} ({}/{})", i + 1, chunks.len())
        };
        let prev = old.get(i).cloned().unwrap_or(Value::Null);
        let prev_url = prev.get("url").and_then(Value::as_str).unwrap_or("").to_string();
        let prev_images = prev.get("images").and_then(Value::as_u64).unwrap_or(0) as usize;
        if !force && !prev_url.is_empty() && prev_images == chunk.len() {
            out.push(json!({
                "num": i + 1, "url": prev_url, "path": prev.get("path").cloned().unwrap_or(Value::Null),
                "images": chunk.len(), "title": prev.get("title").cloned().unwrap_or(json!(page_title)),
                "reused": true
            }));
            continue;
        }
        let content = telegraph::content_of(chunk, base);
        let prev_path = prev.get("path").and_then(Value::as_str).unwrap_or("").to_string();
        if !prev_path.is_empty() {
            // **改原页面，不新建** —— URL 一变，用户存的书签就全失效了
            match cli
                .edit_page(&token, &prev_path, &page_title, &content, &author, force)
                .await
            {
                Ok((page, returned)) => {
                    if force {
                        if let Some(c) = returned {
                            let got = first_img_src(&c);
                            if got.is_empty() {
                                return Err("改完的页面里一张图都没有".to_string());
                            }
                        }
                    }
                    out.push(json!({
                        "num": i + 1, "url": page.url, "path": page.path,
                        "images": chunk.len(), "title": page_title, "edited": true
                    }));
                    continue;
                }
                Err(e) => {
                    if force {
                        return Err(format!("改页面失败：{e}"));
                    }
                    // 改不了（token 换了 / 页面被删）就退回新建
                    tracing::warn!(error = %e, path = %prev_path, "改页面失败，退回新建");
                }
            }
        }
        let got = cli
            .create_page(&token, &page_title, &content, &author)
            .await?;
        out.push(json!({
            "num": i + 1, "url": got.url, "path": got.path,
            "images": chunk.len(), "title": page_title, "reused": false
        }));
    }
    Ok(out)
}

pub(super) async fn ensure_token(state: &Arc<AppState>) -> Result<String, String> {
    let cfg = state.config();
    let token = s_of(cfg.get("telegraphToken"));
    if !token.is_empty() {
        return Ok(token);
    }
    let transport = state.cloud.transport(&cfg, 30).await;
    let cli = TelegraphClient::new(transport);
    let got = cli.create_account(&telegraph::author_of(&cfg)).await?;
    let mut patch = Map::new();
    patch.insert("telegraphToken".into(), json!(got));
    state.store.save_config(&patch);
    Ok(s_of(state.config().get("telegraphToken")))
}

