use super::*;

pub(crate) fn fail(q: &Queue, idx: u64, why: impl Into<String>) -> Outcome {
    let why = why.into();
    q.update(idx, |it| {
        it.status = "error".into();
        it.error = why.clone();
        it.stage.clear();
    });
    Outcome::Failed
}

pub(super) async fn process(state: &Arc<AppState>, q: &Arc<Queue>, idx: u64, item: &Item) -> Outcome {
    let t0 = Instant::now();
    let cfg = state.config();
    let mode = if item.mode.is_empty() {
        let m = s_of(cfg.get("uploadMode"));
        if m.is_empty() { "pages".to_string() } else { m }
    } else {
        item.mode.clone()
    };
    let drv = match state.cloud.driver(&cfg, &item.store).await {
        Ok(d) => d,
        Err(e) => return fail(q, idx, e),
    };

    // 搬家：整条路自己管账本（先把新库那份传完，再改账本、删源库），
    // 所以必须**绕开**下面那条"不能跨库"的检查 —— 它拦的正是这件事。
    if item.mv {
        return crate::queue_move::move_book(state, q, idx, item, drv, &cfg).await;
    }

    // 显式换库重传（「加入队列到…」选了别的库）：允许，不再要求先删记录。
    // 旧库已完整的记录会走 pages() 的暂存区（moveFiles）重传到目标库，
    // 新库完整提交前旧库的 store/pageFiles/pages 一律不动，失败还能回旧库看。

    let outcome = if item.path.contains('#') || mode != "pack" {
        pages(state, q, idx, item, drv, &cfg, mode == "link", None, false).await
    } else {
        pack(state, q, idx, item, drv, None, false).await
    };
    q.update(idx, |it| {
        it.seconds = (t0.elapsed().as_millis() as f64) / 1000.0
    });
    outcome
}

pub(super) fn cfg_usize(cfg: &Map<String, Value>, key: &str, def: usize) -> usize {
    cfg.get(key)
        .and_then(Value::as_u64)
        .map(|v| v as usize)
        .filter(|v| *v > 0)
        .unwrap_or(def)
}

/// 逐页发帖的最小间隔（`minSendIntervalSec`，出厂 1）。上限 3 秒 ——
/// 再长就是用户填错了，不该把一本书拖成半小时。
pub(super) fn cfg_gap(state: &Arc<AppState>) -> u64 {
    state
        .config()
        .get("minSendIntervalSec")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .min(3)
}

/// 账本里是否已经是一本可用的完整云书（有库、有引用、没有标 partial）。
pub(super) fn is_complete_cloud(rec: &Map<String, Value>) -> bool {
    let partial = rec.get("partial").and_then(Value::as_bool).unwrap_or(false);
    if partial || s_of(rec.get("store")).is_empty() {
        return false;
    }
    let has_pages = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    let has_pack = !s_of(rec.get("fileId")).is_empty();
    let has_urls = rec
        .get("pages")
        .and_then(Value::as_array)
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    has_pages || has_pack || has_urls
}

/// 读账本里的进度 + 盘上的页清单。**不联网**。
///
/// `root_override` 是搬家用的读图来源（盘上的真路径 / 源库取回的 tmp）；
/// 账本键仍按 `item.path` 取 —— "从哪读"和"记在谁名下"不是同一个路径。
pub(super) fn load_progress(
    state: &Arc<AppState>,
    item: &Item,
    link_only_mode: bool,
    root_override: Option<&Path>,
    mv: bool,
    store_key: &str,
) -> Result<Progress, String> {
    let src = item.path.clone();
    let root = match root_override {
        Some(r) => r.to_string_lossy().to_string(),
        None => src.split('#').next().unwrap_or(&src).to_string(),
    };
    let rec = state.index.get(&src).unwrap_or_default();
    let committed = s_of(rec.get("store"));
    // 跨库重传：旧库是完整云书时，目标库的进度先写暂存字段，旧库引用原封不动。
    let staged = mv || (!committed.is_empty() && committed != store_key && is_complete_cloud(&rec));
    let (files_key, names_key, msg_key) = if staged {
        ("moveFiles", "moveNames", "moveMsgIds")
    } else {
        ("pageFiles", "pageNames", "pageMsgIds")
    };
    let pf: BTreeMap<usize, String> = rec
        .get(files_key)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    let no = k.parse::<usize>().ok()?;
                    let fid = v.as_str()?.to_string();
                    if fid.is_empty() { None } else { Some((no, fid)) }
                })
                .collect()
        })
        .unwrap_or_default();
    let names: BTreeMap<usize, String> = rec
        .get(names_key)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| Some((k.parse::<usize>().ok()?, v.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let pm: BTreeMap<usize, u64> = rec
        .get(msg_key)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| Some((k.parse::<usize>().ok()?, v.as_u64()?)))
                .collect()
        })
        .unwrap_or_default();

    let mut link_only = link_only_mode;
    if !Path::new(&root).exists() {
        if staged {
            // 搬家/跨库重传绝不"只补链接"：那会把页面指向旧库，store 却换成了新库。
            return Err(format!("本地文件不在了：{src}（换库重传必须先把图取回来）"));
        }
        if pf.is_empty() {
            return Err(format!("本地文件不在了：{src}"));
        }
        link_only = true; // 本地没了但云端有：只补链接，不取回、不上传
    }
    let refs = if link_only {
        Vec::new()
    } else {
        crate::pages::blocking_io(|| page_list(&root, &item.range, &src))?
    };
    // 已有引用的最大**页号**（不是 max+1）：重跑时 pf 里是 1..n，页数就是 n
    let total = refs
        .len()
        .max(pf.keys().next_back().copied().unwrap_or(0));
    if total == 0 {
        return Err("这本书里没有可上传的图片".to_string());
    }
    Ok(Progress {
        root,
        link_only,
        refs,
        pf,
        names,
        pm,
        total,
        staged,
        mv,
    })
}

pub(super) fn str_map(m: &BTreeMap<usize, String>) -> Value {
    let mut out = Map::new();
    for (k, v) in m {
        out.insert(k.to_string(), json!(v));
    }
    Value::Object(out)
}

pub(super) fn save_progress_full(
    state: &Arc<AppState>,
    src: &str,
    pf: &BTreeMap<usize, String>,
    names: &BTreeMap<usize, String>,
    pm: &BTreeMap<usize, u64>,
    store_key: &str,
    staged: bool,
) {
    // 搬家/跨库重传传到一半：**只存暂存进度**。store / channel / pageFiles 一个都不许动 —
    // 书还挂在原来的库上，读起来跟没搬过一样（就是这里出了事）。
    let (files_key, names_key, msg_key) = if staged {
        ("moveFiles", "moveNames", "moveMsgIds")
    } else {
        ("pageFiles", "pageNames", "pageMsgIds")
    };
    // 原本已经是完整云书的，重传中途失败也不能降级成 partial（否则 catalog 当成本地书）。
    // 只有首次新传、还没传完的记录才记 partial:true。
    let was_complete = state
        .index
        .get(src)
        .map(|r| is_complete_cloud(&r))
        .unwrap_or(false);
    let mut rec = Map::new();
    rec.insert("uploadingStore".into(), json!(store_key));
    rec.insert(files_key.into(), str_map(pf));
    rec.insert(names_key.into(), str_map(names));
    if !pm.is_empty() {
        rec.insert(msg_key.into(), u64_map(pm));
    }
    if !was_complete {
        rec.insert("partial".into(), json!(true));
    }
    if let Err(e) = state.index.patch(src, rec) {
        tracing::warn!(error = %e, "上传进度落盘失败");
    }
}

pub(super) fn u64_map(m: &BTreeMap<usize, u64>) -> Value {
    let mut out = Map::new();
    for (k, v) in m {
        out.insert(k.to_string(), json!(v));
    }
    Value::Object(out)
}
