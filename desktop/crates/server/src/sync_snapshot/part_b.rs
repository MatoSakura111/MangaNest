use super::*;

pub(super) fn merge_online_watch_entry(a: &Value, b: &Value) -> Value {
    let ep_a = a.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let ep_b = b.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let pos_a = a.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let pos_b = b.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_a = a.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_b = b.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let done_a = is_ep_done(pos_a, dur_a, a.get("done").and_then(Value::as_bool).unwrap_or(false));
    let done_b = is_ep_done(pos_b, dur_b, b.get("done").and_then(Value::as_bool).unwrap_or(false));

    let b_further = ep_b > ep_a
        || (ep_b == ep_a && (done_b && !done_a))
        || (ep_b == ep_a && done_b == done_a && pos_b > pos_a);
    let mut out = if b_further { b.clone() } else { a.clone() };
    let mut eps = a.get("eps").and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(r_eps) = b.get("eps").and_then(Value::as_object) {
        for (ek, ev) in r_eps {
            let next = match eps.get(ek) {
                Some(lv) => merge_local_watch_entry(lv, ev),
                None => ev.clone(),
            };
            eps.insert(ek.clone(), next);
        }
    }
    if let Some(o) = out.as_object_mut() {
        if !eps.is_empty() {
            o.insert("eps".into(), Value::Object(eps));
        }
        if ep_a == ep_b {
            o.insert("pos".into(), json!(pos_a.max(pos_b)));
            o.insert("duration".into(), json!(dur_a.max(dur_b)));
            o.insert("done".into(), json!(done_a || done_b));
        }
        if time_later(a, b) {
            if let Some(at) = a.get("at") {
                o.insert("at".into(), at.clone());
            }
        } else if let Some(at) = b.get("at") {
            o.insert("at".into(), at.clone());
        }
    }
    out
}

pub(super) fn merge_local_watch_entry(a: &Value, b: &Value) -> Value {
    let pos_a = a.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let pos_b = b.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_a = a.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let dur_b = b.get("duration").and_then(Value::as_f64).unwrap_or(0.0);
    let done = is_ep_done(pos_a, dur_a, a.get("done").and_then(Value::as_bool).unwrap_or(false))
        || is_ep_done(pos_b, dur_b, b.get("done").and_then(Value::as_bool).unwrap_or(false));
    let mut out = if time_later(a, b) { a.clone() } else { b.clone() };
    if let Some(o) = out.as_object_mut() {
        o.insert("pos".into(), json!(pos_a.max(pos_b)));
        o.insert("duration".into(), json!(dur_a.max(dur_b)));
        o.insert("done".into(), json!(done));
        if let Some(p) = a.get("portable").or_else(|| b.get("portable")) {
            o.insert("portable".into(), p.clone());
        }
    }
    out
}

pub(super) fn merge_anime_section(local: &Value, remote: &Value, remote_newer: bool) -> Value {
    let l_obj = local.as_object().cloned().unwrap_or_default();
    let r_obj = remote.as_object().cloned().unwrap_or_default();
    // 以较旧对象为底、较新对象为覆盖层，与 seriesDone 和 merge_config_section 一致。
    let (mut out, top) = if remote_newer {
        (l_obj.clone(), &r_obj)
    } else {
        (r_obj.clone(), &l_obj)
    };
    for (k, v) in top {
        out.insert(k.clone(), v.clone());
    }

    let mut ow = l_obj.get("onlineWatch").and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(rm) = r_obj.get("onlineWatch").and_then(Value::as_object) {
        for (k, rv) in rm {
            let next = ow.get(k).map(|lv| merge_online_watch_entry(lv, rv)).unwrap_or_else(|| rv.clone());
            ow.insert(k.clone(), next);
        }
    }
    out.insert("onlineWatch".into(), Value::Object(ow));

    let mut lw = l_obj.get("watch").and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(rm) = r_obj.get("watch").and_then(Value::as_object) {
        for (k, rv) in rm {
            let next = lw.get(k).map(|lv| merge_local_watch_entry(lv, rv)).unwrap_or_else(|| rv.clone());
            lw.insert(k.clone(), next);
        }
    }
    out.insert("watch".into(), Value::Object(lw));

    let l_seen = l_obj.get("seen").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_seen = r_obj.get("seen").and_then(Value::as_object).cloned().unwrap_or_default();
    out.insert("seen".into(), Value::Object(merge_keyed_obj_by_ts(&l_seen, &r_seen)));

    for key in ["seriesDone", "resumePinned", "resumeHidden"] {
        let mut base = if remote_newer {
            l_obj.get(key).and_then(Value::as_object).cloned().unwrap_or_default()
        } else {
            r_obj.get(key).and_then(Value::as_object).cloned().unwrap_or_default()
        };
        let top = if remote_newer {
            r_obj.get(key).and_then(Value::as_object).cloned().unwrap_or_default()
        } else {
            l_obj.get(key).and_then(Value::as_object).cloned().unwrap_or_default()
        };
        for (k, v) in top {
            if key == "seriesDone" {
                base.insert(k, v);
            } else {
                match base.get(&k) {
                    Some(cur) if time_later(cur, &v) => {}
                    _ => {
                        base.insert(k, v);
                    }
                }
            }
        }
        out.insert(key.into(), Value::Object(base));
    }
    Value::Object(out)
}

pub(super) fn merge_config_section(local: &Value, remote: &Value, remote_newer: bool) -> Map<String, Value> {
    let l = local.as_object().cloned().unwrap_or_default();
    let r = remote.as_object().cloned().unwrap_or_default();
    let (mut base, top) = if remote_newer { (l, r) } else { (r, l) };
    base.retain(|k, _| SNAPSHOT_CONFIG_KEYS.contains(&k.as_str()));
    for (k, v) in top {
        if !SNAPSHOT_CONFIG_KEYS.contains(&k.as_str()) {
            continue;
        }
        if k == "webdavMounts" {
            let cur = base.get(&k).and_then(Value::as_array).cloned().unwrap_or_default();
            let inc = v.as_array().cloned().unwrap_or_default();
            base.insert(k, Value::Array(merge_webdav_mounts(&cur, &inc)));
        } else {
            base.insert(k, v);
        }
    }
    base
}

pub(super) fn merge_webdav_mounts(base: &[Value], top: &[Value]) -> Vec<Value> {
    let mut map: HashMap<String, Value> = HashMap::new();
    let key_of = |v: &Value| -> String {
        let id = s(v.get("id"));
        if !id.is_empty() {
            return id;
        }
        format!("{}:{}", s(v.get("kind")), s(v.get("url")))
    };
    for it in base {
        let k = key_of(it);
        if !k.is_empty() {
            map.insert(k, it.clone());
        }
    }
    for it in top {
        let k = key_of(it);
        if k.is_empty() {
            continue;
        }
        let next = match (map.get(&k).and_then(Value::as_object), it.as_object()) {
            (Some(old), Some(new)) => {
                let mut m = new.clone();
                if s(m.get("password")).is_empty() && !s(old.get("password")).is_empty() {
                    m.insert("password".into(), old["password"].clone());
                }
                Value::Object(m)
            }
            _ => it.clone(),
        };
        map.insert(k, next);
    }
    map.into_values().collect()
}

pub(super) fn merge_progress_section(local: &Value, remote: &Value, remote_newer: bool) -> Value {
    let l_map = local.get("progress").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_map = remote.get("progress").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut merged = merge_keyed_obj_by_ts(&l_map, &r_map);

    // 跨盘符相同 relKey 去重：同一本书只保留更新的一份进度条目
    let mut by_rel: HashMap<String, (String, Value)> = HashMap::new();
    for (bid, val) in &merged {
        let rk = s(val.get("relKey"));
        if rk.is_empty() {
            continue;
        }
        match by_rel.get(&rk) {
            Some((_, prev)) if !time_later(val, prev) => {}
            _ => {
                by_rel.insert(rk, (bid.clone(), val.clone()));
            }
        }
    }
    for (bid, val) in &mut merged {
        let rk = s(val.get("relKey"));
        if let Some((best_id, best_val)) = by_rel.get(&rk) {
            if best_id != bid && time_later(best_val, val) {
                *val = best_val.clone();
            }
        }
    }

    let l_mode = local.get("readerMode").and_then(Value::as_str).filter(|x| !x.is_empty());
    let r_mode = remote.get("readerMode").and_then(Value::as_str).filter(|x| !x.is_empty());
    let mode = if remote_newer {
        r_mode.or(l_mode)
    } else {
        l_mode.or(r_mode)
    }
    .unwrap_or("vertical");

    json!({ "progress": merged, "readerMode": mode })
}

pub(super) fn merge_online_section(local: &Value, remote: &Value) -> Value {
    let l_favs = local.get("favs").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_favs = remote.get("favs").and_then(Value::as_object).cloned().unwrap_or_default();
    let l_del = local.get("favDeleted").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_del = remote.get("favDeleted").and_then(Value::as_object).cloned().unwrap_or_default();
    let (favs, fav_del) = merge_with_tombstones(&l_favs, &l_del, &r_favs, &r_del);

    let mut kv = local.get("kv").and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(r_kv) = remote.get("kv").and_then(Value::as_object) {
        for (k, rv) in r_kv {
            kv.entry(k.clone()).or_insert_with(|| rv.clone());
        }
    }
    let mut repos = local.get("repos").and_then(Value::as_array).cloned().unwrap_or_default();
    if let Some(r_repos) = remote.get("repos").and_then(Value::as_array) {
        for rr in r_repos {
            let ru = s(rr.get("url"));
            if !ru.is_empty() && !repos.iter().any(|x| s(x.get("url")) == ru) {
                repos.push(rr.clone());
            }
        }
    }
    json!({
        "favs": favs,
        "favDeleted": fav_del,
        "kv": kv,
        "repos": repos,
    })
}

/// 按条目时间戳 + 软删除墓碑合并本地与远端快照，不整表粗暴覆盖。
pub fn merge_snapshots(local: &Value, remote: &Value) -> Value {
    let l_ts = local.get("updatedAt").or_else(|| local.get("exportedAt")).and_then(Value::as_f64).unwrap_or(0.0);
    let r_ts = remote.get("updatedAt").or_else(|| remote.get("exportedAt")).and_then(Value::as_f64).unwrap_or(0.0);
    let remote_newer = r_ts >= l_ts;

    let merged_cfg = merge_config_section(
        local.get("config").unwrap_or(&Value::Null),
        remote.get("config").unwrap_or(&Value::Null),
        remote_newer,
    );
    let merged_prog = merge_progress_section(
        local.get("progress").unwrap_or(&Value::Null),
        remote.get("progress").unwrap_or(&Value::Null),
        remote_newer,
    );
    let merged_anime = merge_anime_section(
        local.get("anime").unwrap_or(&Value::Null),
        remote.get("anime").unwrap_or(&Value::Null),
        remote_newer,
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
    let l_meta = local.get("bookMeta").and_then(Value::as_object).cloned().unwrap_or_default();
    let r_meta = remote.get("bookMeta").and_then(Value::as_object).cloned().unwrap_or_default();
    let merged_meta = merge_keyed_obj_by_ts(&l_meta, &r_meta);

    let mut merged_idx = local.get("bookIndex").and_then(Value::as_object).cloned().unwrap_or_default();
    if let Some(r_idx) = remote.get("bookIndex").and_then(Value::as_object) {
        for (k, rv) in r_idx {
            let keep_r = match merged_idx.get(k) {
                Some(lv) => {
                    let lc = lv.get("pageFiles").and_then(Value::as_object).map(|m| m.len()).unwrap_or(0);
                    let rc = rv.get("pageFiles").and_then(Value::as_object).map(|m| m.len()).unwrap_or(0);
                    rc > lc || time_later(rv, lv)
                }
                None => true,
            };
            if keep_r {
                merged_idx.insert(k.clone(), rv.clone());
            }
        }
    }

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
        "config": merged_cfg,
        "progress": merged_prog,
        "anime": merged_anime,
        "animeOnline": { "items": ao_items, "tombstones": ao_tombs },
        "online": merged_online,
        "bookMeta": merged_meta,
        "bookIndex": merged_idx,
    });
    if let Some(pack) = remote.get("tgCoverPack").or_else(|| local.get("tgCoverPack")) {
        if let Some(o) = out.as_object_mut() {
            o.insert("tgCoverPack".into(), pack.clone());
        }
    }
    out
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_anime_section_newer_object_wins() {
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

        let rn = merge_anime_section(&local, &remote, true);
        assert_eq!(rn["extra"], "remote-val");
        assert_eq!(rn["onlyLocal"], 1);
        assert_eq!(rn["onlyRemote"], 2);
        assert_eq!(rn["seriesDone"]["a"], false);

        let ln = merge_anime_section(&local, &remote, false);
        assert_eq!(ln["extra"], "local-val");
        assert_eq!(ln["onlyLocal"], 1);
        assert_eq!(ln["onlyRemote"], 2);
        assert_eq!(ln["seriesDone"]["a"], true);
    }

    #[test]
    fn merge_webdav_mounts_preserves_password_when_incoming_empty() {
        let base = vec![
            json!({"id": "wd1", "url": "https://a/dav", "username": "u1", "password": "old-secret"}),
            json!({"id": "wd2", "url": "https://b/dav", "username": "u2", "password": "old-2"}),
        ];
        let top = vec![
            json!({"id": "wd1", "url": "https://a/dav", "username": "u1-new", "password": ""}),
            json!({"id": "wd2", "url": "https://b/dav", "username": "u2", "password": "new-2"}),
            json!({"id": "wd3", "url": "https://c/dav", "username": "u3", "password": ""}),
        ];
        let merged = merge_webdav_mounts(&base, &top);
        let by_id = |id: &str| merged.iter().find(|v| v["id"] == id).expect(id);
        assert_eq!(by_id("wd1")["password"], "old-secret");
        assert_eq!(by_id("wd1")["username"], "u1-new");
        assert_eq!(by_id("wd2")["password"], "new-2");
        assert_eq!(by_id("wd3")["password"], "");
    }
}

