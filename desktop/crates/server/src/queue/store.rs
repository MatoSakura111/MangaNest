use super::*;

pub struct Queue {
    pub(super) items: Mutex<Vec<Item>>,
    pub(super) flags: Flags,
    pub(super) current: Mutex<String>,
    pub(super) message: Mutex<String>,
    pub(super) data_dir: PathBuf,
}

impl Queue {
    pub fn new(data_dir: &Path) -> Arc<Self> {
        let q = Arc::new(Self {
            items: Mutex::new(Vec::new()),
            flags: Flags::default(),
            current: Mutex::new(String::new()),
            message: Mutex::new(String::new()),
            data_dir: data_dir.to_path_buf(),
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
        let mut have: Vec<String> = items.iter().map(|i| norm_path(&i.path)).collect();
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
                if matches!(it.status.as_str(), "done" | "error" | "running") {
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
    pub fn save(&self) {
        let rows: Vec<Value> = self
            .lock()
            .iter()
            .filter(|i| i.status != "done")
            .map(Item::to_disk)
            .collect();
        let doc = json!({
            "savedAt": SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            "items": rows,
        });
        if let Err(e) = mh_core::atomic::atomic_json(&self.queue_path(), &doc, Some(2)) {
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
