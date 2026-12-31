use super::*;

pub(super) fn jerr(msg: impl Into<String>) -> Response {
    axum::Json(json!({"ok": false, "error": msg.into()})).into_response()
}

/// 对外回路径统一用本机分隔符：`D:/x` + `\名字` 拼出来的混斜杠看着就像 bug。
pub(super) fn native(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if cfg!(windows) {
        s.replace('/', "\\")
    } else {
        s
    }
}

/// 分类名 → `(root, <root>\<name>)`，顺带把越界、空名、根不存在都挡掉。
pub(super) fn cat_dir(state: &AppState, raw: &str) -> Result<(PathBuf, PathBuf), String> {
    let cfg = state.store.config();
    let root = root_of(&cfg).ok_or("还没设置漫画库目录（设置页「本地漫画目录」）")?;
    if !root.is_dir() {
        return Err(format!("漫画库目录不存在：{}", root.to_string_lossy()));
    }
    let name = raw.trim().trim_matches(['\\', '/']);
    if let Some(e) = library::cat_name_error(name) {
        return Err(e);
    }
    Ok((root.clone(), root.join(name)))
}

pub(super) fn cats_of(root: &Path) -> Vec<String> {
    library::cats(root)
}

/// 目录里的条目名（自然序）。
pub(super) fn entries_of(dir: &Path) -> Result<Vec<String>, String> {
    let rd = std::fs::read_dir(dir).map_err(|e| format!("读不出来：{e}"))?;
    let mut names: Vec<String> = rd
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    names.sort_by(|a, b| mh_core::media::natural_cmp(a, b));
    Ok(names)
}

/// `POST /api/library/delete {id}` —— 删**上传记录**，不是删书。
pub async fn post_delete(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let idv = body.get("id").cloned().unwrap_or(Value::Null);
    let bid: u64 = match &idv {
        Value::Number(n) => n.as_u64().unwrap_or(0),
        Value::String(x) => x.trim().parse().unwrap_or(0),
        _ => 0,
    };
    if bid == 0 {
        return jerr("没给 id");
    }

    // 先按 id 找盘上的书（快照允许用旧的：这里只是取书名/路径，不做判断依据）
    let cfg = state.store.config();
    let mut on_disk: Option<(String, String)> = None;
    for r in library::scan_roots(&cfg) {
        let svc = state.library.clone();
        let p = PathBuf::from(&r);
        let Ok(snap) = tokio::task::spawn_blocking(move || svc.snapshot(&p, true)).await else {
            continue;
        };
        if let Some(b) = snap.books.iter().find(|b| b.id == bid) {
            on_disk = Some((b.path.clone(), b.title.clone()));
            break;
        }
    }

    let (path, title) = match on_disk {
        Some(v) => v,
        None => {
            // 纯云端书：账本里按 id 反查
            let mut hit: Option<String> = None;
            for rec in state.index.all() {
                let p = s(rec.get("path"));
                if !p.is_empty() && mh_core::book_id(&p) == bid {
                    hit = Some(p);
                    break;
                }
            }
            match hit {
                Some(p) => {
                    let t = Path::new(&p)
                        .file_name()
                        .map(|x| x.to_string_lossy().to_string())
                        .unwrap_or_else(|| p.clone());
                    (p, t)
                }
                None => {
                    return axum::Json(json!({
                        "ok": false, "id": bid, "title": "", "error": "找不到这本书"
                    }))
                    .into_response()
                }
            }
        }
    };

    // 判据是「有没有上传记录」，不是「有没有 fileId」：
    // 逐图模式一本书可能一个 fileId 都没有，用 fileId 判会把传了几百张的书说成没记录。
    let rec = state.index.get(&path);
    let has_upload = rec
        .as_ref()
        .map(|r| {
            mh_core::index::uploaded_count(r) > 0
                || !s(r.get("fileId")).is_empty()
                || !s(r.get("pages")).is_empty()
        })
        .unwrap_or(false);
    if !has_upload {
        return axum::Json(json!({
            "ok": false, "id": bid, "title": title,
            "error": "这本书没有上传记录（本地书请用「移出漫画库」）"
        }))
        .into_response();
    }

    match state.index.remove(&path) {
        Ok(true) => axum::Json(json!({
            "ok": true, "id": bid, "title": title, "removed": 1
        }))
        .into_response(),
        Ok(false) => axum::Json(json!({
            "ok": false, "id": bid, "title": title, "error": "书上没有记录，没删任何东西"
        }))
        .into_response(),
        Err(e) => jerr(format!("记录删不掉：{e}")),
    }
}

/// `POST /api/library/category {name}` —— 新建分类 = 建一个空目录。
pub async fn post_category_create(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let (root, dest) = match cat_dir(&state, &s(body.get("name"))) {
        Ok(v) => v,
        Err(e) => return jerr(e),
    };
    let name = dest
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_default();
    if dest.is_dir() {
        return axum::Json(json!({
            "ok": false, "error": format!("已经有这个分类了：{name}"),
            "exists": true, "cats": cats_of(&root)
        }))
        .into_response();
    }
    if dest.exists() {
        return jerr(format!("同名文件已经存在（不是目录）：{name}"));
    }
    if let Err(e) = std::fs::create_dir(&dest) {
        return jerr(format!("建不出来：{e}"));
    }
    axum::Json(json!({
        "ok": true, "name": name, "path": native(&dest), "cats": cats_of(&root)
    }))
    .into_response()
}

/// `POST /api/library/category/rename {name, to}` —— 改目录名，书一本都不动。
pub async fn post_category_rename(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let (root, dest) = match cat_dir(&state, &s(body.get("name"))) {
        Ok(v) => v,
        Err(e) => return jerr(e),
    };
    if !dest.is_dir() {
        return jerr("这个分类已经不在了（可能刚被删掉）");
    }
    let to = s(body.get("to")).trim_matches(['\\', '/']).to_string();
    if let Some(e) = library::cat_name_error(&to) {
        return jerr(e);
    }
    let dst = root.join(&to);
    if dst.exists() {
        return axum::Json(json!({
            "ok": false, "error": format!("已经有「{to}」了"), "exists": true
        }))
        .into_response();
    }
    // 改账本前先备份 data（失败即中止，不动目录也不迁移）。
    let backup = match make_move_backup(&state, "pre-catmove").await {
        Ok(v) => v,
        Err(e) => return jerr(format!("备份失败，未改名也未迁移：{e}")),
    };
    if let Err(e) = mh_core::atomic::atomic_rename(&dest, &dst) {
        return jerr(format!("改不动：{e}"));
    }
    let old_dir = dest.to_string_lossy().to_string();
    let new_dir = dst.to_string_lossy().to_string();
    let index_pairs = collect_rename_pairs(&state, &dest, &dst);
    let outcome = apply_category_migration(&state, &index_pairs, &[[old_dir, new_dir]]);
    if !outcome.migrated.is_empty() {
        state.sync.mark_dirty(false);
    }
    state.library.invalidate_all();
    state.covers.invalidate_all(&state);
    let ok = outcome.failed.is_empty();
    let mut resp = json!({
        "ok": ok,
        "name": to,
        "from": dest.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default(),
        "migrated": outcome.migrated,
        "failed": outcome.failed,
        "backup": backup.get("name").cloned().unwrap_or(json!("")),
        "cats": cats_of(&root)
    });
    if !ok {
        resp["error"] = json!(format!(
            "目录已改名，但有 {} 项迁移未完成：{}",
            outcome.failed.len(),
            outcome.failed.join("；")
        ));
    }
    axum::Json(resp).into_response()
}

/// `POST /api/library/category/delete {name, moveTo?, keep?, withBooks?}`
///
/// 三种处置都不替用户选：
/// - `moveTo`（可为 ""）= 先搬走再删空目录；`keep: true` 时只搬不删；
/// - `withBooks` = 连书一起整目录进**系统回收站**；
/// - 都没带 = 回 `needConfirm + count`，让前端去问人。
pub async fn post_category_delete(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let (root, dest) = match cat_dir(&state, &s(body.get("name"))) {
        Ok(v) => v,
        Err(e) => return jerr(e),
    };
    if !dest.is_dir() {
        // 分类在本地已被删除：幂等收口并刷新缓存，别把幽灵分类卡死在左侧栏。
        state.library.invalidate_all();
        state.covers.invalidate_all(&state);
        let name = dest
            .file_name()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_default();
        return axum::Json(json!({
            "ok": true,
            "alreadyGone": true,
            "name": name,
            "cats": cats_of(&root),
        }))
        .into_response();
    }
    let items = match entries_of(&dest) {
        Ok(v) => v,
        Err(e) => return jerr(e),
    };

    if body.contains_key("moveTo") {
        return category_delete_move(&state, &root, &dest, &body).await;
    }

    let with_books = body
        .get("withBooks")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !items.is_empty() && !with_books {
        return axum::Json(json!({
            "ok": false, "needConfirm": true, "count": items.len(),
            "error": format!("这个分类里还有 {} 项", items.len())
        }))
        .into_response();
    }

    let name = dest
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_default();
    // DS-20 F9：删分类前先收集其下所有上传账本 key 并备份 index 快照；文件回收成功
    // 后再原子删掉这些账本，防止 `merge_books` 把这些「盘上没了但账本还在」的书
    // 当 cloudOnly 卡复活。任一失败如实报错，绝不静默 ok。
    let cat_keys = cat_index_keys(&state, &dest);
    if let Err(e) = backup_index_snapshot(&state) {
        return jerr(format!("删分类前备份账本失败，已中止：{e}"));
    }
    let root_c = root.clone();
    let dest_c = dest.clone();
    let res = tokio::task::spawn_blocking(move || {
        if items_empty(&dest_c) {
            std::fs::remove_dir(&dest_c).map_err(|e| format!("删不掉：{e}"))
        } else {
            // 连书一起：走系统回收站（可还原），不是硬删
            recycle::send_to_recycle(&dest_c)
        }
    })
    .await;
    match res {
        Ok(Ok(())) => {
            if let Err(e) = remove_index_keys(&state, &cat_keys) {
                return jerr(format!("文件已回收，但上传账本删除失败：{e}"));
            }
            state.library.invalidate_all();
            state.covers.invalidate_all(&state);
            axum::Json(json!({
                "ok": true, "name": name, "cats": cats_of(&root_c)
            }))
            .into_response()
        }
        Ok(Err(e)) => jerr(e),
        Err(e) => jerr(format!("删不掉：{e}")),
    }
}

/// `path` 规范化后是否落在 `dir_norm`（已规范化的目录）之下（带 `\` 边界，不串味）。
fn path_under_dir(path: &str, dir_norm: &str) -> bool {
    mh_core::paths::is_under(&mh_core::paths::norm_path(path), dir_norm)
}

/// 该分类目录下、账本里登记的所有书 key。
fn cat_index_keys(state: &AppState, dest: &Path) -> Vec<String> {
    let dir_norm = mh_core::paths::norm_path(&dest.to_string_lossy());
    state
        .index
        .pairs()
        .into_iter()
        .filter(|(p, _)| path_under_dir(p, &dir_norm))
        .map(|(p, _)| p)
        .collect()
}

/// 分类改名/搬家迁移结果：已迁移的账本键对与失败说明。
#[derive(Default)]
pub(super) struct MigrationOutcome {
    pub(super) migrated: Vec<[String; 2]>,
    pub(super) failed: Vec<String>,
}

/// 改账本/搬目录前打一份 data 备份（与 relocate_api 同一套 dataguard）。
async fn make_move_backup(state: &AppState, note: &str) -> Result<Value, String> {
    let data = state.data_dir.clone();
    let note = note.to_string();
    match tokio::task::spawn_blocking(move || {
        mh_core::dataguard::make_backup(&data, &note)
    })
    .await
    {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(e),
        Err(e) => Err(format!("备份任务失败：{e}")),
    }
}

/// 把归一化 key 从 `old_base` 映射到 `new_base`（exact / 子路径 `/` / 归档分话 `#`）。
fn remap_key(key_norm: &str, old_base_norm: &str, new_base_norm: &str) -> Option<String> {
    if old_base_norm.is_empty() || new_base_norm.is_empty() {
        return None;
    }
    if key_norm == old_base_norm {
        return Some(new_base_norm.to_string());
    }
    let slash = format!("{old_base_norm}/");
    if let Some(rest) = key_norm.strip_prefix(&slash) {
        return Some(format!("{new_base_norm}/{rest}"));
    }
    let hash = format!("{old_base_norm}#");
    if let Some(rest) = key_norm.strip_prefix(&hash) {
        return Some(format!("{new_base_norm}#{rest}"));
    }
    None
}

/// 目录改名：收集该分类目录下所有命中旧路径的 index 键对（含分话 `#` 键）。
fn collect_rename_pairs(state: &AppState, old_dir: &Path, new_dir: &Path) -> Vec<[String; 2]> {
    let old_n = mh_core::paths::norm_path(&old_dir.to_string_lossy());
    let new_n = mh_core::paths::norm_path(&new_dir.to_string_lossy());
    let mut out = Vec::new();
    for (k, _) in state.index.pairs() {
        let kn = mh_core::paths::norm_path(&k);
        if let Some(nk) = remap_key(&kn, &old_n, &new_n) {
            if nk != kn {
                out.push([k, nk]);
            }
        }
    }
    out
}

/// 分类搬家：把 move_children 返回的每个 (old,new)（含重名让路的新名）展开成 index 键对。
fn expand_move_pairs(state: &AppState, moved: &[[String; 2]]) -> Vec<[String; 2]> {
    let mut out = Vec::new();
    for pair in moved {
        let old_n = mh_core::paths::norm_path(&pair[0]);
        let new_n = mh_core::paths::norm_path(&pair[1]);
        for (k, _) in state.index.pairs() {
            let kn = mh_core::paths::norm_path(&k);
            if let Some(nk) = remap_key(&kn, &old_n, &new_n) {
                if nk != kn {
                    out.push([k, nk]);
                }
            }
        }
    }
    out
}

/// 统一迁移入口：逐对迁移 index 账本、路径关联（hiddenBooks/libSets/别名）与阅读进度；
/// `prefix_pairs` 额外按目录前缀迁移路径关联（覆盖没有 index 记录的隐藏项/合集键）。
fn apply_category_migration(
    state: &AppState,
    index_pairs: &[[String; 2]],
    prefix_pairs: &[[String; 2]],
) -> MigrationOutcome {
    let mut out = MigrationOutcome::default();
    for [old, new] in index_pairs {
        match state.index.rename_key(old, new) {
            Ok(true) => {
                out.migrated.push([old.clone(), new.clone()]);
                if let Err(e) = state.store.migrate_relocated_paths(old, new, None) {
                    out.failed.push(format!("{old} → {new}：路径关联迁移失败：{e}"));
                }
                if let Err(e) = state.store.migrate_progress_id(old, new) {
                    out.failed.push(format!("{old} → {new}：进度键迁移失败：{e}"));
                }
            }
            Ok(false) => out.failed.push(format!("{old} → {new}：目标位置已有记录（不覆盖）")),
            Err(e) => out.failed.push(format!("{old} → {new}：写账本失败：{e}")),
        }
    }
    for [old, new] in prefix_pairs {
        if mh_core::paths::norm_path(old) == mh_core::paths::norm_path(new) {
            continue;
        }
        if let Err(e) = state.store.migrate_relocated_paths(old, new, None) {
            out.failed.push(format!("{old} → {new}：路径关联迁移失败：{e}"));
        }
    }
    out
}

/// 删分类前把整份 index 快照原子写进 `backups/pre-catdel-<ts>.json`。
fn backup_index_snapshot(state: &AppState) -> std::io::Result<()> {
    let dir = state.data_dir.join("backups");
    std::fs::create_dir_all(&dir)?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut m = Map::new();
    for (k, rec) in state.index.pairs() {
        m.insert(k, Value::Object(rec));
    }
    mh_core::atomic::atomic_json(
        &dir.join(format!("pre-catdel-{ts}.json")),
        &Value::Object(m),
        Some(2),
    )
}

/// 从账本里原子剔除指定 key（用 `replace_books` 一次性落盘，避免逐条写半截）。
fn remove_index_keys(state: &AppState, keys: &[String]) -> std::io::Result<()> {
    if keys.is_empty() {
        return Ok(());
    }
    let drop: std::collections::HashSet<&str> = keys.iter().map(String::as_str).collect();
    let mut books = Map::new();
    for (k, rec) in state.index.pairs() {
        if drop.contains(k.as_str()) {
            continue;
        }
        books.insert(k, Value::Object(rec));
    }
    state.index.replace_books(books)
}

#[cfg(test)]
mod catdel_index_tests {
    use super::*;

    #[test]
    fn under_dir_matches_only_same_category() {
        let dir = mh_core::paths::norm_path("F:/Manga/动画");
        assert!(path_under_dir("F:/Manga/动画/某番/ep1.mkv", &dir));
        assert!(!path_under_dir("F:/Manga/动画2/某番/ep1.mkv", &dir), "前缀不同名不得串味");
        assert!(!path_under_dir("F:/Manga/其他/某番/ep1.mkv", &dir));
    }
}

pub(super) async fn category_delete_move(
    state: &AppState,
    root: &Path,
    dest: &Path,
    body: &Map<String, Value>,
) -> Response {
    let to = s(body.get("moveTo")).trim_matches(['\\', '/']).to_string();
    let dst_dir = if to.is_empty() {
        root.to_path_buf()
    } else {
        if let Some(e) = library::cat_name_error(&to) {
            return jerr(e);
        }
        let d = root.join(&to);
        if same_path(&d, dest) {
            return jerr("不能搬到自己里面");
        }
        if d.exists() && !d.is_dir() {
            return jerr(format!("同名文件已经存在（不是目录）：{to}"));
        }
        d
    };
    // 搬任何东西之前先备份 data（失败即中止，不动磁盘也不迁移）。
    let backup = match make_move_backup(state, "pre-catmove").await {
        Ok(v) => v,
        Err(e) => return jerr(format!("备份失败，未搬动也未迁移：{e}")),
    };
    if !dst_dir.is_dir() {
        if let Err(e) = std::fs::create_dir_all(&dst_dir) {
            return jerr(format!("目标分类建不出来：{e}"));
        }
    }

    let src = dest.to_path_buf();
    let moved = tokio::task::spawn_blocking(move || move_children(&src, &dst_dir))
        .await
        .unwrap_or_else(|e| MoveOut {
            pairs: Vec::new(),
            failed: vec![format!("搬移任务崩了：{e}")],
        });

    let index_pairs = expand_move_pairs(state, &moved.pairs);
    let outcome = apply_category_migration(state, &index_pairs, &moved.pairs);
    if !outcome.migrated.is_empty() {
        state.sync.mark_dirty(false);
    }

    let kept = body.get("keep").and_then(Value::as_bool).unwrap_or(false);
    let mut remove_err: Option<String> = None;
    if moved.failed.is_empty() && !kept {
        if let Err(e) = std::fs::remove_dir(dest) {
            remove_err = Some(format!("书都搬走了，但空目录删不掉：{e}"));
        }
    }
    state.library.invalidate_all();
    state.covers.invalidate_all(state);

    let mut errors: Vec<String> = Vec::new();
    if !moved.failed.is_empty() {
        errors.push(format!(
            "还有 {} 项没搬走，分类没删（搬走的已经在「{}」里）",
            moved.failed.len(),
            if to.is_empty() { "库根" } else { &to }
        ));
    }
    if let Some(e) = &remove_err {
        errors.push(e.clone());
    }
    if !outcome.failed.is_empty() {
        errors.push(format!(
            "有 {} 项账本/进度迁移未完成：{}",
            outcome.failed.len(),
            outcome.failed.join("；")
        ));
    }
    let ok = errors.is_empty();
    let mut resp = json!({
        "ok": ok,
        "name": dest.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default(),
        "moved": moved.pairs.len(), "to": to, "pairs": moved.pairs,
        "failed": moved.failed, "migrated": outcome.migrated,
        "migrationFailed": outcome.failed,
        "backup": backup.get("name").cloned().unwrap_or(json!("")),
        "kept": kept, "cats": cats_of(root)
    });
    if !ok {
        resp["error"] = json!(errors.join("；"));
    }
    axum::Json(resp).into_response()
}

pub(super) fn items_empty(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .map(|mut rd| rd.next().is_none())
        .unwrap_or(false)
}

pub(super) fn same_path(a: &Path, b: &Path) -> bool {
    mh_core::norm_path(&a.to_string_lossy()) == mh_core::norm_path(&b.to_string_lossy())
}

pub(super) struct MoveOut {
    pub(super) pairs: Vec<[String; 2]>,
    pub(super) failed: Vec<String>,
}

/// 把 `src` 里的每一项搬到 `dst`，同名按 `书名 (2)` 让路。
///
/// 搬失败**不删 src**：宁可留一个"搬了一半"的分类，也不能把没搬走的书连目录一起丢。
pub(super) fn move_children(src: &Path, dst: &Path) -> MoveOut {
    let mut out = MoveOut {
        pairs: Vec::new(),
        failed: Vec::new(),
    };
    let Ok(rd) = std::fs::read_dir(src) else {
        out.failed.push("源目录读不出来".into());
        return out;
    };
    for e in rd.flatten() {
        let nm = e.file_name().to_string_lossy().to_string();
        let from = src.join(&nm);
        let to = library::unique_path(dst, &nm);
        match mh_core::atomic::atomic_rename(&from, &to) {
            Ok(()) => out.pairs.push([native(&from), native(&to)]),
            Err(e) => out.failed.push(format!("{nm}：{e}")),
        }
    }
    out
}

/// `POST /api/scan-one {path}` —— 给一个路径，回它的张数。
pub async fn post_scan_one(
    State(_state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let p = s(body.get("path"));
    if p.is_empty() {
        return jerr("没给 path");
    }
    let path = PathBuf::from(&p);
    let res = tokio::task::spawn_blocking(move || library::scan_target(&path)).await;
    let books = res.unwrap_or_default();
    match books.first() {
        Some(b) => axum::Json(json!({
            "ok": true,
            "count": b.total_images,
            "title": b.title,
            "archiveFile": b.archive_file,
            "kind": b.archive_kind,
        }))
        .into_response(),
        None => jerr("这个路径下没有找到书"),
    }
}

#[cfg(test)]
pub(super) mod tests_support {
    use super::*;
    use serde_json::json;

    use crate::cloud::Hub;
    use crate::host::NullHost;

    pub fn tmp_root(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-act-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// `data` 里放 config.json，`root` 是漫画库根。
    pub fn state_with(root: &Path, data: &Path) -> Arc<AppState> {
        std::fs::create_dir_all(data).unwrap();
        let cfg = json!({ "mangaRoot": root.to_string_lossy() });
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        AppState::with_cloud(
            PathBuf::from("web"),
            data.to_path_buf(),
            Arc::new(NullHost),
            Hub::real(),
        )
    }

    pub fn map(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().cloned().unwrap_or_default()
    }

    /// 直接把 handler 的 future 丢进来（不用在每个调用点都写一次 `.await`）。
    pub async fn body_of<F: std::future::Future<Output = Response>>(f: F) -> Value {
        let resp = f.await;
        let b = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        serde_json::from_slice(&b).unwrap()
    }

    /// 一本书：目录里两张图（够 scan_target 认成一本）。
    pub fn make_book(root: &Path, cat: &str, title: &str) {
        let d = if cat.is_empty() {
            root.join(title)
        } else {
            root.join(cat).join(title)
        };
        std::fs::create_dir_all(&d).unwrap();
        for i in 1..=2 {
            std::fs::write(d.join(format!("{i:03}.jpg")), b"not really a jpeg").unwrap();
        }
    }
}
