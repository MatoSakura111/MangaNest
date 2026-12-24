use super::*;

/// 真去列每个库。单个库炸了不影响其它库 —— 错误跟着那个库走。
pub async fn collect(state: &Arc<AppState>, fresh: bool) -> Value {
    if !fresh {
        if let Some((saved, mut payload)) = cache_read(state) {
            let age = now_secs().saturating_sub(saved);
            if age < CACHE_TTL {
                payload["cache_age"] = json!(age);
                payload["stale"] = json!(age > STALE_SEC);
                return payload;
            }
        }
    }

    let cfg = state.config();
    let led = Ledger::build(&state.index);
    let local = local_paths(&state.index);
    let mut stores = Vec::new();
    let mut all_ok = true;
    for row in state.store.stores() {
        let key = s_of(row.get("key"));
        let provider = s_of(row.get("provider"));
        let mut item = match state.cloud.driver(&cfg, &key).await {
            Err(e) => {
                all_ok = false;
                json!({
                    "state": "error", "error": e, "books": [], "objects": 0,
                    "bytes": 0, "unverified": false, "truncated": false
                })
            }
            Ok(drv) => {
                let got = if provider == "s3" {
                    bucket_books(BucketArgs {
                        row: &row,
                        drv,
                        led: &led,
                        local: &local,
                        cfg: &cfg,
                    })
                    .await
                } else {
                    ledger_books(&row, &led, &local)
                };
                if got.get("state").and_then(Value::as_str) == Some("error") {
                    all_ok = false;
                }
                got
            }
        };
        item["key"] = json!(key);
        item["label"] = row.get("label").cloned().unwrap_or(json!(key));
        item["provider"] = json!(provider);
        stores.push(item);
    }
    let payload = json!({
        "ok": true,
        "stores": stores,
        "legacy": legacy_pages(&led, &local),
        "cache_age": 0,
        "stale": false,
    });
    if all_ok && !stores.is_empty() {
        // **只缓存成功的结果**：连不上/报错落盘，下次打开会拿一份"看起来是空的"清单糊弄人
        cache_write(state, &payload);
    }
    payload
}

/// 桶里认得出的书 + 只有 mh.json 的空目录（`junk` 的第一部分）。
pub(super) fn audit_books(
    groups: &BTreeMap<String, Group>,
    led: &Ledger,
    mans: &HashMap<String, (String, usize)>,
    prefix: &str,
) -> (Vec<Value>, Vec<Value>, HashSet<String>) {
    let mut books = Vec::new();
    let mut junk = Vec::new();
    let mut seen = HashSet::new();
    for (bid, g) in groups {
        seen.insert(bid.clone());
        let rec = led.rec(bid);
        let man = mans.get(bid);
        let n = g.pages.len();
        if n == 0 && g.pack.is_empty() {
            junk.push(json!({
                "id": bid,
                "key": if prefix.is_empty() { bid.clone() } else { format!("{prefix}/{bid}") },
                "bytes": g.bytes,
                "why": "目录里没有页图、也没有整包",
            }));
            continue;
        }
        let title = rec
            .map(|r| s_of(r.get("title")))
            .filter(|t| !t.is_empty())
            .or_else(|| man.map(|m| m.0.clone()))
            .unwrap_or_default();
        let pages = if n > 0 {
            n
        } else {
            rec.map(page_count)
                .filter(|v| *v > 0)
                .or_else(|| man.map(|m| m.1))
                .unwrap_or(0)
        };
        books.push(json!({
            "id": bid,
            "title": title,
            "pages": pages,
            "bytes": g.bytes,
            "pack": !g.pack.is_empty(),
            "inLedger": rec.is_some(),
        }));
    }
    (books, junk, seen)
}

/// 键形状不对的散对象。返回 (个数, 字节数) —— 它们不占"空目录"那一栏。
pub(super) fn loose_report(
    items: &[(String, u64)],
    groups: &BTreeMap<String, Group>,
    prefix: &str,
    junk: &mut Vec<Value>,
) -> (usize, u64) {
    let mut known: HashSet<&str> = HashSet::new();
    for g in groups.values() {
        for k in g.map.values() {
            known.insert(k.as_str());
        }
        if !g.pack.is_empty() {
            known.insert(g.pack.as_str());
        }
    }
    let mut loose = 0usize;
    let mut loose_bytes = 0u64;
    for (key, size) in items {
        if known.contains(key.as_str()) {
            continue;
        }
        let (bid2, _) = split_obj(key, prefix);
        if !bid2.is_empty() {
            continue; // 属于某本书目录、但不是页图/整包（例如 mh.json）
        }
        loose += 1;
        loose_bytes += size;
        if junk.len() < 200 {
            junk.push(json!({"id": "", "key": key, "bytes": size, "why": "键形状不对"}));
        }
    }
    (loose, loose_bytes)
}

pub async fn audit(state: &Arc<AppState>, store_key: &str) -> Value {
    let cfg = state.config();
    let rows = state.store.stores();
    let row = if store_key.trim().is_empty() {
        let def = cloud::default_key(&cfg);
        rows.iter().find(|r| s_of(r.get("key")) == def)
    } else {
        rows.iter().find(|r| s_of(r.get("key")) == store_key.trim())
    };
    let Some(row) = row else {
        return json!({"ok": false, "error": "还没有配云端库（设置页「多仓库」里加一条）"});
    };
    let key = s_of(row.get("key"));
    let drv = match state.cloud.driver(&cfg, &key).await {
        Ok(d) => d,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let prefix = prefix_of(row);
    let list_prefix = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let items = match drv.list_prefix(&list_prefix, LIST_LIMIT).await {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": format!("连不上这个库：{e}")}),
    };
    let groups = group_objects(&items, &prefix);
    let led = Ledger::build(&state.index);

    let mut mine: HashMap<String, (String, Map<String, Value>)> = HashMap::new();
    for (bid, rec) in led.uniq() {
        if store_of(rec) != key {
            continue;
        }
        let bucket = led.bucket_id(&bid, Some(rec));
        mine.insert(bucket, (bid, rec.clone()));
    }

    let unknown: Vec<String> = groups
        .keys()
        .filter(|b| led.rec(b).is_none())
        .cloned()
        .collect();
    let mans = meta::many(&drv, &unknown).await;

    let (books, mut junk, seen) = audit_books(&groups, &led, &mans, &prefix);
    let (loose, loose_bytes) = loose_report(&items, &groups, &prefix, &mut junk);
    let is_empty_dir = |j: &Value| {
        j.get("id")
            .and_then(Value::as_str)
            .map(|s| !s.is_empty())
            .unwrap_or(false)
    };
    let empty_dirs = junk.iter().filter(|j| is_empty_dir(j)).count();
    // 散对象的字节单独加（它们也在 junk 里，别算两遍）
    let junk_bytes: u64 = junk
        .iter()
        .filter(|j| is_empty_dir(j))
        .filter_map(|j| j.get("bytes").and_then(Value::as_u64))
        .sum::<u64>()
        + loose_bytes;
    let not_in_ledger = books
        .iter()
        .filter(|b| b.get("inLedger") == Some(&json!(false)))
        .count();

    // 账本说在这个库、桶里却没有（只在这本确实登记过引用时才敢这么判）
    let mut missing = Vec::new();
    for (bucket, (real, rec)) in &mine {
        if seen.contains(bucket) || !has_refs(rec) {
            continue;
        }
        missing.push(json!({
            "id": real,
            "title": s_of(rec.get("title")),
            "path": s_of(rec.get("path")),
            "why": "账本里有、桶里找不到这个目录",
        }));
    }

    json!({
        "ok": true,
        "store": key,
        "label": row.get("label").cloned().unwrap_or(json!(key)),
        "prefix": prefix,
        "objects": items.len(),
        "bytes": items.iter().map(|(_, s)| *s).sum::<u64>(),
        "books": books,
        "missing": missing,
        "junk": junk,
        "counts": {
            "inBucket": books.len(),
            "notInLedger": not_in_ledger,
            "missing": missing.len(),
            "junk": empty_dirs + loose,
            "junkBytes": junk_bytes,
        },
    })
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_pages_and_packs() {
        let items = vec![
            ("mh/111/p0002.jpg".to_string(), 20),
            ("mh/111/p0001.jpg".to_string(), 10),
            ("mh/111/p0002.jpg".to_string(), 20),
            ("mh/111/book.tar.gz".to_string(), 99),
            ("mh/111/mh.json".to_string(), 5),
            ("mh/222/p0001.jpg".to_string(), 7),
            ("loose.jpg".to_string(), 1),
        ];
        let g = group_objects(&items, "mh");
        assert_eq!(g.len(), 2);
        let a = &g["111"];
        assert_eq!(a.pages.len(), 2);
        assert_eq!(a.first, "mh/111/p0001.jpg");
        assert_eq!(a.pack, "mh/111/book.tar.gz", "复合后缀也要认出整包");
        assert_eq!(a.bytes, 20 + 10 + 99, "mh.json 不计入书的大小");
        assert_eq!(g["222"].pages.len(), 1);
    }

    #[test]
    fn duplicate_keys_count_once() {
        let items = vec![
            ("mh/1/p0001.jpg".to_string(), 10),
            ("mh/1/p0001.jpg".to_string(), 10),
        ];
        let g = group_objects(&items, "mh");
        assert_eq!(g["1"].pages.len(), 1);
        assert_eq!(g["1"].bytes, 10);
    }

    #[test]
    fn page_number_rules() {
        assert_eq!(page_no("p0007.jpg"), 7);
        assert_eq!(page_no("P12.PNG"), 12);
        assert_eq!(page_no("cover.jpg"), 0);
        assert_eq!(page_no("p.jpg"), 0);
        assert_eq!(page_no("p12a.jpg"), 0);
    }

    #[test]
    fn split_object_shape() {
        assert_eq!(
            split_obj("mh/123/p0001.jpg", "mh"),
            ("123".to_string(), "p0001.jpg".to_string())
        );
        assert_eq!(split_obj("mh/123/x/y.jpg", "mh"), (String::new(), String::new()));
        assert_eq!(split_obj("other/123/p.jpg", "mh"), (String::new(), String::new()));
        assert_eq!(
            split_obj("123/p.jpg", ""),
            ("123".to_string(), "p.jpg".to_string())
        );
    }

    #[test]
    fn split_archive_path_counts_as_local() {
        let dir = std::env::temp_dir().join(format!("mh-cloudlist-split-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let zip = dir.join("book.zip");
        std::fs::write(&zip, b"PK\x05\x06").unwrap();
        let split = format!("{}#002_第2話", zip.to_string_lossy());
        assert!(local_exists(&split), "宿主 zip 在盘上，分话书应算本地已有");
        let gone = format!("{}#001", dir.join("missing.zip").to_string_lossy());
        assert!(!local_exists(&gone), "宿主 zip 不在了就不算本地已有");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn entries_sort_missing_first_then_title() {
        let local = HashMap::new();
        let mut v = vec![
            entry("1", None, &local, 1, 0, "", "remote", false, None),
            entry("2", None, &local, 1, 0, "", "remote", false, None),
        ];
        v[0]["inLib"] = json!(true);
        v[0]["title"] = json!("B");
        v[1]["inLib"] = json!(false);
        v[1]["title"] = json!("A");
        sort_books(&mut v);
        assert_eq!(v[0]["title"], "A", "本机没有的排前面");
    }

    #[test]
    fn relay_url_encodes_every_segment() {
        let u = object_url("r2", "mh/123/p0001.jpg", true);
        assert_eq!(u, "/api/cloud/img/r2/mh/123/p0001.jpg?t=1");
        let u2 = object_url("r2", "mh/书 1/p 1.jpg", false);
        assert!(u2.contains("%E4%B9%A6%201"), "{u2}");
    }

    #[test]
    fn pack_books_get_a_thumb_endpoint_not_an_empty_string() {
        assert_eq!(
            pack_thumb_url("r2", "123"),
            "/api/cloud/thumb?store=r2&id=123"
        );
        let u = pack_thumb_url("r 2", "书 1");
        assert!(u.contains("store=r%202"), "{u}");
        assert!(u.contains("id=%E4%B9%A6%201"), "{u}");
    }

    #[test]
    fn legacy_lists_only_unmigrated_pages() {
        let mut rec = Map::new();
        rec.insert("title".into(), json!("老书"));
        rec.insert(
            "pages".into(),
            json!([{"url": "https://telegra.ph/X", "images": 5}]),
        );
        let mut have = Map::new();
        have.insert("pageFiles".into(), json!({"1": "F"}));
        let led = Ledger {
            by_id: [("1".to_string(), rec), ("2".to_string(), have)]
                .into_iter()
                .collect(),
            aliases: HashMap::new(),
        };
        let local = HashMap::new();
        let got = legacy_pages(&led, &local);
        assert_eq!(got.len(), 1, "已有引用的不算 legacy");
        assert_eq!(got[0]["pages"], 5);
    }

    #[test]
    fn ledger_build_uses_pairs_key_when_path_field_missing() {
        let dir = std::env::temp_dir().join(format!("mh-cloudlist-ledger-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let idx = mh_core::index::Index::new(&dir);
        let mut books = Map::new();
        books.insert(
            "f:/lib/book".to_string(),
            json!({
                "title": "上传书",
                "store": "main",
                "pageFiles": {"1": "F1"},
                "totalCount": 1
            }),
        );
        idx.replace_books(books).unwrap();
        let led = Ledger::build(&idx);
        let bid = book_id_str("f:/lib/book");
        assert!(led.rec(&bid).is_some(), "没有 path 字段也要按 pairs 键建立映射");
        assert_eq!(led.uniq().len(), 1);
        let rec = led.rec(&bid).unwrap();
        assert_eq!(store_of(rec), "main");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

