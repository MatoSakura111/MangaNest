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
    /// 合并保存。**故意没有键白名单**（见本文件头第 1 条）。
    pub fn save_config(&self, patch: &Map<String, Value>) -> Map<String, Value> {
        if self.is_restored_pending_restart() {
            return self.config();
        }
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
        let _wl = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = atomic::atomic_json(&self.cfg_path(), &Value::Object(disk), Some(2)) {
            tracing::error!(error = %e, "写 config.json 失败");
        }
        cfg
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
        let mut inner = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut d = self.ensure_pg(&mut inner);
        let mut n = 0usize;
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
        // 进度账本全量保留：不在这里做任何条数淘汰，展示条数由查询接口决定。
        if n > 0 || !reader_mode.is_empty() {
            self.write_pg(&d);
        }
        n
    }
}

