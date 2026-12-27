use super::*;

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
