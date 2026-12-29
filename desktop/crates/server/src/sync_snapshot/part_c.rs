use super::*;

pub(super) fn apply_book_index_part(state: &AppState, merged: &Value) -> usize {
    let Some(bidx) = merged.get("bookIndex").and_then(Value::as_object) else {
        return 0;
    };
    let existing = state.index.all();
    let mut known_cids: HashSet<String> = HashSet::new();
    for rec in &existing {
        let cid = s(rec.get("cloudId"));
        if !cid.is_empty() {
            known_cids.insert(cid);
        }
        let p = s(rec.get("path"));
        if !p.is_empty() {
            known_cids.insert(book_id_str(&p));
        }
    }
    let mut imported = 0usize;
    for (bid, val) in bidx {
        if known_cids.contains(bid) {
            continue;
        }
        let Some(rec) = val.as_object() else {
            continue;
        };
        let path = s(rec.get("path"));
        if path.is_empty() {
            continue;
        }
        let mut patch = rec.clone();
        patch.entry("cloudId".to_string()).or_insert_with(|| json!(bid));
        if state.index.patch(&path, patch).is_ok() {
            imported += 1;
        }
    }
    imported
}

static SYNC_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn sync_seq() -> u64 {
    SYNC_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
}

fn manifest_path(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.join("sync_apply_manifest.json")
}

fn remove_dir_quiet(p: &std::path::Path) {
    if p.exists() {
        if let Err(e) = std::fs::remove_dir_all(p) {
            tracing::warn!(error = %e, path = %p.display(), "清理快照暂存失败");
        }
    }
}

/// 每个域对应的正式账本路径（`online` KV 落在 `data/online/data.json`）。
fn domain_target(data_dir: &std::path::Path, dom: &str) -> Option<std::path::PathBuf> {
    Some(match dom {
        "config" => data_dir.join("config.json"),
        "progress" => data_dir.join("progress.json"),
        "anime" => data_dir.join("anime.json"),
        "animeOnline" => data_dir.join("anime_online.json"),
        "online" => data_dir.join("online").join("data.json"),
        "meta" => data_dir.join("meta.json"),
        "bookIndex" => data_dir.join("index.json"),
        _ => return None,
    })
}

fn domain_label(dom: &str) -> &'static str {
    match dom {
        "config" => "config",
        "progress" => "progress",
        "anime" | "animeOnline" => "anime",
        "online" => "online",
        "meta" => "meta",
        "bookIndex" => "library",
        _ => "other",
    }
}

/// 合并结果里本次真正要写的域（按固定顺序：config/progress/anime/animeOnline/online/meta/bookIndex）。
fn merged_domains(merged: &Value) -> Vec<&'static str> {
    let mut v = Vec::new();
    if merged.get("config").and_then(Value::as_object).map(|m| !m.is_empty()).unwrap_or(false) {
        v.push("config");
    }
    if merged.get("progress").and_then(Value::as_object).is_some() {
        v.push("progress");
    }
    if merged.get("anime").and_then(Value::as_object).is_some() {
        v.push("anime");
    }
    if let Some(ao) = merged.get("animeOnline") {
        let items = ao.get("items").and_then(Value::as_object).map(|m| !m.is_empty()).unwrap_or(false);
        let tombs = ao.get("tombstones").and_then(Value::as_object).map(|m| !m.is_empty()).unwrap_or(false);
        if items || tombs {
            v.push("animeOnline");
        }
    }
    if merged.get("online").and_then(Value::as_object).is_some() {
        v.push("online");
    }
    if merged.get("bookMeta").and_then(Value::as_object).map(|m| !m.is_empty()).unwrap_or(false) {
        v.push("meta");
    }
    if merged.get("bookIndex").and_then(Value::as_object).is_some() {
        v.push("bookIndex");
    }
    v
}

fn write_manifest(data_dir: &std::path::Path, v: &Value) {
    if let Err(e) = mh_core::atomic::atomic_json(&manifest_path(data_dir), v, Some(2)) {
        tracing::error!(error = %e, "写 sync_apply_manifest 失败");
    }
}

fn manifest_rollback(data_dir: &std::path::Path, mut man: Value, errors: Value) {
    man["state"] = json!("rolled_back");
    man["errors"] = errors;
    write_manifest(data_dir, &man);
}

/// 从暂存快照逆序还原已提交的域（有 prev 则写回；仅“提交前不存在”才删除目标）。
///
/// 保守策略：`prev` 文件缺失且 `existed[dom]` 未明确记录为“提交前不存在”时，
/// **禁止删除正式目标**（宁保留不误删），只回滚有 prev 副本 / 明确新建的域。
fn rollback_domains(
    data_dir: &std::path::Path,
    prev: &std::path::Path,
    committed: &[&'static str],
    existed: &serde_json::Map<String, Value>,
) {
    for dom in committed.iter().rev() {
        let Some(tgt) = domain_target(data_dir, dom) else {
            continue;
        };
        let p = prev.join(format!("{dom}.bin"));
        if p.is_file() {
            match std::fs::read(&p) {
                Ok(b) => {
                    if let Err(e) = mh_core::atomic::atomic_bytes(&tgt, &b) {
                        tracing::error!(error = %e, domain = %dom, "快照回滚写入失败");
                    }
                }
                Err(e) => tracing::error!(error = %e, domain = %dom, "读快照回滚副本失败"),
            }
        } else {
            let was_absent = existed
                .get(*dom)
                .and_then(Value::as_bool)
                .map(|existed_before| !existed_before)
                .unwrap_or(false);
            if was_absent && tgt.is_file() {
                if let Err(e) = std::fs::remove_file(&tgt) {
                    tracing::error!(error = %e, domain = %dom, "回滚删除新建文件失败");
                }
            }
        }
    }
}

/// 回滚后若本次提交过 `bookIndex`，把内存里的书架索引也刷回磁盘当前内容
/// （`Index` 有内存缓存，不回刷会让后续读写用旧索引）。
fn reload_index_if_committed(state: &AppState, committed: &[&'static str]) {
    if !committed.iter().any(|d| *d == "bookIndex") {
        return;
    }
    let path = state.data_dir.join("index.json");
    if let Ok(raw) = std::fs::read(&path) {
        if let Ok(v) = serde_json::from_slice::<Value>(&raw) {
            if let Some(books) = v.get("books").and_then(Value::as_object) {
                if let Err(e) = state.index.replace_books(books.clone()) {
                    tracing::error!(error = %e, "回滚后刷新内存索引失败");
                }
            }
        }
    }
}

/// 提交失败回滚：磁盘还原 + 在 `store.write_lock` 临界区内重同步内存缓存，
/// 避免后续 save_config/set_progress 用旧内存把刚恢复的磁盘冲回去（阻断2）。
fn rollback_and_sync(
    state: &AppState,
    data_dir: &std::path::Path,
    prev: &std::path::Path,
    committed: &[&'static str],
    existed: &serde_json::Map<String, Value>,
) {
    state.store.with_write_lock(|| {
        // 纯文件操作：直接还原 prev（不走 save_config/set_progress，避免再次取 write_lock 死锁）
        rollback_domains(data_dir, prev, committed, existed);
        // 调用方已持 write_lock，本 helper 自身绝不再取 write_lock。
        state.store.reload_caches_from_disk_locked();
    });
    reload_index_if_committed(state, committed);
}

/// `anime.json` 域：必须走 `with_anime_write`（与保存进度共用同一 per-store 锁 + 锁内重读合并）。
fn apply_anime_domain(state: &AppState, merged: &Value) -> Result<usize, String> {
    let Some(an) = merged.get("anime").and_then(Value::as_object) else {
        return Ok(0);
    };
    let mut doc = an.clone();
    let cfg = state.store.config();
    resolve_anime_paths(state, &cfg, &mut doc);
    let count = doc.get("onlineWatch").and_then(Value::as_object).map(|m| m.len()).unwrap_or(0)
        + doc.get("watch").and_then(Value::as_object).map(|m| m.len()).unwrap_or(0);
    let data_dir = state.data_dir.clone();
    let d = Value::Object(doc);
    crate::anime_service::with_anime_write(&data_dir, move |cur| {
        cur.clear();
        if let Value::Object(m) = d {
            for (k, v) in m {
                cur.insert(k, v);
            }
        }
        Value::Null
    })
    .map_err(|e| format!("写 anime.json 失败：{e:?}"))?;
    Ok(count)
}

/// `animeOnline` 域：`online_write_guard` 同锁 + 严格读（坏文件拒绝覆盖）+ `write_online_doc`。
fn apply_anime_online_domain(state: &AppState, merged: &Value) -> Result<usize, String> {
    let Some(ao) = merged.get("animeOnline") else {
        return Ok(0);
    };
    let items = ao.get("items").and_then(Value::as_object).cloned().unwrap_or_default();
    let tombs = ao.get("tombstones").and_then(Value::as_object).cloned().unwrap_or_default();
    if items.is_empty() && tombs.is_empty() {
        return Ok(0);
    }
    let _g = crate::anime_online::online_write_guard();
    let (_ci, _ct, issue) = crate::anime_online::read_online_doc_strict(&state.data_dir);
    if let Some(i) = issue {
        return Err(format!("anime_online.json 读取异常（{}），拒绝覆盖", i.status));
    }
    crate::anime_online::write_online_doc(&state.data_dir, &items, &tombs)
        .map_err(|e| format!("写 anime_online.json 失败：{e}"))?;
    Ok(items.len())
}

fn apply_meta_domain(state: &AppState, merged: &Value) -> Result<usize, String> {
    let Some(bm) = merged.get("bookMeta").and_then(Value::as_object) else {
        return Ok(0);
    };
    if bm.is_empty() {
        return Ok(0);
    }
    let meta_path = state.data_dir.join("meta.json");
    atomic_json(&meta_path, &Value::Object(bm.clone()), Some(1))
        .map_err(|e| format!("写 meta.json 失败：{e}"))?;
    Ok(bm.len())
}

/// 提交单个域；返回变更条数，Err 表示该域失败（触发整体回滚）。
fn apply_domain(
    state: &AppState,
    dom: &str,
    merged: &Value,
    unseal_secret: Option<&str>,
) -> Result<usize, String> {
    match dom {
        "config" => Ok(apply_config_part(state, merged, unseal_secret)),
        "progress" => Ok(apply_progress_part(state, merged)),
        "anime" => apply_anime_domain(state, merged),
        "animeOnline" => apply_anime_online_domain(state, merged),
        "online" => {
            apply_online_part(state, merged, unseal_secret);
            Ok(1)
        }
        "meta" => apply_meta_domain(state, merged),
        "bookIndex" => Ok(apply_book_index_part(state, merged)),
        _ => Ok(0),
    }
}

/// 快照暂存的公共暂存步骤被抽出，避免 `apply_snapshot_tx` 超过单函数行数上限。
#[allow(clippy::too_many_arguments)]
fn stage_prev_files(
    data: &std::path::Path,
    domains: &[&'static str],
    prev: &std::path::Path,
    fail_stage: Option<usize>,
) -> Result<(), (String, String)> {
    for (i, dom) in domains.iter().enumerate() {
        if fail_stage == Some(i) {
            return Err((dom.to_string(), "注入 staging 失败".into()));
        }
        if let Some(tgt) = domain_target(data, dom) {
            if tgt.is_file() {
                let b = std::fs::read(&tgt)
                    .map_err(|e| (dom.to_string(), format!("读账本失败：{e}")))?;
                std::fs::write(prev.join(format!("{dom}.bin")), &b)
                    .map_err(|e| (dom.to_string(), format!("写暂存失败：{e}")))?;
            }
        }
    }
    Ok(())
}

/// 将合并后的快照安全落盘（DS-21：staging + manifest 事务，全成功才提交）。
///
/// 保持旧签名/返回 `ApplyReport` 不变（白名单外调用者不动）。真实落地：
/// ①先 `recover_sync_apply` 处理遗留未完成事务；②把所有待写域的**当前内容**暂存到
/// `data/.sync-staging-<id>/prev/`；③写 `sync_apply_manifest.json`（staging→committing）；
/// ④逐域提交（写前已留快照，任一失败逆序还原），成功后 manifest=done、清理暂存。
/// 失败返回零变更的 `ApplyReport`（不改账本、不宣称成功），并落 tracing/manifest errors。
pub fn apply_snapshot(state: &AppState, merged: &Value, unseal_secret: Option<&str>) -> ApplyReport {
    apply_snapshot_tx(state, merged, unseal_secret, None, None)
}

#[allow(clippy::too_many_arguments)]
fn apply_snapshot_tx(
    state: &AppState,
    merged: &Value,
    unseal_secret: Option<&str>,
    fail_stage: Option<usize>,
    fail_commit: Option<usize>,
) -> ApplyReport {
    let mut rep = ApplyReport::default();
    let data = state.data_dir.clone();
    // 先恢复上次中途崩溃遗留的事务
    let _ = recover_sync_apply(&data);
    let domains = merged_domains(merged);
    if domains.is_empty() {
        return rep;
    }
    let id = format!("{}-{}", std::process::id(), sync_seq());
    let staging = data.join(format!(".sync-staging-{id}"));
    let prev = staging.join("prev");
    if let Err(e) = std::fs::create_dir_all(&prev) {
        tracing::error!(error = %e, "建快照暂存目录失败");
        return rep;
    }
    let rev = merged.get("updatedAt").cloned().unwrap_or(Value::Null);
    // 记录每个域“提交前是否原本存在”（= 是否已把 prev 暂存），供恢复时区分
    // “有 prev 可还原 / 明确新建可删除 / 情况不明需保守保留”。
    let mut existed = serde_json::Map::new();
    for dom in &domains {
        let ex = domain_target(&data, dom).map(|t| t.is_file()).unwrap_or(false);
        existed.insert((*dom).to_string(), json!(ex));
    }
    let manifest = json!({
        "applyId": id, "rev": rev, "domains": domains,
        "state": "staging", "errors": [], "committed": [],
        "existed": Value::Object(existed.clone()),
        "staging": staging.to_string_lossy(), "at": mh_core::clock::now_secs_f64(),
    });
    write_manifest(&data, &manifest);

    // ① 暂存：逐域把**当前**内容写进 prev（staging 阶段，尚未改动正式文件）
    if let Err((dom, reason)) = stage_prev_files(&data, &domains, &prev, fail_stage) {
        tracing::error!(domain = %dom, reason = %reason, "快照暂存失败");
        // 先写最终 manifest（rolled_back），再清理临时目录；删目录失败也不改 manifest。
        manifest_rollback(
            &data,
            manifest.clone(),
            json!([{"domain": dom, "stage": "staging", "reason": reason}]),
        );
        remove_dir_quiet(&staging);
        return rep;
    }

    // ② 提交：state=committing，逐域写；每成功一域就原子更新 manifest 记录已提交域。
    let mut m2 = manifest.clone();
    m2["state"] = json!("committing");
    write_manifest(&data, &m2);
    let mut committed: Vec<&'static str> = Vec::new();
    for (i, dom) in domains.iter().enumerate() {
        if fail_commit == Some(i) {
            // 回滚磁盘 + 在写锁临界区内重同步内存（config/progress/index）
            rollback_and_sync(state, &data, &prev, &committed, &existed);
            // 先写最终 manifest（rolled_back），再清理临时目录
            manifest_rollback(
                &data,
                manifest.clone(),
                json!([{"domain": dom, "stage": "commit", "reason": "注入提交失败"}]),
            );
            remove_dir_quiet(&staging);
            return rep;
        }
        match apply_domain(state, dom, merged, unseal_secret) {
            Ok(n) => {
                committed.push(dom);
                // 逐域原子写 manifest：崩溃后恢复只回滚“记录为已提交”的域。
                let mut mc = m2.clone();
                mc["committed"] = json!(committed);
                write_manifest(&data, &mc);
                m2 = mc;
                match *dom {
                    "config" => rep.config_keys = n,
                    "progress" => rep.progress_count = n,
                    "anime" => rep.anime_count = n,
                    "bookIndex" => rep.book_count = n,
                    _ => {}
                }
            }
            Err(e) => {
                tracing::error!(error = %e, domain = %dom, "快照域提交失败，回滚");
                rollback_and_sync(state, &data, &prev, &committed, &existed);
                manifest_rollback(
                    &data,
                    manifest.clone(),
                    json!([{"domain": dom, "stage": "commit", "reason": e}]),
                );
                remove_dir_quiet(&staging);
                return rep;
            }
        }
    }

    // ③ 成功：记 changed_domains（去重）、manifest=done、**再**清理暂存
    for dom in &domains {
        let label = domain_label(dom);
        if !rep.changed_domains.contains(&label) {
            rep.changed_domains.push(label);
        }
    }
    let mut m3 = manifest.clone();
    m3["state"] = json!("done");
    m3["errors"] = json!([]);
    m3["committed"] = json!(domains);
    write_manifest(&data, &m3);
    remove_dir_quiet(&staging);
    rep
}

/// 启动/入口恢复：处理上次快照提交中途崩溃遗留的事务（幂等）。
///
/// - `staging`：**绝不碰正式文件**，只清理临时 staging/prev 目录并结束 manifest；
/// - `committing`：只回滚 manifest 记录为 `committed` 的域：
///     · prev 存在 → 还原 prev；
///     · prev 缺失但 `existed[dom]==false`（明确提交前不存在）→ 删除该域目标；
///     · prev 缺失且未明确记录“提交前不存在”→ **保守保留，绝不删正式目标**；
/// - `done`/`rolled_back`：直接返回，不重复处理。
pub fn recover_sync_apply(data_dir: &std::path::Path) -> Value {
    let mp = manifest_path(data_dir);
    let Ok(raw) = std::fs::read(&mp) else {
        return json!({"ok": true, "recovered": false, "reason": "无 manifest"});
    };
    let Ok(mut man) = serde_json::from_slice::<Value>(&raw) else {
        return json!({"ok": false, "recovered": false, "reason": "manifest 解析失败"});
    };
    let state = man.get("state").and_then(Value::as_str).unwrap_or("").to_string();
    if state == "done" || state == "rolled_back" {
        return json!({"ok": true, "recovered": false, "state": state});
    }
    let staging = man
        .get("staging")
        .and_then(Value::as_str)
        .map(std::path::PathBuf::from);
    let domains: Vec<String> = man
        .get("domains")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();

    // staging 阶段崩溃：正式文件一个都没动，只清临时目录，不还原/不删除正式文件。
    if state == "staging" {
        if let Some(stg) = &staging {
            remove_dir_quiet(stg);
        }
        man["state"] = json!("rolled_back");
        man["errors"] = json!([]);
        write_manifest(data_dir, &man);
        return json!({"ok": true, "recovered": true, "restored": [], "reason": "staging cleaned"});
    }

    // committing：只回滚已提交域。
    let committed: Vec<String> = man
        .get("committed")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        // 旧 manifest 无 committed 字段：按全部 domains 视为已提交（兼容旧行为），
        // 但下方“prev 缺失且未明确是否新建”的分支会保护不误删。
        .unwrap_or_else(|| domains.clone());
    let existed = man.get("existed").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut restored: Vec<String> = Vec::new();
    if let Some(stg) = &staging {
        let prev_dir = stg.join("prev");
        for dom in &committed {
            let Some(tgt) = domain_target(data_dir, dom) else {
                continue;
            };
            let p = prev_dir.join(format!("{dom}.bin"));
            if p.is_file() {
                if let Ok(b) = std::fs::read(&p) {
                    if mh_core::atomic::atomic_bytes(&tgt, &b).is_ok() {
                        restored.push(dom.clone());
                    }
                }
            } else {
                let was_absent = existed
                    .get(dom.as_str())
                    .and_then(Value::as_bool)
                    .map(|existed_before| !existed_before)
                    .unwrap_or(false);
                if was_absent && tgt.is_file() && std::fs::remove_file(&tgt).is_ok() {
                    restored.push(dom.clone());
                }
            }
        }
    }
    if let Some(stg) = &staging {
        remove_dir_quiet(stg);
    }
    man["state"] = json!("rolled_back");
    man["errors"] = json!(restored);
    write_manifest(data_dir, &man);
    json!({"ok": true, "recovered": true, "restored": restored})
}

/// 兼容旧版导出快照（仅含 `animeWatch`/`animeLocal`/`animeSeen` 或旧版 `animeOnline` 数组）。
pub fn normalize_incoming_snapshot(raw: &Value) -> Value {
    let mut doc = raw.as_object().cloned().unwrap_or_default();
    if !doc.contains_key("anime") && (doc.contains_key("animeWatch") || doc.contains_key("animeLocal") || doc.contains_key("animeSeen")) {
        let mut an = Map::new();
        if let Some(v) = doc.get("animeWatch") {
            an.insert("onlineWatch".into(), v.clone());
        }
        if let Some(v) = doc.get("animeLocal") {
            an.insert("watch".into(), v.clone());
        }
        if let Some(v) = doc.get("animeSeen") {
            an.insert("seen".into(), v.clone());
        }
        doc.insert("anime".into(), Value::Object(an));
    }
    if let Some(Value::Array(arr)) = doc.get("animeOnline").cloned() {
        let mut items = Map::new();
        for it in arr {
            let name = s(it.get("name"));
            let k = if !name.is_empty() { anime::name_key(&name) } else { s(it.get("id")) };
            if !k.is_empty() {
                items.insert(k, it);
            }
        }
        doc.insert("animeOnline".into(), json!({ "items": items, "tombstones": {} }));
    }
    Value::Object(doc)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn merge_respects_tombstones_and_drives_isolation() {
        let local = json!({
            "updatedAt": 1000,
            "config": { "look": {"tone": "dark"}, "mangaRoot": "D:/Manga" },
            "progress": {
                "progress": {
                    "b1": { "page": 12, "total": 40, "at": "2026-12-14T08:00:00Z", "relKey": "rel:sci/book1" }
                },
                "readerMode": "scroll"
            },
            "anime": {
                "onlineWatch": { "frieren": { "ep": 5, "pos": 100.0, "duration": 1440.0, "done": false, "at": "2026-12-14T08:00:00Z" } }
            },
            "animeOnline": {
                "items": {},
                "tombstones": { "removed_show": { "deleted_at": 2000.0 } }
            }
        });
        let remote = json!({
            "updatedAt": 900,
            "config": { "look": {"tone": "light"}, "mangaRoot": "E:/Other", "animeQuarters": true },
            "progress": {
                "progress": {
                    "b2": { "page": 30, "total": 50, "at": "2026-12-14T09:00:00Z", "relKey": "rel:sci/book2" }
                },
                "readerMode": "dbl-rtl"
            },
            "anime": {
                "onlineWatch": { "apothecary": { "ep": 3, "pos": 200.0, "duration": 1440.0, "done": false, "at": "2026-12-14T09:00:00Z" } }
            },
            "animeOnline": {
                "items": {
                    "removed_show": { "name": "Removed Show", "ts": 1500.0 },
                    "new_show": { "name": "New Show", "ts": 1800.0 }
                },
                "tombstones": {}
            }
        });

        let merged = merge_snapshots(&local, &remote);
        // 两台电脑各自看的书/番剧都保留（禁止整表覆盖）
        assert_eq!(merged["progress"]["progress"]["b1"]["page"], 12);
        assert_eq!(merged["progress"]["progress"]["b2"]["page"], 30);
        assert_eq!(merged["anime"]["onlineWatch"]["frieren"]["ep"], 5);
        assert_eq!(merged["anime"]["onlineWatch"]["apothecary"]["ep"], 3);
        // 墓碑阻止离线端复活已删在线番，同时保留远端新增
        assert!(merged["animeOnline"]["items"].get("removed_show").is_none());
        assert!(merged["animeOnline"]["items"].get("new_show").is_some());
        // 本机路径被过滤，便携配置被合并
        assert!(merged["config"].get("mangaRoot").is_none());
        assert_eq!(merged["config"]["animeQuarters"], true);
    }

    #[test]
    fn credentials_sealed_inside_snapshot_and_unsealed_on_apply() {
        let dir = std::env::temp_dir().join(format!("mh-snap-seal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let st = crate::state::AppState::new(PathBuf::from("web"), dir.clone(), std::sync::Arc::new(crate::host::NullHost));
        let mut patch = Map::new();
        patch.insert("mangaRoot".into(), json!("D:/LocalManga"));
        patch.insert("webdavMounts".into(), json!([{"id": "wd1", "name": "NAS", "url": "https://nas/dav", "username": "u", "password": "secret-password"}]));
        st.store.save_config(&patch);

        let snap = build_snapshot(&st, Some("shared-cloud-secret"));
        let pw_in_snap = snap["config"]["webdavMounts"][0]["password"].as_str().unwrap();
        assert!(pw_in_snap.starts_with("enc:sync1:"), "云端快照里必须是密文：{pw_in_snap}");
        assert!(!pw_in_snap.contains("secret-password"));
        assert!(snap["config"].get("mangaRoot").is_none(), "绝不导出本机盘符目录");

        // 另一台电脑用同密钥导入，但保留自己的 mangaRoot
        let dir2 = std::env::temp_dir().join(format!("mh-snap-seal2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir2);
        std::fs::create_dir_all(&dir2).unwrap();
        let st2 = crate::state::AppState::new(PathBuf::from("web"), dir2.clone(), std::sync::Arc::new(crate::host::NullHost));
        let mut p2 = Map::new();
        p2.insert("mangaRoot".into(), json!("E:/SecondPcManga"));
        st2.store.save_config(&p2);

        apply_snapshot(&st2, &snap, Some("shared-cloud-secret"));
        let cfg2 = st2.store.config();
        assert_eq!(cfg2["mangaRoot"], "E:/SecondPcManga", "本机盘符不被覆盖");
        assert_eq!(cfg2["webdavMounts"][0]["password"], "secret-password", "可跨机解密还原密码");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }
}


#[cfg(test)]
mod algebra_parity_tests {
    use super::*;
    use std::path::Path;
    use serde_json::json;

    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            self.0 >> 32
        }
        fn idx(&mut self, n: usize) -> usize { (self.next() as usize) % n }
    }

    fn sample_val(lcg: &mut Lcg, t0: u64) -> Value {
        let ts = t0 + lcg.idx(4) as u64 * 60_000;
        let at_iso = format!("2026-12-{}", 10 + lcg.idx(5),);
        let v = lcg.idx(6);
        match v {
            0 => json!({"page": lcg.idx(50), "total": 40, "at": at_iso, "ts": ts}),
            1 => json!({"pos": lcg.idx(1800), "duration": 1200, "ep": lcg.idx(5), "done": lcg.idx(2) == 0, "at": ts}),
            2 => json!(ts),
            3 => json!(format!("val-{}", lcg.idx(3))),
            _ => json!(lcg.idx(2) == 1),
        }
    }

    fn make_snapshot(lcg: &mut Lcg, tag: usize) -> Value {
        let base_t = 1_750_000_000_000u64 + tag as u64 * 3_600_000;
        let mut cfg = Map::new();
        for k in ["startTab", "readingPref", "archiveMode"] {
            if lcg.idx(3) != 0 { cfg.insert(k.into(), sample_val(lcg, base_t)); }
        }
        cfg.insert("webdavMounts".into(), json!([
            {"id": "w1", "url": "https://dav.example", "username": format!("u{}", lcg.idx(2)), "password": if lcg.idx(2) == 0 { "pw1" } else { "" }},
            {"id": "w2", "url": "https://dav2.example", "password": "pw2"}
        ]));
        let mut pmap = Map::new();
        for i in 0..6 {
            if lcg.idx(2) == 0 {
                pmap.insert(format!("b{i}"), sample_val(lcg, base_t + 1000 * i as u64));
            }
        }
        let mut tombs = Map::new();
        tombs.insert("gone1".into(), json!({"deleted_at": base_t + lcg.idx(3) as u64 * 60000}));
        let mut items = Map::new();
        items.insert("k1".into(), json!({"name": "Title A", "ts": base_t + lcg.idx(5) as u64 * 60000}));
        items.insert("k2".into(), json!({"name": "Title B", "ts": base_t}));
        let mut book_index = Map::new();
        for i in 0..3 {
            let mut e = json!({"path": format!("cloud:/main/c{i}"), "title": format!("Book {i}")});
            if lcg.idx(2) == 1 {
                e["pageFiles"] = json!({"p1": {"size": 100}});
            }
            book_index.insert(format!("c{i}"), e);
        }
        let mut doc = json!({
            "version": 2, "schemaVersion": 2, "app": "manganest",
            "updatedAt": base_t + (tag as u64 * 10_000),
            "config": Value::Object(cfg),
            "progress": {"progress": Value::Object(pmap), "readerMode": if lcg.idx(2) == 0 { "vertical" } else { "dbl-rtl" }},
            "anime": {
                "onlineWatch": {"g1": sample_val(lcg, base_t), "g2": sample_val(lcg, base_t)},
                "watch": {"w1": sample_val(lcg, base_t)},
                "seen": {"s1": base_t + lcg.idx(5) as u64 * 1000},
                "seriesDone": {"s1": true},
            },
            "animeOnline": {"items": Value::Object(items), "tombstones": Value::Object(tombs)},
            "online": {
                "favs": {"f1": {"title": "F", "ts": base_t + lcg.idx(4) as u64 * 10000}},
                "favDeleted": {"f2": {"deleted_at": base_t}},
                "kv": {"srcA": {"tokenNote": format!("kv-{}", tag)}},
                "repos": [{"url": "https://r.example/a"}],
                "installed": ["copy_manga"]
            },
            "bookMeta": {"b1": {"tags": format!("t{}", tag)}},
            "bookIndex": Value::Object(book_index),
        });
        // 随机抽掉某些分区，覆盖“远端缺失 = 保持不变”语义
        if lcg.idx(4) == 0 { doc.as_object_mut().unwrap().remove("anime"); }
        if lcg.idx(5) == 0 { doc.as_object_mut().unwrap().remove("online"); }
        if lcg.idx(6) == 0 { doc.as_object_mut().unwrap().remove("bookIndex"); }
        doc
    }

    #[test]
    fn rust_and_js_merges_are_commutative_idempotent_and_identical() {
        let mut lcg = Lcg(20261223);
        let mut cases = Vec::new();
        for i in 0..40 {
            cases.push(json!({"local": make_snapshot(&mut lcg, i), "remote": make_snapshot(&mut lcg, i + 1)}));
        }
        cases.push(json!({"local": {"progress": {"progress": {"f1": {"page": 3, "pos": 372.5, "at": "2026-12-01T00:00:00Z"}}}}, "remote": {"progress": {"progress": {"f1": {"page": 5, "pos": 100.25, "at": "2026-12-01T00:00:01Z"}}}}}));
        let dir = std::env::temp_dir().join(format!("mh-sync-parity-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let in_p = dir.join("in.json");
        let out_p = dir.join("out.json");
        std::fs::write(&in_p, serde_json::to_vec(&json!({"cases": cases})).unwrap()).unwrap();

        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../tools/sync_merge_parity.mjs");
        assert!(script.is_file(), "parity runner missing: {}", script.display());
        let st = std::process::Command::new("node")
            .arg(&script)
            .arg(&in_p)
            .arg(&out_p)
            .status()
            .expect("spawn node for parity test（CI 与本机均需 Node）");
        assert!(st.success(), "node parity runner failed: {st}");

        let js_out: Value = serde_json::from_slice(&std::fs::read(&out_p).unwrap()).unwrap();
        let js_cases = js_out.as_array().unwrap();
        assert_eq!(js_cases.len(), cases.len());

        for (i, pair) in cases.iter().enumerate() {
            let l = normalize_incoming_snapshot(&pair["local"]);
            let r = normalize_incoming_snapshot(&pair["remote"]);
            let rab = merge_snapshots(&l, &r);
            let rba = merge_snapshots(&r, &l);
            let rabb = merge_snapshots(&rab, &r);
            if semantic_canon(&rab) != semantic_canon(&rba) {
                for sec in ["config", "progress", "anime", "animeOnline", "online", "bookMeta", "bookIndex"] {
                    let sa = canon_val(&rab[sec]);
                    let sb = canon_val(&rba[sec]);
                    if sa != sb {
                        panic!("case {i} 交换律失败 section={sec}\nlocal={}\nremote={}\nab={}\nba={}", canon_val(&l), canon_val(&r), sa, sb);
                    }
                }
            }
            if semantic_canon(&rab) != semantic_canon(&rabb) {
                panic!("idempotence case {i} w1: l={} r={} rab={} rabb={}", canon_val(&l["anime"]["watch"]["w1"]), canon_val(&r["anime"]["watch"]["w1"]), canon_val(&rab["anime"]["watch"]["w1"]), canon_val(&rabb["anime"]["watch"]["w1"]));
            }

            let js_ab = &js_cases[i]["ab"];
            let js_ba = &js_cases[i]["ba"];
            assert_eq!(semantic_canon(js_ab), semantic_canon(js_ba), "case {i} JS 交换律失败");
            assert_eq!(semantic_canon(&rab), semantic_canon(js_ab),
                "case {i} Rust 与 JS 合并结果不一致\nrust={}\njs={}", canon_val(&rab), canon_val(js_ab));
        }
        // 被裁剪 pageFiles 的字段绝不能覆盖本地已有的 pageFiles
        let full = json!({"bookIndex": {"c1": {"path": "cloud:/main/c1", "pageFiles": {"a": 1}}}});
        let slim = json!({"bookIndex": {"c1": {"path": "cloud:/main/c1"}}});
        let m1 = merge_snapshots(&full, &slim);
        assert!(m1["bookIndex"]["c1"].get("pageFiles").is_some(), "裁剪缺失字段不得删本地 pageFiles");
        assert_eq!(semantic_canon(&m1), semantic_canon(&merge_snapshots(&slim, &full)));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// DS-21：跨文件快照 staging + manifest 事务（回滚 / 零改动 / 崩溃恢复）。
#[cfg(test)]
mod tx_tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Arc;

    fn mk_state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("mh-tx-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), br#"{"mangaRoot":"D:/lib","startTab":"home"}"#).unwrap();
        std::fs::write(dir.join("index.json"), br#"{"books":{}}"#).unwrap();
        std::fs::write(dir.join("progress.json"), br#"{"progress":{}}"#).unwrap();
        let st = crate::state::AppState::new(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(crate::host::NullHost),
        );
        (st, dir)
    }

    fn rd(p: &std::path::Path) -> Vec<u8> {
        std::fs::read(p).unwrap_or_default()
    }

    fn no_staging(dir: &std::path::Path) -> bool {
        std::fs::read_dir(dir)
            .map(|rd| {
                !rd.flatten()
                    .any(|e| e.file_name().to_string_lossy().starts_with(".sync-staging"))
            })
            .unwrap_or(true)
    }

    #[test]
    fn apply_snapshot_staging_failure_changes_nothing() {
        let (st, dir) = mk_state("stage-fail");
        let merged = json!({
            "config": {"startTab": "reader"},
            "progress": {"progress": {"b1": {"page": 5, "total": 10}}},
            "anime": {"watch": {"a": {"pos": 1.0}}, "seen": {}}
        });
        let before_conf = rd(&dir.join("config.json"));
        let before_prog = rd(&dir.join("progress.json"));
        // staging 阶段第 2 个域（progress）失败 → 正式文件零改动
        let rep = apply_snapshot_tx(&st, &merged, None, Some(1), None);
        assert!(rep.changed_domains.is_empty(), "失败必须零变更：{rep:?}");
        assert_eq!(rd(&dir.join("config.json")), before_conf, "config 不得改");
        assert_eq!(rd(&dir.join("progress.json")), before_prog, "progress 不得改");
        assert!(!dir.join("anime.json").exists(), "anime.json 不得被建");
        assert!(no_staging(&dir), "不得残留 .sync-staging 目录");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_snapshot_partial_failure_rolls_back() {
        let (st, dir) = mk_state("partial");
        let merged = json!({
            "config": {"startTab": "reader"},
            "progress": {"progress": {"b1": {"page": 7, "total": 10}}},
            "anime": {"watch": {"a": {"pos": 2.0}}, "seen": {}}
        });
        let before_conf = rd(&dir.join("config.json"));
        let before_prog = rd(&dir.join("progress.json"));
        // 提交第 3 个域（anime）时失败 → 前两个（config/progress）已写，应回滚
        let rep = apply_snapshot_tx(&st, &merged, None, None, Some(2));
        assert!(rep.changed_domains.is_empty(), "失败必须零变更：{rep:?}");
        assert_eq!(rd(&dir.join("config.json")), before_conf, "config 应回滚到原值");
        assert_eq!(rd(&dir.join("progress.json")), before_prog, "progress 应回滚到原值");
        assert!(!dir.join("anime.json").exists(), "失败点 anime 不得残留");
        assert!(no_staging(&dir), "不得残留 .sync-staging 目录");
        // manifest 标记为失败
        let man: Value =
            serde_json::from_slice(&rd(&dir.join("sync_apply_manifest.json"))).unwrap();
        assert_eq!(man["state"], "rolled_back", "{man}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_snapshot_commit_failure_rolls_back_with_prev() {
        let (st, dir) = mk_state("commit-fail");
        let merged = json!({
            "config": {"startTab": "reader"},
            "progress": {"progress": {"b1": {"page": 9, "total": 12}}},
            "anime": {"watch": {"a": {"pos": 3.0}}, "seen": {}},
            "bookMeta": {"b1": {"tags": "x"}},
            "bookIndex": {"c1": {"path": "cloud:/main/c1"}}
        });
        let before_conf = rd(&dir.join("config.json"));
        let before_prog = rd(&dir.join("progress.json"));
        // domains 顺序：config,progress,anime,meta,bookIndex；第 4 个（meta）失败
        let rep = apply_snapshot_tx(&st, &merged, None, None, Some(3));
        assert!(rep.changed_domains.is_empty(), "{rep:?}");
        assert_eq!(rd(&dir.join("config.json")), before_conf, "config 应还原");
        assert_eq!(rd(&dir.join("progress.json")), before_prog, "progress 应还原");
        assert!(!dir.join("meta.json").exists(), "失败点 meta 不得被建");
        assert!(no_staging(&dir));
        let man: Value =
            serde_json::from_slice(&rd(&dir.join("sync_apply_manifest.json"))).unwrap();
        assert_eq!(man["state"], "rolled_back", "{man}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_snapshot_crash_recovery_manifest_committing() {
        let dir = std::env::temp_dir().join(format!("mh-tx-crash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 模拟中途提交崩溃：正式文件已是"新值"，staging/prev 里是"旧值"，manifest=committing
        std::fs::write(dir.join("config.json"), br#"{"v":"NEW"}"#).unwrap();
        let staging = dir.join(".sync-staging-crash");
        let prev = staging.join("prev");
        std::fs::create_dir_all(&prev).unwrap();
        std::fs::write(prev.join("config.bin"), br#"{"v":"OLD"}"#).unwrap();
        let man = json!({
            "applyId": "crash", "rev": null, "domains": ["config"],
            "state": "committing", "errors": [],
            "staging": staging.to_string_lossy(),
        });
        std::fs::write(
            dir.join("sync_apply_manifest.json"),
            serde_json::to_vec(&man).unwrap(),
        )
        .unwrap();

        let r = recover_sync_apply(&dir);
        assert_eq!(r["recovered"], true, "{r}");
        assert_eq!(
            std::fs::read_to_string(dir.join("config.json")).unwrap(),
            r#"{"v":"OLD"}"#,
            "崩溃恢复应回滚到提交前内容"
        );
        let man2: Value =
            serde_json::from_slice(&std::fs::read(dir.join("sync_apply_manifest.json")).unwrap())
                .unwrap();
        assert_eq!(man2["state"], "rolled_back", "{man2}");
        assert!(!staging.exists(), "恢复后应清理暂存目录");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recover_staging_state_keeps_formal_files() {
        let dir = std::env::temp_dir().join(format!("mh-tx-staging-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), br#"{"v":"CURRENT"}"#).unwrap();
        std::fs::write(dir.join("anime.json"), br#"{"v":"ANIME"}"#).unwrap();
        let staging = dir.join(".sync-staging-crash");
        let prev = staging.join("prev");
        std::fs::create_dir_all(&prev).unwrap();
        std::fs::write(prev.join("config.bin"), br#"{"v":"OLD"}"#).unwrap();
        let man = json!({
            "applyId": "crash", "rev": null, "domains": ["config", "anime"],
            "state": "staging", "errors": [], "committed": [],
            "existed": {"config": true, "anime": true},
            "staging": staging.to_string_lossy(),
        });
        std::fs::write(dir.join("sync_apply_manifest.json"), serde_json::to_vec(&man).unwrap()).unwrap();

        let r = recover_sync_apply(&dir);
        assert_eq!(r["recovered"], true, "{r}");
        // staging 阶段正式文件一个都没动：绝不覆盖、绝不删除
        assert_eq!(std::fs::read_to_string(dir.join("config.json")).unwrap(), r#"{"v":"CURRENT"}"#, "staging 恢复不得覆盖正式 config");
        assert_eq!(std::fs::read_to_string(dir.join("anime.json")).unwrap(), r#"{"v":"ANIME"}"#, "staging 恢复绝不得删除已提交账本");
        assert!(!staging.exists(), "临时目录应清理");
        let man2: Value = serde_json::from_slice(&std::fs::read(dir.join("sync_apply_manifest.json")).unwrap()).unwrap();
        assert_eq!(man2["state"], "rolled_back", "{man2}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recover_committing_only_rolls_back_committed_and_preserves_unrecorded() {
        let dir = std::env::temp_dir().join(format!("mh-tx-committing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), br#"{"v":"NEW"}"#).unwrap();
        std::fs::write(dir.join("anime.json"), br#"{"v":"ANIME_NEW"}"#).unwrap();
        std::fs::write(dir.join("progress.json"), br#"{"v":"PROG_NEW"}"#).unwrap();
        let staging = dir.join(".sync-staging-cmt");
        let prev = staging.join("prev");
        std::fs::create_dir_all(&prev).unwrap();
        std::fs::write(prev.join("config.bin"), br#"{"v":"OLD"}"#).unwrap();
        let man = json!({
            "applyId": "cmt", "rev": null, "domains": ["config", "anime", "progress", "meta"],
            "state": "committing", "errors": [],
            "committed": ["config", "anime", "progress"],
            // anime 明确记录“提交前不存在”；progress 未记录（情况不明）
            "existed": {"config": true, "anime": false},
            "staging": staging.to_string_lossy(),
        });
        std::fs::write(dir.join("sync_apply_manifest.json"), serde_json::to_vec(&man).unwrap()).unwrap();

        let r = recover_sync_apply(&dir);
        assert_eq!(r["recovered"], true, "{r}");
        // 有 prev 的 config → 还原
        assert_eq!(std::fs::read_to_string(dir.join("config.json")).unwrap(), r#"{"v":"OLD"}"#, "有 prev 已提交域应还原");
        // anime 明确提交前不存在、无 prev → 删除
        assert!(!dir.join("anime.json").exists(), "明确新建的已提交域应删除");
        // progress 无 prev 且未记录“提交前不存在”→ 保守保留（绝不删空）
        assert_eq!(std::fs::read_to_string(dir.join("progress.json")).unwrap(), r#"{"v":"PROG_NEW"}"#, "无 prev 且未明确可删的域必须保留");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recover_done_state_does_not_touch_formal_files() {
        let dir = std::env::temp_dir().join(format!("mh-tx-done-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), br#"{"v":"FINAL"}"#).unwrap();
        let staging = dir.join(".sync-staging-done");
        let prev = staging.join("prev");
        std::fs::create_dir_all(&prev).unwrap();
        std::fs::write(prev.join("config.bin"), br#"{"v":"OLD"}"#).unwrap();
        let man = json!({
            "applyId": "done", "rev": null, "domains": ["config"],
            "state": "done", "errors": [], "committed": ["config"],
            "existed": {"config": true},
            "staging": staging.to_string_lossy(),
        });
        std::fs::write(dir.join("sync_apply_manifest.json"), serde_json::to_vec(&man).unwrap()).unwrap();

        let r = recover_sync_apply(&dir);
        assert_eq!(r["recovered"], false, "done 状态不重复恢复：{r}");
        assert_eq!(std::fs::read_to_string(dir.join("config.json")).unwrap(), r#"{"v":"FINAL"}"#, "done 残留临时目录时绝不回滚正式文件");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 阻断2：提交失败回滚后，不仅磁盘恢复原值，Store 内存快照也应为原值；
    /// 随后再保存其它键不得把回滚数据冲回去。
    #[test]
    fn commit_failure_rolls_back_and_resyncs_store_memory() {
        let (st, dir) = mk_state("mem-resync");
        let merged = json!({
            "config": {"startTab": "reader"},
            "progress": {"progress": {"b1": {"page": 5, "total": 10}}},
            "anime": {"watch": {"a": {"pos": 1.0}}, "seen": {}}
        });
        let before_conf = rd(&dir.join("config.json"));
        let before_prog = rd(&dir.join("progress.json"));
        // domains 顺序 config,progress,anime；第 3 个（anime, idx=2）提交前注入失败
        let rep = apply_snapshot_tx(&st, &merged, None, None, Some(2));
        assert!(rep.changed_domains.is_empty(), "{rep:?}");
        assert_eq!(rd(&dir.join("config.json")), before_conf, "config 磁盘应回滚");
        assert_eq!(rd(&dir.join("progress.json")), before_prog, "progress 磁盘应回滚");
        // 内存快照（未显式重载）也应为原值
        let mem_cfg = st.store.config();
        assert_eq!(mem_cfg["mangaRoot"], json!("D:/lib"), "内存 config 应为原值：{mem_cfg:?}");
        assert_ne!(mem_cfg["startTab"], json!("reader"), "内存 config 不得残留提交期新值：{mem_cfg:?}");
        let mem_pg = st.store.progress();
        assert!(
            mem_pg["progress"].as_object().map(|m| m.is_empty()).unwrap_or(false),
            "内存 progress 应回滚为空：{mem_pg}"
        );
        // 随后保存其它键，不得把回滚数据冲回去
        let mut patch = Map::new();
        patch.insert("newKey".into(), json!("v"));
        st.store.save_config(&patch);
        let disk: Value = serde_json::from_slice(&std::fs::read(dir.join("config.json")).unwrap()).unwrap();
        assert_ne!(disk["startTab"], json!("reader"), "再保存其它键不得把回滚数据冲回：{disk}");
        assert_eq!(disk["mangaRoot"], json!("D:/lib"), "{disk}");
        assert_eq!(disk["newKey"], json!("v"), "{disk}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
