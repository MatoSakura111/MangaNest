use super::*;

pub(super) struct BucketArgs<'a> {
    pub(super) row: &'a Map<String, Value>,
    pub(super) drv: Arc<dyn Driver>,
    pub(super) led: &'a Ledger,
    pub(super) local: &'a HashMap<String, String>,
    pub(super) cfg: &'a Map<String, Value>,
}

pub(super) async fn bucket_books(a: BucketArgs<'_>) -> Value {
    let key = s_of(a.row.get("key"));
    let prefix = prefix_of(a.row);
    let list_prefix = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let items = match a.drv.list_prefix(&list_prefix, LIST_LIMIT).await {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "state": "error", "error": format!("连不上这个库：{e}"),
                "books": [], "objects": 0, "bytes": 0, "unverified": false,
                "truncated": false, "backfillable": 0
            })
        }
    };
    let mut groups = group_objects(&items, &prefix);
    groups.retain(|_, g| !g.pages.is_empty() || !g.pack.is_empty());

    let unknown: Vec<String> = groups
        .keys()
        .filter(|b| a.led.rec(b).is_none())
        .cloned()
        .collect();
    let mans = meta::many(&a.drv, &unknown).await;
    let relay = relay_enabled(a.cfg, a.drv.provider());
    let base = a.drv.public_base();
    let keys: HashSet<&str> = items.iter().map(|(k, _)| k.as_str()).collect();

    let mut books = Vec::new();
    for (bid, g) in &groups {
        let rec = a.led.rec(bid);
        let man = mans.get(bid);
        let n_pages = if g.pages.is_empty() {
            // 整包在桶里只有一个对象，页数只有账本/清单知道 —— 不许写成「1 张」
            rec.map(page_count)
                .filter(|n| *n > 0)
                .or_else(|| man.map(|m| m.1))
                .unwrap_or(0)
        } else {
            g.pages.len()
        };
        let thumb = if g.first.is_empty() {
            if g.pack.is_empty() {
                String::new()
            } else {
                /* 整包书桶里只有一个 book.zip/pdf：让后端现取第一张图。
                   cloudimg::get_cloud_thumb 会按 64MB 上限取包、解首图并缓存；
                   以前这里回空串，云端列表里整包书全是占位图。 */
                pack_thumb_url(&key, bid)
            }        } else if relay {
            object_url(&key, &g.first, true)
        } else {
            format!("{base}{}", g.first)
        };
        books.push(entry(
            bid,
            rec,
            a.local,
            n_pages,
            g.bytes,
            &thumb,
            "remote",
            false,
            man,
        ));
    }

    // 账本说在**这个库**、桶里却没有 —— 只在这本确实登记过引用时才敢这么判
    for (bid, rec) in a.led.uniq() {
        let bucket = a.led.bucket_id(&bid, Some(rec));
        if groups.contains_key(&bucket) || store_of(rec) != key || !has_refs(rec) {
            continue;
        }
        books.push(entry(
            &bid,
            Some(rec),
            a.local,
            page_count(rec),
            rec.get("size").and_then(Value::as_u64).unwrap_or(0),
            "",
            "ledger",
            true,
            None,
        ));
    }
    sort_books(&mut books);

    // 「补清单」：库里有账本、桶里却没有 mh.json 的书
    let mut backfillable = 0;
    for (bid, rec) in a.led.uniq() {
        if store_of(rec) != key || !has_refs(rec) {
            continue;
        }
        let bucket = a.led.bucket_id(&bid, Some(rec));
        let meta_key = if prefix.is_empty() {
            format!("{bucket}/{}", meta::NAME)
        } else {
            format!("{prefix}/{bucket}/{}", meta::NAME)
        };
        if !keys.contains(meta_key.as_str()) {
            backfillable += 1;
        }
    }

    json!({
        "state": if books.is_empty() { "empty" } else { "ok" },
        "error": "",
        "objects": items.len(),
        "bytes": items.iter().map(|(_, s)| *s).sum::<u64>(),
        "unverified": false,
        "truncated": items.len() >= LIST_LIMIT,
        "backfillable": backfillable,
        "books": books,
    })
}

pub(super) fn ledger_books(row: &Map<String, Value>, led: &Ledger, local: &HashMap<String, String>) -> Value {
    let key = s_of(row.get("key"));
    let mut books = Vec::new();
    for (bid, rec) in led.uniq() {
        if store_of(rec) != key || !has_refs(rec) {
            continue;
        }
        books.push(entry(
            &bid,
            Some(rec),
            local,
            page_count(rec),
            rec.get("size").and_then(Value::as_u64).unwrap_or(0),
            "",
            "ledger",
            false,
            None,
        ));
    }
    sort_books(&mut books);
    json!({
        "state": if books.is_empty() { "empty" } else { "ledger" },
        "error": "",
        "objects": Value::Null,
        "bytes": Value::Null,
        "unverified": true,
        "truncated": false,
        "books": books,
    })
}

/// 只有 Telegraph 页面、从没进过任何库的书。
pub(super) fn legacy_pages(led: &Ledger, local: &HashMap<String, String>) -> Vec<Value> {
    let mut out = Vec::new();
    for (bid, rec) in led.uniq() {
        if has_refs(rec) {
            continue;
        }
        let pages = rec.get("pages").and_then(Value::as_array).cloned().unwrap_or_default();
        if pages.is_empty() {
            continue; // 连阅读页都没有 = 真的没传过，不列
        }
        let imgs: u64 = pages
            .iter()
            .map(|p| p.get("images").and_then(Value::as_u64).unwrap_or(0))
            .sum();
        out.push(json!({
            "id": bid,
            "title": s_of(rec.get("title")),
            "pages": imgs,
            "url": pages[0].get("url").and_then(Value::as_str).unwrap_or(""),
            "inLib": local.contains_key(&bid),
            "kind": "legacy",
        }));
    }
    out.sort_by(|a, b| {
        let t = |v: &Value| v.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        t(a).cmp(&t(b))
    });
    out
}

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
