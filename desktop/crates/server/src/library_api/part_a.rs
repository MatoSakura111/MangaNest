use super::*;

/// 筛出「能搬的书」，顺手把「还没传过的」直接改目标库。
///
/// 跨库**没有"改个指向"的捷径**：账本里存的是引用（Telegram 是 file_id、
/// S3 是对象键），换库就作废。所以能搬的走"排队重传"，一页都还没传的
/// 只需要把队列项的目标库改掉 —— 后者以前被当成"没有上传记录"直接跳过，
///  撞到：「三本不小心放进 Telegram，想换 R2，结果说没法转移」。
pub(crate) fn plan_move(
    state: &AppState,
    books: &HashMap<String, (String, String)>,
    ids: &[String],
    to: &str,
) -> MovePlan {
    let cfg = state.store.config();
    let def = crate::cloud::default_key(&cfg);
    let led = crate::cloudlist::Ledger::build(&state.index);
    let mut out = MovePlan::default();
    for bid in ids {
        // 盘上的书优先（有书名、能立刻入队）；纯云端书查账本
        let found = books.get(bid).cloned().or_else(|| {
            let rec = led.rec(bid)?;
            let path = s_of(rec.get("path"));
            if path.is_empty() {
                return None;
            }
            let title = s_of(rec.get("title"));
            Some((path, if title.is_empty() { bid.clone() } else { title }))
        });
        let Some((path, title)) = found else {
            out.skipped
                .push(json!({"title": bid, "why": "找不到这本书"}));
            continue;
        };
        let rec = state.index.get(&path).unwrap_or_default();
        let has_refs = rec
            .get("pageFiles")
            .and_then(Value::as_object)
            .map(|m| !m.is_empty())
            .unwrap_or(false)
            || !s_of(rec.get("fileId")).is_empty();
        if !has_refs {
            if state.queue.retarget(&path, to) {
                out.retargeted.push(title);
            } else {
                out.skipped.push(json!({
                    "title": title,
                    "why": "还没传过 —— 直接「加入队列」选目标库就行"
                }));
            }
            continue;
        }
 // 老记录没写 store→ 按默认库算，和 `move_book` 同一口径
        let prev = s_of(rec.get("store"));
        let prev = if prev.is_empty() { def.clone() } else { prev };
        if prev == to {
            out.skipped
                .push(json!({"title": title, "why": "本来就在这个库"}));
            continue;
        }
        out.paths.push(path.clone());
        out.titles.insert(path, json!(title));
    }
    out
}

#[derive(Default)]
pub(crate) struct MovePlan {
    pub paths: Vec<String>,
    pub skipped: Vec<Value>,
    pub retargeted: Vec<String>,
    /// 队列里显示的书名（纯云端书的 path 是 `cloud:/...`，按它取文件名只会得到 id）
    pub titles: serde_json::Map<String, Value>,
}

/// `ids` 可能来自两处：书架（**数字**，u64 的 book id）与云端页（字符串）。
/// 只认字符串的话，从书架点「搬到别的库」会一律变成"没选书"。
pub(crate) fn ids_of(body: &serde_json::Map<String, Value>) -> Vec<String> {
    let Some(arr) = body.get("ids").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|v| match v {
            Value::String(s) => Some(s.trim().to_string()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .filter(|s| !s.is_empty())
        .collect()
}

/// `POST /api/library/move_store  {ids, to}` —— 整本搬到另一个云端库。
///
/// 这里只负责筛出能搬的并排队；真正的活（重传 → 改账本 → 删源库）在
/// `queue_move`。前端点完会立刻 `/api/queue/start`。
pub async fn post_move_store(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<serde_json::Map<String, Value>>,
) -> Response {
    let to = s_of(body.get("to"));
    if to.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没给目标库"})).into_response();
    }
    let Some(row) = state.store.store(&to) else {
        return axum::Json(json!({"ok": false, "error": "目标库不存在（可能刚被删掉）"}))
            .into_response();
    };
    let ids = ids_of(&body);
    if ids.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没选书"})).into_response();
    }

    // 书架快照给"书名 + 真实路径"；扫不出来就只用账本（纯云端书也能搬）
    let cfg = state.config();
    let mut books: HashMap<String, (String, String)> = HashMap::new();
    if let Some(root) = root_of(&cfg) {
        if root.is_dir() {
            let svc = Arc::clone(&state.library);
            let rp = root.clone();
            match tokio::task::spawn_blocking(move || svc.snapshot(&rp, true)).await {
                Ok(snap) => {
                    for b in snap.books.iter() {
                        books.insert(b.id.to_string(), (b.path.clone(), b.title.clone()));
                    }
                }
                Err(e) => state.note_error(format!("搬家前扫书架失败（只用账本）：{e}")),
            }
        }
    }

    let plan = plan_move(&state, &books, &ids, &to);
    // 搬家的目标库由这里定：入队那一刻钉住，传到一半改规则也不会跑偏
    let added = state.queue.add_move(&plan.paths, &plan.titles, &to, &cfg);
    axum::Json(json!({
        "ok": true,
        "added": added,
        "skipped": plan.skipped,
        "retargeted": plan.retargeted,
        "to": s_of(row.get("label")),
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

/// 扫所有根 → 盘上的书（按 id 去重）→ 与账本合成（`full`/`pages`/`store` 都在这上面）。
///
/// 「生成缺失链接」和「下载到本地」都要拿"这本书在不在盘上、传了多少页"，
/// 必须走**同一份合成口径** —— 各扫一遍迟早会出"书架说有、按钮说没有"。
pub(crate) async fn shelf(
    state: &Arc<AppState>,
    cfg: &serde_json::Map<String, Value>,
) -> Vec<Value> {
    let mut books: Vec<mh_core::library::Book> = Vec::new();
    let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
    for r in library::scan_roots(cfg) {
        let svc = Arc::clone(&state.library);
        let p = std::path::PathBuf::from(&r);
        match tokio::task::spawn_blocking(move || svc.snapshot(&p, true)).await {
            Ok(snap) => {
                for b in snap.books.iter() {
                    if seen.insert(b.id) {
                        books.push(b.clone());
                    }
                }
            }
            Err(e) => state.note_error(format!("扫书架失败（{r}）：{e}")),
        }
    }
    let ctx = ShelfCtx {
        stores: state.store.stores(),
        default_store: state.store.default_store(),
    };
    catalog::merge_books(&books, &state.index, &ctx)
}

pub async fn get_library(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let cfg = state.store.config();
    let root = root_of(&cfg).unwrap_or_default();
    let root_s = root.to_string_lossy().to_string();

    // 没设根目录 / 目录不在：若有 WebDAV 漫画挂载，仍展示远端书架
    let allow_stale = params.get("swr").map(|v| v == "1").unwrap_or(false);
    let force_wd = params.get("force").map(|v| v == "1").unwrap_or(false);
    if root_s.is_empty() || !root.is_dir() {
        let wd_books = crate::webdav::scan_manga_books(&cfg, force_wd).await;
        if !wd_books.is_empty() {
            let mut cats: Vec<String> = wd_books.iter().map(|b| b.cat.clone()).collect();
            cats.sort();
            cats.dedup();
            let books_v: Vec<Value> = wd_books.iter().map(crate::webdav::book_to_json).collect();
            return axum::Json(json!({
                "books": books_v,
                "root": root_s,
                "cats": cats,
                "stale": false,
                "refreshError": "",
                "rootWarn": Value::Null,
                "ignoredArchives": [],
            }))
            .into_response();
        }
        let why = if root_s.is_empty() {
            ""
        } else {
            "漫画库目录不存在"
        };
        return empty_shelf(root_s, why, None);
    }

    /* 根目录是**整块磁盘 / 用户主目录**（`D://`、`C://Users//xxx`）时先问一句。
    报「我压根没放书，为什么显示 9 秒没回来」：config 里存着
    `mangaRoot = D://`，一次冷扫描把整个 D 盘（构建目录、依赖缓存全在里面）
    读了 9.1 秒；D://build 这种普通文件夹也会被当成"书"。

     定口径：「你直接一个小页面告诉用户，你确定要使用 xx 根目录
    也就是例如整个 D 盘作为漫画根目录吗？就这么简单，要不要用随他」。
    所以这里**不替用户做决定**：
      · 没确认过（`mangaRootAck` 不等于当前根）→ 回 needConfirm，前端弹一句问话；
      · 用户点「就用它」→ config 里记下这个根，照常扫（慢是他自己认的）。
    ⚠ 不要改回"一律拒绝"：那等于把用户已经明确同意的选择也否掉。 */
    let warn = roots::reject_reason(&root_s);
    if let Some(why) = warn {
        let acked = cfg
            .get("mangaRootAck")
            .and_then(Value::as_str)
            .map(|a| same_root(a, &root_s))
            .unwrap_or(false);
        if !acked {
            return empty_shelf(root_s, "", Some(why));
        }
    }

    let scan_list: Vec<String> = library::scan_roots(&cfg)
        .into_iter()
        /* 主根已经过确认关卡（盘根走到这里 = 用户点过「就用它」），不能再被下面
        这条"跳过盘根"的规则挡掉 —— 否则「用它」点了等于没点。 */
        .filter(|r| same_root(r, &root_s) || roots::reject_reason(r).is_none())
        .collect();
    let snap = scan_shelf(&state, scan_list, allow_stale).await;

    // 盘上的书 + 云端账本 → 书架条目（现版 api_context.library() 的合并）
    let shelf_ctx = ShelfCtx {
        stores: state.store.stores(),
        default_store: state.store.default_store(),
    };
    let merged = catalog::merge_books(&snap.books, &state.index, &shelf_ctx);

    // 现版 _slim_books：去掉能从 path 推出来的 folder / key（每本省 234 字节）。
    // 前端 hydrateBookFields() 会立刻补回来。
    let mut books_v = Value::Array(merged);
    if let Some(arr) = books_v.as_array_mut() {
        for b in arr.iter_mut() {
            if let Some(o) = b.as_object_mut() {
                o.remove("folder");
                o.remove("key");
            }
        }
    }

    let mut cats = library::cats(&root);
    let wd_books = crate::webdav::scan_manga_books(&cfg, force_wd).await;
    if !wd_books.is_empty() {
        if let Some(arr) = books_v.as_array_mut() {
            for wb in &wd_books {
                arr.push(crate::webdav::book_to_json(wb));
                if !cats.contains(&wb.cat) {
                    cats.push(wb.cat.clone());
                }
            }
        }
    }
    let ignored = serde_json::to_value(&*snap.ignored).unwrap_or(Value::Array(Vec::new()));

    axum::Json(json!({
        "books": books_v,
        "root": root_s,
        "cats": cats,
        "stale": snap.stale,
        "refreshError": snap.refresh_error,
        "rootWarn": "",
        "ignoredArchives": ignored,
    }))
    .into_response()
}

/// 空书架的完整字段（前端不看 root 也会读 cats）。
///
/// 三种"没东西可给"的情况共用：没设根 / 目录不在 / 根是整盘。
/// `refresh_error` 只有"目录不存在"给一句；盘根不给 —— 那不是错误，
/// 是配置指错了地方，前端会用 `rootWarn` 画一张带「去设置」的卡。
pub(super) fn empty_shelf(root_s: String, refresh_error: &str, confirm: Option<String>) -> Response {
    axum::Json(json!({
        "books": [],
        "root": root_s,
        "cats": [],
        "stale": false,
        "refreshError": refresh_error,
        "rootWarn": confirm.clone().unwrap_or_default(),
        /* true = 根目录是盘符/主目录，等用户点「就用它」。前端只画一句问话，
           不再写小作文。 */
        "needConfirm": confirm.is_some(),
        "ignoredArchives": [],
    }))
    .into_response()
}

/// 两个根目录是不是同一个（大小写、正反斜杠、末尾分隔符都不计较）。
///
/// 只用来比对 `mangaRootAck`：存的是用户点「就用它」那一刻的根，改了根就不认。
pub(super) fn same_root(a: &str, b: &str) -> bool {
    fn key(s: &str) -> String {
        s.trim()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    }
    key(a) == key(b)
}

/// 一次扫完所有根的结果。
pub(super) struct ShelfSnap {
    pub(super) books: std::sync::Arc<Vec<mh_core::library::Book>>,
    pub(super) ignored: std::sync::Arc<Vec<mh_core::library::Ignored>>,
    pub(super) stale: bool,
    pub(super) refresh_error: String,
}

/// 逐根扫描并按 **id** 去重（根目录互相嵌套时同一本会被扫到两次）。
///
/// ⚠ 扫描是阻塞的（开归档、读图片头）：必须 spawn_blocking，否则一个
/// 2 秒的扫描就把 tokio worker 卡住，700ms 轮询全部超时。
pub(super) async fn scan_shelf(state: &Arc<AppState>, scan_list: Vec<String>, allow_stale: bool) -> ShelfSnap {
    let mut books: Vec<mh_core::library::Book> = Vec::new();
    let mut ignored: Vec<mh_core::library::Ignored> = Vec::new();
    let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
    let mut stale = false;
    let mut err = String::new();

    for r in scan_list {
        let svc = state.library.clone();
        let p = std::path::PathBuf::from(&r);
        match tokio::task::spawn_blocking(move || svc.snapshot(&p, allow_stale)).await {
            Ok(s) => {
                for b in s.books.iter() {
                    if seen.insert(b.id) {
                        books.push(b.clone());
                    }
                }
                ignored.extend(s.ignored.iter().cloned());
                stale |= s.stale;
                if err.is_empty() && !s.refresh_error.is_empty() {
                    err = s.refresh_error.clone();
                }
            }
            Err(e) => {
                state.note_error(format!("扫描任务失败（{r}）：{e}"));
                if err.is_empty() {
                    err = format!("扫描任务异常：{e}");
                }
            }
        }
    }

    ShelfSnap {
        books: std::sync::Arc::new(books),
        ignored: std::sync::Arc::new(ignored),
        stale,
        refresh_error: err,
    }
}

/// `GET /api/mh/sources` —— 登记式书源（库外目录）里的书。
///
/// 前端拿它和 `/api/library` 并行请求，按路径去重后把"库外的书"补进来。
/// 所以这里**只扫 source 根**，别把 mangaRoot 再扫一遍（那份 /api/library 已经给了）。
/// 扫不动就 `degraded: true` —— 前端会在书架顶上挂一条说明，不是静默少书。
pub async fn get_sources(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.store.config();
    let sources: Vec<Value> = cfg
        .get("sources")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut src_roots: Vec<String> = Vec::new();
    for it in &sources {
        let p = match it {
            Value::Object(m) => s_of(m.get("path")),
            Value::String(x) => x.trim().to_string(),
            _ => String::new(),
        };
        if !p.is_empty() && roots::reject_reason(&p).is_none() {
            src_roots.push(p);
        }
    }

    let mut books: Vec<Value> = Vec::new();
    let mut degraded = false;
    for r in src_roots {
        let svc = state.library.clone();
        let p = std::path::PathBuf::from(&r);
        match tokio::task::spawn_blocking(move || svc.snapshot(&p, true)).await {
            Ok(snap) => {
                for b in snap.books.iter() {
                    // `key` 是内部口径，前端不用；它自己会按 path 补
                    if let Ok(Value::Object(mut m)) = serde_json::to_value(b) {
                        m.remove("key");
                        books.push(Value::Object(m));
                    }
                }
            }
            Err(e) => {
                state.note_error(format!("登记书源扫描失败（{r}）：{e}"));
                degraded = true;
            }
        }
    }

    axum::Json(json!({
        "books": books,
        "sources": sources,
        "degraded": degraded,
    }))
    .into_response()
}

