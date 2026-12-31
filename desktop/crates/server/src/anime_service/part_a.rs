use super::*;

/// 扫描进度（字段名照前端 `scanBits` 读的那套给）。
#[derive(Clone, Default)]
pub(super) struct ScanState {
    pub(super) running: bool,
    pub(super) t0: f64,
    pub(super) dirs: usize,
    pub(super) found: usize,
    pub(super) drive: String,
    pub(super) drive_i: usize,
    pub(super) drive_n: usize,
    pub(super) error: String,
}

impl ScanState {
    pub(super) fn to_json(&self) -> Value {
        let elapsed = if self.running && self.t0 > 0.0 {
            (now_secs() - self.t0).max(0.0)
        } else {
            0.0
        };
        json!({
            "running": self.running,
            "t0": self.t0,
            "dirs": self.dirs,
            "files": self.found,
            "found": self.found,
            "drive": self.drive,
            "drive_i": self.drive_i,
            "drive_n": self.drive_n,
            "error": self.error,
            "total_hint": 0,
            "elapsed": (elapsed * 10.0).round() / 10.0,
        })
    }
}

pub struct AnimeService {
    pub(super) index: Arc<Mutex<Option<Arc<AnimeIndex>>>>,
    pub(super) scan: Arc<Mutex<ScanState>>,
    /// 上次「为旧版兜底索引自动触发重扫」的时刻（epoch 秒，0 = 从未）；用于节流。
    pub(super) auto_ts: Arc<AtomicU64>,
}

impl Default for AnimeService {
    fn default() -> Self {
        Self::new()
    }
}

impl AnimeService {
    pub fn new() -> Self {
        Self {
            index: Arc::new(Mutex::new(None)),
            scan: Arc::new(Mutex::new(ScanState::default())),
            auto_ts: Arc::new(AtomicU64::new(0)),
        }
    }
    pub(super) fn index_path(data_dir: &Path) -> PathBuf {
        data_dir.join("anime_index.json")
    }
    /// 索引（首次读盘，之后走缓存）。返回 `Arc` 共享同一份索引，避免整份深拷。
    pub(super) fn index(&self, data_dir: &Path) -> Arc<AnimeIndex> {
        let mut g = self.index.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = g.as_ref() {
            return Arc::clone(hit);
        }
        let loaded = Arc::new(anime::load_index(&Self::index_path(data_dir)));
        *g = Some(Arc::clone(&loaded));
        loaded
    }
    /// 索引文件被外部（如删集/删番）改写后清空内存缓存，下次读取重新从盘加载。
    pub fn invalidate_index(&self) {
        *self.index.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    pub fn status(&self) -> Value {
        self.scan
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .to_json()
    }
    /// `GET /api/anime/list` 的主体。
    pub fn list_payload(&self, cfg: &Map<String, Value>, data_dir: &Path) -> Value {
        let idx = self.index(data_dir);
        // 旧版兜底索引（如 ver=2）：后台节流触发一次全量重扫升级，用户无需手动点刷新。
        self.maybe_auto_rescan(&idx, cfg, data_dir);
        let blocked = blocked_all(cfg, data_dir);
        let loose = loose_dirs(cfg, data_dir);
        // 防幽灵卡：index 可能残留已被 purge/外部删除、但尚未重扫的文件记录（group 只看
        // blocked 路径、不检查 exists）。本轮 group 只喂磁盘上仍存在的文件（几百条 exists()
        // 几毫秒内），不改写索引本体——避免「刚 purge 完还没重扫，旧记录复活成卡」。
        let live_files: Vec<AnimeFile> = idx
            .files
            .iter()
            .filter(|f| Path::new(&f.path).exists())
            .cloned()
            .collect();
        let mut series: Vec<Value> = anime::group(&live_files, &blocked, &loose)
            .iter()
            .map(|s| {
                let mut v = serde_json::to_value(s).unwrap_or(Value::Null);
                if let Some(o) = v.as_object_mut() {
                    // 站外详情页 / BGM 评分要联网查，P4a 先不接：给空值，
                    // 前端不加判断也能照常画卡（拿不到评分就不显示那枚角标）
                    o.insert("sites".into(), json!([]));
                    o.insert("score".into(), json!(0));
                }
                v
            })
            .collect();

        series.extend(online_cards(cfg, data_dir, &series));
        series.sort_by(|a, b| {
            let la = a.get("latest").and_then(Value::as_f64).unwrap_or(0.0);
            let lb = b.get("latest").and_then(Value::as_f64).unwrap_or(0.0);
            lb.partial_cmp(&la)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    a.get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .cmp(b.get("name").and_then(Value::as_str).unwrap_or(""))
                })
        });

        let st = self.scan.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let total = series.len();
        let episodes: u64 = series
            .iter()
            .map(|s| s.get("count").and_then(Value::as_u64).unwrap_or(0))
            .sum();
        let bytes: u64 = series
            .iter()
            .map(|s| s.get("bytes").and_then(Value::as_u64).unwrap_or(0))
            .sum();
        let age = if idx.stale {
            -1i64
        } else if idx.ts > 0.0 {
            (now_secs() as i64) - (idx.ts as i64)
        } else {
            -1
        };
        // 单次读盘派生 seen/watch/onlineWatch/seriesDone 四个视图，避免每字段各读一遍 anime.json。
        let doc = read_anime_doc(data_dir);
        json!({
            "ok": true,
            "scanning": st.running,
            "progress": st.to_json(),
            "at": idx.at,
            "age": age,
            "drives": anime::fixed_drives(),
            "total": total,
            "pending": 0,
            "episodes": episodes,
            "bytes": bytes,
            "indexed": idx.files.len(),
            "series": series,
            "seen": seen_from_doc(&doc),
            "watch": watch_from_doc(&doc),
            "onlineWatch": online_watch_from_doc(&doc),
            "seriesDone": series_done_from_doc(&doc),
            "blocked": cfg.get("animeBlocked").cloned().unwrap_or(json!([])),
            // 空态要写清"该往哪儿放"：主目录 = 下载落点，附加目录 = 只读的那几个
            "root": anime::anime_root(cfg, data_dir),
            "sources": anime::anime_sources(cfg),
            // 封面预热是 P4b 的事：给一个"闲着"的形状，前端据此决定重试节奏
            "cover": {"busy": false, "done": 0, "miss": 0, "t0": 0, "last": 0},
        })
    }
    /// 旧版兜底索引的自动重扫守卫：只在 stale、冷却期外、且配置扫描根目录至少有一个
    /// **存在且非空** 时才在后台起一次全量扫描。复用 `begin_scan` 的 `running` 去重。
    ///
    /// 为什么需要「存在且非空」：配置若指到空目录/错盘，后台空扫会把兜底保留的好文件
    /// 列表覆盖成 0 条（用户看到「文件还在、卡片又没了」）。根目录不达标时宁可不自动扫。
    fn maybe_auto_rescan(&self, idx: &AnimeIndex, cfg: &Map<String, Value>, data_dir: &Path) {
        if !idx.stale {
            return;
        }
        let roots = anime::anime_scan_roots(cfg, data_dir);
        let roots_ok = roots.iter().any(|r| {
            let p = Path::new(r);
            p.is_dir()
                && std::fs::read_dir(p)
                    .map(|mut it| it.next().is_some())
                    .unwrap_or(false)
        });
        let now = now_secs();
        let last = self.auto_ts.load(Ordering::Relaxed) as f64;
        if !anime::should_auto_rescan(idx.stale, last, now, roots_ok) {
            return;
        }
        // 已在扫描就不重复起（begin_scan 内部也会再判一次 running）。
        if self.scan.lock().unwrap_or_else(|e| e.into_inner()).running {
            return;
        }
        // 先记节流时刻再起，避免并发重复触发。
        self.auto_ts.store(now.max(0.0) as u64, Ordering::Relaxed);
        tracing::info!(roots = roots.len(), "检测到旧版动画索引，后台自动重扫升级");
        begin_scan(
            Arc::clone(&self.index),
            Arc::clone(&self.scan),
            cfg.clone(),
            data_dir.to_path_buf(),
            None,
            "自动重扫（旧版索引）",
        );
    }
    /// `GET /api/anime/resume` —— 左栏「继续观看」：合并本地与在线观看记录，按最近观看倒序。
    /// 始终以最远观看进度为准（不因回看前面集数而回退）；若最远一集已看完且存在下一集，自动推进到下一集（从头播）。
    pub fn resume_items(&self, cfg: &Map<String, Value>, data_dir: &Path, limit: usize) -> Value {
        let idx = self.index(data_dir);
        let blocked = blocked_all(cfg, data_dir);
        let loose = loose_dirs(cfg, data_dir);
        let series = anime::group(&idx.files, &blocked, &loose);
        ensure_anime_migrated(data_dir);
        let doc = read_anime_doc(data_dir);
        let scores = scores_map(data_dir);
        let seen_obj = doc.get("seen").and_then(Value::as_object);
        let watch_obj = doc.get("watch").and_then(Value::as_object);
        let mut by_key: HashMap<String, Value> = HashMap::new();
        for s in &series {
            let Some((idx_ep, a_pos, a_dur, a_done, latest_ms)) =
                pick_local_anchor(s, watch_obj, seen_obj)
            else {
                continue;
            };
            let at = iso_from_ms(latest_ms);
            let ep = &s.eps[idx_ep];
            let pos = a_pos;
            let dur = a_dur;
            let done = a_done;
            let next_ep = if done {
                s.eps.get(idx_ep + 1).filter(|n| ep.e == 0 || n.e > 0)
            } else {
                None
            };
            let bgm_sid = bgm_sid_from_dir(&s.dir)
                .max(bgm_sid_from_dir(&s.name))
                .max(cached_bgm_sid_in(&scores, &s.name));
            let kind = anime::title::parse_title(&s.name).kind;
            let item = if let Some(next) = next_ep {
                json!({
                    "online": false, "sourceKind": "local", "bgmSid": bgm_sid,
                    "dir": s.dir, "name": s.name, "path": next.path,
                    "ep": next.e, "s": next.s, "label": ep_label(next),
                    "count": s.count, "at": at, "pos": 0.0, "duration": 0.0,
                    "done": false, "nextUp": true, "fromLabel": ep_label(ep),
                })
            } else {
                json!({
                    "online": false, "sourceKind": "local", "bgmSid": bgm_sid,
                    "dir": s.dir, "name": s.name, "path": ep.path,
                    "ep": ep.e, "s": ep.s, "label": ep_label(ep),
                    "count": s.count, "at": at, "pos": pos, "duration": dur,
                    "done": done, "nextUp": false,
                })
            };
            let k = anime::identity::card_key(&s.name, &s.dir, bgm_sid, kind);
            merge_resume_item(&mut by_key, k, item);
        }

        append_online_resume(data_dir, &doc, &scores, &mut by_key);
        let hidden_obj = doc.get("resumeHidden").and_then(Value::as_object);
        let pinned_obj = doc.get("resumePinned").and_then(Value::as_object);
        let mut items: Vec<Value> = by_key
            .into_iter()
            .filter_map(|(k, mut item)| {
                let at_ms = item.get("at").map(parse_time_ms).unwrap_or(0);
                if let Some(hat) = hidden_obj.and_then(|m| m.get(&k)) {
                    let hat_ms = parse_time_ms(hat);
                    if hat_ms > 0 && hat_ms >= at_ms {
                        return None;
                    }
                }
                let pin_at = pinned_obj
                    .and_then(|m| m.get(&k))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if let Some(o) = item.as_object_mut() {
                    o.insert("pinned".into(), json!(!pin_at.is_empty()));
                    o.insert("pinAt".into(), json!(pin_at));
                }
                Some(item)
            })
            .collect();
        items.sort_by(|a, b| {
            let pa = a["pinned"].as_bool().unwrap_or(false);
            let pb = b["pinned"].as_bool().unwrap_or(false);
            pb.cmp(&pa).then_with(|| {
                let am = a.get("at").map(parse_time_ms).unwrap_or(0);
                let bm = b.get("at").map(parse_time_ms).unwrap_or(0);
                bm.cmp(&am)
            })
        });
        items.truncate(limit.max(1));
        json!({"ok": true, "items": items})
    }
    /// `POST /api/anime/progress/manage` —— 手动管理「继续观看」进度（自定义已看到第几集 / 全看 / 置顶 / 移出 / 重置）。
    pub fn manage_watch_progress(
        &self,
        cfg: &Map<String, Value>,
        data_dir: &Path,
        body: &Map<String, Value>,
    ) -> Value {
        let action = body.get("action").and_then(Value::as_str).unwrap_or("").trim();
        const KNOWN: &[&str] = &[
            "set_finished_many", "pin", "hide", "unhide", "reset", "set_finished", "set_ep",
            "mark_all",
        ];
        if !KNOWN.contains(&action) {
            return json!({"ok": false, "error": "不支持的操作类型"});
        }
        let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
        let dir = body.get("dir").and_then(Value::as_str).unwrap_or("").trim();
        let body_bgm = body.get("bgmSid").and_then(|v| v.as_u64()).filter(|&x| x > 0).unwrap_or(0);
        let bgm_sid = body_bgm.max(bgm_sid_from_dir(dir)).max(bgm_sid_from_dir(name));
        let kind = anime::title::parse_title(name).kind;
        let computed_key = if !name.is_empty() || !dir.is_empty() {
            anime::identity::card_key(name, dir, bgm_sid, kind)
        } else {
            String::new()
        };
        // PKG-08：请求体显式传 key 时优先命中现有桶（对合并卡操作不会找错桶），匹不到再回落 name/dir 算出的 card_key。
        let key_hit = {
            let probe = read_anime_doc(data_dir);
            body.get("key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .filter(|bk| {
                    ["onlineWatch", "seriesDone", "resumeHidden", "resumePinned"]
                        .iter()
                        .any(|f| {
                            probe
                                .get(*f)
                                .and_then(Value::as_object)
                                .map(|m| m.contains_key(*bk))
                                .unwrap_or(false)
                        })
                })
                .map(str::to_string)
        };
        // 显式 key 未命中现有桶但请求没给 name/dir 时，直接以该 key 作卡 key；否则回落 computed_key。
        let skey = key_hit.unwrap_or_else(|| {
            if computed_key.is_empty() {
                body.get("key")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string()
            } else {
                computed_key.clone()
            }
        });
        if action != "set_finished_many" && skey.is_empty() {
            return json!({"ok": false, "error": "缺少番剧标识"});
        }
        let idx = self.index(data_dir);
        let blocked = blocked_all(cfg, data_dir);
        let loose = loose_dirs(cfg, data_dir);
        // DS-11：本地系列只按 dir 完全相等命中，绝不因 name_key 撞名误清同键另一侧。
        let local_ser = if !dir.is_empty() {
            anime::group(&idx.files, &blocked, &loose).into_iter().find(|s| {
                anime::norm_key(&s.dir) == anime::norm_key(dir)
            })
        } else {
            None
        };
        let recs = online_records(data_dir);
        let at = iso_now();
        // 同一把 per-store 写锁内：迁移(幂等) → 严格读 → 改 → 原子写；Io/Corrupt 时 Err 绝不覆盖真账本。
        let res = with_anime_write(data_dir, |root| {
            if action == "reset" || action == "set_finished_many" {
                if let Err(e) = backup_anime_pre(data_dir, action) {
                    return json!({"ok": false, "error": format!("备份 anime.json 失败，已中止 {action}: {e}")});
                }
            }
            migrate_anime_root(root, &recs);
            let mut doc_val = Value::Object(root.clone());
            let out = match action {
                "set_finished_many" => apply_finished_many_action(&mut doc_val, body, &at),
                "pin" => apply_pin_action(&mut doc_val, &skey, &at),
                "hide" => apply_hide_action(&mut doc_val, &skey, &at),
                "unhide" => apply_unhide_action(&mut doc_val, &skey),
                "reset" => apply_reset_action(
                    &mut doc_val,
                    &skey,
                    local_ser.as_ref(),
                    reset_scope(body, "online"),
                ),
                "set_finished" => apply_finished_action(&mut doc_val, &skey, body, &at),
                "set_ep" | "mark_all" => apply_set_ep_action(
                    &mut doc_val,
                    &skey,
                    action == "mark_all",
                    body,
                    local_ser.as_ref(),
                    &at,
                ),
                _ => json!({"ok": false, "error": "不支持的操作类型"}),
            };
            if let Value::Object(m) = doc_val {
                *root = m;
            }
            out
        });
        match res {
            Ok(v) => v,
            Err(e) => e.to_error_json(),
        }
    }
}

/// 本地系列主锚点选取（PL-03 / 02 §D）：返回 `(ep_idx, pos, dur, done, latest_ms)`。
/// 不能只看「有 at 的最大集号」：前一集已看但未完成、新集只有 0:06 这类低于阈值的小进度时保持前一集；
/// 只有新集已完播 / 达到 max(60s, 5%·dur) / 前一集已完播 / 新集仅为「看过」而前集毫无进度时才推进。
fn pick_local_anchor(
    s: &anime::Series,
    watch_obj: Option<&Map<String, Value>>,
    seen_obj: Option<&Map<String, Value>>,
) -> Option<(usize, f64, f64, bool, i64)> {
    let mut anchor: Option<(usize, f64, f64, bool)> = None;
    let mut latest_ms = 0i64;
    for (i, ep) in s.eps.iter().enumerate() {
        let w = watch_obj.and_then(|m| get_path_entry(m, &ep.path));
        let w_ms = w.and_then(|v| v.get("at")).map(parse_time_ms).unwrap_or(0);
        let s_ms = seen_obj
            .and_then(|m| get_path_entry(m, &ep.path))
            .map(parse_time_ms)
            .unwrap_or(0);
        let at_ms = w_ms.max(s_ms);
        if at_ms <= 0 {
            continue;
        }
        if at_ms > latest_ms {
            latest_ms = at_ms;
        }
        let pos = w.and_then(|v| v.get("pos")).and_then(Value::as_f64).unwrap_or(0.0);
        let dur = w.and_then(|v| v.get("duration")).and_then(Value::as_f64).unwrap_or(0.0);
        let done = w.and_then(|v| v.get("done")).and_then(Value::as_bool).unwrap_or(false)
            || is_ep_done(pos, dur, false);
        let has_watch = w.is_some();
        match anchor {
            None => anchor = Some((i, pos, dur, done)),
            Some((ai, ap, ad, adone)) => {
                let a_no = s.eps[ai].e;
                let no = ep.e;
                if no > a_no {
                    let threshold = if dur > 0.0 { 60.0f64.max(0.05 * dur) } else { 60.0 };
                    let seen_only = !has_watch || (pos <= 0.0 && dur <= 0.0 && !done);
                    let anchor_progress = ap > 0.0 || ad > 0.0;
                    if done || adone || pos >= threshold || (seen_only && !anchor_progress) {
                        anchor = Some((i, pos, dur, done));
                    }
                } else if no == a_no {
                    anchor = Some((ai, ap.max(pos), if dur > 0.0 { dur } else { ad }, adone || done));
                }
            }
        }
    }
    if latest_ms <= 0 {
        return None;
    }
    let (idx_ep, pos, dur, done) = anchor?;
    Some((idx_ep, pos, dur, done, latest_ms))
}

impl AnimeService {
    /// `POST /api/anime/scan`：起后台扫描；已经在扫就直接回当前进度。
    pub fn start_scan(
        self: &Arc<Self>,
        cfg: Map<String, Value>,
        data_dir: PathBuf,
        roots: Option<Vec<String>>,
        why: &str,
    ) -> Value {
        begin_scan(
            Arc::clone(&self.index),
            Arc::clone(&self.scan),
            cfg,
            data_dir,
            roots,
            why,
        )
    }
}

/// 扫描进行中收到的后续扫描请求（定向 roots 集，去重有序）。
/// 当前 worker 每跑完一轮就把它取走继续扫，绝不丢请求、也不起第二个并行扫描线程。
static PENDING_SCAN_ROOTS: Mutex<std::collections::BTreeSet<String>> =
    Mutex::new(std::collections::BTreeSet::new());

/// 把新请求的 roots 并入待扫集合（并集去重：排队里的不重复加，已有的不丢）。
pub(crate) fn pending_merge(roots: &[String]) -> Vec<String> {
    let mut pend = PENDING_SCAN_ROOTS.lock().unwrap_or_else(|e| e.into_inner());
    for r in roots {
        pend.insert(r.clone());
    }
    pend.iter().cloned().collect()
}

/// 取出并清空待扫集合（给 worker 线程用）。
pub(crate) fn pending_take() -> Vec<String> {
    let mut pend = PENDING_SCAN_ROOTS.lock().unwrap_or_else(|e| e.into_inner());
    std::mem::take(&mut *pend).into_iter().collect()
}

/// 起一次后台扫描的共用入口（手动重扫与旧版索引自动重扫都走这里）。
///
/// 通过独立的 `Arc<Mutex<..>>` 共享状态（而不是 `Arc<Self>`），这样 `list_payload(&self)`
/// 也能在后台起扫描：`anime_online` 等处的既有测试用**非 `Arc`** 的 `AnimeService`
/// 调 `list_payload`，无法把它的接收者改成 `&Arc<Self>`。
pub(super) fn begin_scan(
    index: Arc<Mutex<Option<Arc<AnimeIndex>>>>,
    scan: Arc<Mutex<ScanState>>,
    cfg: Map<String, Value>,
    data_dir: PathBuf,
    roots: Option<Vec<String>>,
    why: &str,
) -> Value {
    // 先把定向 roots 规范化（去空白、只留真实目录），running 分支入队与 start 分支复用它。
    let carried: Vec<String> = roots
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty() && Path::new(r).is_dir())
        .collect();

    // 关键：**同一把 scan 锁内**完成「判 running + 入队 / 置 running=true」的原子决策。
    // 绝不允许先读 st.running、放锁、再入队或再置 running——那会把「worker 检查完 pending
    // 为空但还没置 running=false」窗口里进来的新请求丢掉，或让两个 begin_scan 并发起双 worker。
    let (mut roots, mut targeted) = {
        let mut st = scan.lock().unwrap_or_else(|e| e.into_inner());
        if st.running {
            // 已在扫：定向 roots 并入待扫集合；worker 跑完本轮会在同一把锁里 pending_take 继续。
            // 全量 roots（None）沿用「已在扫就回当前进度」的老语义。
            if !carried.is_empty() {
                pending_merge(&carried);
            }
            return st.to_json();
        }
        // 范围只由配置决定：主目录 + 附加目录，**不再回落到全盘扫**。
        // 显式给了 roots = 定向扫描（刚下完一部）：只替换这几棵目录的条目。
        let targeted = roots.as_ref().map(|r| !r.is_empty()).unwrap_or(false);
        let mut rv: Vec<String> = roots
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| anime::anime_scan_roots(&cfg, &data_dir));
        rv.retain(|r| Path::new(r).is_dir());
        if rv.is_empty() {
            st.error = "没有可扫描的目录：设置页「动画主目录」不存在，也没加附加目录".into();
            return st.to_json();
        }
        // 置 running=true 与上面的 running 判定在同一把锁内原子完成，杜绝双 worker。
        st.running = true;
        st.t0 = now_secs();
        st.dirs = 0;
        st.found = 0;
        st.drive.clear();
        st.drive_i = 0;
        st.drive_n = rv.len();
        st.error.clear();
        (rv, targeted)
    };
    tracing::info!(why, drives = roots.len(), "动画库开始扫描");

    let index_path = AnimeService::index_path(&data_dir);
    let scan_w = Arc::clone(&scan);
    let index_w = Arc::clone(&index);
    std::thread::spawn(move || {
        scan_worker(scan_w, index_w, cfg, data_dir, roots, targeted, index_path);
    });
    scan.lock().unwrap_or_else(|e| e.into_inner()).to_json()
}

/// 后台扫描 worker 主体：分波多线程 walk、逐波落索引、消化排队进来的定向 roots。
fn scan_worker(
    scan_w: Arc<Mutex<ScanState>>,
    index_w: Arc<Mutex<Option<Arc<AnimeIndex>>>>,
    cfg: Map<String, Value>,
    data_dir: PathBuf,
    mut roots: Vec<String>,
    mut targeted: bool,
    index_path: PathBuf,
) {
    // walk_dir 的 blocked 传空切片：index 收录磁盘全部文件（否则回收站目录的文件不进索引，放出后无剧集无封面）。
    // 显示层仍由 list_payload 的统一回收站集合过滤，回收站里的番照样不显示；loose 原逻辑不动。
    let loose = loose_dirs(&cfg, &data_dir);
    let found = Arc::new(AtomicUsize::new(0));
    let dirs = Arc::new(AtomicUsize::new(0));
    let mut all: Vec<AnimeFile> = Vec::new();
    let mut err = String::new();

    // 一块盘一个线程（最多 4）；分波跑，一波结束就落一次索引（中途关软件不至于全丢）。
    // 外层 loop：扫完一轮先取排队进来的定向 roots，有就接着扫（在途 worker 自己消化，
    // 不再起新线程）；排队集合空着才把 running 落下并退出。
    loop {
        for (wave_no, wave) in roots.chunks(4).enumerate() {
            {
                let mut st = scan_w.lock().unwrap_or_else(|e| e.into_inner());
                st.drive = wave.join(" / ");
            }
            let got: Vec<Vec<AnimeFile>> = std::thread::scope(|sc| {
                let mut handles = Vec::new();
                for r in wave {
                    let loose = loose.clone();
                    let found = Arc::clone(&found);
                    let dirs = Arc::clone(&dirs);
                    handles.push(sc.spawn(move || {
                        let mut out = Vec::new();
                        anime::walk_dir(
                            Path::new(r),
                            &[] as &[String],
                            &loose,
                            &|| false,
                            &mut |f| {
                                found.fetch_add(1, Ordering::Relaxed);
                                out.push(f);
                            },
                            &mut || {
                                dirs.fetch_add(1, Ordering::Relaxed);
                            },
                        );
                        out
                    }));
                }
                handles
                    .into_iter()
                    .filter_map(|h| h.join().ok())
                    .collect()
            });
            for one in got {
                all.extend(one);
            }
            let done = wave_no * 4 + wave.len();
            {
                let mut st = scan_w.lock().unwrap_or_else(|e| e.into_inner());
                st.drive_i = done;
                st.found = found.load(Ordering::Relaxed);
                st.dirs = dirs.load(Ordering::Relaxed);
            }
            match save_scan_index(&index_path, &roots, &all, targeted) {
                Ok(doc) => {
                    *index_w.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(Arc::new(AnimeIndex { stale: false, ..doc }))
                }
                Err(e) => {
                    err = format!("索引落盘失败：{e}");
                    tracing::warn!(error = %e, "动画索引落盘失败");
                }
            }
        }
        // 本轮扫完：有排队进来的定向 roots 就续扫（带锁取走，避免与 begin_scan 竞态）。
        let mut st = scan_w.lock().unwrap_or_else(|e| e.into_inner());
        let next = pending_take();
        if !next.is_empty() {
            let roots_dir: Vec<String> =
                next.into_iter().filter(|r| Path::new(&r).is_dir()).collect();
            if !roots_dir.is_empty() {
                roots = roots_dir;
                targeted = true;
                st.running = true;
                st.t0 = now_secs();
                st.dirs = 0;
                st.found = 0;
                st.drive.clear();
                st.drive_i = 0;
                st.drive_n = roots.len();
                st.error.clear();
                all.clear();
                err.clear();
                found.store(0, Ordering::Relaxed);
                dirs.store(0, Ordering::Relaxed);
                drop(st);
                tracing::info!(drives = roots.len(), "动画库继续扫描排队的目录");
                continue;
            }
        }
        // 排队集合已空且 running 在同把锁下落下：新请求要么看到 running 来不及插队，
        // 要么被 pending_merge 写进集合后 worker 已退出——下次 begin_scan 会重新拉起。
        st.running = false;
        st.found = found.load(Ordering::Relaxed);
        st.dirs = dirs.load(Ordering::Relaxed);
        st.error = err;
        break;
    }
    tracing::info!(files = found.load(Ordering::Relaxed), dirs = dirs.load(Ordering::Relaxed), "动画库扫描结束");
}


/// 扫描结果落盘。定向扫描（刚下完一部）只替换**这次范围**里的条目，
/// 其余原样保留 —— 索引是整份重写的，不合并就把别的番冲没了。
pub(super) fn save_scan_index(
    path: &Path,
    roots: &[String],
    all: &[AnimeFile],
    targeted: bool,
) -> std::io::Result<AnimeIndex> {
    if !targeted {
        return anime::save_index(path, all);
    }
    let mut out = all.to_vec();
    for f in anime::load_index(path).files {
        if !anime::under(&f.path, roots) {
            out.push(f);
        }
    }
    anime::save_index(path, &out)
}

/// 要排除的目录 = 用户手动屏蔽的 + **程序自己的 data 目录**。
///
/// data 下是我们自己的缓存（在线播放/BT 落点），索引里可能还存着老路径，
/// 所以列表组装时也要过一遍，不能只靠下次重扫。
/// 本地文件过滤用：已剔除磁盘上不存在的残留路径（读侧清理，不改写 config）。
pub fn blocked_all(cfg: &Map<String, Value>, data_dir: &Path) -> Vec<String> {
    // 显示层过滤真相 = 统一回收站集合（Store 非 manga 条目 ∪ cfg.animeBlocked 规范化字符串）。
    // 再并上程序自己的 data 目录，防止旧索引里 data 下的缓存老路径混进列表。
    let mut out = crate::recycle_store::trashed_paths(data_dir, cfg);
    out.push(data_dir.to_string_lossy().to_string());
    out
}

/// 需要「原始列表」的场景（如在线卡隐藏）：保留不存在的虚拟路径
/// —— 在线卡目录本来就不落盘，不能按「是否存在」过滤，否则隐藏会失效。
pub fn blocked_all_raw(cfg: &Map<String, Value>, data_dir: &Path) -> Vec<String> {
    let mut out = blocked_dirs_raw(cfg);
    out.push(data_dir.to_string_lossy().to_string());
    out
}

pub fn blocked_dirs(cfg: &Map<String, Value>) -> Vec<String> {
    // 读侧生效清理：磁盘上已不存在的残留路径不再参与本地 under 过滤，被外部脚本
    // 塞进来的死路径不再干扰；只影响内存过滤集合，**不改写** config.json。
    blocked_dirs_raw(cfg)
        .into_iter()
        .filter(|s| std::path::Path::new(s).exists())
        .collect()
}

pub fn blocked_dirs_raw(cfg: &Map<String, Value>) -> Vec<String> {
    cfg.get("animeBlocked")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 「根目录」集合：主目录 + 附加目录 + 各固定盘根。
///
/// 直接落在这里的散装视频是在线播放的缓存，不构成一部番。
pub fn loose_dirs(cfg: &Map<String, Value>, data_dir: &Path) -> Vec<String> {
    let mut out = anime::anime_scan_roots(cfg, data_dir);
    out.extend(anime::fixed_drives());
    out
}

