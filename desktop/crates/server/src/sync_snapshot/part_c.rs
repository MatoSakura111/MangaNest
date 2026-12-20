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

/// 将合并后的快照安全落盘（不覆盖本机路径与密钥）。
pub fn apply_snapshot(state: &AppState, merged: &Value, unseal_secret: Option<&str>) -> ApplyReport {
    let mut rep = ApplyReport::default();
    rep.config_keys = apply_config_part(state, merged, unseal_secret);
    if rep.config_keys > 0 {
        rep.changed_domains.push("config");
    }
    rep.progress_count = apply_progress_part(state, merged);
    if rep.progress_count > 0 {
        rep.changed_domains.push("progress");
    }

    if let Some(an) = merged.get("anime").and_then(Value::as_object) {
        let mut doc = an.clone();
        let cfg = state.store.config();
        resolve_anime_paths(state, &cfg, &mut doc);
        rep.anime_count = doc.get("onlineWatch").and_then(Value::as_object).map(|m| m.len()).unwrap_or(0)
            + doc.get("watch").and_then(Value::as_object).map(|m| m.len()).unwrap_or(0);
        let anime_path = state.data_dir.join("anime.json");
        if let Err(e) = atomic_json(&anime_path, &Value::Object(doc), None) {
            tracing::warn!(path = %anime_path.display(), error = %e, "同步写入 anime.json 失败");
        }
        rep.changed_domains.push("anime");
    }

    if let Some(ao) = merged.get("animeOnline") {
        let items = ao.get("items").and_then(Value::as_object).cloned().unwrap_or_default();
        let tombs = ao.get("tombstones").and_then(Value::as_object).cloned().unwrap_or_default();
        if !items.is_empty() || !tombs.is_empty() {
            if let Err(e) = anime_online::write_online_doc(&state.data_dir, &items, &tombs) {
                tracing::warn!(error = %e, "同步写入 anime_online.json 失败");
            }
            if !rep.changed_domains.contains(&"anime") {
                rep.changed_domains.push("anime");
            }
        }
    }

    apply_online_part(state, merged, unseal_secret);

    if let Some(bm) = merged.get("bookMeta").and_then(Value::as_object) {
        if !bm.is_empty() {
            let meta_path = state.data_dir.join("meta.json");
            if let Err(e) = atomic_json(&meta_path, &Value::Object(bm.clone()), Some(1)) {
                tracing::warn!(path = %meta_path.display(), error = %e, "同步写入 meta.json 失败");
            }
        }
    }

    rep.book_count = apply_book_index_part(state, merged);
    if rep.book_count > 0 {
        rep.changed_domains.push("library");
    }
    rep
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

