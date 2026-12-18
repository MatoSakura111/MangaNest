use super::*;

pub(super) fn s_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// 从 telegra.ph 链接里取 path（最后一个路径段）。
pub fn path_of_link(link: &str) -> String {
    let l = link.trim();
    if l.is_empty() {
        return String::new();
    }
    // 认 https://telegra.ph/xxx、http(s)://telegra.ph/xxx?y、telegra.ph/xxx
    let no_scheme = l
        .strip_prefix("https://")
        .or_else(|| l.strip_prefix("http://"))
        .unwrap_or(l);
    let host_end = no_scheme.find('/').unwrap_or(no_scheme.len());
    let host = &no_scheme[..host_end];
    if !host.eq_ignore_ascii_case("telegra.ph") && !host.eq_ignore_ascii_case("www.telegra.ph") {
        return String::new();
    }
    let rest = &no_scheme[host_end..];
    let seg = rest
        .trim_start_matches('/')
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim();
    // 只认单段（telegra.ph 的页面就是 `/Page-11-23`）
    if seg.is_empty() || seg.contains('/') {
        return String::new();
    }
    seg.to_string()
}

/// 把页面 content 里所有 `<img src>` 抽出来（保序）。
pub fn images_of(content: &Value) -> Vec<String> {
    fn walk(node: &Value, out: &mut Vec<String>) {
        match node {
            Value::Array(a) => {
                for x in a {
                    walk(x, out);
                }
            }
            Value::Object(o) => {
                // telegra.ph 的节点形状是 {"tag":"img","attrs":{"src":"..."}}
                let tag = o.get("tag").and_then(Value::as_str).unwrap_or("");
                if tag.eq_ignore_ascii_case("img") {
                    if let Some(src) = o
                        .get("attrs")
                        .and_then(|a| a.get("src"))
                        .and_then(Value::as_str)
                    {
                        let s = src.trim();
                        if !s.is_empty() {
                            out.push(s.to_string());
                        }
                    }
                    return;
                }
                if let Some(children) = o.get("children") {
                    walk(children, out);
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(content, &mut out);
    out
}

/// 这张出图地址属于哪个库 → `(库 key, 出图前缀)`。认不出回 `("", "")`。
pub(super) async fn store_for_src(state: &Arc<AppState>, src: &str) -> (String, String) {
    let cfg = state.config();
    for row in state.store.stores() {
        let key = s_of(row.get("key"));
        if key.is_empty() {
            continue;
        }
        // 驱动建不起来（配置不全）就跳过，别让整批失败
        let Ok(drv) = crate::cloud::driver_for(&cfg, &key).await else {
            continue;
        };
        let base = drv.public_base();
        let base = base.trim_end_matches('/');
        if !base.is_empty() && src.starts_with(base) {
            return (key, base.to_string());
        }
    }
    (String::new(), String::new())
}

/// 一条链接 → 预览项（**不写账本**）。
pub(super) async fn import_item(state: &Arc<AppState>, path: &str, link: &str) -> Value {
    if path.is_empty() {
        return json!({"link": link, "ok": false, "why": "不是 telegra.ph 链接"});
    }
    let cfg = state.config();
    let tr = state.cloud.transport(&cfg, 20).await;
    let cli = crate::telegraph_client::TelegraphClient::new(tr);
    let pg = match cli.get_page(path, true).await {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "link": link, "path": path, "ok": false,
                "why": e.chars().take(140).collect::<String>(),
            })
        }
    };
    // telegraph 的返回是 {ok:true, result:{...}}
    let result = pg.get("result").cloned().unwrap_or_else(|| pg.clone());
    let content = result.get("content").cloned().unwrap_or(json!([]));
    let srcs = images_of(&content);
    if srcs.is_empty() {
        return json!({"link": link, "path": path, "ok": false, "why": "页面里没有图"});
    }
    let (store_key, base) = store_for_src(state, &srcs[0]).await;
    let refs: Vec<String> = if base.is_empty() {
        Vec::new()
    } else {
        srcs.iter()
            .filter_map(|x| x.strip_prefix(&base).map(str::to_string))
            .collect()
    };
    let title = result
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string();
    let url = result
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("https://telegra.ph/{path}"));
    json!({
        "link": link,
        "path": path,
        "title": title,
        "url": url,
        "store": store_key,
        "pages": srcs.len(),
        "refs": refs,
        // 搬桶用：要逐张下载，refs 拼不出原地址
        "srcs": srcs,
        // canLedger：图指向**我们自己的库**，写个账本就能读（不下载）；
        // 否则只能"搬"（下载 → 转 JPEG → 上传）
        "canLedger": !refs.is_empty(),
        "ok": true,
        "why": "",
    })
}

/// 把预览项写进账本。返回 `(added, skipped)`。
///
/// 去重看两样：**这个页面导过**（虚拟路径在），或**这批图已经在账本里**
///（同一本书重新生成过页面 → path 变了但对象键没变，不能因此多出一本）。
pub(super) fn apply_items(state: &Arc<AppState>, items: &mut [Value]) -> (usize, usize) {
    let mut seen_pages: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut seen_first: std::collections::HashSet<String> = std::collections::HashSet::new();
    for rec in state.index.all() {
        if let Some(pages) = rec.get("pages").and_then(Value::as_array) {
            for pg in pages {
                if let Some(p) = pg.get("path").and_then(Value::as_str) {
                    if !p.is_empty() {
                        seen_pages.insert(p.to_string());
                    }
                }
            }
        }
        if let Some(pf) = rec.get("pageFiles").and_then(Value::as_object) {
            if let Some(f) = pf.get("1").and_then(Value::as_str) {
                if !f.is_empty() {
                    seen_first.insert(f.to_string());
                }
            }
        }
    }
    let mut added = 0usize;
    let mut skipped = 0usize;
    for it in items.iter_mut() {
        if !it.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let path = s_of(it.get("path"));
        let vpath = format!("cloud:/telegraph/{path}");
        let first = it
            .get("refs")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if state.index.get(&vpath).is_some()
            || seen_pages.contains(&path)
            || (!first.is_empty() && seen_first.contains(&first))
        {
            if let Some(o) = it.as_object_mut() {
                o.insert("why".into(), json!("已经导过了"));
            }
            skipped += 1;
            continue;
        }
        let refs: Vec<String> = it
            .get("refs")
            .and_then(Value::as_array)
            .map(|a| a.iter().map(|v| s_of(Some(v))).collect())
            .unwrap_or_default();
        let pages = refs.len();
        let mut page_files = Map::new();
        for (i, r) in refs.iter().enumerate() {
            page_files.insert((i + 1).to_string(), json!(r));
        }
        let mut rec = Map::new();
        rec.insert("title".into(), it.get("title").cloned().unwrap_or(json!(path)));
        rec.insert("store".into(), it.get("store").cloned().unwrap_or(json!("")));
        rec.insert("kind".into(), json!("photo"));
        rec.insert("totalCount".into(), json!(pages));
        rec.insert("pageFiles".into(), Value::Object(page_files));
        rec.insert(
            "pages".into(),
            json!([{"path": path, "url": it.get("url").cloned().unwrap_or(json!(""))}]),
        );
        rec.insert("importedAt".into(), json!(now_secs()));
        if state.index.put(&vpath, rec).is_ok() {
            if let Some(o) = it.as_object_mut() {
                o.insert("added".into(), json!(true));
            }
            added += 1;
        }
    }
    (added, skipped)
}

/// `POST /api/telegraph/import {links, apply, copy}`
pub async fn post_import(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b: Map<String, Value> = if body.is_empty() {
        Map::new()
    } else {
        serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    };
    let mut links: Vec<String> = match b.get("links") {
        Some(Value::String(x)) => vec![x.clone()],
        Some(Value::Array(a)) => a.iter().map(|v| s_of(Some(v))).collect(),
        _ => Vec::new(),
    };
    links.retain(|x| !x.trim().is_empty());
    links.truncate(20);
    if links.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"ok": false, "error": "没给链接"})),
        )
            .into_response();
    }
    let apply = b.get("apply").and_then(Value::as_bool).unwrap_or(false);
    let copy = b.get("copy").and_then(Value::as_bool).unwrap_or(false);

    let mut items = Vec::new();
    for raw in &links {
        let path = path_of_link(raw);
        items.push(import_item(&st, &path, raw).await);
    }

    if copy && apply {
        return start_copy(&st, items).await;
    }

    let (added, skipped) = if apply {
        apply_items(&st, &mut items)
    } else {
        (0, 0)
    };

    // refs 太长，别回给前端（和现版一致）
    let failed = items
        .iter()
        .filter(|x| !x.get("ok").and_then(Value::as_bool).unwrap_or(false))
        .count();
    for it in items.iter_mut() {
        if let Some(o) = it.as_object_mut() {
            o.remove("refs");
            o.remove("srcs");
        }
    }
    axum::Json(json!({
        "ok": true,
        "items": items,
        "added": added,
        "skipped": skipped,
        "failed": failed,
    }))
    .into_response()
}

/// `GET /api/telegraph/import/status?job=`
///
/// 搬桶是后台任务（283 张要下载 + 转码 + 上传，HTTP 早超时了）。
/// 任务表只留最近 20 个；过期/不存在的 id 如实回 404，不假装还在跑。
pub async fn get_import_status(
    State(_st): State<Arc<AppState>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let job = q.get("job").cloned().unwrap_or_default();
    match job_get(&job) {
        Some(v) => axum::Json(json!({"ok": true, "job": v})).into_response(),
        None => (
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(json!({
                "ok": false,
                "job": job,
                "error": "没有这个任务（可能已经过期）",
            })),
        )
            .into_response(),
    }
}

/// 任务表：内存里留最近 20 个。进程退出就没了（和现版一致，不写盘）。
pub(super) static JOBS: Lazy<Mutex<Vec<(String, Value)>>> = Lazy::new(|| Mutex::new(Vec::new()));

pub(super) static JOB_SEQ: AtomicU64 = AtomicU64::new(0);

pub(super) fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub(super) fn job_new(total: usize, title: &str) -> String {
    let id = format!(
        "{}{:03}",
        now_millis(),
        JOB_SEQ.fetch_add(1, Ordering::SeqCst) % 1000
    );
    let job = json!({
        "state": "run", "total": total, "done": 0, "ok": 0, "failed": 0,
        "note": "", "title": title, "added": 0, "book": "",
    });
    let mut g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    g.push((id.clone(), job));
    while g.len() > 20 {
        g.remove(0);
    }
    id
}

pub(super) fn job_get(id: &str) -> Option<Value> {
    let g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    g.iter().rev().find(|(k, _)| k == id).map(|(_, v)| v.clone())
}

pub(super) fn job_update(id: &str, f: impl FnOnce(&mut Map<String, Value>)) {
    let mut g = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, v)) = g.iter_mut().rev().find(|(k, _)| k == id) {
        if let Some(o) = v.as_object_mut() {
            f(o);
        }
    }
}

/// `copy:true & apply:true`：每个链接一个后台任务。
pub(super) async fn start_copy(state: &Arc<AppState>, mut items: Vec<Value>) -> Response {
    let cfg = state.config();
    let mut target = String::new();
    for row in state.store.stores() {
        let p = s_of(row.get("provider"));
        if p == "s3" || p == "cfr2" {
            target = s_of(row.get("key"));
            if !target.is_empty() {
                break;
            }
        }
    }
    if target.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({
                "ok": false,
                "error": "没有 S3 / R2 库，搬不了（设置页「多仓库」加一条）",
            })),
        )
            .into_response();
    }
    let drv = match crate::cloud::driver_for(&cfg, &target).await {
        Ok(d) => d,
        Err(e) => {
            return (
                axum::http::StatusCode::BAD_REQUEST,
                axum::Json(json!({"ok": false, "error": format!("这个库用不了：{e}")})),
            )
                .into_response()
        }
    };

    let mut jobs = Vec::new();
    let (mut added, mut skipped) = (0usize, 0usize);
    for it in items.iter_mut().take(20) {
        if !it.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let path = s_of(it.get("path"));
        let vpath = format!("cloud:/telegraph/{path}");
        if state.index.get(&vpath).is_some() {
            if let Some(o) = it.as_object_mut() {
                o.insert("why".into(), json!("已经导过了"));
            }
            skipped += 1;
            continue;
        }
        let pages = it
            .get("srcs")
            .and_then(Value::as_array)
            .map(|a| a.len())
            .unwrap_or(0);
        let title = s_of(it.get("title"));
        let jid = job_new(pages, &title);
        jobs.push(json!({"job": jid, "title": title, "path": path, "pages": pages}));
        spawn_copy(Arc::clone(state), drv.clone(), jid, it.clone());
        added += 1;
    }
    let failed = items
        .iter()
        .filter(|x| !x.get("ok").and_then(Value::as_bool).unwrap_or(false))
        .count();
    for it in items.iter_mut() {
        if let Some(o) = it.as_object_mut() {
            o.remove("srcs");
            o.remove("refs");
        }
    }
    axum::Json(json!({
        "ok": true, "items": items, "jobs": jobs,
        "added": added, "skipped": skipped, "failed": failed,
    }))
    .into_response()
}

pub(super) fn spawn_copy(
    state: Arc<AppState>,
    drv: Arc<dyn crate::cloud::Driver>,
    job: String,
    it: Value,
) {
    tokio::spawn(async move {
        let path = s_of(it.get("path"));
        let vpath = format!("cloud:/telegraph/{path}");
        let bid = mh_core::bookid::book_id_str(&vpath);
        let srcs: Vec<String> = it
            .get("srcs")
            .and_then(Value::as_array)
            .map(|a| a.iter().map(|v| s_of(Some(v))).collect())
            .unwrap_or_default();
        let title = s_of(it.get("title"));
        job_update(&job, |o| {
            o.insert("title".into(), json!(title));
            o.insert("total".into(), json!(srcs.len()));
        });

        let okmap = copy_pages(&state, &drv, &job, &bid, srcs).await;
        if okmap.is_empty() {
            job_update(&job, |o| {
                o.insert("state".into(), json!("err"));
                o.insert("note".into(), json!("一张都没搬成功"));
            });
            return;
        }
        let rec = book_record(&title, drv.key(), &path, &s_of(it.get("url")), &okmap);
        match state.index.put(&vpath, rec) {
            Ok(()) => job_update(&job, |o| {
                o.insert("state".into(), json!("ok"));
                o.insert("added".into(), json!(1));
                o.insert("book".into(), json!(vpath));
            }),
            Err(e) => job_update(&job, |o| {
                o.insert("state".into(), json!("err"));
                o.insert("note".into(), json!(format!("账本写不进去：{e}")));
            }),
        }
    });
}

/// 搬完一页不差地写成账本记录。页号用**原图序号**（中间失败的页留空洞，
/// 和现版 `okmap` 的语义一致：宁可少一页，也不能把后面的页往前挪）。
pub(super) fn book_record(
    title: &str,
    store: &str,
    path: &str,
    url: &str,
    okmap: &[(usize, String)],
) -> Map<String, Value> {
    let mut pf = Map::new();
    for (i, k) in okmap {
        pf.insert((i + 1).to_string(), json!(k));
    }
    let mut rec = Map::new();
    rec.insert("title".into(), json!(title));
    rec.insert("store".into(), json!(store));
    rec.insert("kind".into(), json!("photo"));
    rec.insert("totalCount".into(), json!(okmap.len()));
    rec.insert("pageFiles".into(), Value::Object(pf));
    rec.insert("pages".into(), json!([{"path": path, "url": url}]));
    rec.insert("importedAt".into(), json!(now_secs()));
    rec.insert("importedFrom".into(), json!("telegraph"));
    rec
}

