use super::*;

/// 把云端书「放进书库」——**不下载任何文件**，只写一条账本记录。
pub async fn import(state: &Arc<AppState>, store_key: &str, ids: &[String]) -> Value {
    let cfg = state.config();
    let Some(row) = state.store.store(store_key) else {
        return json!({"ok": false, "error": format!("没有这个库：{store_key}")});
    };
    let drv = match state.cloud.driver(&cfg, store_key).await {
        Ok(d) => d,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let prefix = prefix_of(&row);
    let list_prefix = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let items = match drv.list_prefix(&list_prefix, LIST_LIMIT).await {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": format!("列不了这个库：{e}")}),
    };
    let mut groups = group_objects(&items, &prefix);
    groups.retain(|_, g| !g.pages.is_empty() || !g.pack.is_empty());
    let want: Vec<String> = if ids.is_empty() {
        groups.keys().cloned().collect()
    } else {
        ids.to_vec()
    };

    let led = Ledger::build(&state.index);
    let mut have: HashSet<String> = HashSet::new();
    for rid in led.by_id.keys() {
        have.insert(rid.clone());
    }
    for (cid, _) in &led.aliases {
        have.insert(cid.clone());
    }

    let todo: Vec<String> = want
        .iter()
        .filter(|b| groups.contains_key(*b) && !have.contains(*b))
        .cloned()
        .collect();
    let mans = meta::many(&drv, &todo).await;

    let now = {
        let stamp = crate::cloud::s3::amz_date_from_unix(now_secs());
        format!(
            "{}-{}-{} {}:{}:{}",
            &stamp[0..4],
            &stamp[4..6],
            &stamp[6..8],
            &stamp[9..11],
            &stamp[11..13],
            &stamp[13..15]
        )
    };
    let mut imported = Vec::new();
    let mut skipped = Vec::new();
    for bid in &want {
        let Some(g) = groups.get(bid) else {
            skipped.push(json!({"id": bid, "why": "桶里已经没有这本书的对象了"}));
            continue;
        };
        if have.contains(bid) {
            skipped.push(json!({"id": bid, "why": "书库里已经有了"}));
            continue;
        }
        let Some(man) = mans.get(bid) else {
            skipped.push(json!({"id": bid, "why": "云端没有这本书的清单（mh.json），认不出书名"}));
            continue;
        };
        let mut page_files = Map::new();
        for (no, key) in &g.map {
            page_files.insert(no.to_string(), json!(key));
        }
        let pages = if page_files.is_empty() {
            man.1
        } else {
            page_files.len()
        };
        let path = format!("cloud:/{store_key}/{bid}");
        let mut rec = Map::new();
        rec.insert("title".into(), json!(man.0));
        rec.insert("path".into(), json!(path));
        rec.insert("cloudId".into(), json!(bid));
        rec.insert("store".into(), json!(store_key));
        rec.insert(
            "mode".into(),
            json!(if g.pack.is_empty() { "pages" } else { "pack" }),
        );
        rec.insert(
            "kind".into(),
            json!(if g.pack.is_empty() {
                ""
            } else if g.pack.to_lowercase().ends_with(".pdf") {
                "pdf"
            } else {
                "zip"
            }),
        );
        rec.insert("fileId".into(), json!(g.pack.clone()));
        rec.insert("pageFiles".into(), Value::Object(page_files));
        rec.insert("totalCount".into(), json!(pages));
        rec.insert("uploadedCount".into(), json!(if g.map.is_empty() { 1 } else { g.map.len() }));
        rec.insert("importedFrom".into(), json!("cloud"));
        rec.insert("uploadedAt".into(), json!(now));
        if let Err(e) = state.index.put(&path, rec) {
            skipped.push(json!({"id": bid, "why": format!("账本写不进去：{e}")}));
            continue;
        }
        imported.push(json!({"id": bid, "title": man.0}));
    }
    json!({
        "ok": true, "imported": imported.len(), "books": imported,
        "skipped": skipped, "store": store_key,
    })
}
