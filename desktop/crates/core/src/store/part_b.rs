use super::*;

impl Store {
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        let data_dir = data_dir.as_ref().to_path_buf();
        let _ = std::fs::create_dir_all(&data_dir);
        Self {
            data_dir,
            inner: RwLock::new(Inner::default()),
            write_lock: Mutex::new(()),
            restored_pending_restart: std::sync::atomic::AtomicBool::new(false),
        }
    }
    pub fn mark_restored(&self) {
        self.restored_pending_restart
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    pub fn is_restored_pending_restart(&self) -> bool {
        self.restored_pending_restart
            .load(std::sync::atomic::Ordering::SeqCst)
    }
    /// PKG-03（Queue 快照/恢复）专用：在 Store 现有写盘串行锁 `write_lock` 内执行闭包，
    /// 使 Queue 快照/恢复与本地写者（`save_config` / `set_progress_many`）互斥，避免
    /// "取快照→落盘"之间被并发写覆盖。
    /// ⚠ `std::sync::Mutex` 非可重入：闭包内**严禁**再调用会取 `self.write_lock` 的方法
    /// （`save_config` / `set_progress_many` / 本方法自身），否则自锁死锁。
    pub fn with_write_lock<T>(&self, f: impl FnOnce() -> T) -> T {
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        f()
    }
    /// PKG-03（提交失败回滚）专用：**调用方必须已持有 `write_lock`**，
    /// 本方法绝不再次获取 `write_lock`（避免 `std::sync::Mutex` 自锁死锁）。
    /// 从磁盘重新读回合法 config/progress 并刷新内存缓存；读失败/解析失败/顶层非对象
    /// 的坏文件**不覆盖**内存旧值，避免把半截坏账本也灌进内存。
    pub fn reload_caches_from_disk_locked(&self) {
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if let Ok(raw) = std::fs::read(self.cfg_path()) {
            if let Ok(v) = serde_json::from_slice::<Value>(&raw) {
                if v.is_object() {
                    let mut cfg = defaults();
                    if let Some(obj) = v.as_object() {
                        for (k, val) in obj {
                            cfg.insert(k.clone(), val.clone());
                        }
                    }
                    self.unseal_into(&mut cfg, &mut inner);
                    inner.cfg = Some(Arc::new(cfg));
                }
            }
        }
        if let Ok(raw) = std::fs::read(self.pg_path()) {
            if let Ok(got) = serde_json::from_slice::<Value>(&raw) {
                if got.is_object() {
                    let mut data = json!({"progress": {}, "readerMode": "vertical"});
                    if let Some(o) = got.as_object() {
                        if let Some(p) = o.get("progress").filter(|v| v.is_object()) {
                            data["progress"] = p.clone();
                        }
                        if let Some(m) = o.get("readerMode").and_then(Value::as_str) {
                            if !m.is_empty() {
                                data["readerMode"] = json!(m);
                            }
                        }
                    }
                    inner.pg = Some(Arc::new(data));
                }
            }
        }
    }
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }
    pub fn win_geom2(&self) -> Option<WinGeom> {
        win_geom2_from(&self.config())
    }
    pub fn start_size(&self) -> (u32, u32) {
        start_size_from(&self.config())
    }
    pub(super) fn cfg_path(&self) -> PathBuf {
        self.data_dir.join("config.json")
    }
    pub(super) fn pg_path(&self) -> PathBuf {
        self.data_dir.join("progress.json")
    }
    /// 只剩这一个地方允许读盘（其余方法都从内存副本走）。
    pub(super) fn ensure_cfg(&self, inner: &mut Inner) -> Map<String, Value> {
        if let Some(c) = &inner.cfg {
            return (**c).clone();
        }
        let (raw, issue) = atomic::read_json(&self.cfg_path(), json!({}), |v| v.is_object());
        if let Some(i) = issue {
            inner.issues.insert("config.json".into(), i.clone());
            self.note(&format!("config.json {}：{}", i.status, i.error));
        }
        let had_plain = raw.as_object().is_some_and(has_plain_secret);
        let mut cfg = defaults();
        if let Some(obj) = raw.as_object() {
            for (k, v) in obj {
                cfg.insert(k.clone(), v.clone());
            }
        }
        self.unseal_into(&mut cfg, inner);
        // 一次迁移：`animeRoots`（旧：扫描范围 + 隐含下载落点）→ `animeSources`。
        // 主目录改用 `animeRoot`（空 = 安装目录\download），两者不再共用一个键。
        // 不迁的话老用户会在设置页看到"附加目录空着"，而扫描其实还在用旧值。
        let mut migrated = false;
        if !cfg.contains_key("animeSources") {
            let old = cfg
                .get("animeRoots")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let list: Vec<Value> = old
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| json!(s))
                .collect();
            if !list.is_empty() {
                cfg.insert("animeSources".into(), Value::Array(list));
                migrated = true;
            }
        }
        // 旧键一次性清掉：`animeRoots`/`animeDlPath`/`animeDlAsk` 已废弃；
        // `progressLimit` 是“把展示条数当存储容量”的旧键，进度改为全量保留后一并清除。
        for k in ["animeRoots", "animeDlPath", "animeDlAsk", "progressLimit"] {
            if cfg.remove(k).is_some() {
                migrated = true;
            }
        }
        if migrated {
            inner.cfg = Some(Arc::new(cfg.clone()));
            let disk = self.sealed_for_disk(&cfg);
            if let Err(e) =
                atomic::atomic_json(&self.cfg_path(), &Value::Object(disk), Some(2))
            {
                tracing::warn!(error = %e, "配置迁移落盘失败（内存里已按新口径走）");
            }
        }
        inner.cfg = Some(Arc::new(cfg.clone()));
        // 仅当磁盘原始文件存在明文密钥时才就地锁上，避免每次冷启重写 DPAPI 密文
        if had_plain {
            self.seal_plain_on_disk(&cfg, inner);
        }
        cfg
    }
    pub fn config(&self) -> Map<String, Value> {
        {
            let g = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if let Some(c) = &g.cfg {
                return (**c).clone();
            }
        }
        let mut g = self.inner.write().unwrap_or_else(|e| e.into_inner());
        self.ensure_cfg(&mut g)
    }
    /// 只读热路径用：返回配置 `Arc`，命中缓存时零深拷贝（内容与 `config()` 等价）。
    pub fn config_arc(&self) -> Arc<Map<String, Value>> {
        {
            let g = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if let Some(c) = &g.cfg {
                return Arc::clone(c);
            }
        }
        let mut g = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = &g.cfg {
            return Arc::clone(c);
        }
        // 未命中走与 config() 完全相同的加载/迁移分支；ensure_cfg 总会把结果写回 inner.cfg，
        // 这里直接共享同一份 Arc，避免冷路径再复制一份配置表。
        let _ = self.ensure_cfg(&mut g);
        match g.cfg.as_ref() {
            Some(c) => Arc::clone(c),
            None => Arc::new(Map::new()),
        }
    }
    /// 合并保存。**故意没有键白名单**（见本文件头第 1 条）。
    pub fn save_config(&self, patch: &Map<String, Value>) -> Map<String, Value> {
        if self.is_restored_pending_restart() {
            return self.config();
        }
        // 先拿写盘串行锁再动内存：整段 RMW + 落盘在写锁内，杜绝
        // "内存已改、盘还被旧快照覆盖" 的 lost update（重启后回退到旧值）。
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (cfg, disk) = {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let mut cfg = self.ensure_cfg(&mut inner);
            for (k, v) in patch {
                if k == "progressLimit" {
                    continue;
                }
                cfg.insert(k.clone(), v.clone());
            }
            inner.cfg = Some(Arc::new(cfg.clone()));
            let disk = self.sealed_for_disk(&cfg);
            (cfg, disk)
        };
        // inner 已释放：读者仍立刻看到新内存；fs 只在写锁内做，不阻塞读者。
        if let Err(e) = atomic::atomic_json(&self.cfg_path(), &Value::Object(disk), Some(2)) {
            tracing::error!(error = %e, "写 config.json 失败");
        }
        cfg
    }
    /// 在写盘串行锁 `write_lock` 内执行闭包式读-改-写并原子落盘，返回闭包结果。
    ///
    /// 供「先读出整个数组、改完再整数组覆盖写回」类调用方（如回收站恢复/清除）使用：
    /// 把 `config()` 读 → `save_config` 整数组替换的窗口收进同一把写锁，杜绝两次并发
    /// RMW 各自基于旧数组覆盖、丢失对方修改的 lost update。
    /// ⚠ `std::sync::Mutex` 非可重入：闭包内**严禁**再调用会取 `self.write_lock` 的方法
    /// （`save_config` / `set_progress_many` / `with_write_lock` / 本方法自身），否则自锁死锁。
    /// 仅当闭包确实改了配置（前后不相等）才落盘，避免无变化的空写盘。
    pub fn update_config<T>(&self, f: impl FnOnce(&mut Map<String, Value>) -> T) -> T {
        if self.is_restored_pending_restart() {
            // 恢复待重启期间冻结配置写（与 save_config 同口径）：只对内存副本跑闭包，不落盘、不回写内存。
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let mut cfg = self.ensure_cfg(&mut inner);
            return f(&mut cfg);
        }
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut cfg = self.ensure_cfg(&mut inner);
        let before = cfg.clone();
        let out = f(&mut cfg);
        inner.cfg = Some(Arc::new(cfg.clone()));
        if cfg != before {
            let disk = self.sealed_for_disk(&cfg);
            drop(inner);
            if let Err(e) = atomic::atomic_json(&self.cfg_path(), &Value::Object(disk), Some(2)) {
                tracing::error!(error = %e, "写 config.json 失败");
            }
        }
        out
    }
    /// 写盘用的副本：密钥套上 `enc:v1:`。**内存里的 cfg 不动。**
    pub(super) fn sealed_for_disk(&self, cfg: &Map<String, Value>) -> Map<String, Value> {
        let mut doc = cfg.clone();
        for k in SEAL_TOP {
            let plain = s(doc.get(*k));
            doc.insert((*k).into(), json!(seal::seal(&plain)));
        }
        if let Some(Value::Array(rows)) = doc.get("stores").cloned() {
            let fixed: Vec<Value> = rows
                .into_iter()
                .map(|e| match e {
                    Value::Object(mut m) => {
                        for f in SECRET_FIELDS {
                            let plain = s(m.get(*f));
                            m.insert((*f).into(), json!(seal::seal(&plain)));
                        }
                        Value::Object(m)
                    }
                    other => other,
                })
                .collect();
            doc.insert("stores".into(), Value::Array(fixed));
        }
        if let Some(Value::Array(mounts)) = doc.get("webdavMounts").cloned() {
            let fixed: Vec<Value> = mounts
                .into_iter()
                .map(|e| match e {
                    Value::Object(mut m) => {
                        let plain = s(m.get("password"));
                        if !plain.is_empty() {
                            m.insert("password".into(), json!(seal::seal(&plain)));
                        }
                        Value::Object(m)
                    }
                    other => other,
                })
                .collect();
            doc.insert("webdavMounts".into(), Value::Array(fixed));
        }
        doc
    }
    /// 磁盘上的密文解回明文（就地改）。解不开按空值处理并记一条。
    pub(super) fn unseal_into(&self, cfg: &mut Map<String, Value>, _inner: &mut Inner) {
        let mut bad: Vec<String> = Vec::new();
        for k in SEAL_TOP {
            let v = s(cfg.get(*k));
            if seal::is_sealed(&v) {
                match seal::unseal(&v) {
                    Ok(plain) => {
                        cfg.insert((*k).into(), json!(plain));
                    }
                    Err(e) => {
                        bad.push((*k).to_string());
                        cfg.insert((*k).into(), json!(""));
                        self.note(&e.to_string());
                    }
                }
            }
        }
        if let Some(Value::Array(rows)) = cfg.get("stores").cloned() {
            let mut fixed = Vec::with_capacity(rows.len());
            for e in rows {
                match e {
                    Value::Object(mut m) => {
                        for f in SECRET_FIELDS {
                            let v = s(m.get(*f));
                            if seal::is_sealed(&v) {
                                match seal::unseal(&v) {
                                    Ok(plain) => {
                                        m.insert((*f).into(), json!(plain));
                                    }
                                    Err(err) => {
                                        let key = s(m.get("key"));
                                        bad.push(format!(
                                            "{}.{}",
                                            if key.is_empty() { "?" } else { &key },
                                            f
                                        ));
                                        m.insert((*f).into(), json!(""));
                                        self.note(&err.to_string());
                                    }
                                }
                            }
                        }
                        fixed.push(Value::Object(m));
                    }
                    other => fixed.push(other),
                }
            }
            cfg.insert("stores".into(), Value::Array(fixed));
        }
        if let Some(Value::Array(mounts)) = cfg.get("webdavMounts").cloned() {
            let mut fixed = Vec::with_capacity(mounts.len());
            for e in mounts {
                match e {
                    Value::Object(mut m) => {
                        let v = s(m.get("password"));
                        if seal::is_sealed(&v) {
                            match seal::unseal(&v) {
                                Ok(plain) => {
                                    m.insert("password".into(), json!(plain));
                                }
                                Err(err) => {
                                    let id = s(m.get("id"));
                                    bad.push(format!(
                                        "webdav.{}.password",
                                        if id.is_empty() { "?" } else { &id }
                                    ));
                                    m.insert("password".into(), json!(""));
                                    self.note(&err.to_string());
                                }
                            }
                        }
                        fixed.push(Value::Object(m));
                    }
                    other => fixed.push(other),
                }
            }
            cfg.insert("webdavMounts".into(), Value::Array(fixed));
        }
        if !bad.is_empty() {
            self.note(&format!(
                "这些密钥解不开，已按空值处理，要重新填：{}",
                bad.join("、")
            ));
        }
    }
    /// 磁盘上还有明文密钥就立刻重写一遍（老配置升级一次，之后每次读都是密文）。
    pub(super) fn seal_plain_on_disk(&self, cfg: &Map<String, Value>, inner: &mut Inner) {
        if !seal::available() || !has_plain_secret(cfg) {
            return;
        }
        inner.cfg = Some(Arc::new(cfg.clone()));
        let disk = self.sealed_for_disk(cfg);
        match atomic::atomic_json(&self.cfg_path(), &Value::Object(disk), Some(2)) {
            Ok(()) => self.note("config.json 里的明文密钥已锁上（DPAPI）"),
            Err(e) => self.note(&format!("明文密钥没能锁上：{e}")),
        }
    }
    /// 写 `data/logs/seal.log`。写不进去就换一支笔 —— 日志失败不该影响配置读写。
    pub(super) fn note(&self, msg: &str) {
        use std::io::Write;
        let dir = self.data_dir.join("logs");
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let line = format!("{}  {}\n", now_string(), msg);
        match std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("seal.log"))
        {
            Ok(mut f) => {
                let _ = f.write_all(line.as_bytes());
            }
            Err(e) => tracing::warn!(error = %e, "写 seal.log 失败"),
        }
    }
    pub fn issues(&self) -> HashMap<String, Issue> {
        let g = self.inner.read().unwrap_or_else(|e| e.into_inner());
        g.issues.clone()
    }
    /// 规整过的云端库列表（老配置会合成一条 main）。
    pub fn stores(&self) -> Vec<Map<String, Value>> {
        normalize_stores(&self.config())
    }
    pub fn store(&self, key: &str) -> Option<Map<String, Value>> {
        let key = key.trim();
        self.stores().into_iter().find(|r| s(r.get("key")) == key)
    }
    /// 默认库的 key。配置里写的那条不在了就退回第一条 —— 别回一个用不了的 key。
    pub fn default_store(&self) -> String {
        let rows = self.stores();
        if rows.is_empty() {
            return String::new();
        }
        let want = s(self.config().get("defaultStore"));
        if rows.iter().any(|r| s(r.get("key")) == want) {
            return want;
        }
        s(rows[0].get("key"))
    }
    pub fn list_sources(&self) -> Vec<Value> {
        match self.config().get("sources").cloned() {
            Some(Value::Array(items)) => items
                .into_iter()
                .filter_map(|item| match item {
                    Value::String(p) if !p.is_empty() => Some(json!({"path": p})),
                    Value::Object(m) if !s(m.get("path")).is_empty() => Some(Value::Object(m)),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        }
    }
    pub fn add_source(&self, path: &str) -> Result<(), String> {
        let abs = std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path));
        let abs_s = abs.to_string_lossy().to_string();
        let cur = self.list_sources();
        if cur
            .iter()
            .any(|s| normcase(s.get("path").map(|v| v.as_str().unwrap_or("")).unwrap_or(""))
                == normcase(&abs_s))
        {
            return Err("已经在列表里了".into());
        }
        if !abs.exists() {
            return Err("路径不存在".into());
        }
        let mut next = cur;
        next.push(json!({"path": abs_s, "addedAt": now_string()}));
        let mut patch = Map::new();
        patch.insert("sources".into(), Value::Array(next));
        self.save_config(&patch);
        Ok(())
    }
}

impl Store {
    pub fn remove_source(&self, path: &str) {
        let target = normcase(&std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path)).to_string_lossy());
        let next: Vec<Value> = self
            .list_sources()
            .into_iter()
            .filter(|s| {
                let p = s.get("path").and_then(Value::as_str).unwrap_or("");
                normcase(p) != target
            })
            .collect();
        let mut patch = Map::new();
        patch.insert("sources".into(), Value::Array(next));
        self.save_config(&patch);
    }
    pub(super) fn ensure_pg(&self, inner: &mut Inner) -> Value {
        if let Some(p) = &inner.pg {
            return (**p).clone();
        }
        let (got, issue) = atomic::read_json(&self.pg_path(), json!({}), |v| v.is_object());
        if let Some(i) = issue {
            inner.issues.insert("progress.json".into(), i);
        }
        let mut data = json!({"progress": {}, "readerMode": "vertical"});
        if let Some(o) = got.as_object() {
            if let Some(p) = o.get("progress").filter(|v| v.is_object()) {
                data["progress"] = p.clone();
            }
            if let Some(m) = o.get("readerMode").and_then(Value::as_str) {
                if !m.is_empty() {
                    data["readerMode"] = json!(m);
                }
            }
        }
        inner.pg = Some(Arc::new(data.clone()));
        data
    }
    pub fn progress(&self) -> Value {
        {
            let g = self.inner.read().unwrap_or_else(|e| e.into_inner());
            if let Some(p) = &g.pg {
                return (**p).clone();
            }
        }
        let mut g = self.inner.write().unwrap_or_else(|e| e.into_inner());
        self.ensure_pg(&mut g)
    }
    pub(super) fn write_pg(&self, d: &Value) {
        if let Err(e) = atomic::atomic_json(&self.pg_path(), d, None) {
            tracing::error!(error = %e, "写 progress.json 失败");
        }
    }
    /// 前端单个发：翻页（bookId+page）或切模式（只有 readerMode）。
    ///
 /// ⚠ 坑：切模式时前端发 `{readerMode:"dbl-rtl"}`，**没有 bookId**。
    /// 老实现 `if bid is None: return` 把整条丢掉，模式永远存不下来。
    pub fn set_progress(&self, body: &Map<String, Value>) -> bool {
        // 恢复待重启期间冻结进度写（与 save_config 同一个 restored_pending_restart 标志）。
        if self.is_restored_pending_restart() {
            return false;
        }
        let has_bid = body.contains_key("bookId") && !body.get("bookId").unwrap_or(&Value::Null).is_null();
        let mode = s(body.get("readerMode"));
        if !has_bid && mode.is_empty() {
            return false;
        }
        if has_bid {
            self.set_progress_many(std::slice::from_ref(body), &mode);
        } else {
            self.set_progress_many(&[], &mode);
        }
        true
    }
    /// 一次写多条（同步文件导入用）。**不是循环 set_progress**：
    /// 那会对整个文件反复全量 dump（500 本 = 500 次整文件写）。
    pub fn set_progress_many(&self, items: &[Map<String, Value>], reader_mode: &str) -> usize {
        // 恢复待重启期间冻结进度写：避免用旧内存/旧基线把刚恢复的进度冲回去。
        if self.is_restored_pending_restart() {
            return 0;
        }
        // 写盘串行锁包住"更新内存 + 落盘"：多线程并发写不会用旧快照覆盖新快照。
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut n = 0usize;
        let d = {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let mut d = self.ensure_pg(&mut inner);
            let mut progress = d
                .get("progress")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();

            for body in items {
                let Some(bid) = body.get("bookId") else { continue };
                if bid.is_null() {
                    continue;
                }
                // ⚠ 键必须转成字符串：JSON 对象的键不能是数字，读回时才对得上
                let key = match bid {
                    Value::String(x) => x.clone(),
                    other => other.to_string(),
                };
                let mut rec = progress
                    .get(&key)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                rec.insert(
                    "page".into(),
                    json!(body.get("page").and_then(Value::as_i64).unwrap_or(0)),
                );
                rec.insert(
                    "total".into(),
                    json!(body.get("total").and_then(Value::as_i64).unwrap_or(0)),
                );
                rec.insert("at".into(), json!(s(body.get("at"))));
                progress.insert(key, Value::Object(rec));
                n += 1;
            }

            d["progress"] = Value::Object(progress);
            if !reader_mode.is_empty() {
                d["readerMode"] = json!(reader_mode);
            }
            inner.pg = Some(Arc::new(d.clone()));
            d
        };
        // inner 已释放：config()/progress() 读内存不被 fsync 阻塞；落盘只在写锁内串行。
        // 进度账本全量保留：不在这里做任何条数淘汰，展示条数由查询接口决定。
        if n > 0 || !reader_mode.is_empty() {
            self.write_pg(&d);
        }
        n
    }

    /// LIB-01：relocate 成功后迁移 `progress.json` 主键 `book_id(old) → book_id(new)`。
    /// 新键已有记录时保留新键字段、旧键只补缺；写盘失败返回 Err 且内存保持原样。
    pub fn migrate_progress_id(&self, old_path: &str, new_path: &str) -> Result<bool, String> {
        let old_id = crate::bookid::book_id_str(old_path);
        let new_id = crate::bookid::book_id_str(new_path);
        if old_id == new_id {
            return Ok(false);
        }
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let d = {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let mut d = self.ensure_pg(&mut inner);
            let mut progress = d
                .get("progress")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if !crate::bookid::migrate_progress_key(&mut progress, &old_id, &new_id) {
                return Ok(false);
            }
            d["progress"] = Value::Object(progress);
            d
        };
        if let Err(e) = atomic::atomic_json(&self.pg_path(), &d, None) {
            tracing::error!(error = %e, "迁移 progress.json 键失败");
            return Err(format!("写 progress.json 失败：{e}"));
        }
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        inner.pg = Some(Arc::new(d));
        Ok(true)
    }

    /// LIB-01：relocate 成功后迁移 `config.json` 路径关联：`hiddenBooks`（目录前缀）、
    /// `libSets[].keys`、路径别名 `bookPathAliases`、稳定副键映射 `bookSecondaryKeys`。
    /// 写盘失败返回 Err 且内存保持原样（不吞写盘错误）。
    pub fn migrate_relocated_paths(
        &self,
        old_path: &str,
        new_path: &str,
        secondary_key: Option<&str>,
    ) -> Result<bool, String> {
        let old_n = crate::paths::norm_path(old_path);
        let new_n = crate::paths::norm_path(new_path);
        if old_n.is_empty() || new_n.is_empty() || old_n == new_n {
            return Ok(false);
        }
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (cfg, disk) = {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let mut cfg = self.ensure_cfg(&mut inner);
            let mut changed = false;
            let mut hidden = cfg
                .get("hiddenBooks")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if crate::bookid::migrate_hidden_paths(&mut hidden, &old_n, &new_n) {
                cfg.insert("hiddenBooks".into(), Value::Array(hidden));
                changed = true;
            }
            if let Some(sets) = cfg.get_mut("libSets") {
                if crate::bookid::migrate_lib_set_keys(sets, &old_n, &new_n) > 0 {
                    changed = true;
                }
            }
            let mut aliases = cfg
                .get("bookPathAliases")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if crate::bookid::record_path_alias(&mut aliases, &old_n, &new_n) {
                cfg.insert("bookPathAliases".into(), Value::Object(aliases));
                changed = true;
            }
            if let Some(sec) = secondary_key {
                let mut secs = cfg
                    .get("bookSecondaryKeys")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                if crate::bookid::record_secondary_alias(&mut secs, sec, &new_n) {
                    cfg.insert("bookSecondaryKeys".into(), Value::Object(secs));
                    changed = true;
                }
            }
            if !changed {
                return Ok(false);
            }
            let disk = self.sealed_for_disk(&cfg);
            (cfg, disk)
        };
        if let Err(e) = atomic::atomic_json(&self.cfg_path(), &Value::Object(disk), Some(2)) {
            tracing::error!(error = %e, "迁移 config.json 路径关联失败");
            return Err(format!("写 config.json 失败：{e}"));
        }
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        inner.cfg = Some(Arc::new(cfg));
        Ok(true)
    }

    /// LIB-01：孤儿进度键 GC（TTL 归档，不直接删）。
    /// 仅归档既不在 `alive_paths` 对应 id、也不在 `bookPathAliases` 别名 id 中，
    /// 且带 `at` 时间并超过 `ttl_ms` 的键；存活 id、别名旧 id、无时间戳记录绝不动。
    /// 先写 `progress.orphans.bak.json`，再写回 progress；任一步失败返回 Err 且内存不变。
    pub fn gc_orphan_progress(
        &self,
        alive_paths: &[String],
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<(usize, Option<PathBuf>), String> {
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let (progress, alive_ids, alias_ids, mut data) = {
            let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let cfg = self.ensure_cfg(&mut inner);
            let d = self.ensure_pg(&mut inner);
            let progress = d
                .get("progress")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let alive_ids: Vec<String> = alive_paths
                .iter()
                .map(|p| crate::bookid::book_id_str(p))
                .collect();
            let mut alias_ids = Vec::new();
            if let Some(aliases) = cfg.get("bookPathAliases").and_then(Value::as_object) {
                for (old, new) in aliases {
                    alias_ids.push(crate::bookid::book_id_str(old));
                    if let Some(n) = new.as_str() {
                        alias_ids.push(crate::bookid::book_id_str(n));
                    }
                }
            }
            (progress, alive_ids, alias_ids, d)
        };
        let orphans =
            crate::bookid::orphan_progress_keys(&progress, &alive_ids, &alias_ids, now_ms, ttl_ms);
        if orphans.is_empty() {
            return Ok((0, None));
        }
        let bak_path = self.data_dir.join("progress.orphans.bak.json");
        let mut bak: Map<String, Value> = match std::fs::read(&bak_path) {
            Ok(raw) => serde_json::from_slice::<Value>(&raw)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default(),
            Err(_) => Map::new(),
        };
        for k in &orphans {
            if let Some(v) = progress.get(k) {
                bak.insert(k.clone(), v.clone());
            }
        }
        if let Err(e) = atomic::atomic_json(&bak_path, &Value::Object(bak), Some(2)) {
            tracing::error!(error = %e, "写 progress 孤儿归档备份失败");
            return Err(format!("写孤儿归档备份失败：{e}"));
        }
        if let Some(p) = data.get_mut("progress").and_then(Value::as_object_mut) {
            for k in &orphans {
                p.remove(k);
            }
        }
        if let Err(e) = atomic::atomic_json(&self.pg_path(), &data, None) {
            tracing::error!(error = %e, "孤儿进度归档写回 progress.json 失败");
            return Err(format!("写 progress.json 失败：{e}"));
        }
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        inner.pg = Some(Arc::new(data));
        Ok((orphans.len(), Some(bak_path)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier};

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-storeb-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// LIB-01：搬家 A→B 后进度/隐藏/合集键迁到新 id；GC 只归档过期真孤儿，
    /// 存活书（新 id 与另一本现存书）的进度绝不被删。
    #[test]
    fn lib01_relocate_migrates_associations_and_gc_keeps_alive_books() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let seq = N.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "mh-storeb-lib01-{}-{}",
            std::process::id(),
            seq
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let st = Store::new(&dir);
        let old = r"F:\Lib\Old\作品A";
        let new = r"F:\Lib\New\作品A";
        let old_id = crate::bookid::book_id_str(old);
        let new_id = crate::bookid::book_id_str(new);
        let old_norm = crate::paths::norm_path(old);
        let new_norm = crate::paths::norm_path(new);

        let mut body = Map::new();
        body.insert("bookId".into(), json!(old_id));
        body.insert("page".into(), json!(7));
        body.insert("total".into(), json!(20));
        body.insert("at".into(), json!("100"));
        assert_eq!(st.set_progress_many(&[body], ""), 1);
        let mut patch = Map::new();
        patch.insert(
            "hiddenBooks".into(),
            json!([old_norm, format!("{old_norm}/child"), "f:/lib/keep"]),
        );
        patch.insert(
            "libSets".into(),
            json!([{"id": "s1", "keys": [crate::paths::book_key(old, false), "f:f:/lib/other"]}]),
        );
        st.save_config(&patch);

        assert!(st.migrate_relocated_paths(old, new, Some("s:book01")).unwrap());
        assert!(st.migrate_progress_id(old, new).unwrap());
        let cfg = st.config();
        assert_eq!(
            cfg["hiddenBooks"],
            json!([new_norm, format!("{new_norm}/child"), "f:/lib/keep"])
        );
        assert_eq!(
            cfg["libSets"][0]["keys"][0],
            json!(crate::paths::book_key(new, false))
        );
        assert_eq!(cfg["libSets"][0]["keys"][1], json!("f:f:/lib/other"));
        assert_eq!(cfg["bookPathAliases"][old_norm.as_str()], json!(new_norm));
        assert_eq!(cfg["bookSecondaryKeys"]["s:book01"], json!(new_norm));
        let pg = st.progress();
        assert!(pg["progress"].get(old_id.as_str()).is_none(), "旧 id 应已迁走");
        assert_eq!(pg["progress"][new_id.as_str()]["page"], json!(7));

        // 再放：现存另一本书、刚写入的孤儿、超 TTL 孤儿、无 at 记录
        let alive_other = r"F:\Lib\Alive\Other";
        let alive_other_id = crate::bookid::book_id_str(alive_other);
        let fresh_orphan_id = "999001";
        let stale_orphan_id = "999002";
        let no_at_id = "999003";
        let mut items = Vec::new();
        for (bid, page, at) in [
            (alive_other_id.clone(), 1, json!("100")),
            (fresh_orphan_id.to_string(), 2, json!("9500")),
            (stale_orphan_id.to_string(), 3, json!("1000")),
            (no_at_id.to_string(), 4, Value::Null),
        ] {
            let mut m = Map::new();
            m.insert("bookId".into(), json!(bid));
            m.insert("page".into(), json!(page));
            if !at.is_null() {
                m.insert("at".into(), at);
            }
            items.push(m);
        }
        assert_eq!(st.set_progress_many(&items, ""), 4);
        let alive = vec![new.to_string(), alive_other.to_string()];
        let (n, bak) = st.gc_orphan_progress(&alive, 10_000, 5_000).unwrap();
        assert_eq!(n, 1, "只应归档超过 TTL 的真孤儿");
        let bak_path = bak.unwrap_or_default();
        assert!(bak_path.is_file(), "归档备份必须落盘");
        let bak_doc: Value =
            serde_json::from_slice(&std::fs::read(&bak_path).unwrap()).unwrap();
        assert!(bak_doc.get(stale_orphan_id).is_some());
        assert!(bak_doc.get(new_id.as_str()).is_none(), "存活书 key 不得进归档");
        let pg2 = st.progress();
        assert!(pg2["progress"].get(stale_orphan_id).is_none());
        assert_eq!(
            pg2["progress"][new_id.as_str()]["page"],
            json!(7),
            "搬家后新 id 进度必须仍可查"
        );
        assert!(
            pg2["progress"].get(alive_other_id.as_str()).is_some(),
            "现存书进度绝不能被 GC"
        );
        assert!(pg2["progress"].get(fresh_orphan_id).is_some(), "未过 TTL 不动");
        assert!(pg2["progress"].get(no_at_id).is_some(), "无时间戳保守不动");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// DS-05：并发 save_config 不同 key，磁盘不得丢更新。
    #[test]
    fn concurrent_save_config_keeps_both_keys() {
        let d = tmp("savecfg");
        let store = Arc::new(Store::new(&d));
        let barrier = Arc::new(Barrier::new(2));
        let s1 = Arc::clone(&store);
        let b1 = Arc::clone(&barrier);
        let h1 = std::thread::spawn(move || {
            for i in 0..200 {
                let mut p = Map::new();
                p.insert("a".into(), json!(i));
                b1.wait();
                s1.save_config(&p);
            }
        });
        let s2 = Arc::clone(&store);
        let b2 = Arc::clone(&barrier);
        let h2 = std::thread::spawn(move || {
            for i in 0..200 {
                let mut p = Map::new();
                p.insert("b".into(), json!(i));
                b2.wait();
                s2.save_config(&p);
            }
        });
        h1.join().unwrap();
        h2.join().unwrap();
        let mem = store.config();
        assert!(mem.contains_key("a") && mem.contains_key("b"), "内存应含两键");
        let disk = Store::new(&d).config();
        assert!(disk.contains_key("a"), "磁盘应含 a");
        assert!(disk.contains_key("b"), "磁盘应含 b");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// R9-2：并发 `update_config` 对同一数组做读-改-写，整段持 write_lock，不得丢更新。
    /// 对照旧「config() 读整数组 + save_config 整数组覆盖」在无锁窗口下会丢一半。
    #[test]
    fn concurrent_update_config_read_modify_write_no_lost_update() {
        let d = tmp("updcfg");
        let store = Arc::new(Store::new(&d));
        let barrier = Arc::new(Barrier::new(2));
        let mut hs = Vec::new();
        for tag in ["a", "b"] {
            let s = Arc::clone(&store);
            let b = Arc::clone(&barrier);
            let tag = tag.to_string();
            hs.push(std::thread::spawn(move || {
                for i in 0..100 {
                    b.wait();
                    s.update_config(|cfg| {
                        let mut arr = cfg
                            .get("arr")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        arr.push(json!(format!("{tag}{i}")));
                        cfg.insert("arr".into(), Value::Array(arr));
                    });
                }
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
        let cfg = store.config();
        let arr = cfg
            .get("arr")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        assert_eq!(arr.len(), 200, "并发 RMW 内存不得丢更新：{arr:?}");
        let disk = Store::new(&d).config();
        let darr = disk
            .get("arr")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        assert_eq!(darr.len(), 200, "并发 RMW 磁盘不得丢更新：{darr:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// DS-06：写者持有 write_lock（模拟进度 fsync 进行中）时，config/progress 读仍能快速返回，
    /// 证明读路径不取写锁、fsync 不阻塞读。
    #[test]
    fn progress_write_does_not_block_config_read() {
        let d = tmp("pgread");
        let store = Arc::new(Store::new(&d));
        let mut p = Map::new();
        p.insert("k".into(), json!(1));
        store.save_config(&p);
        let _ = store.progress();

        let guard = store.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let s = Arc::clone(&store);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let c = s.config();
            let pg = s.progress();
            let _ = tx.send((c.get("k").cloned(), pg.get("progress").is_some()));
        });
        let (k, has_pg) = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("config/progress 读不应被写锁/fsync 阻塞");
        assert_eq!(k, Some(json!(1)));
        assert!(has_pg);
        drop(guard);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// DS-06：并发写两本书 + readerMode，内存与磁盘终态都含两本书。
    #[test]
    fn concurrent_progress_writes_keep_both_books() {
        let d = tmp("pgboth");
        let store = Arc::new(Store::new(&d));
        let _ = store.progress();
        let barrier = Arc::new(Barrier::new(2));
        let s1 = Arc::clone(&store);
        let b1 = Arc::clone(&barrier);
        let h1 = std::thread::spawn(move || {
            for i in 1..=100 {
                let mut body = Map::new();
                body.insert("bookId".into(), json!("bookA"));
                body.insert("page".into(), json!(i));
                body.insert("total".into(), json!(100));
                b1.wait();
                s1.set_progress_many(&[body], "");
            }
        });
        let s2 = Arc::clone(&store);
        let b2 = Arc::clone(&barrier);
        let h2 = std::thread::spawn(move || {
            for i in 1..=100 {
                let mut body = Map::new();
                body.insert("bookId".into(), json!("bookB"));
                body.insert("page".into(), json!(i));
                body.insert("total".into(), json!(100));
                b2.wait();
                s2.set_progress_many(&[body], "dbl-rtl");
            }
        });
        h1.join().unwrap();
        h2.join().unwrap();
        let mem = store.progress();
        assert!(mem["progress"].get("bookA").is_some(), "内存应含 bookA");
        assert!(mem["progress"].get("bookB").is_some(), "内存应含 bookB");
        assert_eq!(mem["readerMode"], json!("dbl-rtl"));
        let disk = Store::new(&d).progress();
        assert!(disk["progress"].get("bookA").is_some(), "磁盘应含 bookA");
        assert!(disk["progress"].get("bookB").is_some(), "磁盘应含 bookB");
        assert_eq!(disk["readerMode"], json!("dbl-rtl"));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// PKG-03：with_write_lock 在 write_lock 临界区内执行闭包并返回其值，且串行化并发写者。
    #[test]
    fn with_write_lock_serializes_and_returns_value() {
        let d = tmp("wlk");
        let store = Arc::new(Store::new(&d));
        let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(2));
        let mut hs = Vec::new();
        for _ in 0..2 {
            let s = Arc::clone(&store);
            let c = Arc::clone(&counter);
            let b = Arc::clone(&barrier);
            hs.push(std::thread::spawn(move || {
                b.wait();
                for _ in 0..100 {
                    s.with_write_lock(|| {
                        // 临界区内 read-modify-write 非原子，但被 write_lock 串行化，终值必为 200。
                        let v = c.load(std::sync::atomic::Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_micros(50));
                        c.store(v + 1, std::sync::atomic::Ordering::SeqCst);
                    });
                }
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
        assert_eq!(
            counter.load(std::sync::atomic::Ordering::SeqCst),
            200,
            "写锁应串行化临界区，丢失更新则为 <200"
        );
        assert_eq!(store.with_write_lock(|| 42), 42, "应返回闭包值");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 阻断4：mark_restored 后 set_progress_many/set_progress 必须拒绝写（不落盘、不改内存），
    /// 未 mark 的 Store 不受影响（隔离）。
    #[test]
    fn restored_pending_restart_rejects_progress_writes() {
        let d = tmp("restored");
        let store = Store::new(&d);
        let mut body = Map::new();
        body.insert("bookId".into(), json!("bk"));
        body.insert("page".into(), json!(1));
        body.insert("total".into(), json!(10));
        assert_eq!(store.set_progress_many(std::slice::from_ref(&body), ""), 1);
        assert!(store.set_progress(&body));
        let disk_before = std::fs::read(d.join("progress.json")).ok();

        store.mark_restored();
        assert!(store.is_restored_pending_restart());
        let mut body2 = Map::new();
        body2.insert("bookId".into(), json!("bk"));
        body2.insert("page".into(), json!(9));
        assert_eq!(store.set_progress_many(&[body2.clone()], ""), 0, "恢复待重启必须拒绝批量进度写");
        assert!(!store.set_progress(&body2), "恢复待重启必须拒绝单条进度写");
        let mem = store.progress();
        assert_eq!(mem["progress"]["bk"]["page"], json!(1), "内存未被拒绝写改动");
        assert_eq!(std::fs::read(d.join("progress.json")).ok(), disk_before, "拒绝写时磁盘不变");

        // 另一个未 mark 的 Store 不受影响
        let d2 = tmp("restored2");
        let store2 = Store::new(&d2);
        let mut b2 = Map::new();
        b2.insert("bookId".into(), json!("x"));
        b2.insert("page".into(), json!(5));
        assert_eq!(store2.set_progress_many(std::slice::from_ref(&b2), ""), 1);
        assert!(store2.set_progress(&b2));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&d2);
    }
}

