//! 拖放 / 入库 / 改分类 / 书源登记 / 回收站。
//!
//! 这一组动作原来在 `src-tauri/drop_host.rs`。网页版（`mh-server`）也要用同一套，
//! 但服务端不能依赖窗口壳，所以下沉到 core：**两个壳共用一份实现**，
//! 不许各写一套。
//!
//! 拖放链路本身仍然只在桌面壳成立：
//!
//! ```text
//! Explorer 拖入 → Tauri DragDrop → enqueue（只入队，UI 线程不复制文件）
//!   → 前端 1.5s 轮询 mh_take_drop → 这里复制进 <mangaRoot>/<原名>
//! ```
//!
//! ⚠ 队列是**消费式**的：`take` 一次取空。前端轮询与拖放事件可能并发，
//! 所以入队/出队都只走这一把锁；复制文件在锁外做（大文件夹要几十秒）。
//!
//! 浏览器里拿不到本地绝对路径（WebView 与浏览器都一样），所以网页版只会用到
//! `copy_into_library` / `move_book` / `source_add` / `source_remove` /
//! `recycle_path`，`enqueue` 不会被调用。

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use std::sync::LazyLock as Lazy;
use serde_json::{json, Map, Value};

use crate::media;
use crate::paths::{is_under, norm_path};
use crate::recycle;
use crate::store::Store;

/// 还没被前端取走的拖入路径。
#[derive(Default)]
struct DropQueue {
    pending: Vec<PathBuf>,
    seq: u64,
}

static DROP: Lazy<Mutex<DropQueue>> = Lazy::new(|| Mutex::new(DropQueue::default()));

/// 窗口收到 Drop 时调用。**只入队**：这里可能在窗口消息线程上，不能复制文件。
pub fn enqueue(paths: Vec<PathBuf>) {
    let mut g = DROP.lock().unwrap_or_else(|e| e.into_inner());
    for p in paths {
        if p.as_os_str().is_empty() {
            continue;
        }
        let k = norm_path(&p.to_string_lossy());
        if !g.pending.iter().any(|x| norm_path(&x.to_string_lossy()) == k) {
            g.pending.push(p);
        }
    }
}

/// `mh_take_drop` 的实现：取走队列并**立即入库**。
///
/// 返回形状照前端已有协议：`{ver, result:{copied, already, bad, notes, paths}}`；
/// 队列空时返回 `[]`（前端两种形状都认，且 1.5s 轮询不会报错）。
pub fn take(store: &Store) -> Value {
    let (pending, seq) = {
        let mut g = DROP.lock().unwrap_or_else(|e| e.into_inner());
        if g.pending.is_empty() {
            return json!([]);
        }
        g.seq = g.seq.wrapping_add(1);
        (std::mem::take(&mut g.pending), g.seq)
    };

    let mut result = import_dropped(store, &pending);
    if let Some(o) = result.as_object_mut() {
        o.insert("seq".into(), json!(seq));
    }
    json!({"ver": seq, "result": result})
}

/// 拖入 = 直接进库。
///
/// - 设了 `mangaRoot`（漫画主目录）时：已在主目录内记 `already`，其余复制到主目录；
/// - 未设 `mangaRoot` 时：允许任意位置导入，直接登记进 `config.sources`（附加目录），
///   不复制文件、也不拦截用户。
fn import_dropped(store: &Store, paths: &[PathBuf]) -> Value {
    let cfg = store.config();
    let root_s = cfg
        .get("mangaRoot")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let mut copied = 0u32;
    let mut already = 0u32;
    let mut bad = 0u32;
    let mut imported: Vec<String> = Vec::new();
    let mut notes: Vec<String> = Vec::new();

    if root_s.is_empty() {
        let mut rows: Vec<Value> = match cfg.get("sources") {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        let mut changed = false;
        for p in paths {
            let name = base_name(p);
            if !p.exists() {
                bad += 1;
                push_note(&mut notes, format!("路径不在了：{name}"));
                continue;
            }
            if !importable(p) {
                bad += 1;
                push_note(&mut notes, format!("只收文件夹 / 压缩包 / PDF：{name}"));
                continue;
            }
            let raw = p.to_string_lossy().to_string();
            let pk = norm_path(&raw);
            if rows
                .iter()
                .any(|it| source_path(it).map(|s| norm_path(&s)) == Some(pk.clone()))
            {
                already += 1;
                imported.push(raw);
                continue;
            }
            rows.push(json!({"path": raw}));
            changed = true;
            copied += 1;
            imported.push(raw);
        }
        if changed {
            let mut patch = Map::new();
            patch.insert("sources".into(), Value::Array(rows));
            store.save_config(&patch);
        }
        return json!({
            "copied": copied,
            "already": already,
            "bad": bad,
            "paths": imported,
            "notes": notes,
        });
    }
    let root = PathBuf::from(&root_s);

    for p in paths {
        let name = base_name(p);
        if !p.exists() {
            bad += 1;
            push_note(&mut notes, format!("路径不在了：{name}"));
            continue;
        }
        if is_under(&p.to_string_lossy(), &root.to_string_lossy()) {
            already += 1;
            imported.push(p.to_string_lossy().to_string());
            continue;
        }
        if !importable(p) {
            bad += 1;
            push_note(&mut notes, format!("只收文件夹 / 压缩包 / PDF：{name}"));
            continue;
        }
        let dest = unique_dest(&root, &name, p.is_dir());
        let copied_ok = if p.is_dir() {
            copy_dir_all(p, &dest).is_ok()
        } else {
            std::fs::copy(p, &dest).map(|_| ()).is_ok()
        };
        if copied_ok {
            copied += 1;
            imported.push(dest.to_string_lossy().to_string());
        } else {
            bad += 1;
            push_note(&mut notes, format!("复制失败（磁盘满/权限/同名占用？）：{name}"));
        }
    }

    json!({
        "copied": copied,
        "already": already,
        "bad": bad,
        "paths": imported,
        "notes": notes,
    })
}

/// `mh_copy_into_library(paths, category)` —— 复制到指定分类。
///
/// 返回 `{ok, copied:[dest…], pairs:[[src,dst]…], dest, notes}`。
/// 前端复制成功后会拿 `pairs` 去撤掉原登记，避免书架出现两本同名。
pub fn copy_into_library(store: &Store, paths: &[String], category: &str) -> Value {
    let Some(root) = manga_root(store) else {
        return json!({"ok": false, "reason": "noRoot", "notes": ["还没有设漫画主目录"]});
    };
    if let Some(err) = bad_category(category) {
        return json!({"ok": false, "reason": "badCategory", "notes": [err]});
    }
    let dest_dir = if category.trim().is_empty() {
        root.clone()
    } else {
        root.join(category.trim())
    };
    if let Err(e) = std::fs::create_dir_all(&dest_dir) {
        return json!({"ok": false, "reason": "mkdir", "notes": [format!("建分类目录失败：{e}")]});
    }

    let mut copied: Vec<String> = Vec::new();
    let mut pairs: Vec<Value> = Vec::new();
    let mut notes: Vec<String> = Vec::new();

    for raw in paths {
        let src = PathBuf::from(raw);
        let name = base_name(&src);
        if !src.exists() {
            push_note(&mut notes, format!("路径不在了：{name}"));
            continue;
        }
        if !importable(&src) {
            push_note(&mut notes, format!("只收文件夹 / 压缩包 / PDF：{name}"));
            continue;
        }
        let dest = unique_dest(&dest_dir, &name, src.is_dir());
        let ok = if src.is_dir() {
            copy_dir_all(&src, &dest).is_ok()
        } else {
            std::fs::copy(&src, &dest).map(|_| ()).is_ok()
        };
        if ok {
            copied.push(dest.to_string_lossy().to_string());
            pairs.push(json!([raw, dest.to_string_lossy().to_string()]));
        } else {
            push_note(&mut notes, format!("复制失败：{name}"));
        }
    }

    json!({
        "ok": true,
        "copied": copied,
        "pairs": pairs,
        "dest": dest_dir.to_string_lossy().to_string(),
        "notes": notes,
    })
}

/// `mh_move_book(path, category)` —— 库内的书换分类（同盘 rename）。
///
/// 语义与前端约定：`reason=same`（本来就在这个分类）/ `outside`（在库外，得先复制）
/// / 其余是失败原因。
pub fn move_book(store: &Store, path: &str, category: &str) -> Value {
    let Some(root) = manga_root(store) else {
        return json!({"ok": false, "reason": "noRoot"});
    };
    if let Some(err) = bad_category(category) {
        return json!({"ok": false, "reason": "badCategory", "error": err});
    }
    let src = PathBuf::from(path.trim());
    if !is_under(&src.to_string_lossy(), &root.to_string_lossy()) {
        return json!({"ok": false, "reason": "outside"});
    }
    if !src.exists() {
        return json!({"ok": false, "reason": "missing"});
    }
    let dest_dir = if category.trim().is_empty() {
        root.clone()
    } else {
        root.join(category.trim())
    };
    if let Some(parent) = src.parent() {
        if norm_path(&parent.to_string_lossy()) == norm_path(&dest_dir.to_string_lossy()) {
            return json!({"ok": false, "reason": "same"});
        }
    }
    if let Err(e) = std::fs::create_dir_all(&dest_dir) {
        return json!({"ok": false, "reason": "mkdir", "error": format!("建分类目录失败：{e}")});
    }
    let name = base_name(&src);
    let dest = unique_dest(&dest_dir, &name, src.is_dir());
    match crate::atomic::atomic_rename(&src, &dest) {
        Ok(()) => json!({"ok": true, "path": dest.to_string_lossy().to_string()}),
        Err(first) => {
            // 跨盘 rename 会失败（ERROR_NOT_SAME_DEVICE）：先复制到目标同卷的
            // `.moving-<id>` 临时位置，成功后再原子改名成最终名；失败只清临时物，
            // 绝不把半成品留在最终名上、也不谎报 ok。
            let tmp = move_temp_path(&dest);
            let copied = if src.is_dir() {
                copy_dir_all(&src, &tmp)
            } else {
                std::fs::copy(&src, &tmp).map(|_| ())
            };
            if let Err(e) = copied {
                remove_path_best_effort(&tmp);
                return json!({"ok": false, "reason": "copy", "error": format!("{first} / {e}")});
            }
            if let Err(e) = crate::atomic::atomic_rename(&tmp, &dest) {
                remove_path_best_effort(&tmp);
                return json!({"ok": false, "reason": "rename", "error": e.to_string()});
            }
            // 目标已就位；源删不掉就回滚目标并如实报错（保留源路径，数据不丢）。
            let removed = if src.is_dir() {
                std::fs::remove_dir_all(&src)
            } else {
                std::fs::remove_file(&src)
            };
            if let Err(e) = removed {
                remove_path_best_effort(&dest);
                return json!({
                    "ok": false,
                    "reason": "source-remove",
                    "error": e.to_string(),
                    "path": src.to_string_lossy().to_string(),
                });
            }
            json!({"ok": true, "path": dest.to_string_lossy().to_string()})
        }
    }
}

/// `mh_source_add([path])` —— 登记式书源。
///
/// 目录直接写进 `config.sources`（和 `/api/library` 共用同一个 Store，
/// 内存立即生效）；归档文件没有"目录根"可登记，退化为复制进库。
pub fn source_add(store: &Store, paths: &[String]) -> Value {
    let mut errors: Vec<String> = Vec::new();
    let mut rows: Vec<Value> = match store.config().get("sources") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let mut added = 0u32;
    let mut books = 0u32;

    for raw in paths {
        let p = PathBuf::from(raw.trim());
        if !p.exists() {
            errors.push(format!("路径不在了：{}", base_name(&p)));
            continue;
        }
        if p.is_dir() || (importable(&p) && manga_root(store).is_none()) {
            let pk = norm_path(&p.to_string_lossy());
            if rows
                .iter()
                .any(|it| source_path(it).map(|s| norm_path(&s)) == Some(pk.clone()))
            {
                books += 1;
                continue;
            }
            rows.push(json!({"path": p.to_string_lossy().to_string()}));
            added += 1;
            books += 1;
        } else {
            // 单个 zip/pdf：复制进库最稳（登记父目录会把同目录别的书一起带进来）
            let r = copy_into_library(store, &[raw.clone()], "");
            if r.get("ok").and_then(Value::as_bool) == Some(true)
                && r.get("copied").and_then(Value::as_array).map(|a| !a.is_empty()) == Some(true)
            {
                books += 1;
                added += 1;
            } else {
                let note = r
                    .get("notes")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .unwrap_or("复制失败");
                errors.push(format!("{}：{note}", base_name(&p)));
            }
        }
    }

    if added > 0 {
        let mut patch = Map::new();
        patch.insert("sources".into(), Value::Array(rows));
        store.save_config(&patch);
    }
    json!({"ok": errors.is_empty() || added > 0, "books": books, "errors": errors})
}

/// `mh_source_remove(path)` —— 撤掉一条登记。
pub fn source_remove(store: &Store, paths: &[String]) -> Value {
    let mut rows: Vec<Value> = match store.config().get("sources") {
        Some(Value::Array(a)) => a.clone(),
        _ => Vec::new(),
    };
    let before = rows.len();
    let drop_keys: Vec<String> = paths.iter().map(|s| norm_path(s.trim())).collect();
    rows.retain(|it| match source_path(it) {
        Some(p) => !drop_keys.contains(&norm_path(&p)),
        None => true,
    });
    let removed = before.saturating_sub(rows.len());
    if removed > 0 {
        let mut patch = Map::new();
        patch.insert("sources".into(), Value::Array(rows));
        store.save_config(&patch);
    }
    json!({"ok": true, "removed": removed})
}

/// `mh_recycle_path(path)` —— 进系统回收站（不是硬删）。
///
/// 只允许删**本库/source 目录里**的东西：盘根、Windows 目录、data 目录本身
/// 一律 `reason=protected`，前端会把它当"拒绝"，不会当成失败重试。
///
/// 真正丢进回收站走 [`crate::recycle::send_to_recycle`]：那份实现会回读路径，
/// 「系统回了 0 但东西还在」算失败（文件被播放器/看图软件占着时就会这样），
/// 不会让界面显示删掉了、其实没删。
pub fn recycle_path(store: &Store, path: &str) -> Value {
    let p = PathBuf::from(path.trim());
    if !p.exists() {
        return json!({"ok": false, "reason": "missing"});
    }
    if protected(store, &p) {
        return json!({"ok": false, "reason": "protected"});
    }
    match recycle::send_to_recycle(&p) {
        Ok(()) => json!({"ok": true}),
        Err(e) => json!({"ok": false, "reason": "failed", "error": e}),
    }
}

fn protected(store: &Store, p: &Path) -> bool {
    // 盘根/一级系统目录：parent 等于自己，或比任何允许根都浅
    let Some(parent) = p.parent() else {
        return true;
    };
    if parent == p {
        return true;
    }
    let cfg = store.config();
    let mut roots: Vec<String> = Vec::new();
    if let Some(r) = cfg.get("mangaRoot").and_then(Value::as_str) {
        if !r.trim().is_empty() {
            roots.push(r.trim().to_string());
        }
    }
    if let Some(Value::Array(items)) = cfg.get("sources") {
        for it in items {
            if let Some(s) = source_path(it) {
                if !s.trim().is_empty() {
                    roots.push(s);
                }
            }
        }
    }
    if roots.is_empty() {
        return true;
    }
    let p_str = p.to_string_lossy();
    let key = norm_path(&p_str);
    // 允许根本身不能删；根下面才算"书架里的东西"
    for r in roots {
        let k = norm_path(&r);
        if key != k && is_under(&p_str, &r) {
            return false;
        }
    }
    true
}

fn source_path(v: &Value) -> Option<String> {
    match v {
        Value::Object(m) => m.get("path").and_then(Value::as_str).map(str::to_string),
        Value::String(s) => Some(s.clone()),
        _ => None,
    }
}

fn manga_root(store: &Store) -> Option<PathBuf> {
    let cfg = store.config();
    let r = cfg.get("mangaRoot").and_then(Value::as_str)?.trim();
    if r.is_empty() {
        return None;
    }
    let p = PathBuf::from(r);
    let _ = std::fs::create_dir_all(&p);
    Some(p)
}

/// 分类名只允许一级目录名（前端也校验；后端再挡一次，防 `..\` 穿越）。
fn bad_category(c: &str) -> Option<String> {
    let c = c.trim();
    if c.is_empty() {
        return None;
    }
    if c == "." || c == ".." {
        return Some("分类名不能用 . 或 ..".into());
    }
    if c.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
        return Some("分类名不能带路径分隔符或非法字符".into());
    }
    None
}

fn importable(p: &Path) -> bool {
    if p.is_dir() {
        return true;
    }
    let name = base_name(p);
    !media::arch_kind(&name).is_empty()
}

fn base_name(p: &Path) -> String {
    p.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| p.to_string_lossy().to_string())
}

/// 同名不覆盖：`书`、`书 (2)`、`书 (3)`…
fn unique_dest(dir: &Path, name: &str, is_dir: bool) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = if is_dir {
        (name.to_string(), String::new())
    } else {
        match name.rfind('.') {
            Some(i) if i > 0 => (name[..i].to_string(), name[i..].to_string()),
            _ => (name.to_string(), String::new()),
        }
    };
    for i in 2..10_000 {
        let cand = dir.join(format!("{stem} ({i}){ext}"));
        if !cand.exists() {
            return cand;
        }
    }
    dir.join(format!("{stem} (new){ext}"))
}

/// 跨盘移动用的临时路径：`.{最终名}.moving-<seq>`，与目标同卷（同父目录）。
static MOVE_SEQ: AtomicU64 = AtomicU64::new(0);

fn move_temp_path(dest: &Path) -> PathBuf {
    let id = MOVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let parent = dest
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let name = dest
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "moving".to_string());
    parent.join(format!(".{name}.moving-{id}"))
}

fn remove_path_best_effort(p: &Path) {
    let _ = if p.is_dir() {
        std::fs::remove_dir_all(p)
    } else if p.is_file() {
        std::fs::remove_file(p)
    } else {
        Ok(())
    };
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for ent in std::fs::read_dir(src)? {
        let ent = ent?;
        let ft = ent.file_type()?;
        if ft.is_symlink() {
            // 不跟链接/junction：会绕回自己；但也不能静默跳过——
            // 记为复制失败，由上层回 ok:false（DS-20 F8：symlink 计入失败清单）。
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                format!("跳过符号链接：{}", ent.path().to_string_lossy()),
            ));
        }
        let to = dst.join(ent.file_name());
        if ft.is_dir() {
            copy_dir_all(&ent.path(), &to)?;
        } else if ft.is_file() {
            std::fs::copy(ent.path(), &to)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod move_atomic_tests {
    use super::*;

    #[test]
    fn move_temp_path_uses_moving_mark_and_same_dir() {
        let d = Path::new("F:/Manga2/cat/book");
        let t = move_temp_path(d);
        assert_eq!(t.parent(), d.parent(), "临时物必须与最终名同目录同卷");
        let name = t.file_name().unwrap().to_string_lossy().to_string();
        assert!(name.starts_with(".book.moving-"), "got {name}");
        assert_ne!(move_temp_path(d), t, "每次生成的临时名必须唯一");
    }
}

fn push_note(notes: &mut Vec<String>, s: impl Into<String>) {
    if notes.len() < 6 {
        notes.push(s.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn category_rejects_traversal() {
        assert!(bad_category("..").is_some());
        assert!(bad_category("a/b").is_some());
        assert!(bad_category("分类一").is_none());
        assert!(bad_category("").is_none());
    }

    #[test]
    fn norm_folds_separators_and_case() {
        assert_eq!(norm_path("F:/A/B/"), "f:/a/b");
        assert!(is_under("F:/A/B/c", "f:\\a"));
        // 根本身也算"在根下面"（recycle 那边另有一条"根不能删"的判断）
        assert!(is_under("F:/A", "f:\\a"));
        // 前缀相同但不是子目录：`F:\AB` 不在 `F:\A` 下面
        assert!(!is_under("F:/AB/c", "f:\\a"));
    }

    #[test]
    fn unique_dest_keeps_extension() {
        let dir = std::env::temp_dir().join(format!("mh-drop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let first = unique_dest(&dir, "书.zip", false);
        assert_eq!(first, dir.join("书.zip"));
        std::fs::write(&first, b"x").unwrap();
        assert_eq!(unique_dest(&dir, "书.zip", false), dir.join("书 (2).zip"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_dropped_without_root_registers_sources() {
        let tmp = std::env::temp_dir().join(format!("mh-drop-noroot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let data = tmp.join("data");
        let book = tmp.join("任意漫画文件夹");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&book).unwrap();

        let store = Store::new(data);
        let mut clear = Map::new();
        clear.insert("mangaRoot".into(), json!(""));
        store.save_config(&clear);

        let res = import_dropped(&store, &[book.clone()]);
        assert_eq!(res["copied"], 1);
        assert_eq!(res["bad"], 0);
        let srcs = store.config().get("sources").cloned().unwrap_or(json!([]));
        assert_eq!(srcs.as_array().map(|a| a.len()), Some(1));

        // 重复拖入同一目录应记为 already，不重复登记
        let res2 = import_dropped(&store, &[book]);
        assert_eq!(res2["copied"], 0);
        assert_eq!(res2["already"], 1);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
