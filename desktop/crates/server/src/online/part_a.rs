use super::*;

pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;

pub(super) const IMG_LIMIT: u64 = 120 * 1024 * 1024;

/// 单张图片出网响应体上限（流式限读，防超大响应撑爆内存）。
pub(super) const IMG_BODY_LIMIT: usize = 32 * 1024 * 1024;

pub(super) const MAX_HOPS: usize = 5;

/// 与现版 `netproxy.UA` 一致。有些源站按 UA 分流。
pub const UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/// 收藏在这份小账本里的保留 key（前端 `FAV_KEY` 必须一致）。
pub const FAV_KEY: &str = "__mh_fav";

/// 收藏软删除墓碑（防止离线端上线复活已删条目）。
pub const FAV_DELETED_KEY: &str = "__mh_fav_deleted";

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(super) fn s_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// 先写同目录临时文件再原子改名，避免脚本写到一半留下坏文件。
pub(super) fn write_atomic_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    mh_core::atomic::atomic_bytes(path, bytes)
}

/// 同 key 冲突且未显式覆盖时，按 `key-1`、`key-2`… 找第一个可用 key。
pub(super) fn next_available_key(base: &str, exists: impl Fn(&str) -> bool) -> String {
    for n in 1..=999u32 {
        let c = format!("{base}-{n}");
        if valid_key(&c) && !exists(&c) {
            return c;
        }
    }
    let fallback = format!("{base}-{}", now());
    if valid_key(&fallback) {
        fallback
    } else {
        fallback.chars().take(64).collect()
    }
}

/// `%APPDATA%\MangaNest`（用户级备份）。现版从 MangaHaul 迁过来，这里兼容读。
///
/// ⚠ 单测**不要**调这个：它指向用户的真目录。测试一律走
/// `Online::with_home(dir, seed, tmp_home)`，每个用例自己的临时目录 ——
/// 否则测试会写进用户真登录态（踩过一次：测试写的键混进了用户真实的
/// `online-data.json`，还把用户的 picacg token 一起搅了）。
/// `APPDATA` 缺失时的用户登录数据**兜底基础目录**。
///
/// **绝不能**落到 `std::env::temp_dir()` 根下的 `MangaNest`：那是软件临时根
/// （`mh_core::atomic::app_temp_root()`），`storage_hygiene::clean_stale_app_temp`
/// 会定期清理其下超 24h 的内容，会把这里的登录态当临时残留误删。用独立目录名隔离，
/// 天然不在 `app_temp_root()` 子树内，不受临时清理影响。正常 APPDATA 主路径不动。
pub(super) fn fallback_user_base() -> PathBuf {
    std::env::temp_dir().join("MangaNest-UserData")
}

pub fn user_base() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| fallback_user_base());
    let new = base.join("MangaNest");
    let old = base.join("MangaHaul");
    if !new.is_dir() && old.is_dir() {
        // 迁移失败就用旧的：不能因为换个目录名把用户登录态丢了
        if mh_core::atomic::atomic_rename(&old, &new).is_ok() {
            return new;
        }
        return old;
    }
    new
}

/// 一次出网的结果。`headers` 原样交回前端 —— 源脚本要读 `set-cookie` / `location`。
#[derive(Debug, Clone)]
pub struct Out {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub via: String,
    pub final_url: String,
}

pub struct Online {
    pub(super) root: PathBuf,
    pub(super) src_dir: PathBuf,
    pub(super) img_dir: PathBuf,
    pub(super) src_json: PathBuf,
    pub(super) kv_path: PathBuf,
    pub(super) seed_dir: PathBuf,
    /// 用户级备份目录（`%APPDATA%\MangaNest` 或测试给的临时目录）。
    /// **不直接读全局**：单测必须能指到自己的临时目录，否则测试之间互相
    /// 串味、还会写进用户的真登录态（见 `user_base` 的注释）。
    pub(super) home: PathBuf,
    /// 每个源一个 cookie 罐：`src -> (host,name) -> value`
    pub(super) jars: Mutex<HashMap<String, HashMap<(String, String), String>>>,
    /// `sources.json` / `data.json` 都是"读整份 → 改 → 写回"，必须串行
    pub(super) io_lock: Mutex<()>,
    pub(super) img_n: Mutex<usize>,
    /// 代理 / 直连两个 client 的缓存（键是代理地址，空串=直连）
    pub(super) clients: Mutex<HashMap<String, reqwest::Client>>,
    /// 直连模式下的主机 DNS 安全判定缓存（TTL 5 分钟，避免整页封面重复 DNS 查询）
    pub(super) host_ok: Mutex<HashMap<String, (bool, Instant)>>,
    /// 图片代取并发上限（防止封面风暴饿死 API 请求）
    pub(super) img_sem: Arc<Semaphore>,
    /// 图片代取单飞去重表（相同缓存键只发一次上游请求）
    pub(super) img_inflight: Mutex<HashMap<String, Arc<Notify>>>,
}

impl Online {
    pub fn new(data_dir: &Path, seed_dir: PathBuf) -> Arc<Self> {
        Self::with_home(data_dir, seed_dir, user_base())
    }
    /// 显式指定用户级备份目录。**单测必须走这条**，不要落到真 `%APPDATA%`。
    pub fn with_home(data_dir: &Path, seed_dir: PathBuf, home: PathBuf) -> Arc<Self> {
        let root = data_dir.join("online");
        let me = Arc::new(Self {
            src_dir: root.join("src"),
            img_dir: root.join("cache"),
            src_json: root.join("sources.json"),
            kv_path: root.join("data.json"),
            root,
            seed_dir,
            home,
            jars: Mutex::new(HashMap::new()),
            io_lock: Mutex::new(()),
            img_n: Mutex::new(0),
            clients: Mutex::new(HashMap::new()),
            host_ok: Mutex::new(HashMap::new()),
            img_sem: Arc::new(Semaphore::new(12)),
            img_inflight: Mutex::new(HashMap::new()),
        });
        for d in [&me.root, &me.src_dir, &me.img_dir] {
            let _ = std::fs::create_dir_all(d);
        }
        me.seed_once();
        // 内置源跟着程序版本走：只更新**还装着的**那些，用户删掉的不复活
        me.sync_seed();
        me
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    // ---------------------------------------------------------------- 索引
    pub(super) fn read(&self) -> Value {
        let mut v = std::fs::read(&self.src_json)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .unwrap_or_else(|| json!({}));
        if !v.is_object() {
            v = json!({});
        }
        let o = match v.as_object_mut() {
            Some(o) => o,
            None => return json!({"repos": [], "items": {}}),
        };
        o.entry("repos").or_insert(json!([]));
        o.entry("items").or_insert(json!({}));
        v
    }
    pub(super) fn write(&self, data: &Value) {
        if let Err(e) = mh_core::atomic::atomic_json(&self.src_json, data, Some(2)) {
            tracing::warn!(error = %e, "在线源索引写不进去");
        }
    }
    /// 读取种子目录的 index.json（找不到或解析失败时静默返回空列表）。
    pub(super) fn seed_rows(&self) -> Vec<Value> {
        if !self.seed_dir.is_dir() {
            return Vec::new();
        }
        std::fs::read(self.seed_dir.join("index.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }
    /// 内置源说明映射：`key -> description`。
    pub(super) fn seed_descriptions(&self) -> HashMap<String, String> {
        let mut map = HashMap::new();
        for row in self.seed_rows() {
            let key = s_of(row.get("key"));
            let desc = s_of(row.get("description"));
            if !key.is_empty() && !desc.is_empty() {
                map.insert(key, desc);
            }
        }
        map
    }
    /// 首次启动铺一份内置源。若已带 `"seeded"` 标记或已有源条目则跳过，
    /// 避免复活用户删掉的源；旧坏包留下的空 `sources.json`（无 `seeded`）可正常补铺。
    pub(super) fn seed_once(&self) {
        if !self.seed_dir.is_dir() {
            return;
        }
        if self.src_json.exists() {
            let existing = self.read();
            let has_seeded = existing.get("seeded").is_some();
            let has_items = existing
                .get("items")
                .and_then(Value::as_object)
                .map(|m| !m.is_empty())
                .unwrap_or(false);
            if has_seeded || has_items {
                return;
            }
        }
        let rows = self.seed_rows();
        let mut items = Map::new();
        for row in rows {
            let file = s_of(row.get("fileName"));
            let key = s_of(row.get("key"));
            if file.is_empty() || key.is_empty() {
                continue;
            }
            let Ok(js) = std::fs::read_to_string(self.seed_dir.join(&file)) else {
                continue;
            };
            if write_atomic_file(&self.src_dir.join(format!("{key}.js")), js.as_bytes()).is_err() {
                continue;
            }
            let meta = meta_of(&js);
            items.insert(
                key.clone(),
                json!({
                    "name": if meta.name.is_empty() { s_of(row.get("name")) } else { meta.name },
                    "version": if meta.version.is_empty() { s_of(row.get("version")) } else { meta.version },
                    "cls": meta.cls,
                    "description": s_of(row.get("description")),
                    "url": "",
                    "at": now(),
                    "builtin": true,
                }),
            );
        }
        if items.is_empty() {
            return;
        }
        self.write(&json!({"repos": [], "items": items, "seeded": now()}));
    }
    /// 把内置源更新到本版本自带的那一份。
    ///
    /// 三条规矩：
    /// 1. 只更新**还装着的、而且 builtin** 的源 —— 用户勾掉的不复活；
    /// 2. 只升不降（种子版本 <= 已装版本就跳过），免得仓库源被旧种子盖回去；
    /// 3. 换脚本后把 version/name/description 一起写回索引。
    pub fn sync_seed(&self) -> usize {
        if !self.seed_dir.is_dir() {
            return 0;
        }
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let rows = self.seed_rows();
        let mut data = self.read();
        let mut n = 0;
        for row in rows {
            let key = s_of(row.get("key"));
            let file = s_of(row.get("fileName"));
            if key.is_empty() || file.is_empty() {
                continue;
            }
            let Some(item) = data["items"].get(&key).cloned() else {
                continue;
            };
            if !item
                .get("builtin")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                continue;
            }
            let seed_ver = s_of(row.get("version"));
            let have_ver = s_of(item.get("version"));
            let have_cls = s_of(item.get("cls"));
            let have_name = s_of(item.get("name"));
            let needs_repair = have_cls.is_empty() || have_name == "x" || have_name.is_empty();
            if !needs_repair && !ver_tuple(&seed_ver).gt(&ver_tuple(&have_ver)) {
                continue;
            }
            let Ok(js) = std::fs::read_to_string(self.seed_dir.join(&file)) else {
                continue;
            };
            if write_atomic_file(&self.src_dir.join(format!("{key}.js")), js.as_bytes()).is_err() {
                continue;
            }
            let meta = meta_of(&js);
            let desc = s_of(row.get("description"));
            let row_name = s_of(row.get("name"));
            if let Some(o) = data["items"].get_mut(&key).and_then(Value::as_object_mut) {
                o.insert(
                    "version".into(),
                    json!(if meta.version.is_empty() {
                        seed_ver
                    } else {
                        meta.version
                    }),
                );
                let best_name = if !meta.name.is_empty() && meta.name != "x" {
                    meta.name
                } else {
                    row_name
                };
                if !best_name.is_empty() {
                    o.insert("name".into(), json!(best_name));
                }
                if !meta.cls.is_empty() {
                    o.insert("cls".into(), json!(meta.cls));
                }
                if !desc.is_empty() {
                    o.insert("description".into(), json!(desc));
                }
                o.insert("at".into(), json!(now()));
            }
            n += 1;
        }
        if n > 0 {
            self.write(&data);
        }
        n
    }
    /// 内置源库目录（含当前安装状态与可更新标记）。
    pub fn seed_catalog(&self) -> Value {
        let data = self.read();
        let installed_map = data["items"].as_object();
        let mut items = Vec::new();
        for row in self.seed_rows() {
            let key = s_of(row.get("key"));
            let file = s_of(row.get("fileName"));
            if key.is_empty() || file.is_empty() {
                continue;
            }
            let seed_ver = s_of(row.get("version"));
            let entry = installed_map.and_then(|m| m.get(&key));
            let script_exists = self.src_dir.join(format!("{key}.js")).exists();
            let installed = entry.is_some() && script_exists;
            let have_ver = entry.map(|v| s_of(v.get("version"))).unwrap_or_default();
            let updatable = installed && ver_tuple(&seed_ver).gt(&ver_tuple(&have_ver));
            items.push(json!({
                "key": key,
                "name": s_of(row.get("name")),
                "version": seed_ver,
                "fileName": file,
                "description": s_of(row.get("description")),
                "installed": installed,
                "installedVersion": if installed { have_ver } else { String::new() },
                "updatable": updatable,
            }));
        }
        json!({ "ok": true, "items": items })
    }
    /// 从内置种子目录离线安装/更新指定源（`all == true` 时安装全部）。
    pub fn install_seed(&self, keys: &[String], all: bool) -> Value {
        if !self.seed_dir.is_dir() {
            return json!({"ok": false, "error": "安装包里没有内置源目录（online_seed）"});
        }
        let rows = self.seed_rows();
        if rows.is_empty() {
            return json!({"ok": false, "error": "内置源目录索引为空"});
        }
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut data = self.read();
        let mut installed_items = Vec::new();
        for row in rows {
            let key = s_of(row.get("key"));
            let file = s_of(row.get("fileName"));
            if key.is_empty() || file.is_empty() {
                continue;
            }
            if !all && !keys.iter().any(|k| k == &key) {
                continue;
            }
            if let Some(have) = data["items"].get(&key) {
                let have_ver = s_of(have.get("version"));
                let seed_ver = s_of(row.get("version"));
                if !have_ver.is_empty() && ver_tuple(&have_ver).gt(&ver_tuple(&seed_ver)) {
                    continue;
                }
            }
            let Ok(js) = std::fs::read_to_string(self.seed_dir.join(&file)) else {
                continue;
            };
            if write_atomic_file(&self.src_dir.join(format!("{key}.js")), js.as_bytes()).is_err() {
                continue;
            }
            let meta = meta_of(&js);
            let name = if meta.name.is_empty() {
                s_of(row.get("name"))
            } else {
                meta.name
            };
            let version = if meta.version.is_empty() {
                s_of(row.get("version"))
            } else {
                meta.version
            };
            let item = json!({
                "name": name,
                "version": version,
                "cls": meta.cls,
                "description": s_of(row.get("description")),
                "url": "",
                "at": now(),
                "builtin": true,
            });
            if let Some(items) = data["items"].as_object_mut() {
                items.insert(key.clone(), item.clone());
            }
            let mut out = item;
            if let Some(o) = out.as_object_mut() {
                o.insert("key".into(), json!(key));
            }
            installed_items.push(out);
        }
        if !installed_items.is_empty() {
            if let Some(obj) = data.as_object_mut() {
                obj.entry("seeded").or_insert(json!(now()));
            }
            self.write(&data);
        }
        json!({
            "ok": true,
            "installed": installed_items.len(),
            "items": installed_items,
        })
    }
    pub fn list(&self) -> Value {
        let data = self.read();
        let descs = self.seed_descriptions();
        let mut out: Vec<Value> = Vec::new();
        if let Some(items) = data["items"].as_object() {
            for (key, row) in items {
                let mut r = row.clone();
                if let Some(o) = r.as_object_mut() {
                    o.insert("key".into(), json!(key));
                    if s_of(o.get("description")).is_empty() {
                        if let Some(d) = descs.get(key) {
                            o.insert("description".into(), json!(d));
                        }
                    }
                    let script_path = self.src_dir.join(format!("{key}.js"));
                    let exists = script_path.exists();
                    if exists && s_of(o.get("cls")).is_empty() {
                        if let Ok(js) = std::fs::read_to_string(&script_path) {
                            let meta = meta_of(&js);
                            if !meta.cls.is_empty() {
                                o.insert("cls".into(), json!(meta.cls));
                            }
                            if s_of(o.get("name")) == "x"
                                && !meta.name.is_empty()
                                && meta.name != "x"
                            {
                                o.insert("name".into(), json!(meta.name));
                            }
                        }
                    }
                    // 脚本被手动删了就别再摆着 —— 界面上点了必然报错
                    o.insert("missing".into(), json!(!exists));
                }
                out.push(r);
            }
        }
        out.sort_by(|a, b| {
            let an = s_of(a.get("name"));
            let bn = s_of(b.get("name"));
            an.to_lowercase().cmp(&bn.to_lowercase())
        });
        json!({
            "sources": out,
            "repos": data["repos"].clone(),
            "dir": self.root.to_string_lossy(),
        })
    }
    // ---------------------------------------------------------------- 安装 / 删除
    pub fn source_js(&self, key: &str) -> Option<String> {
        if key.is_empty() || key.contains(['/', '\\', '.']) && key.ends_with(".js") {
            // 只认 key，不认路径（防穿越）
        }
        if !valid_key(key) {
            return None;
        }
        std::fs::read_to_string(self.src_dir.join(format!("{key}.js"))).ok()
    }
    pub async fn install(&self, cfg: &Map<String, Value>, spec: &Map<String, Value>) -> Value {
        let mut url = s_of(spec.get("url"));
        let mut text = s_of(spec.get("text"));
        if !url.is_empty() && text.is_empty() {
            if !url.to_lowercase().starts_with("http://")
                && !url.to_lowercase().starts_with("https://")
            {
                return json!({"ok": false, "error": "只支持 http / https 地址"});
            }
            text = match self.get_text(cfg, &url).await {
                Ok(t) => t,
                Err(e) => return json!({"ok": false, "error": e}),
            };
        }
        if text.trim().is_empty() {
            return json!({"ok": false, "error": "没有内容：给一个地址，或者把 .js 贴进来"});
        }
        if text.trim_start().starts_with('[') {
            return self.install_repo(&url, &text);
        }
        let meta = meta_of(&text);
        if !valid_key(&meta.key) {
            return json!({
                "ok": false,
                "error": "这份脚本里找不到合法的 key（VeneraNext 的源都有 key = \"...\"）"
            });
        }
        if meta.cls.is_empty() {
            return json!({
                "ok": false,
                "error": "这份脚本里没有 `class X extends ComicSource`，可能不是漫画源"
            });
        }
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let src_url = url.clone();
        let new_hash = sha1_hex(&text);
        let mut data = self.read();
        let old_item = data["items"].get(&meta.key).cloned();
        let old_builtin = old_item
            .as_ref()
            .and_then(|v| v.get("builtin"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let old_url = old_item
            .as_ref()
            .map(|v| s_of(v.get("url")))
            .unwrap_or_default();
        let old_hash = self.source_js(&meta.key).map(|s| sha1_hex(&s));
        let source_differs = old_item.is_some()
            && (old_url != src_url || old_hash.as_deref() != Some(new_hash.as_str()));
        let overwrite = spec
            .get("overwrite")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut actual_key = meta.key.clone();
        if old_item.is_some() {
            if old_builtin || source_differs {
                if !overwrite {
                    return json!({
                        "ok": false,
                        "error": "源 key 已存在（内置源或来源不同），如需覆盖请显式传 overwrite:true"
                    });
                }
            } else if !overwrite {
                actual_key = next_available_key(&meta.key, |k| {
                    data["items"].get(k).is_some()
                        || self.src_dir.join(format!("{k}.js")).exists()
                });
            }
        }
        if old_item.is_some() && actual_key == meta.key && source_differs {
            self.clear_source_state(&actual_key);
        }
        if let Err(e) =
            write_atomic_file(&self.src_dir.join(format!("{actual_key}.js")), text.as_bytes())
        {
            return json!({"ok": false, "error": format!("脚本写不进去：{e}")});
        }
        let item = json!({
            "name": if meta.name.is_empty() { actual_key.clone() } else { meta.name.clone() },
            "version": meta.version,
            "cls": meta.cls,
            "description": s_of(spec.get("description")),
            "url": src_url,
            "hash": new_hash,
            "at": now(),
            "builtin": old_builtin,
        });
        if let Some(items) = data["items"].as_object_mut() {
            items.insert(actual_key.clone(), item.clone());
        }
        self.write(&data);
        let mut out = item;
        if let Some(o) = out.as_object_mut() {
            o.insert("key".into(), json!(actual_key));
        }
        url.clear();
        json!({"ok": true, "item": out})
    }
    /// 传进来的是"源仓库索引"（JSON 数组）时只登记仓库，真正的 js 要再点一次装
    /// —— 一次装 33 个源会连着打 33 个请求。
    pub(super) fn install_repo(&self, url: &str, text: &str) -> Value {
        let rows: Vec<Value> = match serde_json::from_str(text) {
            Ok(v) => v,
            Err(e) => {
                return json!({"ok": false, "error": format!("这看着像 JSON 但解析失败：{e}")})
            }
        };
        if rows.is_empty() {
            return json!({"ok": false, "error": "源仓库索引应该是一个非空数组"});
        }
        let base = url.to_string();
        let mut items = Vec::new();
        for row in &rows {
            let name = s_of(row.get("name"));
            let key = s_of(row.get("key"));
            if key.is_empty() {
                continue;
            }
            let mut one = s_of(row.get("url"));
            let file = s_of(row.get("fileName"));
            if one.is_empty() && !file.is_empty() && !base.is_empty() {
                let prefix = base.rsplit_once('/').map(|(a, _)| a).unwrap_or("");
                one = format!("{prefix}/{}", file.trim_start_matches('/'));
            }
            items.push(json!({
                "name": if name.is_empty() { key.clone() } else { name },
                "key": key,
                "version": s_of(row.get("version")),
                "url": one,
                "description": s_of(row.get("description")),
            }));
        }
        if items.is_empty() {
            return json!({"ok": false, "error": "索引里没有能用的条目（缺 key）"});
        }
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut data = self.read();
        if !url.is_empty() {
            let has = data["repos"]
                .as_array()
                .map(|a| a.iter().any(|r| s_of(r.get("url")) == url))
                .unwrap_or(false);
            if !has {
                if let Some(repos) = data["repos"].as_array_mut() {
                    repos.push(json!({"url": url, "at": now(), "count": items.len()}));
                }
            }
        }
        self.write(&data);
        json!({
            "ok": true, "repo": true, "items": items,
            "count": items.len(), "url": url
        })
    }
    /// 清掉某源的全部本地持久化状态：kv、备份、cookie 罐与图片缓存（换源/删源防凭据继承）。
    pub(super) fn clear_source_state(&self, key: &str) {
        let mut all = self.kv_all();
        if all.remove(key).is_some() {
            if let Err(e) =
                mh_core::atomic::atomic_json(&self.kv_path, &Value::Object(all), Some(1))
            {
                tracing::warn!(error = %e, key = %key, "清在线源 kv 失败");
            }
        }
        let mut bak = self.backup_load();
        if bak.remove(key).is_some() {
            if let Err(e) =
                mh_core::atomic::atomic_json(&self.backup_path(), &Value::Object(bak), Some(1))
            {
                tracing::warn!(error = %e, key = %key, "清在线源备份 kv 失败");
            }
        }
        self.jars
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key);
        let cover = format!("{}.img", sha1_hex(key));
        for d in self.fav_dirs() {
            let _ = std::fs::remove_file(d.join(&cover));
        }
        let _ = self.purge_cache();
    }
    pub fn remove_many(&self, keys: &[String]) -> Value {
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut data = self.read();
        let mut gone = 0;
        for k in keys {
            if data["items"].get(k).is_none() {
                continue;
            }
            if let Some(items) = data["items"].as_object_mut() {
                items.remove(k);
            }
            let _ = std::fs::remove_file(self.src_dir.join(format!("{k}.js")));
            self.clear_source_state(k);
            gone += 1;
        }
        let left = data["items"].as_object().map(|o| o.len()).unwrap_or(0);
        if gone > 0 {
            self.write(&data);
        }
        json!({"ok": true, "removed": gone, "left": left})
    }
    pub fn remove(&self, key: &str) -> Value {
        let _g = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut data = self.read();
        if data["items"].get(key).is_none() {
            return json!({"ok": false, "error": "没装过这个源"});
        }
        if let Some(items) = data["items"].as_object_mut() {
            items.remove(key);
        }
        self.write(&data);
        let _ = std::fs::remove_file(self.src_dir.join(format!("{key}.js")));
        self.clear_source_state(key);
        json!({"ok": true})
    }
    // ---------------------------------------------------------------- 小账本
    pub(super) fn backup_path(&self) -> PathBuf {
        self.home.join("online-data.json")
    }
    pub(super) fn backup_load(&self) -> Map<String, Value> {
        std::fs::read(self.backup_path())
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mh_pkg16_{}_{}", std::process::id(), tag));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    #[tokio::test]
    async fn install_rejects_builtin_overwrite_until_forced() {
        let data = tmp_dir("inst");
        let home = data.join("home");
        let online = Online::with_home(&data, data.join("seed-missing"), home);
        let old_js = "class X extends ComicSource {\n key = \"copy_manga\"\n name = \"Old\"\n version = \"1.0.0\"\n}\n";
        let new_js = "class X extends ComicSource {\n key = \"copy_manga\"\n name = \"New\"\n version = \"2.0.0\"\n}\n";
        let _ = std::fs::write(data.join("online/src/copy_manga.js"), old_js);
        online.write(&json!({
            "repos": [],
            "items": {"copy_manga": {"name": "Old", "version": "1.0.0", "cls": "X", "url": "", "at": 1, "builtin": true}}
        }));
        let cfg: Map<String, Value> = Map::new();
        let base = Map::from_iter([("text".to_string(), json!(new_js))]);
        let denied = online.install(&cfg, &base).await;
        assert_eq!(denied["ok"], false);
        assert_eq!(
            std::fs::read_to_string(data.join("online/src/copy_manga.js")).unwrap_or_default(),
            old_js
        );
        let mut forced = base.clone();
        forced.insert("overwrite".to_string(), json!(true));
        let ok = online.install(&cfg, &forced).await;
        assert_eq!(ok["ok"], true);
        let after = online.read();
        assert_eq!(s_of(after["items"]["copy_manga"].get("version")), "2.0.0");
        assert_eq!(after["items"]["copy_manga"]["builtin"], true);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn install_source_change_clears_kv_and_cookies() {
        let data = tmp_dir("swap");
        let home = data.join("home");
        let online = Online::with_home(&data, data.join("seed-missing"), home);
        let old_js = "class X extends ComicSource {\n key = \"srcx\"\n name = \"V1\"\n version = \"1.0.0\"\n}\n";
        let new_js = "class X extends ComicSource {\n key = \"srcx\"\n name = \"V2\"\n version = \"2.0.0\"\n}\n";
        let cfg: Map<String, Value> = Map::new();
        let mut first = Map::new();
        first.insert("text".into(), json!(old_js));
        assert_eq!(online.install(&cfg, &first).await["ok"], true);
        assert_eq!(online.kv_set("srcx", &json!({"token": "secret"}))["ok"], true);
        online.save_cookies(
            "srcx",
            "https://example.com/",
            &[("Set-Cookie".to_string(), "sid=1; Path=/".to_string())],
        );
        assert!(!online.cookie_header("srcx", "https://example.com/").is_empty());
        let mut second = Map::new();
        second.insert("text".into(), json!(new_js));
        second.insert("overwrite".into(), json!(true));
        assert_eq!(online.install(&cfg, &second).await["ok"], true);
        assert!(online.kv_get("srcx").as_object().is_some_and(|o| o.is_empty()));
        assert!(online.cookie_header("srcx", "https://example.com/").is_empty());
        assert_eq!(online.remove("srcx")["ok"], true);
        assert_eq!(online.remove("srcx")["ok"], false);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn install_seed_does_not_downgrade_newer_local() {
        let data = tmp_dir("seedinst");
        let seed = tmp_dir("seeddir");
        let home = data.join("home");
        let _ = std::fs::write(
            seed.join("index.json"),
            r#"[{"key":"copy_manga","fileName":"cm.js","name":"Seed","version":"1.0.0","description":""}]"#,
        );
        let seed_js = "class X extends ComicSource {\n key = \"copy_manga\"\n name = \"Seed\"\n version = \"1.0.0\"\n}\n";
        let _ = std::fs::write(seed.join("cm.js"), seed_js);
        let online = Online::with_home(&data, seed.clone(), home);
        let mut dv = online.read();
        dv["items"]["copy_manga"]["version"] = json!("9.0.0");
        online.write(&dv);
        let marker = "// newer local\n";
        let _ = std::fs::write(data.join("online/src/copy_manga.js"), marker);
        let res = online.install_seed(&["copy_manga".to_string()], false);
        assert_eq!(res["installed"], 0);
        assert_eq!(
            std::fs::read_to_string(data.join("online/src/copy_manga.js")).unwrap_or_default(),
            marker
        );
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&seed);
    }

    /// APPDATA 缺失时的用户登录数据兜底目录必须落在 `%TEMP%/MangaNest`（软件临时根，
    /// 会被 `clean_stale_app_temp` 定期清理）之外，否则登录态会被当临时残留删掉。
    #[test]
    fn fallback_user_base_outside_app_temp_root() {
        let fb = fallback_user_base();
        let app = mh_core::atomic::app_temp_root();
        assert!(!fb.starts_with(&app), "兜底基础目录不得位于 app_temp_root 内：{fb:?}");
        let home = fb.join("MangaNest");
        assert!(!home.starts_with(&app), "实际用户目录也不得位于 app_temp_root 内：{home:?}");
        assert!(
            fb.starts_with(std::env::temp_dir()),
            "兜底目录应仍在系统临时目录下"
        );
    }
}
