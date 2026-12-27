use super::*;

// ===== 云端删除共用的账本/Telegraph/TG 规划辅助（cloud_api 调用） =====

fn trunc_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

pub(crate) fn record_store_of(rec: &Map<String, Value>) -> String {
    rec.get("store")
        .and_then(Value::as_str)
        .filter(|x| !x.is_empty())
        .unwrap_or("main")
        .to_string()
}

/// 账本记录的路径：优先冗余 `path`，没有就用 pairs 的规范化键兜底。
pub(crate) fn ledger_path_of(key: &str, rec: &Map<String, Value>) -> String {
    rec.get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| key.to_string())
}

/// 宽口径 id 匹配：账本记录里可能出现的各种标识（book_id_str / cloudId / id /
/// cloud:/<store>/<桶目录> 的最后一段）都算。
pub(crate) fn record_matches_ids(ids: &[String], key: &str, rec: &Map<String, Value>) -> bool {
    if ids.is_empty() {
        return false;
    }
    let path = ledger_path_of(key, rec);
    let mut cands = vec![
        mh_core::bookid::book_id_str(&path),
        mh_core::bookid::book_id_str(key),
    ];
    if let Some(v) = rec.get("cloudId").and_then(Value::as_str) {
        if !v.is_empty() {
            cands.push(v.to_string());
        }
    }
    if let Some(v) = rec.get("id").and_then(Value::as_str) {
        if !v.is_empty() {
            cands.push(v.to_string());
        }
    }
    if let Some(rest) = path.strip_prefix("cloud:/") {
        if let Some((_, bid)) = rest.split_once('/') {
            if !bid.is_empty() {
                cands.push(bid.to_string());
            }
        } else if !rest.is_empty() {
            cands.push(rest.to_string());
        }
    }
    ids.iter().any(|id| cands.iter().any(|c| c == id))
}

pub(crate) fn matching_ledger(
    state: &Arc<AppState>,
    store: &str,
    ids: &[String],
) -> Vec<(String, Map<String, Value>)> {
    if ids.is_empty() {
        return Vec::new();
    }
    state
        .index
        .pairs()
        .into_iter()
        .filter(|(key, rec)| {
            record_store_of(rec) == store && record_matches_ids(ids, key, rec)
        })
        .collect()
}

pub(crate) struct LedgerRemoval {
    pub(crate) removed: usize,
    pub(crate) errors: Vec<String>,
    pub(crate) records: Vec<Map<String, Value>>,
}

pub(crate) fn remove_ledger_records(state: &Arc<AppState>, store: &str, ids: &[String]) -> LedgerRemoval {
    let mut out = LedgerRemoval {
        removed: 0,
        errors: Vec::new(),
        records: Vec::new(),
    };
    for (key, rec) in matching_ledger(state, store, ids) {
        match state.index.remove(&key) {
            Ok(true) => {
                out.removed += 1;
                out.records.push(rec);
            }
            Ok(false) => {}
            Err(e) => out.errors.push(format!(
                "账本：{}",
                trunc_chars(&e.to_string(), 60)
            )),
        }
    }
    out
}

/// 从账本记录里剔除「云端对象已经删成功」的那些页引用。
/// 返回 `(有没有改过, 引用是否已经全空)`。
pub(crate) fn prune_s3_refs(rec: &mut Map<String, Value>, deleted: &HashSet<String>) -> (bool, bool) {
    let mut changed = false;
    let mut removed_pages: HashSet<String> = HashSet::new();
    let mut updates: Vec<(String, Option<Map<String, Value>>)> = Vec::new();
    if let Some(pf) = rec.get("pageFiles").and_then(Value::as_object) {
        let mut keep = Map::new();
        for (k, v) in pf {
            let gone = v.as_str().map(|s| deleted.contains(s)).unwrap_or(false);
            if gone {
                removed_pages.insert(k.clone());
                changed = true;
            } else {
                keep.insert(k.clone(), v.clone());
            }
        }
        if changed {
            updates.push(("pageFiles".into(), if keep.is_empty() { None } else { Some(keep) }));
        }
    }
    if !removed_pages.is_empty() {
        for field in ["pageNames", "pageMsgIds"] {
            if let Some(m) = rec.get(field).and_then(Value::as_object) {
                let keep: Map<String, Value> = m
                    .iter()
                    .filter(|(k, _)| !removed_pages.contains(*k))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                if keep.len() != m.len() {
                    changed = true;
                    updates.push((field.to_string(), if keep.is_empty() { None } else { Some(keep) }));
                }
            }
        }
    }
    if let Some(fid) = rec.get("fileId").and_then(Value::as_str) {
        if !fid.is_empty() && deleted.contains(fid) {
            rec.remove("fileId");
            changed = true;
        }
    }
    for (field, val) in updates {
        match val {
            Some(m) => {
                rec.insert(field, Value::Object(m));
            }
            None => {
                rec.remove(&field);
            }
        }
    }
    let has_pf = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    let has_fid = rec
        .get("fileId")
        .and_then(Value::as_str)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    (changed, !has_pf && !has_fid)
}

pub(crate) fn s3_patch_from_rec(r: &Map<String, Value>) -> Map<String, Value> {
    let mut patch = Map::new();
    for f in ["pageFiles", "pageNames", "pageMsgIds", "fileId"] {
        match r.get(f) {
            Some(v) if f == "pageFiles" && v.as_object().map(|m| m.is_empty()).unwrap_or(false) => {
                patch.insert(f.into(), Value::Null);
            }
            Some(v) => {
                patch.insert(f.into(), v.clone());
            }
            None => {
                patch.insert(f.into(), Value::Null);
            }
        }
    }
    let n = r
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| {
            m.values()
                .filter(|v| !v.is_null() && v.as_str() != Some(""))
                .count()
        })
        .unwrap_or(0);
    patch.insert("uploadedCount".into(), json!(n));
    patch
}

/// 对象删除后的账本处理契约：
/// - 全部成功（`all_ok`）：整条账本删除，返回被删记录供 Telegraph 占位；
/// - 有任何失败：绝不整条删账本；只从 `pageFiles/pageNames/pageMsgIds/fileId`
///   里剔除**已删成功**的 key，未删项留在记录里可重试。若剔除后引用已全空，
///   清掉 `pages`（避免重传复用已失效的 Telegraph 页），旧页也改占位。
pub(crate) fn reconcile_s3_ledger(
    state: &Arc<AppState>,
    store: &str,
    ids: &[String],
    deleted: &HashSet<String>,
    all_ok: bool,
) -> (usize, usize, Vec<Map<String, Value>>, Vec<String>) {
    let mut removed = 0usize;
    let mut changed_n = 0usize;
    let mut recs = Vec::new();
    let mut errors = Vec::new();
    for (key, rec) in matching_ledger(state, store, ids) {
        if all_ok {
            match state.index.remove(&key) {
                Ok(true) => {
                    removed += 1;
                    recs.push(rec);
                }
                Ok(false) => {}
                Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
            }
            continue;
        }
        let mut r = rec.clone();
        let (did, refs_empty) = prune_s3_refs(&mut r, deleted);
        if !did && !refs_empty {
            continue;
        }
        let mut patch = s3_patch_from_rec(&r);
        // 部分页已删：旧 Telegraph 页里的图会裂，清掉 pages 并改占位；
        // 重传时不会再复用旧页（S3 键虽稳定，旧页占位后重传建新页最干净）。
        if did || refs_empty {
            patch.insert("pages".into(), Value::Null);
            recs.push(rec.clone());
        }
        match state.index.patch(&key, patch) {
            Ok(_) => changed_n += 1,
            Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
        }
    }
    (removed, changed_n, recs, errors)
}

/// Telegraph 页面地址 → slug path；只认 telegra.ph（含子域），其它域名一律不碰。
pub(crate) fn telegraph_path_from_url(raw: &str) -> Option<String> {
    let u = raw.trim();
    let rest = u
        .strip_prefix("https://")
        .or_else(|| u.strip_prefix("http://"))?;
    let hostport = rest.split('/').next().unwrap_or("");
    let host = hostport.split(':').next().unwrap_or("").to_lowercase();
    if host != "telegra.ph" && !host.ends_with(".telegra.ph") {
        return None;
    }
    let after = rest.splitn(2, '/').nth(1).unwrap_or("");
    let path = after
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_matches('/');
    if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    }
}

/// 从一组账本记录的 `pages` 里收集 Telegraph 旧页（去重），不碰 R2/CDN 图片直链。
pub(crate) fn collect_telegraph_targets(recs: &[Map<String, Value>]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for rec in recs {
        let rec_title = rec
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let pages = rec
            .get("pages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for page in pages {
            let url = page.get("url").and_then(Value::as_str).unwrap_or("");
            let Some(path) = telegraph_path_from_url(url) else {
                continue;
            };
            if !seen.insert(path.clone()) {
                continue;
            }
            let page_title = page
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let title = if !rec_title.is_empty() {
                rec_title.clone()
            } else if !page_title.is_empty() {
                page_title
            } else {
                "云端图集已删除".to_string()
            };
            out.push((path, title));
        }
    }
    out
}

pub(crate) fn placeholder_content() -> Value {
    json!([{
        "tag": "p",
        "children": [{"type": "text", "text": "云端图集已删除。"}]
    }])
}

/// 把 Telegraph 旧页正文改成占位说明；失败只记 notes，不阻断本地删账。
pub(crate) async fn update_telegraph_placeholders(
    state: &Arc<AppState>,
    cfg: &Map<String, Value>,
    targets: &[(String, String)],
) -> Vec<String> {
    if targets.is_empty() {
        return Vec::new();
    }
    let token = s_of(cfg.get("telegraphToken"));
    if token.is_empty() {
        return vec![format!(
            "Telegraph 旧页占位：未配置 telegraphToken，{} 个旧页未改",
            targets.len()
        )];
    }
    let transport = state.cloud.transport(cfg, 30).await;
    let cli = crate::telegraph_client::TelegraphClient::new(transport);
    let author = mh_core::telegraph::author_of(cfg);
    let content = placeholder_content();
    let mut notes = Vec::new();
    for (path, title) in targets {
        match cli
            .edit_page(&token, path, title, &content, &author, false)
            .await
        {
            Ok(_) => {}
            Err(e) => notes.push(format!(
                "Telegraph 旧页占位更新失败（{}）：{}",
                path,
                trunc_chars(&e, 60)
            )),
        }
    }
    notes
}

pub(crate) fn collect_u64_ids(rec: &Map<String, Value>, field: &str) -> Vec<u64> {
    rec.get(field)
        .and_then(Value::as_object)
        .map(|m| m.values().filter_map(Value::as_u64).collect())
        .unwrap_or_default()
}

pub(crate) fn record_msg_ids(rec: &Map<String, Value>) -> Vec<u64> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for field in ["pageMsgIds", "moveMsgIds"] {
        for id in collect_u64_ids(rec, field) {
            if seen.insert(id) {
                out.push(id);
            }
        }
    }
    out
}

pub(crate) fn untracked_image_count(rec: &Map<String, Value>) -> usize {
    let pfs = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| m.len())
        .unwrap_or(0);
    if pfs > 0 {
        return pfs;
    }
    let has_fid = rec
        .get("fileId")
        .and_then(Value::as_str)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if has_fid {
        return 1;
    }
    let imgs: u64 = rec
        .get("pages")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|p| p.get("images").and_then(Value::as_u64).unwrap_or(0))
                .sum()
        })
        .unwrap_or(0);
    imgs.max(1) as usize
}

pub(crate) struct TgPlan {
    pub(crate) records: Vec<(String, Map<String, Value>, Vec<u64>)>,
    pub(crate) all_ids: Vec<u64>,
    pub(crate) no_message_id: usize,
}

pub(crate) fn collect_tg_plan(state: &Arc<AppState>, store: &str, ids: &[String]) -> TgPlan {
    let mut plan = TgPlan {
        records: Vec::new(),
        all_ids: Vec::new(),
        no_message_id: 0,
    };
    let mut seen = HashSet::new();
    for (key, rec) in matching_ledger(state, store, ids) {
        let rids = record_msg_ids(&rec);
        if rids.is_empty() {
            plan.no_message_id += untracked_image_count(&rec);
        }
        for id in &rids {
            if seen.insert(*id) {
                plan.all_ids.push(*id);
            }
        }
        plan.records.push((key, rec, rids));
    }
    plan
}

/// 为部分失败的 TG 记录构造 patch：剔除已删成功的 message_id 及其对应页引用。
pub(crate) fn tg_record_patch(rec: &Map<String, Value>, succeeded: &HashSet<u64>) -> Option<Map<String, Value>> {
    let mut patch = Map::new();
    let pairs = [
        ("pageMsgIds", "pageFiles", "pageNames"),
        ("moveMsgIds", "moveFiles", "moveNames"),
    ];
    for (msg_field, files_field, names_field) in pairs {
        let Some(mm) = rec.get(msg_field).and_then(Value::as_object) else {
            continue;
        };
        let removed_keys: HashSet<String> = mm
            .iter()
            .filter(|(_, v)| v.as_u64().map(|n| succeeded.contains(&n)).unwrap_or(false))
            .map(|(k, _)| k.clone())
            .collect();
        if removed_keys.is_empty() {
            continue;
        }
        let remain: Map<String, Value> = mm
            .iter()
            .filter(|(k, _)| !removed_keys.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mv = if remain.is_empty() {
            Value::Null
        } else {
            Value::Object(remain)
        };
        patch.insert(msg_field.into(), mv);
        for field in [files_field, names_field] {
            if let Some(m) = rec.get(field).and_then(Value::as_object) {
                let keep: Map<String, Value> = m
                    .iter()
                    .filter(|(k, _)| !removed_keys.contains(*k))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                let uploaded = keep
                    .values()
                    .filter(|v| !v.is_null() && v.as_str() != Some(""))
                    .count();
                let vv = if keep.is_empty() {
                    Value::Null
                } else {
                    Value::Object(keep)
                };
                patch.insert(field.into(), vv);
                if field == files_field && msg_field == "pageMsgIds" {
                    patch.insert("uploadedCount".into(), json!(uploaded));
                }
            }
        }
    }
    if patch.is_empty() {
        None
    } else {
        Some(patch)
    }
}

pub(crate) fn reconcile_tg_ledger(
    state: &Arc<AppState>,
    store: &str,
    ids: &[String],
    plan: &TgPlan,
    succeeded: &HashSet<u64>,
) -> (usize, usize, Vec<Map<String, Value>>, Vec<String>) {
    let mut removed = 0usize;
    let mut changed = 0usize;
    let mut recs = Vec::new();
    let mut errors = Vec::new();
    let _ = (store, ids);
    for (key, rec, rids) in &plan.records {
        let remaining: Vec<u64> = rids
            .iter()
            .filter(|id| !succeeded.contains(id))
            .copied()
            .collect();
        if remaining.is_empty() {
            match state.index.remove(key) {
                Ok(true) => {
                    removed += 1;
                    recs.push(rec.clone());
                }
                Ok(false) => {}
                Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
            }
            continue;
        }
        if let Some(mut patch) = tg_record_patch(rec, succeeded) {
            // 删掉的消息对应的旧页图已失效：清掉 pages 并让旧页改占位，重传从头建干净新页。
            patch.insert("pages".into(), Value::Null);
            match state.index.patch(key, patch) {
                Ok(_) => {
                    changed += 1;
                    recs.push(rec.clone());
                }
                Err(e) => errors.push(format!("账本：{}", trunc_chars(&e.to_string(), 60))),
            }
        }
    }
    (removed, changed, recs, errors)
}
