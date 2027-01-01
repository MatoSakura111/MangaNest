use super::*;

pub struct Queue {
    pub(super) items: Mutex<Vec<Item>>,
    pub(super) flags: Flags,
    pub(super) current: Mutex<String>,
    pub(super) message: Mutex<String>,
    pub(super) data_dir: PathBuf,
    /// 落盘序号：每次 `save` 取一个单调号，写盘前比对，丢弃过期快照（DS-21）。
    save_seq: std::sync::atomic::AtomicU64,
    /// 写盘闸门：让并发 `save` 的"比对-落盘"串行，杜绝旧快照覆盖新状态。
    write_gate: Mutex<()>,
}

impl Queue {
    pub fn new(data_dir: &Path) -> Arc<Self> {
        let q = Arc::new(Self {
            items: Mutex::new(Vec::new()),
            flags: Flags::default(),
            current: Mutex::new(String::new()),
            message: Mutex::new(String::new()),
            data_dir: data_dir.to_path_buf(),
            save_seq: std::sync::atomic::AtomicU64::new(0),
            write_gate: Mutex::new(()),
        });
        q.load();
        q
    }
    pub(super) fn queue_path(&self) -> PathBuf {
        self.data_dir.join("queue.json")
    }
    pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Item>> {
        self.items.lock().unwrap_or_else(|e| e.into_inner())
    }
    // ---------------- 对前端 ----------------
    pub fn snapshot(&self) -> Value {
        let items = self.lock();
        let count = |st: &str| items.iter().filter(|i| i.status == st).count();
        json!({
            "items": items.iter().map(Item::to_json).collect::<Vec<_>>(),
            "running": self.flags.running.load(Ordering::Relaxed),
            "paused": self.flags.paused.load(Ordering::Relaxed),
            "current": self.current.lock().unwrap_or_else(|e| e.into_inner()).clone(),
            "pending": count("pending"),
            "done": count("done"),
            "error": count("error"),
            "total": items.len(),
            "message": self.message.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        })
    }
    pub(super) fn set_message(&self, msg: &str) {
        *self.message.lock().unwrap_or_else(|e| e.into_inner()) = msg.to_string();
    }
    pub(crate) fn set_current(&self, msg: &str) {
        *self.current.lock().unwrap_or_else(|e| e.into_inner()) = msg.to_string();
    }
    pub fn is_live(&self) -> bool {
        self.flags.running.load(Ordering::Relaxed)
            || self.lock().iter().any(|i| i.status == "pending")
    }
    // ---------------- 入队 ----------------
    pub fn add(
        &self,
        paths: &[String],
        titles: &Map<String, Value>,
        mode: &str,
        store: &str,
        ranges: &Map<String, Value>,
        cfg: &Map<String, Value>,
    ) -> usize {
        self.add_inner(paths, titles, mode, store, ranges, cfg, false)
    }
    /// 入队「搬家」（换库）。`store` 是**目标库**。
    ///
    /// 源库、读图来源、页面要不要重建都从账本现算（见 `move_book`）——
    /// 队列项只负责记住"这件事是搬家"，别把源库钉在这里：
    /// 重启后账本才是唯一事实。
    pub fn add_move(
        &self,
        paths: &[String],
        titles: &Map<String, Value>,
        store: &str,
        cfg: &Map<String, Value>,
    ) -> usize {
        self.add_inner(paths, titles, "", store, &Map::new(), cfg, true)
    }
    pub(super) fn add_inner(
        &self,
        paths: &[String],
        titles: &Map<String, Value>,
        mode: &str,
        store: &str,
        ranges: &Map<String, Value>,
        cfg: &Map<String, Value>,
        mv: bool,
    ) -> usize {
        let mut items = self.lock();
        // 已完成条目不占去重位：同路径旧 done 项在加入新项时被移除并由新项取代，
        // 这样做完一本后仍能显式换库重传；排队/运行/失败中的同路径仍按原语义去重。
        let mut have: Vec<String> = items
            .iter()
            .filter(|i| i.status != "done")
            .map(|i| norm_path(&i.path))
            .collect();
        let rows = cloud::rows(cfg);
        let mut added = 0;
        for p in paths {
            if p.trim().is_empty() {
                continue;
            }
            let key = norm_path(p);
            if have.iter().any(|h| *h == key) {
                continue;
            }
            items.retain(|i| !(i.status == "done" && norm_path(&i.path) == key));
            have.push(key);
            let label = titles
                .get(p)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    // 书名去扩展名（与书架同一个口径），否则整包 PDF 在云端页写成「xxx.pdf」
                    let base = Path::new(p)
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_else(|| p.clone());
                    match media::arch_suffix(&base) {
                        "" => base,
                        suf => base[..base.len() - suf.len()].to_string(),
                    }
                });
            let mut it = Item::new(p, &label);
            it.name = Path::new(p)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| p.clone());
            it.mode = mode.to_string();
            it.mv = mv;
            // 在入队这一刻定下"进哪个库"并钉住：传到一半改规则不会把剩下的页送去别处
            it.store = if !store.is_empty() && rows.iter().any(|r| s_of(r.get("key")) == store) {
                store.to_string()
            } else {
                cloud::store_for_path(cfg, p)
            };
            it.archive_file = Path::new(p.split('#').next().unwrap_or(p)).is_file();
            it.range = ranges
                .get(p)
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_u64)
                        .map(|v| v as usize)
                        .collect()
                })
                .unwrap_or_default();
            items.push(it);
            added += 1;
        }
        drop(items);
        if added > 0 {
            self.save();
        }
        added
    }
    /// 把点名的书从「失败 / 跳过」改回待跑。返回复活了几条。
    ///
    /// 少了它，失败记录一直占着这个路径（`add` 按路径去重加不进去，`start` 又只找
    /// pending），界面上就是"点什么都没反应"。
    pub fn revive(&self, paths: &[String]) -> usize {
        let want: Vec<String> = paths.iter().map(|p| norm_path(p)).collect();
        let mut items = self.lock();
        let mut n = 0;
        for it in items.iter_mut() {
            if want.contains(&norm_path(&it.path)) && matches!(it.status.as_str(), "error" | "skipped")
            {
                it.status = "pending".into();
                it.error.clear();
                it.stage.clear();
                n += 1;
            }
        }
        drop(items);
        if n > 0 {
            self.save();
        }
        n
    }
    pub fn remove(&self, paths: &[String]) -> usize {
        let want: Vec<String> = paths.iter().map(|p| norm_path(p)).collect();
        let mut items = self.lock();
        let before = items.len();
        let mut removed_running = false;
        items.retain(|it| {
            let hit = want.contains(&norm_path(&it.path));
            if hit && it.status == "running" {
                removed_running = true;
            }
            !hit
        });
        let dropped = before - items.len();
        drop(items);
        if dropped > 0 {
            self.save();
        }
        if removed_running {
            // 移除正在跑的这本：立刻从列表消失，并让上传循环在下一页边界停住。
            self.flags.cancel.store(true, Ordering::Relaxed);
            self.set_message("已移除正在处理的任务，正在停止（当前这一页传完就停）…");
        }
        dropped
    }
    /// 清掉已完成/失败的条目（正在跑的与待跑的不动）。
    pub fn clear_finished(&self) {
        self.lock()
            .retain(|i| matches!(i.status.as_str(), "running" | "pending"));
        self.save();
    }
    pub fn retry_failed(&self) -> usize {
        let mut n = 0;
        for it in self.lock().iter_mut() {
            if it.status == "error" {
                it.status = "pending".into();
                it.error.clear();
                it.stage.clear();
                n += 1;
            }
        }
        if n > 0 {
            self.save();
        }
        n
    }
    pub fn retarget(&self, path: &str, store: &str) -> bool {
        let key = norm_path(path);
        let mut changed = false;
        for it in self.lock().iter_mut() {
            if norm_path(&it.path) == key {
                // done 允许改库（下次显式重传按新库走）；error/running 仍拒绝。
                if matches!(it.status.as_str(), "error" | "running") {
                    return false;
                }
                it.store = store.to_string();
                changed = true;
                break;
            }
        }
        if changed {
            self.save();
        }
        changed
    }
}

impl Queue {
    // ---------------- 落盘 ----------------
    /// 落盘：锁内取快照 + 序列化 + 取序号，锁外经写盘闸门比对序号再写。
    /// 旧快照（取号后又被更新的 `save` 超过）写前会被丢弃，杜绝"删掉的项被旧快照复活"。
    pub fn save(&self) {
        let (n, doc) = {
            let items = self.lock();
            let rows: Vec<Value> = items
                .iter()
                .filter(|i| i.status != "done")
                .map(Item::to_disk)
                .collect();
            let n = self.save_seq.fetch_add(1, Ordering::SeqCst) + 1;
            let doc = json!({
                "savedAt": SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0),
                "items": rows,
            });
            (n, doc)
        };
        self.commit_if_latest(n, &doc);
    }

    /// 写盘闸门内：若本序号已是过期快照（期间有更新 save 取号）则丢弃，否则原子落盘。
    pub(super) fn commit_if_latest(&self, n: u64, doc: &Value) {
        let _gate = self.write_gate.lock().unwrap_or_else(|e| e.into_inner());
        if self.save_seq.load(Ordering::SeqCst) != n {
            return; // 过期快照：更新的 save 会写，不许它覆盖新状态
        }
        if let Err(e) = mh_core::atomic::atomic_json(&self.queue_path(), doc, Some(2)) {
            tracing::warn!(error = %e, "队列落盘失败");
        }
    }
    pub(super) fn load(&self) {
        let path = self.queue_path();
        let Ok(raw) = std::fs::read(&path) else {
            return;
        };
        let Ok(doc) = serde_json::from_slice::<Value>(&raw) else {
            tracing::warn!(path = %path.display(), "队列文件读不了（当没有）");
            return;
        };
        let Some(rows) = doc.get("items").and_then(Value::as_array) else {
            return;
        };
        let mut items = self.lock();
        let mut have: Vec<String> = items.iter().map(|i| norm_path(&i.path)).collect();
        for row in rows {
            let Some(p) = row.get("path").and_then(Value::as_str) else {
                continue;
            };
            if p.is_empty() || have.iter().any(|h| *h == norm_path(p)) {
                continue;
            }
            let mut it = Item::new(p, row.get("title").and_then(Value::as_str).unwrap_or(""));
            for k in KEEP {
                let Some(v) = row.get(*k) else { continue };
                match *k {
                    "name" => it.name = v.as_str().unwrap_or(&it.name).to_string(),
                    "status" => {} // 一律回到待跑
                    "error" => it.error = v.as_str().unwrap_or("").to_string(),
                    "stage" => it.stage = v.as_str().unwrap_or("").to_string(),
                    "note" => it.note = v.as_str().unwrap_or("").to_string(),
                    "count" => it.count = v.as_u64().unwrap_or(0) as usize,
                    "uploaded" => it.uploaded = v.as_u64().unwrap_or(0) as usize,
                    "store" => it.store = v.as_str().unwrap_or("").to_string(),
                    "mode" => it.mode = v.as_str().unwrap_or("").to_string(),
                    "move" => it.mv = v.as_bool().unwrap_or(false),
                    "archiveFile" => it.archive_file = v.as_bool().unwrap_or(false),
                    "archiveImages" => it.archive_images = v.as_u64().unwrap_or(0) as usize,
                    "seconds" => it.seconds = v.as_f64().unwrap_or(0.0),
                    "range" => {
                        it.range = v
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(Value::as_u64)
                                    .map(|x| x as usize)
                                    .collect()
                            })
                            .unwrap_or_default()
                    }
                    _ => {}
                }
            }
            it.status = "pending".into();
            // 老 queue.json 没有 move：账本写着在别处、且有引用 = 这件事只能是搬家
            if row.get("move").is_none() {
                it.mv = false; // 本版还没有搬家，别让旧项自己变成"搬家"
            }
            items.push(it);
            have.push(norm_path(p));
        }
    }
    pub(super) fn pick(&self) -> Option<Item> {
        let mut items = self.lock();
        let it = items.iter_mut().find(|i| i.status == "pending")?;
        it.status = "running".into();
        Some(it.clone())
    }
    pub(crate) fn update(&self, job_id: u64, f: impl FnOnce(&mut Item)) {
        if let Some(it) = self.lock().iter_mut().find(|it| it.id == job_id) {
            f(it);
        }
    }
    pub(crate) fn cancelled(&self) -> bool {
        self.flags.cancel.load(Ordering::Relaxed)
    }
}

impl Queue {
    pub(super) fn paused(&self) -> bool {
        self.flags.paused.load(Ordering::Relaxed)
    }
}

/// DS-21：`Queue::save` 锁内快照 + 序号落盘，杜绝旧快照复活已删项。
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-q-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn add_paths(q: &Queue, paths: &[String]) {
        let empty = Map::new();
        q.add(paths, &empty, "", "", &empty, &empty);
    }

    #[test]
    fn queue_save_stale_snapshot_dropped() {
        let dir = tmpdir("stale");
        let q = Queue::new(&dir);
        let paths = vec!["D:/q/x.cbz".to_string(), "D:/q/y.cbz".to_string()];
        add_paths(&q, &paths);
        // 抓一份过期快照（含 x、y）
        let stale_rows: Vec<Value> = q
            .lock()
            .iter()
            .filter(|i| i.status != "done")
            .map(Item::to_disk)
            .collect();
        assert!(stale_rows.len() == 2, "{stale_rows:?}");
        let stale = json!({"savedAt": 0, "items": stale_rows});
        // 删掉 x 并正常落盘（新快照只剩 y）
        q.remove(&["D:/q/x.cbz".to_string()]);
        // 用过期序号提交旧快照：必须被丢弃，旧快照不得复活 x
        q.commit_if_latest(1, &stale);
        let reloaded = Queue::new(&dir);
        let snap = reloaded.snapshot();
        let names: Vec<String> = snap["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["path"].as_str().unwrap_or("").to_string())
            .collect();
        assert!(
            !names.iter().any(|p| p.contains("x.cbz")),
            "过期快照不得复活已删项：{names:?}"
        );
        assert!(
            names.iter().any(|p| p.contains("y.cbz")),
            "最新项应保留：{names:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn queue_concurrent_remove_save_no_resurrection() {
        let dir = tmpdir("concurrent");
        let q = Queue::new(&dir);
        let paths: Vec<String> = (0..20).map(|i| format!("D:/q/f{i}.cbz")).collect();
        add_paths(&q, &paths);
        let barrier = Arc::new(Barrier::new(2));
        let mut handles = Vec::new();
        for t in 0..2usize {
            let q = Arc::clone(&q);
            let bar = Arc::clone(&barrier);
            let paths = paths.clone();
            handles.push(std::thread::spawn(move || {
                bar.wait();
                let mut i = t;
                while i < paths.len() {
                    q.remove(&[paths[i].clone()]);
                    q.save();
                    i += 2;
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        q.save(); // 收尾 flush
        // 重新从磁盘加载：所有项都应删净，不得复活
        let reloaded = Queue::new(&dir);
        let snap = reloaded.snapshot();
        assert_eq!(snap["total"].as_u64().unwrap_or(1), 0, "删净后不得复活：{snap}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn done_item_does_not_block_cross_store_readd() {
        let dir = tmpdir("done-cross");
        let q = Queue::new(&dir);
        let mut cfg = Map::new();
        cfg.insert("stores".into(), json!([{"key": "src"}, {"key": "dst"}]));
        let p = vec!["D:/q/book.cbz".to_string()];
        let empty = Map::new();
        assert_eq!(q.add(&p, &empty, "", "src", &empty, &cfg), 1);
        assert_eq!(q.add(&p, &empty, "", "src", &empty, &cfg), 0, "未完成的同路径仍去重");
        let id = q.lock()[0].id;
        q.update(id, |it| it.status = "done".into());
        assert_eq!(
            q.add(&p, &empty, "", "dst", &empty, &cfg),
            1,
            "done 后同路径换库应能重新入队"
        );
        let items = q.lock();
        assert_eq!(items.len(), 1, "旧 done 项应被新项取代");
        assert_eq!(items[0].store, "dst");
        assert_eq!(items[0].status, "pending");
        drop(items);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn queue_retarget_allows_done_but_rejects_running() {
        let dir = tmpdir("retarget");
        let q = Queue::new(&dir);
        let p = vec!["D:/q/b.cbz".to_string()];
        let empty = Map::new();
        q.add(&p, &empty, "", "src", &empty, &empty);
        let id = q.lock()[0].id;
        q.update(id, |it| it.status = "done".into());
        assert!(q.retarget("D:/q/b.cbz", "dst"), "done 项应允许改库");
        assert_eq!(q.lock()[0].store, "dst");
        q.update(id, |it| it.status = "running".into());
        assert!(!q.retarget("D:/q/b.cbz", "src"), "running 项仍拒绝改库");
        assert_eq!(q.lock()[0].store, "dst");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
