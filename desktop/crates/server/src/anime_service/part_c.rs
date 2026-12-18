use super::*;

/// 把 `data/anime.json` 的 `onlineWatch` 合并进「继续观看」（与本地记录按最远进度去重）。
pub(super) fn append_online_resume(data_dir: &Path, doc: &Value, by_key: &mut HashMap<String, Value>) {
    let Some(ow) = doc.get("onlineWatch").and_then(Value::as_object) else {
        return;
    };
    let online_map: HashMap<String, Value> = online_records(data_dir).into_iter().collect();
    for (k, rec) in ow {
        let Some(rec_obj) = rec.as_object() else { continue };
        let name = rec
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let (ep, label, pos, dur, done, at) = furthest_online_ep(rec_obj);
        if name.is_empty() || ep == 0 || at.is_empty() {
            continue;
        }
        let nk = anime::name_key(name);
        let key = if nk.is_empty() { k.clone() } else { nk };
        let keep_rec = online_map.get(&key).or_else(|| online_map.get(k));
        let pick_str = |f: &str| -> String {
            let a = rec.get(f).and_then(Value::as_str).unwrap_or("").trim();
            if !a.is_empty() {
                return a.to_string();
            }
            keep_rec
                .and_then(|kr| kr.get(f))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let count = rec
            .get("count")
            .and_then(Value::as_u64)
            .filter(|&c| c > 0)
            .or_else(|| keep_rec.and_then(|kr| kr.get("eps")).and_then(Value::as_u64))
            .unwrap_or(0);
        let advance = done && (count == 0 || ep < count);
        let (out_ep, out_label, out_pos, out_dur, out_done, next_up) = if advance {
            let next_ep = ep + 1;
            (next_ep, format!("第 {next_ep} 集"), 0.0, 0.0, false, true)
        } else {
            (ep, label.clone(), pos, dur, done, false)
        };
        let item = json!({
            "online": true,
            "dir": pick_str("dir"),
            "name": name,
            "path": "",
            "cover": pick_str("cover"),
            "sid": pick_str("sid"),
            "source": pick_str("source"),
            "subject": pick_str("subject"),
            "year": pick_str("year"),
            "kind": pick_str("kind"),
            "status": pick_str("status"),
            "desc": pick_str("desc"),
            "ep": out_ep,
            "s": 0,
            "label": out_label,
            "count": count,
            "at": at,
            "pos": out_pos,
            "duration": out_dur,
            "done": out_done,
            "nextUp": next_up,
            "fromLabel": if next_up { label } else { String::new() },
        });
        merge_resume_item(by_key, key, item);
    }
}

pub(super) fn with_obj_mut<F, R>(root: &mut Map<String, Value>, key: &str, f: F) -> Option<R>
where
    F: FnOnce(&mut Map<String, Value>) -> R,
{
    let v = root.entry(key.to_string()).or_insert_with(|| json!({}));
    if !v.is_object() {
        *v = json!({});
    }
    v.as_object_mut().map(f)
}

pub(super) fn remove_path_keys(map: &mut Map<String, Value>, target: &str) {
    let nk = anime::norm_key(target);
    map.retain(|k, _| k != target && anime::norm_key(k) != nk);
}

pub(super) fn apply_pin_action(doc: &mut Value, skey: &str, at: &str) -> Value {
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    let now_pinned = with_obj_mut(root, "resumePinned", |pinned| {
        if pinned.remove(skey).is_some() {
            false
        } else {
            pinned.insert(skey.to_string(), json!(at));
            true
        }
    })
    .unwrap_or(false);
    json!({"ok": true, "pinned": now_pinned})
}

pub(super) fn apply_hide_action(doc: &mut Value, skey: &str, at: &str) -> Value {
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    with_obj_mut(root, "resumeHidden", |m| m.insert(skey.to_string(), json!(at)));
    with_obj_mut(root, "resumePinned", |m| m.remove(skey));
    json!({"ok": true, "hidden": true})
}

pub(super) fn apply_unhide_action(doc: &mut Value, skey: &str) -> Value {
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    with_obj_mut(root, "resumeHidden", |m| m.remove(skey));
    json!({"ok": true, "hidden": false})
}

pub(super) fn apply_reset_action(doc: &mut Value, skey: &str, local_ser: Option<&anime::Series>) -> Value {
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    if let Some(s) = local_ser {
        let paths: Vec<String> = s.eps.iter().map(|e| e.path.clone()).collect();
        with_obj_mut(root, "seen", |seen| {
            for p in &paths {
                remove_path_keys(seen, p);
            }
        });
        with_obj_mut(root, "watch", |watch| {
            for p in &paths {
                remove_path_keys(watch, p);
            }
        });
    }
    with_obj_mut(root, "onlineWatch", |m| m.remove(skey));
    with_obj_mut(root, "resumeHidden", |m| m.remove(skey));
    with_obj_mut(root, "resumePinned", |m| m.remove(skey));
    with_obj_mut(root, "seriesDone", |m| m.remove(skey));
    json!({"ok": true, "reset": true})
}

pub(super) fn apply_finished_action(
    doc: &mut Value,
    skey: &str,
    body: &Map<String, Value>,
    at: &str,
) -> Value {
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    let val = body.get("value").and_then(Value::as_bool);
    with_obj_mut(root, "seriesDone", |m| match val {
        Some(b) => {
            m.insert(skey.to_string(), json!(b));
        }
        None => {
            m.remove(skey);
        }
    });
    json!({"ok": true, "finished": val, "at": at})
}

pub(super) fn apply_finished_many_action(
    doc: &mut Value,
    body: &Map<String, Value>,
    at: &str,
) -> Value {
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    let Some(items) = body.get("items").and_then(Value::as_array) else {
        return json!({"ok": false, "error": "缺少 items"});
    };
    let mut updated = 0usize;
    with_obj_mut(root, "seriesDone", |m| {
        for item in items {
            let Some(obj) = item.as_object() else { continue };
            let name = obj.get("name").and_then(Value::as_str).unwrap_or("").trim();
            let dir = obj.get("dir").and_then(Value::as_str).unwrap_or("").trim();
            let nk = anime::name_key(name);
            let skey = if !nk.is_empty() { nk } else { anime::norm_key(dir) };
            if skey.is_empty() { continue; }
            match obj.get("value").and_then(Value::as_bool) {
                Some(b) => { m.insert(skey, json!(b)); }
                None => { m.remove(&skey); }
            }
            updated += 1;
        }
    });
    json!({"ok": true, "updated": updated, "at": at})
}

pub(super) fn series_done_map(data_dir: &Path) -> Value {
    read_anime_doc(data_dir)
        .get("seriesDone")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}))
}

pub(super) fn apply_set_local_eps(
    root: &mut Map<String, Value>,
    s: &anime::Series,
    skey: &str,
    target_ep: u64,
    done: bool,
    at: &str,
) {
    let target_idx = s
        .eps
        .iter()
        .position(|e| e.e as u64 == target_ep)
        .or_else(|| {
            let i = (target_ep as usize).saturating_sub(1);
            (i < s.eps.len()).then_some(i)
        })
        .unwrap_or_else(|| s.eps.len().saturating_sub(1));
    for (i, ep) in s.eps.iter().enumerate() {
        if i < target_idx || (i == target_idx && done) {
            with_obj_mut(root, "seen", |m| m.insert(ep.path.clone(), json!(at)));
            with_obj_mut(root, "watch", |watch| {
                let prev_dur = get_path_entry(watch, &ep.path)
                    .and_then(|v| v.get("duration"))
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                remove_path_keys(watch, &ep.path);
                watch.insert(
                    ep.path.clone(),
                    json!({ "pos": prev_dur, "duration": prev_dur, "done": true, "at": at }),
                );
            });
        } else if i == target_idx {
            with_obj_mut(root, "seen", |m| m.insert(ep.path.clone(), json!(at)));
            with_obj_mut(root, "watch", |watch| {
                let prev_dur = get_path_entry(watch, &ep.path)
                    .and_then(|v| v.get("duration"))
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                remove_path_keys(watch, &ep.path);
                watch.insert(
                    ep.path.clone(),
                    json!({ "pos": 0.0, "duration": prev_dur, "done": false, "at": at }),
                );
            });
        } else {
            with_obj_mut(root, "seen", |m| remove_path_keys(m, &ep.path));
            with_obj_mut(root, "watch", |m| remove_path_keys(m, &ep.path));
        }
    }
    with_obj_mut(root, "onlineWatch", |m| m.remove(skey));
}

pub(super) fn apply_set_online_eps(
    root: &mut Map<String, Value>,
    skey: &str,
    body: &Map<String, Value>,
    target_ep: u64,
    done: bool,
    count_hint: u64,
    at: &str,
) {
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
    with_obj_mut(root, "onlineWatch", |ow| {
        let prev = ow.get(skey).cloned().unwrap_or_else(|| json!({}));
        let mut rec = prev.as_object().cloned().unwrap_or_default();
        let mut eps_map = Map::new();
        for n in 1..=target_ep {
            let is_done = n < target_ep || done;
            eps_map.insert(
                n.to_string(),
                json!({ "pos": 0.0, "duration": 0.0, "done": is_done, "at": at }),
            );
        }
        if !name.is_empty() {
            rec.insert("name".into(), json!(name));
        }
        rec.insert("ep".into(), json!(target_ep));
        rec.insert("label".into(), json!(format!("第 {target_ep} 集")));
        rec.insert("pos".into(), json!(0.0));
        rec.insert("duration".into(), json!(0.0));
        rec.insert("done".into(), json!(done));
        rec.insert("at".into(), json!(at));
        if count_hint > 0 {
            rec.insert("count".into(), json!(count_hint));
        }
        for f in ["cover", "sid", "source", "year", "subject", "kind", "status", "desc", "dir"] {
            let v = body.get(f).and_then(Value::as_str).unwrap_or("").trim();
            if !v.is_empty() {
                rec.insert(f.into(), json!(v));
            }
        }
        rec.insert("eps".into(), Value::Object(eps_map));
        ow.insert(skey.to_string(), Value::Object(rec));
    });
}

pub(super) fn apply_set_ep_action(
    doc: &mut Value,
    skey: &str,
    mark_all: bool,
    body: &Map<String, Value>,
    local_ser: Option<&anime::Series>,
    at: &str,
) -> Value {
    let mut target_ep = body.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let done = if mark_all {
        true
    } else {
        body.get("done").and_then(Value::as_bool).unwrap_or(true)
    };
    let count_hint = body.get("count").and_then(Value::as_u64).unwrap_or(0);
    if mark_all {
        target_ep = local_ser
            .and_then(|s| s.eps.iter().map(|e| e.e as u64).max().filter(|&m| m > 0).or(Some(s.count as u64)))
            .unwrap_or(count_hint.max(target_ep));
    }
    if target_ep == 0 {
        return apply_reset_action(doc, skey, local_ser);
    }
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    with_obj_mut(root, "resumeHidden", |m| m.remove(skey));
    if let Some(s) = local_ser {
        apply_set_local_eps(root, s, skey, target_ep, done, at);
    } else {
        apply_set_online_eps(root, skey, body, target_ep, done, count_hint, at);
    }
    json!({"ok": true, "ep": target_ep, "done": done, "at": at})
}

/// ISO 时间（UTC，秒级）。只用来比较先后与显示"看到哪一集"，时区不影响语义。
pub(super) fn iso_now() -> String {
    let secs = now_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// 天数→ 公历年月日。
pub(super) fn civil(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

