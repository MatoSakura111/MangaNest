use super::*;

/// 盘上真实存在的读图源头（分话书 `<zip>#<子目录>` 要剥掉 `#` 那半）。
///
/// 以前只看 `path` 本身，虚拟路径恒假 —— 盘上明明躺着那个 zip，也被判成
/// "本地没了"，搬家只好从源库一页页下回来（撞到）。
pub(super) fn local_src(path: &str) -> Option<PathBuf> {
    let real = path.split('#').next().unwrap_or(path);
    if real.is_empty() {
        return None;
    }
    let p = PathBuf::from(real);
    if p.exists() {
        Some(p)
    } else {
        None
    }
}

/// 取回整包时落盘用什么后缀。
///
/// 后缀不能凭 `kind` 硬编：`put_pack` 是**按文件名后缀**算对象键和类型的，
/// 一个 `.tar` 包若存成 `book.zip`，下次取回会被当成 zip 解（直接报坏包）。
/// 所以先看源引用自己的后缀，再退回账本里的 kind。
pub(super) fn pack_ext(reference: &str, kind: &str) -> String {
    let suf = media::arch_suffix(reference);
    if !suf.is_empty() {
        return suf.to_string();
    }
    match kind {
        "pdf" => ".pdf",
        "tar" => ".tar",
        "rar" => ".rar",
        "7z" => ".7z",
        _ => ".zip",
    }
    .to_string()
}

/// 账本里"这本书到底传了些什么"：逐页引用 + 整包引用。
pub(super) fn collect_refs(rec: &Map<String, Value>) -> Vec<String> {
    let mut refs: Vec<String> = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| {
            m.values()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let fid = s_of(rec.get("fileId"));
    if !fid.is_empty() {
        refs.push(fid);
    }
    refs
}

/// 账本里的 mode 才是事实（队列项可能是空的：搬家入口只给了目标库）。
pub(super) fn mode_of(src: &str, rec: &Map<String, Value>) -> String {
    if src.contains('#') {
        return "pages".to_string();
    }
    let m = s_of(rec.get("mode"));
    if m.is_empty() {
        "pages".to_string()
    } else {
        m
    }
}

/// 读图来源：盘上原路径，或为搬家临时取回的副本。
pub(super) struct Origin {
    pub(super) root: PathBuf,
    pub(super) tmp: Option<PathBuf>,
}

pub(super) enum Prep {
    Ready(Origin),
    /// 取消 / 失败已经处理过了（队列项状态也改好了），调用方直接返回
    Stop(Outcome),
}

/// 盘上没了就把源库的整包 / 逐页取回来。返回 `Err` 是"这件事做不成"，
/// 由调用方落成队列项的错误；`Stop` 是"用户取消"这类已经落过状态的情况。
pub(super) async fn prepare_origin(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    rec: &Map<String, Value>,
    src_drv: &Arc<dyn Driver>,
    mode: &str,
) -> Result<Prep, String> {
    if let Some(p) = local_src(&item.path) {
        return Ok(Prep::Ready(Origin { root: p, tmp: None }));
    }
    if mode == "pack" {
        let fid = s_of(rec.get("fileId"));
        if fid.is_empty() {
            return Err("账本里没有整包的对象引用，取不回来".to_string());
        }
        let dir = state.data_dir.join("tmp");
        let _ = std::fs::create_dir_all(&dir);
        let dest = dir.join(format!(
            "mv_{}{}",
            book_id_str(&item.path),
            pack_ext(&fid, &s_of(rec.get("kind")))
        ));
        q.update(idx, |it| it.stage = "从源库取回整包".into());
        q.set_current(&format!("{} · 从源库取回整包", item.name));
        src_drv
            .get_to(&fid, &dest)
            .await
            .map_err(|e| format!("整包取回失败：{e}"))?;
        return Ok(Prep::Ready(Origin {
            root: dest.clone(),
            tmp: Some(dest),
        }));
    }
    match fetch_pages(state, q, idx, item, src_drv, rec).await? {
        Fetched::Cancelled => {
            q.update(idx, |it| it.status = "pending".into());
            Ok(Prep::Stop(Outcome::Cancelled))
        }
        Fetched::Ready(dir) => Ok(Prep::Ready(Origin {
            root: dir.clone(),
            tmp: Some(dir),
        })),
    }
}

/// 临时副本用完就删：成功失败都不留（失败重试会重新取回）。
pub(super) fn cleanup_tmp(tmp: Option<PathBuf>) {
    if let Some(t) = tmp {
        let _ = if t.is_dir() {
            std::fs::remove_dir_all(&t)
        } else {
            std::fs::remove_file(&t)
        };
    }
}

/// 往目标库写一份，并改账本（`pages`/`pack` 内部负责）。
pub(super) async fn write_target(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    target: &Arc<dyn Driver>,
    cfg: &Map<String, Value>,
    mode: &str,
    root: &std::path::Path,
) -> Outcome {
    if mode == "pack" {
        return pack(state, q, idx, item, Arc::clone(target), Some(root), true).await;
    }
    // 目标库没有出图前缀时**先拦**，别传完几千张才发现页面里的图全是坏图：
    // 搬家的承诺是"链接不变"，这一趟白传还会在目标桶里留一堆垃圾。
    if target.public_base().is_empty() {
        return fail(
            q,
            idx,
            format!(
                "目标库「{}」没配「公开访问地址」，搬过去阅读页的图会全是坏图；先在设置页填上再搬",
                target.label()
            ),
        );
    }
    pages(state, q, idx, item, Arc::clone(target), cfg, false, Some(root), true).await
}

pub(crate) async fn move_book(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    target: Arc<dyn Driver>,
    cfg: &Map<String, Value>,
) -> Outcome {
    let rec = state.index.get(&item.path).unwrap_or_default();
    let refs = collect_refs(&rec);
    if refs.is_empty() {
        return fail(q, idx, "这本书没有上传记录，没有可搬的东西");
    }

    let prev = s_of(rec.get("store"));
    let src_drv = match state.cloud.driver(cfg, &prev).await {
        Ok(d) => d,
        Err(e) => {
            let name = if prev.is_empty() { "默认库" } else { &prev };
            return fail(q, idx, format!("源库「{name}」现在用不了：{e}"));
        }
    };
    // 同一个库就别搬了：老记录没写 store 时 driver("") 给的是**默认库**，
    // 目标正好是它的话，再"搬"一次会先重传、再把刚传的删掉。
    if src_drv.key() == target.key() {
        q.update(idx, |it| {
            it.status = "done".into();
            it.stage = "本来就在这个库".into();
            it.error.clear();
        });
        return Outcome::Done;
    }

    let mode = mode_of(&item.path, &rec);
    let origin = match prepare_origin(state, q, idx, item, &rec, &src_drv, &mode).await {
        Ok(Prep::Ready(o)) => o,
        Ok(Prep::Stop(out)) => return out,
        Err(e) => return fail(q, idx, e),
    };
    let outcome = write_target(state, q, idx, item, &target, cfg, &mode, &origin.root).await;
    cleanup_tmp(origin.tmp);
    if outcome != Outcome::Done {
        return outcome; // 没搬成：旧记录原封不动，源库那份也没删
    }
    drop_source(q, idx, &src_drv, &prev, &refs).await;
    outcome
}

/// 搬完把源库那份删掉。只有 S3 / R2 有删除接口；Telegram 没有，
/// 账本里也没存 message_id —— 那份会留在频道里，**说清楚，别装作删了**。
pub(super) async fn drop_source(
    q: &Arc<Queue>,
    idx: u64,
    drv: &Arc<dyn Driver>,
    prev: &str,
    refs: &[String],
) {
    if prev.is_empty() {
 // 老记录没写 store：driver("") 猜的是默认库，猜错了就删错东西
        q.update(idx, |it| it.note = "老记录没写是哪个库，源库那份没删".into());
        return;
    }
    if !drv.supports_delete() {
        q.update(idx, |it| {
            it.note = format!("源库「{}」那份删不掉，留在那里了", drv.label())
        });
        return;
    }
    let mut bad = 0usize;
    for rf in refs {
        if drv.delete(rf).await.is_err() {
            bad += 1;
        }
    }
    if bad > 0 {
        q.update(idx, |it| it.note = format!("源库有 {bad} 个对象没删掉"));
    }
}

pub(super) enum Fetched {
    Ready(PathBuf),
    Cancelled,
}

/// 盘上已经没有这本书时，把源库的图逐页下到 tmp（整包书走另一条）。
pub(super) async fn fetch_pages(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: &Arc<dyn Driver>,
    rec: &Map<String, Value>,
) -> Result<Fetched, String> {
    let mut files: Vec<(usize, String)> = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    let no = k.parse::<usize>().ok()?;
                    let rf = v.as_str()?.to_string();
                    if rf.is_empty() {
                        None
                    } else {
                        Some((no, rf))
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by_key(|(no, _)| *no);
    if files.is_empty() {
        return Err("这本书是整包传的、本地又没了 —— 先「下载」回本地再搬".to_string());
    }

    let dir = state
        .data_dir
        .join("tmp")
        .join(format!("mv_{}", book_id_str(&item.path)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("建临时目录失败：{e}"))?;
    let n = files.len();
    for (i, (no, rf)) in files.iter().enumerate() {
        if q.cancelled() {
            let _ = std::fs::remove_dir_all(&dir);
            return Ok(Fetched::Cancelled);
        }
        q.update(idx, |it| {
            it.stage = format!("从「{}」取回 {}/{}", drv.label(), i + 1, n)
        });
        q.set_current(&format!("{} · 从源库取回 {}/{}", item.name, i + 1, n));
        let dest = dir.join(format!("{no:04}.jpg"));
        if let Err(e) = drv.get_to(rf, &dest).await {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!("从「{}」取回第 {no} 张失败：{e}", drv.label()));
        }
    }
    Ok(Fetched::Ready(dir))
}

