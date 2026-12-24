//! 云端账本 `index.json`（K8 的字段语义都在这里）。
//!
//! 结构：`{"books": {"<归一化路径>": {path, title, kind, mode, pages, pageFiles, ...}}}`
//!
//! 三条不能改的：
//! 1. **键是 `norm_path(path)`**（小写、正斜杠），值里另存原始大小写的 `path`。
//! 2. `pages[0].url` 是卡片上那个链接，前端直接读。
//! 3. `uploaded` 是**张数**不是页数；`full` 才是"全传完"。

use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};

use serde_json::{json, Map, Value};

use crate::atomic;
use crate::paths::norm_path;

pub struct Index {
    path: PathBuf,
    data: RwLock<Value>,
    write_lock: Mutex<()>,
}

impl Index {
    pub fn new(data_dir: &Path) -> Self {
        let path = data_dir.join("index.json");
        let (got, issue) = atomic::read_json(&path, json!({"books": {}}), |v| v.is_object());
        if let Some(i) = issue {
            tracing::error!(
                file = %i.file,
                status = %i.status,
                error = %i.error,
                "index.json 有问题（已隔离/恢复）"
            );
        }
        Self {
            path,
            data: RwLock::new(got),
            write_lock: Mutex::new(()),
        }
    }

    fn flush_locked(&self) -> std::io::Result<()> {
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = self.data.read().unwrap_or_else(|e| e.into_inner()).clone();
        atomic::atomic_json(&self.path, &snapshot, Some(2))
    }

    fn books_map(g: &Value) -> Option<&Map<String, Value>> {
        g.get("books").and_then(Value::as_object)
    }

    /// 按路径取一条上传记录（键用归一化路径）。
    pub fn get(&self, path: &str) -> Option<Map<String, Value>> {
        let key = norm_path(path);
        if key.is_empty() {
            return None;
        }
        let g = self.data.read().unwrap_or_else(|e| e.into_inner());
        Self::books_map(&g)?.get(&key)?.as_object().cloned()
    }

    /// 删一条记录（删云端书时用）。返回是否真的删掉了一条。
    pub fn remove(&self, path: &str) -> std::io::Result<bool> {
        let key = norm_path(path);
        let removed = {
            let mut g = self.data.write().unwrap_or_else(|e| e.into_inner());
            if !g.is_object() {
                *g = json!({"books": {}});
            }
            let hit = g
                .as_object_mut()
                .and_then(|o| o.get_mut("books"))
                .and_then(|b| b.as_object_mut())
                .and_then(|m| m.remove(&key))
                .is_some();
            hit
        };
        if removed {
            self.flush_locked()?;
        }
        Ok(removed)
    }

    /// **合并**一条记录（不丢已有字段）。
    ///
    /// `put` 是整条替换；上传进度必须走这里 —— 否则"每 10 张落一次盘"会把
    /// 已经建好的 `pages` 抹掉，重跑时 `editPage` 就退化成 `createPage`，
    /// 用户收藏的链接全失效（这是最严重的一类）。
    ///
    /// `null` 表示**删掉这个键**（现版 `Index.put` 用 `None` 表达同一件事）。
    pub fn patch(&self, path: &str, patch: Map<String, Value>) -> std::io::Result<()> {
        let key = norm_path(path);
        // path 冗余存一份便于遍历（云端删除/清单都按它对 id），查找仍以 pairs 的 key 为准。
        // patch 显式传 `"path": null` 表示删掉这个字段，此时不许自愈写回。
        let path_deleted = patch.get("path").map(Value::is_null).unwrap_or(false);
        {
            let mut g = self.data.write().unwrap_or_else(|e| e.into_inner());
            if !g.is_object() {
                *g = json!({"books": {}});
            }
            if let Some(obj) = g.as_object_mut() {
                let books = obj.entry("books").or_insert_with(|| json!({}));
                if !books.is_object() {
                    *books = json!({});
                }
                if let Some(m) = books.as_object_mut() {
                    let mut rec = m
                        .get(&key)
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    for (k, v) in patch {
                        if v.is_null() {
                            rec.remove(&k);
                        } else {
                            rec.insert(k, v);
                        }
                    }
                    let has_path = rec
                        .get("path")
                        .and_then(Value::as_str)
                        .map(|s| !s.is_empty())
                        .unwrap_or(false);
                    if !path_deleted && !has_path {
                        rec.insert("path".into(), Value::String(path.to_string()));
                    }
                    m.insert(key, Value::Object(rec));
                }
            }
        }
        self.flush_locked()
    }

    /// 全部记录**带键**（键=归一化路径）。目录对齐要拿键做比对，
    /// `all()` 只有值，拿不到"这条记录原本挂在哪"。
    pub fn pairs(&self) -> Vec<(String, Map<String, Value>)> {
        let g = self.data.read().unwrap_or_else(|e| e.into_inner());
        Self::books_map(&g)
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_object().map(|o| (k.clone(), o.clone())))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// 把一条记录从旧路径搬到新路径（目录改名后对齐用）。
    ///
    /// 目标已经有记录时**不动**并返回 `Ok(false)` —— 覆盖等于把另一本书的
    /// 上传进度删了，宁可让人来看一眼。
    pub fn rename_key(&self, old: &str, new: &str) -> std::io::Result<bool> {
        let ok_key = norm_path(old);
        let new_key = norm_path(new);
        if ok_key.is_empty() || new_key.is_empty() {
            return Ok(false);
        }
        let done = {
            let mut g = self.data.write().unwrap_or_else(|e| e.into_inner());
            if !g.is_object() {
                *g = json!({"books": {}});
            }
            let Some(books) = g
                .as_object_mut()
                .and_then(|o| o.get_mut("books"))
                .and_then(|b| b.as_object_mut())
            else {
                return Ok(false);
            };
            if books.contains_key(&new_key) {
                false
            } else if let Some(mut rec) = books.remove(&ok_key) {
                if let Some(o) = rec.as_object_mut() {
                    o.insert("path".into(), json!(new));
                }
                books.insert(new_key, rec);
                true
            } else {
                false
            }
        };
        if done {
            self.flush_locked()?;
        }
        Ok(done)
    }

    /// 全部记录（含盘上已经没有的 —— 那些要以 cloudOnly 出现在书架里）。
    pub fn all(&self) -> Vec<Map<String, Value>> {
        let g = self.data.read().unwrap_or_else(|e| e.into_inner());
        Self::books_map(&g)
            .map(|m| m.values().filter_map(|v| v.as_object().cloned()).collect())
            .unwrap_or_default()
    }

    pub fn len(&self) -> usize {
        let g = self.data.read().unwrap_or_else(|e| e.into_inner());
        Self::books_map(&g).map(|m| m.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 覆盖整份账本（P3 上传时用）。
    pub fn replace_books(&self, books: Map<String, Value>) -> std::io::Result<()> {
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let doc = json!({ "books": books });
        atomic::atomic_json(&self.path, &doc, Some(2))?;
        *self.data.write().unwrap_or_else(|e| e.into_inner()) = doc;
        Ok(())
    }

    /// 写一条（合并）。
    pub fn put(&self, path: &str, mut rec: Map<String, Value>) -> std::io::Result<()> {
        let key = norm_path(path);
        // path 冗余存一份便于遍历，查找仍以 pairs 的 key 为准（缺了或为空就补上）。
        let has_path = rec
            .get("path")
            .and_then(Value::as_str)
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        if !has_path {
            rec.insert("path".into(), Value::String(path.to_string()));
        }
        {
            let mut g = self.data.write().unwrap_or_else(|e| e.into_inner());
            if !g.is_object() {
                *g = json!({"books": {}});
            }
            // 不用 expect：上面的分支已经把它修成对象了，这里再 `if let`
            // 一次是"宁可这次没写进去，也不 panic"（返回值会如实报 IO 成功但内容未变，
            // 下一次 put 还会覆盖）。真出问题由 `len()` 与前端表现暴露。
            if let Some(obj) = g.as_object_mut() {
                let books = obj.entry("books").or_insert_with(|| json!({}));
                if !books.is_object() {
                    *books = json!({});
                }
                if let Some(m) = books.as_object_mut() {
                    m.insert(key, Value::Object(rec));
                }
            }
        }
        self.flush_locked()
    }
}

/// 一条记录里"真的传上去的张数"。
///
/// 口径（照抄现版 `_apply_rec`）：
/// - 有逐张 `pageFiles` → 就是它的非空条数
/// - 只有整包 `fileId` → 1
/// - 两者都没有但 `pages` 非空（老版拆 PDF 的临时目录已删）→ 用页面记录的 images，
///   **不许谎报"未上传"**
pub fn uploaded_count(rec: &Map<String, Value>) -> usize {
    let page_files = rec
        .get("pageFiles")
        .and_then(Value::as_object)
        .map(|m| m.values().filter(|v| !v.is_null() && v.as_str() != Some("")).count())
        .unwrap_or(0);
    if page_files > 0 {
        return page_files;
    }
    if rec.get("fileId").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(false) {
        return 1;
    }
    let pages = rec.get("pages").and_then(Value::as_array);
    if let Some(p) = pages {
        if let Some(first) = p.first() {
            if let Some(n) = first.get("images").and_then(Value::as_i64) {
                return n.max(0) as usize;
            }
        }
        return rec
            .get("totalCount")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0) as usize;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-idx-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn reads_by_normalized_key() {
        let dir = tmp("a");
        fs::write(
            dir.join("index.json"),
            br#"{"books":{"f:/lib/a":{"path":"F:\\Lib\\A","title":"A","pageFiles":{"1":"x"}}}}"#,
        )
        .unwrap();
        let idx = Index::new(&dir);
        assert_eq!(idx.len(), 1);
        // 大小写/分隔符不同的同一路径也要能取到
        let rec = idx.get("F:/LIB/A").expect("归一化后应当命中");
        assert_eq!(rec["title"], json!("A"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_file_is_empty_not_error() {
        let dir = tmp("b");
        let idx = Index::new(&dir);
        assert!(idx.is_empty());
        assert!(idx.get("anything").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn put_roundtrips_through_disk() {
        let dir = tmp("c");
        let idx = Index::new(&dir);
        let mut rec = Map::new();
        rec.insert("path".into(), json!("F:/Lib/A"));
        rec.insert("title".into(), json!("甲"));
        idx.put("F:/Lib/A", rec).unwrap();

        // 重新打开（模拟重启）
        let idx2 = Index::new(&dir);
        assert_eq!(idx2.len(), 1);
        assert_eq!(idx2.get("f:/lib/a").unwrap()["title"], json!("甲"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn uploaded_count_rules() {
        // 逐张
        let mut r = Map::new();
        r.insert("pageFiles".into(), json!({"1":"a","2":"b","3":""}));
        assert_eq!(uploaded_count(&r), 2, "空值不算");

        // 整包
        let mut r2 = Map::new();
        r2.insert("fileId".into(), json!("BQACAg"));
        assert_eq!(uploaded_count(&r2), 1);

        // 只有阅读页（老 PDF 拆分场景）
        let mut r3 = Map::new();
        r3.insert("pages".into(), json!([{"url":"https://telegra.ph/x","images":40}]));
        assert_eq!(uploaded_count(&r3), 40, "有页面记录就不许谎报未上传");

        // 什么都没有
        assert_eq!(uploaded_count(&Map::new()), 0);
    }
}

#[cfg(test)]
mod patch_tests {
    use super::*;

    #[test]
    fn patch_keeps_fields_it_does_not_touch() {
        let dir = std::env::temp_dir().join(format!("mh-idxpatch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let idx = Index::new(&dir);
        let mut first = Map::new();
        first.insert("title".into(), serde_json::json!("书"));
        first.insert("pages".into(), serde_json::json!([{"url": "https://telegra.ph/X"}]));
        idx.put("F:/lib/a", first).unwrap();
        let mut patch = Map::new();
        patch.insert("pageFiles".into(), serde_json::json!({"1": "F1"}));
        idx.patch("F:/lib/a", patch).unwrap();
        let got = idx.get("F:/lib/a").expect("记录还在");
        assert_eq!(got["title"], "书");
        assert!(got.get("pages").is_some(), "合并不能把已有页面抹掉");
        assert_eq!(got["pageFiles"]["1"], "F1");
        // null = 删键
        let mut del = Map::new();
        del.insert("pages".into(), Value::Null);
        idx.patch("F:/lib/a", del).unwrap();
        assert!(idx.get("F:/lib/a").unwrap().get("pages").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_and_put_heal_missing_path_but_honour_path_null() {
        let dir = std::env::temp_dir().join(format!("mh-idxpath-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let idx = Index::new(&dir);
        let mut p = Map::new();
        p.insert("title".into(), serde_json::json!("书"));
        idx.patch("D:\\lib\\Heal", p).unwrap();
        let rec = idx.get("d:/lib/heal").expect("记录应当存在");
        assert_eq!(rec["path"], serde_json::json!("D:\\lib\\Heal"));
        let mut q = Map::new();
        q.insert("title".into(), serde_json::json!("书2"));
        idx.put("D:\\lib\\PutHeal", q).unwrap();
        assert_eq!(
            idx.get("d:/lib/putheal").unwrap()["path"],
            serde_json::json!("D:\\lib\\PutHeal")
        );
        let mut del = Map::new();
        del.insert("path".into(), Value::Null);
        idx.patch("D:\\lib\\Heal", del).unwrap();
        assert!(idx.get("d:/lib/heal").unwrap().get("path").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
