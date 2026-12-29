use super::*;

fn pick_progress_winner<'a>(a: &'a Value, b: &'a Value) -> &'a Value {
    let ep_a = a.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let ep_b = b.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let pos_a = a.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let pos_b = b.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_a = a.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_b = b.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let done_a = is_ep_done(pos_a, dur_a, a.get("done").and_then(Value::as_bool).unwrap_or(false));
    let done_b = is_ep_done(pos_b, dur_b, b.get("done").and_then(Value::as_bool).unwrap_or(false));
    let b_further = ep_b > ep_a
        || (ep_b == ep_a && done_b && !done_a)
        || (ep_b == ep_a && done_b == done_a && pos_b > pos_a);
    let a_further = ep_a > ep_b
        || (ep_a == ep_b && done_a && !done_b)
        || (ep_a == ep_b && done_a == done_b && pos_a > pos_b);
    if b_further && !a_further {
        b
    } else if a_further && !b_further {
        a
    } else if time_later(a, b) {
        a
    } else {
        b
    }
}

pub(super) fn merge_online_watch_entry(a: &Value, b: &Value) -> Value {
    if !a.is_object() && !b.is_object() {
        return pick_pref_val(a, b, 0.0, 0.0);
    }
    let empty = Value::Object(Map::new());
    let ao = if a.is_object() { a } else { &empty };
    let bo = if b.is_object() { b } else { &empty };
    let base = pick_progress_winner(ao, bo);
    let mut out = base.as_object().cloned().unwrap_or_default();
    let mut eps = ao.get("eps").and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(r_eps) = bo.get("eps").and_then(Value::as_object) {
        for (ek, ev) in r_eps {
            let next = match eps.get(ek) {
                Some(lv) => merge_local_watch_entry(lv, ev),
                None => ev.clone(),
            };
            eps.insert(ek.clone(), next);
        }
    }
    if !eps.is_empty() || ao.get("eps").is_some() || bo.get("eps").is_some() {
        if !eps.is_empty() || out.contains_key("eps") {
            out.insert("eps".into(), Value::Object(eps));
        }
    }
    let ep_a = ao.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let ep_b = bo.get("ep").and_then(Value::as_u64).unwrap_or(0);
    if ep_a == ep_b {
        let pos_a = ao.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
        let pos_b = bo.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
        let dur_a = ao.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
        let dur_b = bo.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
        let flag_done = ao.get("done").and_then(Value::as_bool).unwrap_or(false) || bo.get("done").and_then(Value::as_bool).unwrap_or(false);
        let pos_m = pos_a.max(pos_b);
        let dur_m = dur_a.max(dur_b);
        if ao.get("pos").is_some() || bo.get("pos").is_some() { out.insert("pos".into(), json!(pos_m)); }
        if ao.get("duration").is_some() || bo.get("duration").is_some() { out.insert("duration".into(), json!(dur_m)); }
        if ao.get("done").is_some() || bo.get("done").is_some() { out.insert("done".into(), json!(is_ep_done(pos_m, dur_m, flag_done))); }
    }
    let at_src = if time_later(ao, bo) { ao } else { bo };
    if let Some(at) = at_src.get("at") {
        out.insert("at".into(), norm_time_val(at));
    }
    if !out.contains_key("portable") {
        if let Some(p) = ao.get("portable").or_else(|| bo.get("portable")) {
            out.insert("portable".into(), p.clone());
        }
    }
    Value::Object(out)
}

pub(super) fn merge_local_watch_entry(a: &Value, b: &Value) -> Value {
    if !a.is_object() && !b.is_object() {
        return pick_pref_val(a, b, 0.0, 0.0);
    }
    let empty = Value::Object(Map::new());
    let ao = if a.is_object() { a } else { &empty };
    let bo = if b.is_object() { b } else { &empty };
    let pos_a = ao.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let pos_b = bo.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_a = ao.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_b = bo.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let pos_m = pos_a.max(pos_b);
    let dur_m = dur_a.max(dur_b);
    let flag_done = ao.get("done").and_then(Value::as_bool).unwrap_or(false) || bo.get("done").and_then(Value::as_bool).unwrap_or(false);
    let mut out = if time_later(ao, bo) { ao.clone() } else { bo.clone() };
    if let Some(o) = out.as_object_mut() {
        if ao.get("pos").is_some() || bo.get("pos").is_some() { o.insert("pos".into(), json!(pos_m)); }
        if ao.get("duration").is_some() || bo.get("duration").is_some() { o.insert("duration".into(), json!(dur_m)); }
        if ao.get("done").is_some() || bo.get("done").is_some() { o.insert("done".into(), json!(is_ep_done(pos_m, dur_m, flag_done))); }
        if !o.contains_key("portable") {
            if let Some(p) = ao.get("portable").or_else(|| bo.get("portable")) {
                o.insert("portable".into(), p.clone());
            }
        }
        if let Some(at) = o.get("at").cloned() {
            if at.is_string() {
                o.insert("at".into(), norm_time_val(&at));
            }
        }
    }
    out
}

fn merge_keyed_with(local: &Map<String, Value>, remote: &Map<String, Value>, f: fn(&Value, &Value) -> Value) -> Map<String, Value> {
    let mut out = local.clone();
    for (k, rv) in remote {
        let next = match out.get(k) {
            Some(lv) => f(lv, rv),
            None => rv.clone(),
        };
        out.insert(k.clone(), next);
    }
    out
}

/// 归一化 anime 分区内 `watch`/`onlineWatch` 条目的 `at` 时间字段。
/// 使「单侧缺失 → 原样返回」与「双侧合并」产出一致，避免同一向量二次合并时 idempotence 漂移。
fn norm_anime_section_at(mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        for key in ["watch", "onlineWatch"] {
            if let Some(map) = o.get_mut(key).and_then(Value::as_object_mut) {
                for entry in map.values_mut() {
                    if let Some(eo) = entry.as_object_mut() {
                        if let Some(at) = eo.get("at").cloned() {
                            if at.is_string() {
                                eo.insert("at".into(), norm_time_val(&at));
                            }
                        }
                    }
                }
            }
        }
    }
    v
}

pub(super) fn merge_anime_section(local: &Value, remote: &Value) -> Value {
    // 缺失分区 = 未提供（保持另一侧原样），不补造空表覆盖已有字段。
    if !local.is_object() { return norm_anime_section_at(remote.clone()); }
    if !remote.is_object() { return norm_anime_section_at(local.clone()); }
    let l_obj = local.as_object().cloned().unwrap_or_default();
    let r_obj = remote.as_object().cloned().unwrap_or_default();
    let mut keys: Vec<&String> = l_obj.keys().chain(r_obj.keys()).collect();
    keys.sort();
    keys.dedup();
    let mut out = Map::new();
    for k in keys {
        match (l_obj.get(k), r_obj.get(k)) {
            (Some(lv), Some(rv)) => { out.insert(k.clone(), pick_pref_val(lv, rv, 0.0, 0.0)); }
            (Some(lv), None) => { out.insert(k.clone(), lv.clone()); }
            (None, Some(rv)) => { out.insert(k.clone(), rv.clone()); }
            (None, None) => {}
        }
    }
    let lm = |k: &str| l_obj.get(k).and_then(Value::as_object).cloned().unwrap_or_default();
    let rm = |k: &str| r_obj.get(k).and_then(Value::as_object).cloned().unwrap_or_default();
    if l_obj.contains_key("onlineWatch") || r_obj.contains_key("onlineWatch") {
        out.insert("onlineWatch".into(), Value::Object(merge_keyed_with(&lm("onlineWatch"), &rm("onlineWatch"), merge_online_watch_entry)));
    }
    if l_obj.contains_key("watch") || r_obj.contains_key("watch") {
        out.insert("watch".into(), Value::Object(merge_keyed_with(&lm("watch"), &rm("watch"), merge_local_watch_entry)));
    }
    if l_obj.contains_key("seen") || r_obj.contains_key("seen") {
        out.insert("seen".into(), Value::Object(merge_keyed_obj_by_ts(&lm("seen"), &rm("seen"))));
    }
    for key in ["seriesDone", "resumePinned", "resumeHidden"] {
        if l_obj.contains_key(key) || r_obj.contains_key(key) {
            out.insert(key.into(), Value::Object(merge_keyed_obj_by_ts(&lm(key), &rm(key))));
        }
    }
    norm_anime_section_at(Value::Object(out))
}

pub(super) fn merge_config_section(local: &Value, remote: &Value, l_ts: f64, r_ts: f64) -> Map<String, Value> {
    let l = local.as_object().cloned().unwrap_or_default();
    let r = remote.as_object().cloned().unwrap_or_default();
    let mut out = Map::new();
    for k in SNAPSHOT_CONFIG_KEYS {
        match (l.get(*k), r.get(*k)) {
            (Some(lv), Some(rv)) if *k == "webdavMounts" => {
                let cur = lv.as_array().cloned().unwrap_or_default();
                let inc = rv.as_array().cloned().unwrap_or_default();
                out.insert((*k).into(), Value::Array(merge_webdav_mounts(&cur, &inc)));
            }
            (Some(lv), Some(rv)) if *k == "hiddenBooks" => {
                out.insert((*k).into(), merge_hidden_books(lv, rv));
            }
            (Some(lv), Some(rv)) => {
                out.insert((*k).into(), pick_pref_val(lv, rv, l_ts, r_ts));
            }
            (Some(lv), None) => { out.insert((*k).into(), lv.clone()); }
            (None, Some(rv)) => { out.insert((*k).into(), rv.clone()); }
            (None, None) => {}
        }
    }
    out
}

/// hiddenBooks 元素级并集去重（非整数组 LWW），两端隐藏集合都保留。
pub(super) fn merge_hidden_books(a: &Value, b: &Value) -> Value {
    let mut set = std::collections::BTreeSet::new();
    for v in [a, b] {
        if let Some(arr) = v.as_array() {
            for x in arr {
                if let Some(txt) = x.as_str() {
                    if !txt.is_empty() {
                        set.insert(txt.to_string());
                    }
                }
            }
        }
    }
    Value::Array(set.into_iter().map(Value::String).collect())
}

pub(super) fn merge_webdav_mounts(base: &[Value], top: &[Value]) -> Vec<Value> {
    // BTreeMap 保证输出顺序按键排序确定，不依赖 HashMap 随机迭代序。
    let mut map: std::collections::BTreeMap<String, Map<String, Value>> = std::collections::BTreeMap::new();
    let key_of = |v: &Value| -> String {
        let id = s(v.get("id"));
        if !id.is_empty() {
            return id;
        }
        format!("{}:{}", s(v.get("kind")), s(v.get("url")))
    };
    for it in base.iter().chain(top.iter()) {
        let Some(m) = it.as_object() else { continue };
        let k = key_of(it);
        if k.is_empty() { continue; }
        let next = match map.get(&k) {
            Some(prev) => merge_obj_symmetric(prev, m),
            None => m.clone(),
        };
        map.insert(k, next);
    }
    map.into_values().map(Value::Object).collect()
}

fn dedup_progress_by_rel(merged: &mut Map<String, Value>) {
    let mut by_rel: HashMap<String, (String, Value)> = HashMap::new();
    for (bid, val) in merged.iter() {
        if is_soft_deleted(val) { continue; }
        let rk = s(val.get("relKey"));
        if rk.is_empty() { continue; }
        match by_rel.get(&rk) {
            Some((_, prev)) if !time_later(val, prev) => {}
            _ => { by_rel.insert(rk, (bid.clone(), val.clone())); }
        }
    }
    for val in merged.values_mut() {
        if is_soft_deleted(val) { continue; }
        let rk = s(val.get("relKey"));
        if rk.is_empty() { continue; }
        if let Some((_, best_val)) = by_rel.get(&rk) {
            *val = best_val.clone();
        }
    }
}

pub(super) fn merge_progress_section(local: &Value, remote: &Value, l_ts: f64, r_ts: f64) -> Value {
    if !local.is_object() { return remote.clone(); }
    if !remote.is_object() { return local.clone(); }
    let l_map = local.get("progress").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_map = remote.get("progress").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut merged = merge_keyed_obj_by_ts(&l_map, &r_map);
    dedup_progress_by_rel(&mut merged);

    let l_mode = local.get("readerMode").and_then(Value::as_str).filter(|x| !x.is_empty());
    let r_mode = remote.get("readerMode").and_then(Value::as_str).filter(|x| !x.is_empty());
    let mode = match (l_mode, r_mode) {
        (Some(a), Some(b)) => pick_pref_val(&json!(a), &json!(b), l_ts, r_ts).as_str().unwrap_or("").to_string(),
        (Some(a), None) => a.to_string(),
        (None, Some(b)) => b.to_string(),
        (None, None) => "vertical".to_string(),
    };
    json!({ "progress": merged, "readerMode": mode })
}

pub(super) fn merge_online_section(local: &Value, remote: &Value) -> Value {
    if !local.is_object() { return remote.clone(); }
    if !remote.is_object() { return local.clone(); }
    let l_favs = local.get("favs").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_favs = remote.get("favs").and_then(Value::as_object).cloned().unwrap_or_default();
    let l_del = local.get("favDeleted").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_del = remote.get("favDeleted").and_then(Value::as_object).cloned().unwrap_or_default();
    let (favs, fav_del) = merge_with_tombstones(&l_favs, &l_del, &r_favs, &r_del);

    let kv = merge_keyed_obj_by_ts(
        &local.get("kv").and_then(Value::as_object).cloned().unwrap_or_default(),
        &remote.get("kv").and_then(Value::as_object).cloned().unwrap_or_default(),
    );
    let mut repo_map: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    for arr in [local.get("repos").and_then(Value::as_array), remote.get("repos").and_then(Value::as_array)].into_iter().flatten() {
        for rr in arr {
            let ru = s(rr.get("url"));
            if ru.is_empty() { continue; }
            match (repo_map.get(&ru).and_then(Value::as_object), rr.as_object()) {
                (Some(prev), Some(cur)) => { repo_map.insert(ru, Value::Object(merge_obj_symmetric(prev, cur))); }
                _ => { repo_map.insert(ru, rr.clone()); }
            }
        }
    }
    let repos: Vec<Value> = repo_map.into_values().collect();
    let mut inst: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for arr in [local.get("installed").and_then(Value::as_array), remote.get("installed").and_then(Value::as_array)].into_iter().flatten() {
        for x in arr {
            if let Some(k) = x.as_str() { inst.insert(k.to_string()); }
        }
    }
    json!({
        "favs": favs,
        "favDeleted": fav_del,
        "kv": kv,
        "repos": repos,
        "installed": inst.into_iter().map(Value::String).collect::<Vec<_>>(),
    })
}

fn merge_book_index_section(local: &Value, remote: &Value) -> Value {
    if !local.is_object() { return remote.clone(); }
    if !remote.is_object() { return local.clone(); }
    let l_m = local.as_object().cloned().unwrap_or_default();
    let r_m = remote.as_object().cloned().unwrap_or_default();
    let mut out = l_m.clone();
    for (k, rv) in &r_m {
        let next = match out.get(k) {
            Some(lv) if lv.is_object() && rv.is_object() => {
                let mut m = if time_later(rv, lv) { rv.clone() } else { lv.clone() };
                if let Some(o) = m.as_object_mut() {
                    let lpf = lv.get("pageFiles").and_then(Value::as_object);
                    let rpf = rv.get("pageFiles").and_then(Value::as_object);
                    let chosen_pf = match (lpf, rpf) {
                        (Some(a), Some(b)) => {
                            if b.len() > a.len() || (b.len() == a.len() && canon_val(&Value::Object(b.clone())) > canon_val(&Value::Object(a.clone()))) {
                                Some(Value::Object(b.clone()))
                            } else {
                                Some(Value::Object(a.clone()))
                            }
                        }
                        (Some(a), None) => Some(Value::Object(a.clone())),
                        (None, Some(b)) => Some(Value::Object(b.clone())),
                        (None, None) => None,
                    };
                    match chosen_pf {
                        Some(pf) => { o.insert("pageFiles".into(), pf); }
                        None => { o.remove("pageFiles"); }
                    }
                }
                m
            }
            _ => rv.clone(),
        };
        out.insert(k.clone(), next);
    }
    Value::Object(out)
}

/// bookMeta 兼容两种结构：根即条目表（纯函数测试）或 `{books:{...}}`（meta.json 实盘结构）。
fn merge_book_meta_section(local: &Value, remote: &Value) -> Value {
    if let (Some(lo), Some(ro)) = (local.as_object(), remote.as_object()) {
        let lb = lo.get("books").and_then(Value::as_object);
        let rb = ro.get("books").and_then(Value::as_object);
        if let (Some(lm), Some(rm)) = (lb, rb) {
            let mut out = lo.clone();
            out.insert("books".into(), Value::Object(merge_keyed_obj_by_ts(lm, rm)));
            return Value::Object(out);
        }
    }
    let lm = local.as_object().cloned().unwrap_or_default();
    let rm = remote.as_object().cloned().unwrap_or_default();
    Value::Object(merge_keyed_obj_by_ts(&lm, &rm))
}

/// 按条目时间戳 + 软删除墓碑合并本地与远端快照；分区/字段缺失一律视为“未提供，保持原样”。
/// 域分区满足交换律与幂等律（property 测试与 JS 同构合并对拍共同锁定）。
pub fn merge_snapshots(local: &Value, remote: &Value) -> Value {
    let l_ts = local.get("updatedAt").or_else(|| local.get("exportedAt")).map(ts_of_num).unwrap_or(0.0);
    let r_ts = remote.get("updatedAt").or_else(|| remote.get("exportedAt")).map(ts_of_num).unwrap_or(0.0);

    let merged_cfg = merge_config_section(
        local.get("config").unwrap_or(&Value::Null),
        remote.get("config").unwrap_or(&Value::Null),
        l_ts,
        r_ts,
    );
    let merged_prog = merge_progress_section(
        local.get("progress").unwrap_or(&Value::Null),
        remote.get("progress").unwrap_or(&Value::Null),
        l_ts,
        r_ts,
    );
    let merged_anime = merge_anime_section(
        local.get("anime").unwrap_or(&Value::Null),
        remote.get("anime").unwrap_or(&Value::Null),
    );

    let l_ao = local.get("animeOnline").unwrap_or(&Value::Null);
    let r_ao = remote.get("animeOnline").unwrap_or(&Value::Null);
    let (ao_items, ao_tombs) = merge_with_tombstones(
        &l_ao.get("items").and_then(Value::as_object).cloned().unwrap_or_default(),
        &l_ao.get("tombstones").and_then(Value::as_object).cloned().unwrap_or_default(),
        &r_ao.get("items").and_then(Value::as_object).cloned().unwrap_or_default(),
        &r_ao.get("tombstones").and_then(Value::as_object).cloned().unwrap_or_default(),
    );

    let merged_online = merge_online_section(
        local.get("online").unwrap_or(&Value::Null),
        remote.get("online").unwrap_or(&Value::Null),
    );
    let merged_meta = merge_book_meta_section(
        local.get("bookMeta").unwrap_or(&Value::Null),
        remote.get("bookMeta").unwrap_or(&Value::Null),
    );

    let merged_idx = merge_book_index_section(
        local.get("bookIndex").unwrap_or(&Value::Null),
        remote.get("bookIndex").unwrap_or(&Value::Null),
    );

    let now_ms = (now_secs_f64() * 1000.0) as u64;
    let rev = local.get("rev").and_then(Value::as_u64).unwrap_or(0)
        .max(remote.get("rev").and_then(Value::as_u64).unwrap_or(0))
        + 1;

    let mut out = json!({
        "version": 2,
        "schemaVersion": 2,
        "app": "manganest",
        "rev": rev,
        "exportedAt": now_ms,
        "updatedAt": now_ms,
    });
    if let Some(o) = out.as_object_mut() {
        let has = |k: &str| local.get(k).is_some_and(Value::is_object) || remote.get(k).is_some_and(Value::is_object);
        if has("config") { o.insert("config".into(), merged_cfg.into()); }
        if has("progress") { o.insert("progress".into(), merged_prog); }
        if has("anime") { o.insert("anime".into(), merged_anime); }
        if has("animeOnline") {
            o.insert("animeOnline".into(), json!({ "items": ao_items, "tombstones": ao_tombs }));
        }
        if has("online") { o.insert("online".into(), merged_online); }
        if has("bookMeta") { o.insert("bookMeta".into(), merged_meta); }
        if has("bookIndex") { o.insert("bookIndex".into(), merged_idx); }
    }
    if let Some(pack) = remote.get("tgCoverPack").or_else(|| local.get("tgCoverPack")) {
        if let Some(o) = out.as_object_mut() {
            o.insert("tgCoverPack".into(), pack.clone());
        }
    }
    out
}

fn ts_of_num(v: &Value) -> f64 {
    mh_core::clock::parse_time_ms(v)
}

pub(super) fn resolve_manga_id_map(state: &AppState, cfg: &Map<String, Value>) -> (HashSet<String>, HashMap<String, String>) {
    let mut existing = HashSet::new();
    let mut by_rel = HashMap::new();
    let roots = mh_core::library::scan_roots(cfg);
    for r in &roots {
        let p = Path::new(r);
        let snap = state.library.cached(p).or_else(|| {
            if p.is_dir() {
                Some(state.library.snapshot(p, true))
            } else {
                None
            }
        });
        if let Some(snap) = snap {
            for b in snap.books.iter() {
                let bid = b.id.to_string();
                existing.insert(bid.clone());
                let rk = book_rel_key(&b.path, &roots, "", &b.title);
                if !rk.is_empty() {
                    by_rel.entry(rk).or_insert_with(|| bid.clone());
                }
                let tk = format!("title:{}", b.title.trim().to_lowercase());
                by_rel.entry(tk).or_insert(bid);
            }
        }
    }
    (existing, by_rel)
}

pub(super) fn resolve_anime_paths(state: &AppState, cfg: &Map<String, Value>, doc: &mut Map<String, Value>) {
    let idx = anime::load_index(&state.data_dir.join("anime_index.json"));
    if idx.files.is_empty() {
        return;
    }
    let root_norm = norm_path(&anime::anime_root(cfg, &state.data_dir));
    let mut by_rel: HashMap<String, String> = HashMap::new();
    let mut by_bgm_ep: HashMap<(String, u32, u32), String> = HashMap::new();
    let mut by_ser_ep: HashMap<(String, u32, u32), String> = HashMap::new();
    let mut by_ser_name: HashMap<(String, String), String> = HashMap::new();

    for f in &idx.files {
        let (s_no, e_no) = anime::episode_of(&f.name);
        let sk = anime::name_key(&f.series);
        let bgm = extract_bgm_id(&f.path);
        let fname = Path::new(&f.path).file_name().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
        if !root_norm.is_empty() {
            if let Some(rel) = norm_path(&f.path).strip_prefix(&format!("{root_norm}/")) {
                by_rel.entry(rel.to_string()).or_insert_with(|| f.path.clone());
            }
        }
        if !bgm.is_empty() && e_no > 0 {
            by_bgm_ep.entry((bgm, s_no, e_no)).or_insert_with(|| f.path.clone());
        }
        if !sk.is_empty() && e_no > 0 {
            by_ser_ep.entry((sk.clone(), s_no, e_no)).or_insert_with(|| f.path.clone());
        }
        if !sk.is_empty() && !fname.is_empty() {
            by_ser_name.entry((sk, fname)).or_insert_with(|| f.path.clone());
        }
    }

    let Some(watch) = doc.get("watch").and_then(Value::as_object).cloned() else {
        return;
    };
    let mut remapped = watch.clone();
    let mut seen = doc.get("seen").and_then(Value::as_object).cloned().unwrap_or_default();
    for (p, val) in &watch {
        if Path::new(p).is_file() {
            continue;
        }
        let Some(meta) = val.get("portable") else {
            continue;
        };
        let rel = s(meta.get("rel"));
        let bgm = s(meta.get("bgmId"));
        let sk = s(meta.get("seriesKey"));
        let fname = s(meta.get("fname"));
        let s_no = meta.get("s").and_then(Value::as_u64).unwrap_or(0) as u32;
        let e_no = meta.get("e").and_then(Value::as_u64).unwrap_or(0) as u32;
        let matched = (!rel.is_empty()).then(|| by_rel.get(&rel)).flatten()
            .or_else(|| (!bgm.is_empty() && e_no > 0).then(|| by_bgm_ep.get(&(bgm, s_no, e_no))).flatten())
            .or_else(|| (!sk.is_empty() && e_no > 0).then(|| by_ser_ep.get(&(sk.clone(), s_no, e_no))).flatten())
            .or_else(|| (!sk.is_empty() && !fname.is_empty()).then(|| by_ser_name.get(&(sk, fname))).flatten());
        if let Some(target_path) = matched {
            let next = remapped.get(target_path).map(|lv| merge_local_watch_entry(lv, val)).unwrap_or_else(|| val.clone());
            remapped.insert(target_path.clone(), next);
            if let Some(at) = val.get("at") {
                seen.entry(target_path.clone()).or_insert_with(|| at.clone());
            }
        }
    }
    doc.insert("watch".into(), Value::Object(remapped));
    doc.insert("seen".into(), Value::Object(seen));
}

pub(super) fn apply_config_part(state: &AppState, merged: &Value, unseal_secret: Option<&str>) -> usize {
    let Some(cfg_in) = merged.get("config").and_then(Value::as_object) else {
        return 0;
    };
    let mut patch = Map::new();
    for k in SNAPSHOT_CONFIG_KEYS {
        if let Some(v) = cfg_in.get(*k) {
            if *k == "webdavMounts" {
                patch.insert((*k).to_string(), unseal_webdav_mounts(v, unseal_secret));
            } else {
                patch.insert((*k).to_string(), v.clone());
            }
        }
    }
    let count = patch.len();
    if count > 0 {
        state.store.save_config(&patch);
    }
    count
}

pub(super) fn apply_progress_part(state: &AppState, merged: &Value) -> usize {
    let Some(prog) = merged.get("progress").and_then(Value::as_object) else {
        return 0;
    };
    let mode = prog.get("readerMode").and_then(Value::as_str).unwrap_or("");
    let cfg = state.store.config();
    let (existing, by_rel) = resolve_manga_id_map(state, &cfg);
    let items: Vec<Map<String, Value>> = prog
        .get("progress")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    if is_soft_deleted(v) { return None; }
                    let mut row = v.as_object()?.clone();
                    let rk = s(row.get("relKey"));
                    let target_id = if existing.contains(k) {
                        k.clone()
                    } else if let Some(local_id) = (!rk.is_empty()).then(|| by_rel.get(&rk)).flatten() {
                        local_id.clone()
                    } else {
                        k.clone()
                    };
                    row.insert("bookId".to_string(), Value::String(target_id));
                    Some(row)
                })
                .collect()
        })
        .unwrap_or_default();
    if items.is_empty() && mode.is_empty() {
        return 0;
    }
    state.store.set_progress_many(&items, mode)
}

pub(super) fn apply_online_part(state: &AppState, merged: &Value, unseal_secret: Option<&str>) {
    let Some(on) = merged.get("online").and_then(Value::as_object) else {
        return;
    };
    let mut all = state.online.kv_snapshot();
    if let Some(favs) = on.get("favs").and_then(Value::as_object) {
        all.insert(FAV_KEY.to_string(), Value::Object(favs.clone()));
    }
    if let Some(del) = on.get("favDeleted").and_then(Value::as_object) {
        all.insert(FAV_DELETED_KEY.to_string(), Value::Object(del.clone()));
    }
    if let Some(kv) = on.get("kv").and_then(Value::as_object) {
        for (k, v) in kv {
            let sealed = v.get("__sealed").and_then(Value::as_str).unwrap_or("");
            if !sealed.is_empty() && is_sync_sealed(sealed) {
                if let Some(sec) = unseal_secret.map(str::trim).filter(|x| !x.is_empty()) {
                    if let Ok(plain) = unseal_with_secret(sealed, sec) {
                        if let Ok(parsed) = serde_json::from_str::<Value>(&plain) {
                            all.insert(k.clone(), parsed);
                            continue;
                        }
                    }
                }
            } else {
                all.insert(k.clone(), v.clone());
            }
        }
    }
    let _ = state.online.kv_replace_all(all);
}

/// SYNC-03 rev 守卫：旧 rev 快照不得落盘覆盖新 rev（落盘事务复用 PKG-03 part_c）。
pub fn rev_guard_allows(merged: &Value, last_applied_rev: u64) -> bool {
    if last_applied_rev == 0 {
        return true;
    }
    let rev = merged.get("rev").and_then(Value::as_u64).unwrap_or(0);
    rev >= last_applied_rev
}

pub fn apply_snapshot_guarded(
    state: &AppState,
    merged: &Value,
    unseal_secret: Option<&str>,
    last_applied_rev: u64,
) -> Option<ApplyReport> {
    if !rev_guard_allows(merged, last_applied_rev) {
        tracing::warn!(last_applied_rev, "忽略旧 rev 同步快照，禁止回退覆盖本地已应用数据");
        return None;
    }
    Some(apply_snapshot(state, merged, unseal_secret))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_anime_section_is_commutative_and_idempotent() {
        let local = json!({
            "extra": "local-val",
            "onlyLocal": 1,
            "seriesDone": { "a": true }
        });
        let remote = json!({
            "extra": "remote-val",
            "onlyRemote": 2,
            "seriesDone": { "a": false }
        });
        let ab = merge_anime_section(&local, &remote);
        let ba = merge_anime_section(&remote, &local);
        assert_eq!(canon_val(&ab), canon_val(&ba), "交换律必须成立");
        let abb = merge_anime_section(&ab, &remote);
        assert_eq!(canon_val(&ab), canon_val(&abb), "幂等律必须成立");
        assert_eq!(ab["onlyLocal"], 1);
        assert_eq!(ab["onlyRemote"], 2);
        assert!(ab["extra"].is_string());
    }

    #[test]
    fn merge_webdav_mounts_is_symmetric_and_preserves_password() {
        let base = vec![
            json!({"id": "wd1", "url": "https://a/dav", "username": "u1", "password": "old-secret"}),
            json!({"id": "wd2", "url": "https://b/dav", "username": "u2", "password": "old-2"}),
        ];
        let top = vec![
            json!({"id": "wd1", "url": "https://a/dav", "username": "u1-new", "password": ""}),
            json!({"id": "wd2", "url": "https://b/dav", "username": "u2", "password": "new-2"}),
            json!({"id": "wd3", "url": "https://c/dav", "username": "u3", "password": ""}),
        ];
        let m1 = merge_webdav_mounts(&base, &top);
        let m2 = merge_webdav_mounts(&top, &base);
        assert_eq!(m1, m2, "WebDAV 挂载合并必须对称且顺序确定");
        assert_eq!(m1.len(), 3);
        assert_eq!(m1[0]["password"], json!("old-secret"), "password 空的一侧不得清空另一侧非空密码");
    }

    #[test]
    fn merge_progress_tombstone_blocks_resurrection() {
        // 分区契约（与 JS mergeProgressSection 一致）：{progress:{bookId:entry}, readerMode}。
        let local = json!({"progress": {
            "b1": {"deletedAt": "2026-12-30T02:00:00.000Z"}
        }, "readerMode": "vertical"});
        let remote = json!({"progress": {
            "b1": {"page": 10, "total": 20, "updatedAt": "2026-12-30T01:00:00.000Z"}
        }, "readerMode": "vertical"});
        let m1 = merge_progress_section(&local, &remote, 0.0, 0.0);
        let m2 = merge_progress_section(&remote, &local, 0.0, 0.0);
        assert!(is_soft_deleted(&m1["progress"]["b1"]), "{m1}");
        assert!(is_soft_deleted(&m2["progress"]["b1"]), "{m2}");
        assert_eq!(canon_val(&m1), canon_val(&m2), "交换律必须成立");
    }

    #[test]
    fn tombstone_ts_older_does_not_resurrect() {
        let items = json!({"b1": {"ts": 2_000_000_000_000i64, "page": 9}})
            .as_object().cloned().unwrap_or_default();
        let tombs = json!({"b1": {"ts": 1_000_000_000_000i64}})
            .as_object().cloned().unwrap_or_default();
        let empty = Map::new();
        let (out_items, out_tombs) = merge_with_tombstones(&empty, &tombs, &items, &empty);
        assert_eq!(out_items.get("b1").and_then(|v| v.get("page")), Some(&json!(9)));
        assert!(!out_tombs.contains_key("b1"));
        let newer_tomb = json!({"b1": {"ts": 3_000_000_000_000i64}})
            .as_object().cloned().unwrap_or_default();
        let (i2, t2) = merge_with_tombstones(&empty, &newer_tomb, &items, &empty);
        assert!(!i2.contains_key("b1"));
        assert!(t2.contains_key("b1"));
    }

    #[test]
    fn tombstone_truncation_keeps_delete() {
        let mut remote_items = Map::new();
        remote_items.insert("old".into(), json!({"ts": 1_500_000_000_000i64}));
        let mut remote_tombs = Map::new();
        remote_tombs.insert("old".into(), json!({"ts": 1_600_000_000_000i64}));
        for i in 0..600u64 {
            remote_tombs.insert(format!("k{i}"), json!({"ts": 1_700_000_000_000i64 + i as i64}));
        }
        let empty = Map::new();
        let (items, tombs) = merge_with_tombstones(&empty, &empty, &remote_items, &remote_tombs);
        assert!(!items.contains_key("old"), "老删除墓碑不得被截断复活");
        assert!(tombs.contains_key("old"));
        assert!(tombs.len() > 500, "墓碑不按 500 硬截断 len={}", tombs.len());
    }

    #[test]
    fn hidden_books_union_not_lww() {
        let local = json!({"hiddenBooks": ["b", "a"], "look": "x"});
        let remote = json!({"hiddenBooks": ["c", "a"], "look": "y"});
        let m = merge_config_section(&local, &remote, 100.0, 200.0);
        assert_eq!(m.get("hiddenBooks"), Some(&json!(["a", "b", "c"])));
        let m2 = merge_config_section(&remote, &local, 200.0, 100.0);
        assert_eq!(m.get("hiddenBooks"), m2.get("hiddenBooks"));
    }

    #[test]
    fn apply_snapshot_respects_rev_guard() {
        assert!(!rev_guard_allows(&json!({"rev": 1}), 5));
        assert!(rev_guard_allows(&json!({"rev": 5}), 5));
        assert!(rev_guard_allows(&json!({"rev": 6}), 5));
        assert!(rev_guard_allows(&json!({}), 0));
    }

    #[test]
    fn book_meta_tombstone_blocks_resurrection() {
        let local = json!({"bookMeta": {"books": {
            "b1": {"deletedAt": "2026-12-30T02:00:00.000Z"}
        }}});
        let remote = json!({"bookMeta": {"books": {
            "b1": {"author": "x", "at": "2026-12-30T01:00:00.000Z"}
        }}});
        let m = merge_snapshots(&local, &remote);
        assert!(is_soft_deleted(&m["bookMeta"]["books"]["b1"]), "{m}");
        let m2 = merge_snapshots(&remote, &local);
        assert_eq!(canon_val(&m["bookMeta"]), canon_val(&m2["bookMeta"]));
    }
}
