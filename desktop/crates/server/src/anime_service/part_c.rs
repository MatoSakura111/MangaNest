use super::*;

/// 把 `data/anime.json` 的 `onlineWatch` 合并进「继续观看」。
/// 合并卡内**每个源各出一个 target**（同源同桶、异源独立，02 §D）：不同源的 `ep/pos` 绝不互算，
/// 各自 `onlineEp` 保持该源自己的集号；代表源由 `merge_resume_item` 按 `at` 选，不跨源比集号。
pub(super) fn append_online_resume(
    data_dir: &Path,
    doc: &Value,
    scores: &Map<String, Value>,
    by_key: &mut HashMap<String, Value>,
) {
    let Some(ow) = doc.get("onlineWatch").and_then(Value::as_object) else {
        return;
    };
    let online_map: HashMap<String, Value> = online_records(data_dir).into_iter().collect();
    for (k, rec) in ow {
        let Some(rec_obj) = rec.as_object() else { continue };
        let name = rec.get("name").and_then(Value::as_str).unwrap_or("").trim();
        let nk = anime::name_key(name);
        let keep_rec = online_map.get(&nk).or_else(|| online_map.get(k));
        // meta 解析：优先子源自身，再回落合并记录，再回落在线记录索引。
        let pick_str = |src: &Map<String, Value>, f: &str| -> String {
            let a = src.get(f).and_then(Value::as_str).unwrap_or("").trim();
            if !a.is_empty() {
                return a.to_string();
            }
            let b = rec_obj.get(f).and_then(Value::as_str).unwrap_or("").trim();
            if !b.is_empty() {
                return b.to_string();
            }
            keep_rec
                .and_then(|kr| kr.get(f))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };
        // 有 sources 子表则每源一个 target；旧单条记录无 sources 时按合并记录本身出一个 target。
        let src_list: Vec<&Map<String, Value>> = match rec_obj.get("sources").and_then(Value::as_object) {
            Some(s) if !s.is_empty() => s.values().filter_map(|v| v.as_object()).collect(),
            _ => vec![rec_obj],
        };
        for src in src_list {
            let (ep, label, pos, dur, done, at) = furthest_online_ep(src);
            if ep == 0 || at.is_empty() {
                continue;
            }
            let count = src
                .get("count")
                .and_then(Value::as_u64)
                .filter(|&c| c > 0)
                .or_else(|| rec_obj.get("count").and_then(Value::as_u64).filter(|&c| c > 0))
                .or_else(|| keep_rec.and_then(|kr| kr.get("eps")).and_then(Value::as_u64))
                .unwrap_or(0);
            let dir_v = pick_str(src, "dir");
            let nm = src.get("name").and_then(Value::as_str).unwrap_or("").trim();
            let disp = if nm.is_empty() { name } else { nm };
            let bgm_sid = src
                .get("bgmSid")
                .and_then(Value::as_u64)
                .or_else(|| rec_obj.get("bgmSid").and_then(Value::as_u64))
                .or_else(|| keep_rec.and_then(|kr| kr.get("bgmSid")).and_then(Value::as_u64))
                .unwrap_or(0)
                .max(cached_bgm_sid_in(scores, disp));
            let kind = anime::title::parse_title(disp).kind;
            let key = if !disp.is_empty() {
                anime::identity::card_key(disp, &dir_v, bgm_sid, kind)
            } else {
                k.clone()
            };
            let advance = done && (count == 0 || ep < count);
            let (out_ep, out_label, out_pos, out_dur, out_done, next_up) = if advance {
                let next_ep = ep + 1;
                (next_ep, format!("第 {next_ep} 集"), 0.0, 0.0, false, true)
            } else {
                (ep, label.clone(), pos, dur, done, false)
            };
            let item = json!({
                "key": &key,
                "online": true, "sourceKind": "online", "bgmSid": bgm_sid,
                "dir": dir_v,
                "name": disp,
                "path": "",
                "cover": pick_str(src, "cover"),
                "sid": pick_str(src, "sid"),
                "source": pick_str(src, "source"),
                "subject": pick_str(src, "subject"),
                "year": pick_str(src, "year"),
                "kind": pick_str(src, "kind"),
                "status": pick_str(src, "status"),
                "desc": pick_str(src, "desc"),
                "ep": out_ep,
                "onlineEp": out_ep,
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

/// reset 作用域：默认只清在线侧（DS-11），本地/双侧需显式 `scope`。
pub(super) fn reset_scope(body: &Map<String, Value>, fallback: &'static str) -> &'static str {
    match body.get("scope").and_then(Value::as_str).map(str::trim) {
        Some("online") => "online",
        Some("local") => "local",
        Some("both") => "both",
        _ => fallback,
    }
}

pub(super) fn apply_reset_action(
    doc: &mut Value,
    skey: &str,
    local_ser: Option<&anime::Series>,
    scope: &str,
) -> Value {
    let Some(root) = doc.as_object_mut() else {
        return json!({"ok": false});
    };
    let clear_local = scope == "local" || scope == "both";
    let clear_online = scope == "online" || scope == "both";
    if clear_local {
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
    }
    if clear_online {
        with_obj_mut(root, "onlineWatch", |m| m.remove(skey));
    }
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
            let bgm_sid = bgm_sid_from_dir(dir).max(bgm_sid_from_dir(name));
            let kind = anime::title::parse_title(name).kind;
            let skey = anime::identity::card_key(name, dir, bgm_sid, kind);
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

/// 从已读出的 `anime.json` 文档派生 `seriesDone` 视图（非 object 当 `{}`）。
pub(super) fn series_done_from_doc(doc: &Value) -> Value {
    doc.get("seriesDone")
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
        let fallback = if local_ser.is_some() { "local" } else { "online" };
        return apply_reset_action(doc, skey, local_ser, reset_scope(body, fallback));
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

/// 破坏性操作前把当前 anime.json 原字节复制到 `backups/anime-pre-<op>-<ts>.json`（只复制、原子写）。
pub(super) fn backup_anime_pre(data_dir: &Path, op: &str) -> std::io::Result<()> {
    let src = data_dir.join("anime.json");
    if !src.is_file() {
        return Ok(());
    }
    let raw = std::fs::read(&src)?;
    let dir = data_dir.join("backups");
    std::fs::create_dir_all(&dir)?;
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let ms = (now_secs() * 1000.0).round() as u64;
    let dest = dir.join(format!("anime-pre-{op}-{ms}-{seq}.json"));
    mh_core::atomic::atomic_bytes(&dest, &raw)
}

/// 规范时间格式：UTC 毫秒 ISO `...mmmZ`（与 Web `toISOString()` 同形，DS-10）。
pub(super) fn iso_now() -> String {
    let ms = (now_secs() * 1000.0).round() as i64;
    iso_from_ms(ms)
}

pub(super) fn iso_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// epoch 归一：`< 1e11` 视为秒并乘 1000（与 `sync-snapshot-core.js` normalizeEpochMs 一致）。
pub(super) fn normalize_epoch_ms(n: f64) -> i64 {
    if !n.is_finite() || n <= 0.0 {
        return 0;
    }
    let ms = if n < 1e11 { n * 1000.0 } else { n };
    ms.round() as i64
}

/// 存储层时间统一成数值毫秒：数字 / 数字串 / ISO（裸 ISO 按 UTC，不按本地时区）。
pub(super) fn parse_time_ms(v: &Value) -> i64 {
    match v {
        Value::Number(n) => n.as_f64().map(normalize_epoch_ms).unwrap_or(0),
        Value::String(s) => parse_time_ms_str(s),
        _ => 0,
    }
}

pub(super) fn parse_time_ms_str(raw: &str) -> i64 {
    let t = raw.trim();
    if t.is_empty() || !t.is_ascii() {
        return 0;
    }
    if t.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return t.parse::<f64>().map(normalize_epoch_ms).unwrap_or(0);
    }
    let b = t.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return 0;
    }
    let (Some(y), Some(mo), Some(d)) = (
        t[0..4].parse::<i64>().ok(),
        t[5..7].parse::<i64>().ok(),
        t[8..10].parse::<i64>().ok(),
    ) else {
        return 0;
    };
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return 0;
    }
    let mut ms_of_day = 0i64;
    let mut tail = "";
    if b.len() > 10 {
        if b[10] != b'T' && b[10] != b' ' {
            return 0;
        }
        if b.len() < 19 || b[13] != b':' || b[16] != b':' {
            return 0;
        }
        let (Some(hh), Some(mm), Some(ss)) = (
            t[11..13].parse::<i64>().ok(),
            t[14..16].parse::<i64>().ok(),
            t[17..19].parse::<i64>().ok(),
        ) else {
            return 0;
        };
        ms_of_day = hh * 3_600_000 + mm * 60_000 + ss * 1000;
        let mut i = 19usize;
        if i < b.len() && b[i] == b'.' {
            i += 1;
            let start = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            if i == start {
                return 0;
            }
            let frac = format!("0.{}", &t[start..i]).parse::<f64>().unwrap_or(0.0);
            ms_of_day += (frac * 1000.0).round() as i64;
        }
        tail = t[i..].trim();
    }
    let base_days = days_from_civil(y, mo as u32, d as u32);
    let mut base = base_days * 86_400_000 + ms_of_day;
    if tail.starts_with('+') || tail.starts_with('-') {
        let sign = if tail.starts_with('-') { -1i64 } else { 1i64 };
        let body = tail[1..].replace(':', "");
        let th = body.get(0..2).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
        let tm = body.get(2..4).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
        base -= sign * (th * 3_600_000 + tm * 60_000);
    }
    base
}

/// 公历年月日 → 自 1970-01-01 起的天数（civil 的逆变换）。
pub(super) fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m as i64 - 3 } else { m as i64 + 9 };
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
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

