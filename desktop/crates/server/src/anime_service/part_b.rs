use super::*;

/// 目录比较用的归一形状（斜杠统一 + 小写 + 去尾分隔符），不碰文件系统。
pub(super) fn norm_path_cmp(p: &str) -> String {
    p.trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

/// 「只在线上看」的卡片（`anime_online.json`）。
///
/// 已经下载过的同名番不重复出卡：本地那张才是准的。
pub(super) fn online_cards(cfg: &Map<String, Value>, data_dir: &Path, series: &[Value]) -> Vec<Value> {
    let records = online_records(data_dir);
    if records.is_empty() {
        return Vec::new();
    }
    // 在线卡落到主目录（和真实下载同一个地方），不再读 animeDlPath
    let root = anime::anime_root(cfg, data_dir);
    // 在线卡目录是虚拟的（不落盘），隐藏判定必须用「原始」屏蔽表，不能用剔除
    // 不存在路径后的本地过滤列表，否则在线卡隐藏会失效。
    // 在线卡隐藏集合 = 原始屏蔽表（含 data 目录，保留原隐藏口径）∪ 统一回收站集合。
    // 两边都过 norm_path_cmp 归一后比较，既保证原来能隐藏的在线卡 100% 仍隐藏，
    // 又让 Store 里的 online 记录（回收站条目）也能把同名在线卡藏起来。
    let mut blocked: Vec<String> = blocked_all_raw(cfg, data_dir)
        .iter()
        .map(|x| norm_path_cmp(x))
        .collect();
    blocked.extend(
        crate::recycle_store::trashed_paths(data_dir, cfg)
            .iter()
            .map(|x| norm_path_cmp(x)),
    );
    let mut have: Vec<String> = series
        .iter()
        .map(|s| anime::name_key(s.get("name").and_then(Value::as_str).unwrap_or("")))
        .collect();
    for s in series {
        let base = Path::new(s.get("dir").and_then(Value::as_str).unwrap_or(""))
            .file_name()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_default();
        have.push(anime::name_key(&base));
    }
    let mut extra = Vec::new();
    for (_, r) in records {
        let name = r
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if name.is_empty() || have.contains(&anime::name_key(&name)) {
            continue;
        }
        let folder = {
            let f = anime::safe_folder(&name);
            if f.is_empty() { name.clone() } else { f }
        };
        let dir = if root.is_empty() {
            String::new()
        } else {
            Path::new(&root)
                .join(&folder)
                .to_string_lossy()
                .replace('/', "\\")
        };
        /* 「隐藏（文件保留）」记的是这张卡的目录：在线卡没有本地文件，不滤的话
           藏了也马上回来（用户实测删过几次卡片还在）。 */
        if !blocked.is_empty() && blocked.contains(&norm_path_cmp(&dir)) {
            continue;
        }
        extra.push(json!({
            "dir": dir,
            "folder": folder,
            "name": name,
            "tag": "",
            "count": r.get("eps").and_then(Value::as_u64).unwrap_or(0),
            "bytes": 0,
            "latest": r.get("ts").and_then(Value::as_f64).unwrap_or(0.0),
            "eps": [],
            "online": true,
            "sid": r.get("sid").and_then(Value::as_str).unwrap_or(""),
            "source": r.get("source").and_then(Value::as_str).unwrap_or(""),
            "cover": r.get("cover").and_then(Value::as_str).unwrap_or(""),
            "year": r.get("year").and_then(Value::as_str).unwrap_or(""),
            "kind": r.get("kind").and_then(Value::as_str).unwrap_or(""),
            "status": r.get("status").and_then(Value::as_str).unwrap_or(""),
            "desc": r.get("desc").and_then(Value::as_str).unwrap_or(""),
            "seenLabel": r.get("seen").and_then(Value::as_str).unwrap_or(""),
            "sites": [],
            "score": 0,
        }));
    }
    extra
}

/// `data/anime_online.json` 的 `{items: {...}}`（读不到就当没有）。
pub(super) fn online_records(data_dir: &Path) -> Vec<(String, Value)> {
    let Ok(raw) = std::fs::read(data_dir.join("anime_online.json")) else {
        return Vec::new();
    };
    let Ok(doc) = serde_json::from_slice::<Value>(&raw) else {
        return Vec::new();
    };
    doc.get("items")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .map(|(k, v)| {
                    let mut row = v.clone();
                    // 老记录没有 source：按封面域名补一次（只补内存，不回写文件）。
                    let missing = row
                        .get("source")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().is_empty())
                        .unwrap_or(true);
                    if missing {
                        let cover = row.get("cover").and_then(Value::as_str).unwrap_or("");
                        let src = crate::onsrc_sites::source_of_cover(cover);
                        if !src.is_empty() {
                            if let Some(o) = row.as_object_mut() {
                                o.insert("source".into(), json!(src));
                            }
                        }
                    }
                    (k.clone(), row)
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn ep_label(ep: &anime::Episode) -> String {
    if ep.s > 0 && ep.e > 0 {
        format!("S{:02}E{:02}", ep.s, ep.e)
    } else if ep.e > 0 {
        format!("第 {} 集", ep.e)
    } else {
        "—".to_string()
    }
}

/// 按非 0 `bgmSid` 合并重复卡（纯函数、零 IO，便于单测）：
/// - 有本地文件的卡（非 online 且 eps 非空）优先作主卡：吸收同 sid 在线卡的
///   `source`/`sid`/`cover`/元信息，并把在线来源记进 `sites`；不再保留同 sid 的在线重复卡。
/// - 无本地卡时，多张同 sid 纯在线卡合并成一张主卡（优选有封面/信息全的）。
/// - `bgmSid` 为 0/空的卡完全不参与 ID 合并（保留原有名字匹配逻辑，不误并）。
///
/// 必须在 `scores.attach`（按番名挂 `bgmSid`）之后调用，见 `anime_api::get_list`。
pub fn merge_series_by_bgm(series: &mut Vec<Value>) {
    let sid_of = |v: &Value| -> u64 {
        v.get("bgmSid")
            .and_then(Value::as_u64)
            .filter(|&x| x > 0)
            .unwrap_or(0)
    };
    let is_local = |v: &Value| -> bool {
        let online = v.get("online").and_then(Value::as_bool).unwrap_or(false);
        let has_eps = v
            .get("eps")
            .and_then(Value::as_array)
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        !online && has_eps
    };
    let has_cover = |v: &Value| -> bool {
        v.get("cover")
            .and_then(Value::as_str)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    };
    let mut by_sid: HashMap<u64, Vec<usize>> = HashMap::new();
    for (i, s) in series.iter().enumerate() {
        let sid = sid_of(s);
        if sid > 0 {
            by_sid.entry(sid).or_default().push(i);
        }
    }
    let mut drop = vec![false; series.len()];
    for idxs in by_sid.values() {
        if idxs.len() < 2 {
            continue;
        }
        // 主卡选择：本地卡 > 有封面的在线卡 > 第一张。
        let primary = idxs
            .iter()
            .copied()
            .find(|&i| is_local(&series[i]))
            .or_else(|| idxs.iter().copied().find(|&i| has_cover(&series[i])))
            .unwrap_or(idxs[0]);
        for &j in idxs {
            if j == primary {
                continue;
            }
            let donor = series[j].clone();
            merge_card_into(&mut series[primary], &donor);
            drop[j] = true;
        }
    }
    let mut i = 0usize;
    series.retain(|_| {
        let keep = !drop[i];
        i += 1;
        keep
    });
}

/// 把 `donor` 卡的信息并入 `dst`：补全缺失的标量字段 + 把来源记进 `sites`（去重）。
fn merge_card_into(dst: &mut Value, donor: &Value) {
    let gs = |v: &Value, k: &str| -> String {
        v.get(k)
            .and_then(Value::as_str)
            .map(|x| x.trim().to_string())
            .unwrap_or_default()
    };
    let d_source = gs(donor, "source");
    let d_sid = gs(donor, "sid");
    let d_cover = gs(donor, "cover");
    let d_year = gs(donor, "year");
    let d_kind = gs(donor, "kind");
    let d_status = gs(donor, "status");
    let d_desc = gs(donor, "desc");
    let d_seen = gs(donor, "seenLabel");
    let Some(o) = dst.as_object_mut() else { return };
    let empty = |o: &Map<String, Value>, k: &str| -> bool {
        o.get(k)
            .and_then(Value::as_str)
            .map(|x| x.trim().is_empty())
            .unwrap_or(true)
    };
    let mut fills: Vec<(&str, &str)> = Vec::new();
    if empty(o, "source") && !d_source.is_empty() {
        fills.push(("source", &d_source));
    }
    if empty(o, "sid") && !d_sid.is_empty() {
        fills.push(("sid", &d_sid));
    }
    // 本地卡主封面保持由本地 `/api/anime/cover` 决定，远程封面单独记 `onlineCover`（供详情/在线源使用），
    // 避免前端看到 cover 非空改走远程 pic 代理导致本地卡显示错图/防盗链破图。
    let dst_is_local = o.get("online").and_then(Value::as_bool).unwrap_or(false) == false
        && o.get("eps").and_then(Value::as_array).map(|a| !a.is_empty()).unwrap_or(false);
    if dst_is_local {
        if empty(o, "onlineCover") && !d_cover.is_empty() {
            fills.push(("onlineCover", &d_cover));
        }
    } else if empty(o, "cover") && !d_cover.is_empty() {
        fills.push(("cover", &d_cover));
    }
    if empty(o, "year") && !d_year.is_empty() {
        fills.push(("year", &d_year));
    }
    if empty(o, "kind") && !d_kind.is_empty() {
        fills.push(("kind", &d_kind));
    }
    if empty(o, "status") && !d_status.is_empty() {
        fills.push(("status", &d_status));
    }
    if empty(o, "desc") && !d_desc.is_empty() {
        fills.push(("desc", &d_desc));
    }
    if empty(o, "seenLabel") && !d_seen.is_empty() {
        fills.push(("seenLabel", &d_seen));
    }
    for (k, v) in fills {
        o.insert(k.to_string(), json!(v));
    }
    // score/bgmSid 数值字段：主卡缺失（<=0）时继承 donor 的有效值，避免合并丢了评分。
    if o.get("score").and_then(Value::as_f64).unwrap_or(0.0) <= 0.0 {
        if let Some(sc) = donor.get("score").and_then(Value::as_f64).filter(|&v| v > 0.0) {
            o.insert("score".into(), json!(sc));
        }
    }
    if o.get("bgmSid").and_then(Value::as_u64).unwrap_or(0) == 0 {
        if let Some(sid) = donor.get("bgmSid").and_then(Value::as_u64).filter(|&v| v > 0) {
            o.insert("bgmSid".into(), json!(sid));
        }
    }
    // sites 保持数组契约：元素 {source, sid}，详情页来源列表据此反映多源。
    if !o.get("sites").map(|v| v.is_array()).unwrap_or(false) {
        o.insert("sites".into(), json!([]));
    }
    let p_source = o
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let p_sid = o
        .get("sid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let mut entries: Vec<(String, String)> = Vec::new();
    if !p_source.is_empty() || !p_sid.is_empty() {
        entries.push((p_source, p_sid));
    }
    if !d_source.is_empty() || !d_sid.is_empty() {
        entries.push((d_source, d_sid));
    }
    if let Some(arr) = o.get_mut("sites").and_then(Value::as_array_mut) {
        for (src, sid) in entries {
            let dup = arr.iter().any(|e| {
                e.get("source").and_then(Value::as_str).unwrap_or("") == src
                    && e.get("sid").and_then(Value::as_str).unwrap_or("") == sid
            });
            if !dup {
                arr.push(json!({"source": src, "sid": sid}));
            }
        }
    }
}

#[cfg(test)]
mod merge_bgm_tests {
    use super::*;
    use serde_json::json;

    fn eps14() -> Value {
        Value::Array(
            (1..=14)
                .map(|e| json!({"e": e, "s": 0, "path": format!("F:\\AAA\\无职\\ep{}.mkv", e)}))
                .collect(),
        )
    }

    #[test]
    fn local_card_absorbs_online_card_by_bgm_sid() {
        let mut series = vec![
            json!({
                "name": "无职转生 第三季", "dir": "F:\\AAA动漫集散地\\无职转生 第三季",
                "online": Value::Null, "count": 14, "cover": Value::Null,
                "eps": eps14(), "bgmSid": 501963, "sites": []
            }),
            json!({
                "name": "无职转生Ⅲ 到了异世界就拿出真本事",
                "dir": "D:\\dl\\无职", "online": true, "count": 14,
                "cover": "https://www.akianime.cc/upload/a.jpg",
                "eps": [], "bgmSid": 501963, "source": "girigiri", "sid": "27119", "sites": []
            }),
        ];
        merge_series_by_bgm(&mut series);
        assert_eq!(series.len(), 1, "同 bgmSid 的本地+在线应合并为 1 张");
        let c = &series[0];
        assert_eq!(c["bgmSid"].as_u64(), Some(501963));
        assert_eq!(c["eps"].as_array().unwrap().len(), 14, "本地 14 集必须保留");
        assert_eq!(
            c["dir"].as_str(),
            Some("F:\\AAA动漫集散地\\无职转生 第三季"),
            "保留本地目录"
        );
        assert_eq!(c["cover"].as_str(), None, "本地卡主封面保持走本地封面接口，不被远程图 URL 顶掉");
        assert_eq!(
            c["onlineCover"].as_str(),
            Some("https://www.akianime.cc/upload/a.jpg"),
            "在线封面保留到 onlineCover 备用"
        );
        assert_eq!(c["source"].as_str(), Some("girigiri"), "在线来源并入");
        assert_eq!(c["sid"].as_str(), Some("27119"));
        assert!(!c["sites"].as_array().unwrap().is_empty(), "在线来源记进 sites");
        assert_ne!(c["online"].as_bool(), Some(true), "仍是本地卡，详情页显示已下载");
    }

    #[test]
    fn online_dupes_collapse_but_zero_sid_cards_stay() {
        let mut series = vec![
            json!({"name":"a1","online":true,"bgmSid":470660,"source":"modu","sid":"1","cover":"https://www.mdzypic.com/1.jpg","eps":[],"sites":[]}),
            json!({"name":"a2","online":true,"bgmSid":470660,"source":"anime7","sid":"2","cover":"https://ani7.b-cdn.net/2.jpg","eps":[],"sites":[]}),
            json!({"name":"a3","online":true,"bgmSid":470660,"source":"x","sid":"3","cover":"","eps":[],"sites":[]}),
            json!({"name":"no1","online":true,"bgmSid":0,"cover":"","sites":[]}),
            json!({"name":"no2","online":true,"bgmSid":0,"cover":"","sites":[]}),
        ];
        merge_series_by_bgm(&mut series);
        let n470 = series
            .iter()
            .filter(|s| s["bgmSid"].as_u64() == Some(470660))
            .count();
        assert_eq!(n470, 1, "3 张同 bgmSid 在线卡应并成 1 张");
        let zero = series
            .iter()
            .filter(|s| s.get("bgmSid").and_then(Value::as_u64).unwrap_or(0) == 0)
            .count();
        assert_eq!(zero, 2, "bgmSid=0 的卡不得被错并");
        assert_eq!(series.len(), 3);
        let prim = series
            .iter()
            .find(|s| s["bgmSid"].as_u64() == Some(470660))
            .unwrap();
        assert!(
            !prim["cover"].as_str().unwrap_or("").is_empty(),
            "主卡须有可加载封面"
        );
        assert!(
            prim["sites"].as_array().unwrap().len() >= 2,
            "其余来源并入 sites"
        );
    }
}

/// `anime.json` 读取三态：区分「首次运行(NotFound)」与「瞬时 IO / 真损坏」。
/// 止血核心：只有 NotFound 才允许以空文档起步并落盘；Io/Corrupt 一律拒绝回写。
#[derive(Debug)]
pub(crate) enum ReadErr {
    NotFound,
    Io(std::io::Error),
    Corrupt(String),
}

impl ReadErr {
    /// 转成上层 HTTP handler 直接返回的 `{ok:false, error}`。
    pub(crate) fn to_error_json(&self) -> Value {
        match self {
            ReadErr::NotFound => json!({ "ok": false, "error": "anime.json 不存在" }),
            ReadErr::Io(e) => json!({ "ok": false, "error": format!("读 anime.json 失败(瞬时): {e}") }),
            ReadErr::Corrupt(r) => {
                json!({ "ok": false, "error": format!("anime.json 损坏已隔离，拒绝覆盖: {r}") })
            }
        }
    }
}

fn anime_path(data_dir: &Path) -> PathBuf {
    data_dir.join("anime.json")
}

/// 严格读（无锁、无副作用）：只把 ENOENT 当 NotFound；存在但读失败经 3×80ms 重试仍失败→Io；
/// 能读到但解析失败/顶层非 object→Corrupt。**不隔离**（隔离由带锁写路径二次确认后统一做）。
pub(super) fn read_anime_doc_strict(data_dir: &Path) -> Result<Value, ReadErr> {
    let path = anime_path(data_dir);
    if !path.is_file() {
        return Err(ReadErr::NotFound);
    }
    let mut last: Option<std::io::Error> = None;
    let mut raw: Option<Vec<u8>> = None;
    for attempt in 0..3u32 {
        match std::fs::read(&path) {
            Ok(b) => {
                raw = Some(b);
                break;
            }
            Err(e) => {
                last = Some(e);
                if attempt + 1 < 3 {
                    std::thread::sleep(std::time::Duration::from_millis(80));
                }
            }
        }
    }
    let raw = match raw {
        Some(b) => b,
        None => {
            return Err(ReadErr::Io(last.unwrap_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::Other, "read failed")
            })))
        }
    };
    match serde_json::from_slice::<Value>(&raw) {
        Ok(v @ Value::Object(_)) => Ok(v),
        Ok(_) => Err(ReadErr::Corrupt("顶层非 object".into())),
        Err(e) => Err(ReadErr::Corrupt(e.to_string())),
    }
}

/// per-store 写锁（按 data_dir 分桶，进程内 OnceLock 注册表）。poison 安全恢复，不 panic。
fn anime_lock(data_dir: &Path) -> Arc<Mutex<()>> {
    use std::sync::OnceLock;
    static REG: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let reg = REG.get_or_init(|| Mutex::new(HashMap::new()));
    let mut m = reg.lock().unwrap_or_else(|e| e.into_inner());
    m.entry(data_dir.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// 带锁写路径用：严格读，NotFound→空；Corrupt 二次确认(100ms)后仍坏才隔离(带字节副本)并返回错误；
/// Io 直接返回错误、不隔离、不回写。
fn read_or_quarantine(data_dir: &Path) -> Result<Value, ReadErr> {
    match read_anime_doc_strict(data_dir) {
        Ok(v) => Ok(v),
        Err(ReadErr::NotFound) => Ok(json!({})),
        Err(ReadErr::Io(e)) => Err(ReadErr::Io(e)),
        Err(ReadErr::Corrupt(reason)) => {
            std::thread::sleep(std::time::Duration::from_millis(100));
            match read_anime_doc_strict(data_dir) {
                Ok(v) => Ok(v),
                Err(ReadErr::NotFound) => Ok(json!({})),
                Err(ReadErr::Io(e)) => Err(ReadErr::Io(e)),
                Err(ReadErr::Corrupt(_)) => {
                    let dest = mh_core::atomic::quarantine_corrupt(&anime_path(data_dir));
                    let q = dest
                        .map(|p| mh_core::atomic::file_name(&p))
                        .unwrap_or_default();
                    tracing::error!(reason = %reason, quarantine = %q, "anime.json 损坏，已隔离并拒绝覆盖");
                    Err(ReadErr::Corrupt(format!("{reason}; 已隔离={q}")))
                }
            }
        }
    }
}

/// 带锁 + 锁内重读再改再原子写：消除并发 lost update（DS-13）。返回闭包产出的结果 JSON。
///
/// PKG-03（`sync_snapshot/part_c.rs` 写 `anime.json` 快照域）专用入口：与
/// `save_watch_progress`/`mark_seen`/`save_online_watch_progress` 共用同一把 per-store 写锁
/// （`anime_lock`，按 `data_dir` 分桶），因此天然互斥、不丢更新。
/// 用法：闭包内收到的 `&mut Map` 就是**锁内最新读到的** doc（NotFound/合法 doc 才有；
/// Io/Corrupt 已在 `read_or_quarantine` 阶段返回 `Err`、绝不覆盖），可在此直接套用合并结果，
/// 返回任意 `Value`（调用方可忽略），落盘由本函数原子完成。
/// ⚠ `std::sync::Mutex` 非可重入：闭包内**严禁**再调用 `with_anime_write`/`write_anime_doc`/
/// `save_watch_progress`/`mark_seen` 等会再次取同一把 `anime_lock` 的函数，否则自锁死锁。
pub(crate) fn with_anime_write<F>(data_dir: &Path, f: F) -> Result<Value, ReadErr>
where
    F: FnOnce(&mut Map<String, Value>) -> Value,
{
    let lock = anime_lock(data_dir);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner()); // poison 恢复，不 panic
    let mut doc = read_or_quarantine(data_dir)?;
    let obj = doc
        .as_object_mut()
        .ok_or_else(|| ReadErr::Corrupt("顶层非 object".into()))?;
    let out = f(obj);
    write_anime_doc_atomic(data_dir, &doc).map_err(ReadErr::Io)?;
    Ok(out)
}

/// 无锁内层写：调用方须已持有 `anime_lock`（with_anime_write / write_anime_doc 内部）。
fn write_anime_doc_atomic(data_dir: &Path, doc: &Value) -> std::io::Result<()> {
    mh_core::atomic::atomic_json(&anime_path(data_dir), doc, Some(1))
}

/// 兼容旧调用（part_a resume / part_c series_done_map 只读）：三态→Value，Io/Corrupt 记日志后先当空。
/// **不隔离**：坏文件留给写路径的严格预检处理，避免先隔离导致写路径误判 NotFound 而覆盖成空文档。
pub(super) fn read_anime_doc(data_dir: &Path) -> Value {
    match read_anime_doc_strict(data_dir) {
        Ok(v) => v,
        Err(ReadErr::NotFound) => json!({}),
        Err(ReadErr::Io(e)) => {
            tracing::error!(error = %e, "读 anime.json 瞬时失败，按空返回（不写盘）");
            json!({})
        }
        Err(ReadErr::Corrupt(r)) => {
            tracing::error!(reason = %r, "anime.json 损坏，按空返回（不写盘）");
            json!({})
        }
    }
}

/// 兼容旧写入口（part_a manage 等）：走同一把 per-store 锁 + 严格预检。
/// 当前文件 Io/Corrupt 时**拒绝写入**（Corrupt 二次确认后隔离），绝不把旧快照/空文档覆盖真账本。
#[allow(dead_code)]
pub(super) fn write_anime_doc(data_dir: &Path, doc: &Value) {
    let lock = anime_lock(data_dir);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    match read_anime_doc_strict(data_dir) {
        Ok(_) | Err(ReadErr::NotFound) => {
            if let Err(e) = write_anime_doc_atomic(data_dir, doc) {
                tracing::warn!(error = %e, "观看记录落盘失败（不影响播放）");
            }
        }
        Err(ReadErr::Io(e)) => {
            tracing::error!(error = %e, "anime.json 瞬时读失败，拒绝覆盖写入");
        }
        Err(ReadErr::Corrupt(reason)) => {
            std::thread::sleep(std::time::Duration::from_millis(100));
            if let Err(ReadErr::Corrupt(_)) = read_anime_doc_strict(data_dir) {
                let _ = mh_core::atomic::quarantine_corrupt(&anime_path(data_dir));
            }
            tracing::error!(reason = %reason, "anime.json 损坏，已隔离并拒绝覆盖写入");
        }
    }
}

/// 从已读出的 `anime.json` 文档派生 `{seen: {路径: 时间}}`（缺省 `{}`）。
pub(super) fn seen_from_doc(doc: &Value) -> Value {
    doc.get("seen").cloned().unwrap_or_else(|| json!({}))
}

/// 从已读出的文档派生 `{watch: {路径: {pos, duration, done, at}}}`（缺省 `{}`）。
pub(super) fn watch_from_doc(doc: &Value) -> Value {
    doc.get("watch").cloned().unwrap_or_else(|| json!({}))
}

/// `data/anime.json` 里的 `{seen: {路径: 时间}}`。
pub fn seen_map(data_dir: &Path) -> Value {
    seen_from_doc(&read_anime_doc(data_dir))
}

/// 从已读出的文档派生 `{onlineWatch: {name_key: {ep, label, pos, duration, done, at, eps}}}`。
/// 读取时按 `eps` 归一顶层最远进度，确保旧数据里回看过前几集也不会回退。
pub(super) fn online_watch_from_doc(doc: &Value) -> Value {
    let mut val = doc
        .get("onlineWatch")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Some(map) = val.as_object_mut() {
        for rec in map.values_mut() {
            if let Some(r) = rec.as_object_mut() {
                let (max_ep, max_label, max_pos, max_dur, max_done, latest_at) =
                    furthest_online_ep(r);
                if max_ep > 0 {
                    r.insert("ep".into(), json!(max_ep));
                    r.insert("label".into(), json!(max_label));
                    r.insert("pos".into(), json!(max_pos));
                    r.insert("duration".into(), json!(max_dur));
                    r.insert("done".into(), json!(max_done));
                    if !latest_at.is_empty() {
                        r.insert("at".into(), json!(latest_at));
                    }
                }
            }
        }
    }
    val
}

/// `data/anime.json` 里的 `{onlineWatch: ...}`（读取时按 `eps` 归一顶层最远进度）。
pub fn online_watch_map(data_dir: &Path) -> Value {
    online_watch_from_doc(&read_anime_doc(data_dir))
}

/// 从在线观看记录（顶层 + `eps` 映射）推导进度，返回 `(ep, label, pos, dur, done, latest_at)`。
/// 新记录（anchorV>=2）尊重写入时算好的顶层锚点；旧记录保留「max 集号」兼容归一（PL-03）。
pub(super) fn furthest_online_ep(r: &Map<String, Value>) -> (u64, String, f64, f64, bool, String) {
    let mut best_ms = r.get("at").map(parse_time_ms).unwrap_or(0);
    if let Some(eps) = r.get("eps").and_then(Value::as_object) {
        for v in eps.values() {
            let ms = v.get("at").map(parse_time_ms).unwrap_or(0);
            if ms > best_ms {
                best_ms = ms;
            }
        }
    }
    let latest_at = if best_ms > 0 { iso_from_ms(best_ms) } else { String::new() };
    if r.get("anchorV").and_then(Value::as_u64).unwrap_or(0) >= 2 {
        let ep = r.get("ep").and_then(Value::as_u64).unwrap_or(0);
        let pos = r.get("pos").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
        let dur = r.get("duration").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
        let done = r.get("done").and_then(Value::as_bool).unwrap_or(false)
            || is_ep_done(pos, dur, false);
        let mut label = r
            .get("label")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_default();
        if label.is_empty() && ep > 0 {
            label = format!("第 {ep} 集");
        }
        return (ep, label, pos, dur, done, latest_at);
    }
    let mut best_ep = r.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let mut best_pos = r.get("pos").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
    let mut best_dur = r.get("duration").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
    let mut best_done = r.get("done").and_then(Value::as_bool).unwrap_or(false)
        || is_ep_done(best_pos, best_dur, false);
    let mut best_label = r
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_default();
    if let Some(eps) = r.get("eps").and_then(Value::as_object) {
        for (k, v) in eps {
            let Ok(n) = k.parse::<u64>() else { continue };
            if n == 0 {
                continue;
            }
            let e_pos = v.get("pos").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
            let e_dur = v.get("duration").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
            let e_done = v.get("done").and_then(Value::as_bool).unwrap_or(false)
                || is_ep_done(e_pos, e_dur, false);
            if n > best_ep {
                best_ep = n;
                best_pos = e_pos;
                best_dur = e_dur;
                best_done = e_done;
                best_label = format!("第 {n} 集");
            } else if n == best_ep {
                best_pos = best_pos.max(e_pos);
                if e_dur > 0.0 {
                    best_dur = e_dur;
                }
                best_done = best_done || e_done;
            }
        }
    }
    best_done = best_done || is_ep_done(best_pos, best_dur, false);
    if best_label.is_empty() && best_ep > 0 {
        best_label = format!("第 {best_ep} 集");
    }
    (best_ep, best_label, best_pos, best_dur, best_done, latest_at)
}

/// 精确匹配路径键；Windows 下斜杠或盘符大小写不一致时回退到 `anime::norm_key` 匹配。
pub(super) fn get_path_entry<'a>(map: &'a Map<String, Value>, path: &str) -> Option<&'a Value> {
    if let Some(v) = map.get(path) {
        return Some(v);
    }
    let nk = anime::norm_key(path);
    map.iter()
        .find(|(k, _)| anime::norm_key(k) == nk)
        .map(|(_, v)| v)
}

/// 单一完播判定纯函数（PL-12）：长片 90%/余 90s；短片 95%/余 3s（dur<=60 不再永不判完）。
pub fn is_ep_done(pos: f64, duration: f64, done_flag: bool) -> bool {
    if done_flag {
        return true;
    }
    if !pos.is_finite() || !duration.is_finite() || pos < 0.0 || duration <= 0.0 {
        return false;
    }
    if duration > 60.0 {
        pos > 0.0 && ((pos / duration) >= 0.90 || (duration - pos) <= 90.0)
    } else {
        pos > 0.0 && ((pos / duration) >= 0.95 || (duration - pos) <= 3.0)
    }
}

/// 记下「看过这一集」。保留 `watch` / `onlineWatch` 字段，失败不影响播放。
pub fn mark_seen(data_dir: &Path, path: &str) {
    let res = with_anime_write(data_dir, |root| {
        let seen = root.entry("seen".to_string()).or_insert_with(|| json!({}));
        if !seen.is_object() {
            *seen = json!({});
        }
        if let Some(map) = seen.as_object_mut() {
            map.insert(path.to_string(), json!(iso_now()));
        }
        Value::Null
    });
    if res.is_err() {
        tracing::warn!("mark_seen 写入 anime.json 失败（不影响播放）");
    }
}

#[derive(Default)]
struct PrevProg {
    exists: bool,
    pos: f64,
    dur: f64,
    done: bool,
    at: String,
    session_seq: Option<u64>,
    progress_seq: Option<u64>,
    client_updated_at: Option<i64>,
}

struct ReqProg {
    pos: f64,
    dur: f64,
    done: bool,
    session_seq: Option<u64>,
    progress_seq: Option<u64>,
    client_updated_at: Option<i64>,
    seek: bool,
    seek_target: f64,
    played_wall_ms: f64,
}

struct OutProg {
    pos: f64,
    dur: f64,
    done: bool,
    at: String,
    session_seq: Option<u64>,
    progress_seq: Option<u64>,
    client_updated_at: Option<i64>,
    updated: bool,
}

fn loose_u64(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| {
        v.as_f64()
            .filter(|f| f.is_finite() && *f >= 0.0)
            .map(|f| f as u64)
    })
}

fn parse_req_prog(body: &Map<String, Value>, pos: f64, dur: f64, done: bool) -> ReqProg {
    let seek_target = body
        .get("seekTarget")
        .and_then(Value::as_f64)
        .or_else(|| body.get("seekTargetSec").and_then(Value::as_f64))
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0);
    let played_wall_ms = body
        .get("playedWallMs")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0);
    ReqProg {
        pos,
        dur,
        done,
        session_seq: body.get("sessionSeq").and_then(loose_u64),
        progress_seq: body.get("progressSeq").and_then(loose_u64),
        client_updated_at: body.get("clientUpdatedAt").and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))).filter(|&x| x > 0),
        seek: body.get("seek").and_then(Value::as_bool).unwrap_or(false),
        seek_target,
        played_wall_ms,
    }
}

fn prev_prog(v: Option<&Value>) -> PrevProg {
    let Some(obj) = v.and_then(Value::as_object) else {
        return PrevProg::default();
    };
    PrevProg {
        exists: true,
        pos: obj.get("pos").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        dur: obj.get("duration").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
        done: obj.get("done").and_then(Value::as_bool).unwrap_or(false),
        at: obj.get("at").and_then(Value::as_str).unwrap_or("").to_string(),
        session_seq: obj.get("sessionSeq").and_then(loose_u64),
        progress_seq: obj.get("progressSeq").and_then(loose_u64),
        client_updated_at: obj.get("clientUpdatedAt").and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))).filter(|&x| x > 0),
    }
}

fn merge_cta(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) => Some(x),
        (None, y) => y,
    }
}

fn max_opt(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) => Some(x),
        (None, y) => y,
    }
}

/// 进度写入唯一规则纯函数（PL-03/PL-09）：兼容无 sessionSeq 的旧请求；
/// 新请求按 sessionSeq / seek / progressSeq / clientUpdatedAt / 首写上限处理。
fn apply_progress_rules(prev: &PrevProg, req: &ReqProg, new_at: &str) -> OutProg {
    let prev_done = prev.done || is_ep_done(prev.pos, prev.dur, false);
    let cta_ok = match (req.client_updated_at, prev.client_updated_at) {
        (Some(r), Some(p)) => r >= p,
        _ => true,
    };
    let at_for = |ok: bool| -> String {
        if ok || prev.at.is_empty() {
            new_at.to_string()
        } else {
            prev.at.clone()
        }
    };
    let Some(req_seq) = req.session_seq else {
        let dur = if req.dur > 0.0 { req.dur } else { prev.dur };
        let pos = req.pos.max(prev.pos);
        let done = prev_done || req.done || is_ep_done(pos, dur, false);
        return OutProg {
            pos,
            dur,
            done,
            at: at_for(cta_ok),
            session_seq: prev.session_seq,
            progress_seq: req.progress_seq.or(prev.progress_seq),
            client_updated_at: merge_cta(prev.client_updated_at, req.client_updated_at),
            updated: true,
        };
    };
    let stored_seq = prev.session_seq.unwrap_or(0);
    if prev.exists && req_seq < stored_seq {
        return OutProg {
            pos: prev.pos,
            dur: prev.dur,
            done: prev_done || req.done,
            at: at_for(false),
            session_seq: prev.session_seq,
            progress_seq: prev.progress_seq,
            client_updated_at: prev.client_updated_at,
            updated: false,
        };
    }
    if prev.exists && req_seq == stored_seq {
        let stale = matches!(
            (req.progress_seq, prev.progress_seq),
            (Some(r), Some(p)) if r < p
        );
        if stale {
            return OutProg {
                pos: prev.pos,
                dur: prev.dur,
                done: prev_done || req.done,
                at: at_for(false),
                session_seq: Some(req_seq),
                progress_seq: prev.progress_seq,
                client_updated_at: prev.client_updated_at,
                updated: false,
            };
        }
        let dur = if req.dur > 0.0 { req.dur } else { prev.dur };
        let pos = if req.seek { req.pos } else { req.pos.max(prev.pos) };
        let done = prev_done || req.done || is_ep_done(pos, dur, false);
        return OutProg {
            pos,
            dur,
            done,
            at: at_for(cta_ok),
            session_seq: Some(req_seq),
            progress_seq: max_opt(prev.progress_seq, req.progress_seq),
            client_updated_at: merge_cta(prev.client_updated_at, req.client_updated_at),
            updated: cta_ok,
        };
    }
    if prev.exists && req_seq > stored_seq {
        let dur = if req.dur > 0.0 { req.dur } else { prev.dur };
        let pos = req.pos;
        let done = prev_done || req.done || is_ep_done(pos, dur, false);
        return OutProg {
            pos,
            dur,
            done,
            at: at_for(cta_ok),
            session_seq: Some(req_seq),
            progress_seq: req.progress_seq.or(prev.progress_seq),
            client_updated_at: merge_cta(prev.client_updated_at, req.client_updated_at),
            updated: cta_ok,
        };
    }
    let played_secs = if req.played_wall_ms.is_finite() && req.played_wall_ms > 0.0 { req.played_wall_ms / 1000.0 } else { 0.0 };
    let seek_secs = if req.seek { req.seek_target.max(0.0) } else { 0.0 };
    let cap_ok = req.pos <= played_secs + seek_secs + 2.0
        && (req.dur <= 0.0 || req.pos <= req.dur + 1.0);
    let dur = if req.dur > 0.0 { req.dur } else { prev.dur };
    if !cap_ok {
        return OutProg {
            pos: 0.0,
            dur,
            done: prev_done,
            at: at_for(cta_ok),
            session_seq: Some(req_seq),
            progress_seq: req.progress_seq,
            client_updated_at: merge_cta(prev.client_updated_at, req.client_updated_at),
            updated: cta_ok,
        };
    }
    let pos = req.pos;
    let done = prev_done || req.done || is_ep_done(pos, dur, false);
    OutProg {
        pos,
        dur,
        done,
        at: at_for(cta_ok),
        session_seq: Some(req_seq),
        progress_seq: req.progress_seq,
        client_updated_at: merge_cta(prev.client_updated_at, req.client_updated_at),
        updated: cta_ok,
    }
}

fn progress_record_json(out: &OutProg) -> Value {
    let mut rec = json!({
        "pos": out.pos, "duration": out.dur, "done": out.done, "at": out.at
    });
    if let Some(o) = rec.as_object_mut() {
        if let Some(s) = out.session_seq {
            o.insert("sessionSeq".into(), json!(s));
        }
        if let Some(p) = out.progress_seq {
            o.insert("progressSeq".into(), json!(p));
        }
        if let Some(c) = out.client_updated_at {
            o.insert("clientUpdatedAt".into(), json!(c));
        }
    }
    rec
}

fn insert_echo_fields(resp: &mut Value, req: &ReqProg, updated_at: &str) {
    if let Some(o) = resp.as_object_mut() {
        if let Some(s) = req.session_seq {
            o.insert("sessionSeq".into(), json!(s));
        }
        if let Some(p) = req.progress_seq {
            o.insert("progressSeq".into(), json!(p));
        }
        o.insert("updatedAt".into(), json!(updated_at));
    }
}

/// 记录本地剧集或在线番剧的播放进度（位置、时长、是否看完）。全程 per-store 锁内 RMW。
pub fn save_watch_progress(data_dir: &Path, body: &Map<String, Value>) -> Value {
    ensure_anime_migrated(data_dir);
    let pos = body.get("pos").and_then(Value::as_f64).filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.0);
    let dur = body.get("duration").and_then(Value::as_f64).filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.0);
    let done_flag = body.get("done").and_then(Value::as_bool).unwrap_or(false);
    let done = is_ep_done(pos, dur, done_flag);
    let at = iso_now();

    let path = body.get("path").and_then(Value::as_str).unwrap_or("").trim();
    if !path.is_empty() {
        let full = std::path::absolute(path)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| path.to_string());
        return match with_anime_write(data_dir, |root| {
            apply_local_watch(root, &full, body, pos, dur, done, &at)
        }) {
            Ok(out) => out,
            Err(e) => e.to_error_json(),
        };
    }

    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let ep = body.get("ep").and_then(Value::as_u64).unwrap_or(0);
    if !name.is_empty() && ep > 0 {
        return save_online_watch_progress(data_dir, body, name, ep, pos, dur, done, &at);
    }

    json!({ "ok": false, "error": "缺少 path 或 name/ep" })
}

/// 本地集：锁内把 seen/watch 合并进 doc（会话规则防回退，兼容旧客户端）。返回 ok JSON。
fn apply_local_watch(
    root: &mut Map<String, Value>,
    full: &str,
    body: &Map<String, Value>,
    pos: f64,
    dur: f64,
    done: bool,
    new_at: &str,
) -> Value {
    let req = parse_req_prog(body, pos, dur, done);
    let out = {
        let watch = root.entry("watch".to_string()).or_insert_with(|| json!({}));
        if !watch.is_object() {
            *watch = json!({});
        }
        let prev_val = watch
            .as_object()
            .and_then(|m| get_path_entry(m, full))
            .cloned();
        let prev = prev_prog(prev_val.as_ref());
        let computed = apply_progress_rules(&prev, &req, new_at);
        if let Some(m) = watch.as_object_mut() {
            m.insert(full.to_string(), progress_record_json(&computed));
        }
        computed
    };
    if out.updated {
        let seen = root.entry("seen".to_string()).or_insert_with(|| json!({}));
        if !seen.is_object() {
            *seen = json!({});
        }
        if let Some(sm) = seen.as_object_mut() {
            sm.insert(full.to_string(), json!(out.at));
        }
    }
    let mut resp = json!({
        "ok": true, "path": full,
        "pos": out.pos, "duration": out.dur, "done": out.done, "at": out.at
    });
    insert_echo_fields(&mut resp, &req, &out.at);
    resp
}

#[allow(clippy::too_many_arguments)]
pub(super) fn save_online_watch_progress(
    data_dir: &Path,
    body: &Map<String, Value>,
    name: &str,
    ep: u64,
    pos: f64,
    dur: f64,
    done: bool,
    at: &str,
) -> Value {
    match with_anime_write(data_dir, |root| {
        apply_online_watch(root, body, name, ep, pos, dur, done, at)
    }) {
        Ok(out) => out,
        Err(e) => e.to_error_json(),
    }
}

fn online_is_movie(kind: &str, name: &str) -> bool {
    kind.to_lowercase().contains("movie")
        || name.contains("剧场版")
        || name.contains("劇場版")
}

fn is_resolution_ep(ep: u64) -> bool {
    matches!(ep, 240 | 360 | 480 | 540 | 576 | 720 | 1080 | 1440 | 2160 | 4320)
}

fn looks_resolution_label(lbl: &str) -> bool {
    let s = lbl.trim();
    if s.is_empty() {
        return false;
    }
    if s.contains('第') || s.contains('集') || s.contains('话') || s.contains('話') {
        return false;
    }
    let lower = s.to_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len().saturating_sub(1) {
        if bytes[i] == b'e' && bytes[i + 1] == b'p' {
            let rest = lower[i + 2..].trim_start();
            if rest.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
                return false;
            }
        }
    }
    let core = lower.strip_suffix('p').map(str::trim_end).unwrap_or(lower.as_str());
    matches!(core, "2160" | "1440" | "1080" | "720" | "576" | "540" | "480" | "360" | "240")
}

/// 对齐网页版 shim（PL-10）：单集/电影/分辨率误解析统一收口到第 1 集。
fn collapse_online_if_single(
    rec: &mut Map<String, Value>,
    ep: u64,
    label: &str,
    count_in: u64,
    kind_in: &str,
    name: &str,
) -> (u64, String, bool) {
    let rec_kind = rec.get("kind").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let kind = if kind_in.trim().is_empty() { rec_kind.as_str() } else { kind_in.trim() };
    let is_movie = online_is_movie(kind, name);
    let res_mis = is_resolution_ep(ep) || looks_resolution_label(label);
    let single = is_movie || (count_in == 1 && (ep <= 1 || res_mis));
    if !single {
        let lbl = if label.trim().is_empty() {
            format!("第 {ep} 集")
        } else {
            label.trim().to_string()
        };
        if count_in > 1 {
            rec.insert("count".into(), json!(count_in));
        }
        return (ep, lbl, false);
    }
    let prev_single = rec
        .get("eps")
        .and_then(Value::as_object)
        .and_then(|em| {
            em.get(&ep.to_string())
                .or_else(|| em.get("1080"))
                .or_else(|| em.get("1"))
        })
        .filter(|v| v.as_object().map(|o| !o.is_empty()).unwrap_or(false))
        .cloned();
    let eps = rec.entry("eps".to_string()).or_insert_with(|| json!({}));
    if !eps.is_object() {
        *eps = json!({});
    }
    if let Some(em) = eps.as_object_mut() {
        em.retain(|k, _| k.parse::<f64>().map(|n| n == 1.0).unwrap_or(false));
        if !em.contains_key("1") {
            if let Some(pv) = prev_single {
                em.insert("1".into(), pv);
            }
        }
    }
    rec.insert("count".into(), json!(1));
    rec.insert("ep".into(), json!(1));
    rec.insert("label".into(), json!("第 1 集"));
    (1, "第 1 集".to_string(), true)
}

/// 顶层主锚点规则（PL-03）：最远未完成主进度优先；新集需达到阈值/已完播/旧锚已完播才提升。
fn anchor_after_progress(
    a_ep: u64,
    a_label: &str,
    a_pos: f64,
    a_dur: f64,
    a_done: bool,
    ep: u64,
    label: &str,
    pos: f64,
    dur: f64,
    done: bool,
) -> (u64, String, f64, f64, bool) {
    let label_of = |e: u64, l: &str| -> String {
        if l.trim().is_empty() {
            format!("第 {e} 集")
        } else {
            l.trim().to_string()
        }
    };
    if ep == 0 {
        return (a_ep, a_label.to_string(), a_pos, a_dur, a_done);
    }
    if a_ep == 0 || ep == a_ep {
        return (ep, label_of(ep, label), pos, dur, done);
    }
    if ep < a_ep {
        return (a_ep, a_label.to_string(), a_pos, a_dur, a_done);
    }
    let threshold = if dur > 0.0 { 60.0f64.max(0.05 * dur) } else { 60.0 };
    if done || a_done || pos >= threshold {
        (ep, label_of(ep, label), pos, dur, done)
    } else {
        (a_ep, a_label.to_string(), a_pos, a_dur, a_done)
    }
}

/// 在线源槽位键：`sid|source`；缺 sid 用 source，缺 source 用 sid，皆空归 `default`。
fn online_source_key(sid: &str, source: &str) -> String {
    match (sid.is_empty(), source.is_empty()) {
        (false, false) => format!("{sid}|{source}"),
        (_, false) => source.to_string(),
        (false, true) => sid.to_string(),
        _ => "default".to_string(),
    }
}

/// 写入单个在线源自己的槽位：同源只更新本槽 eps/锚点/at，异源互不比较 ep，
/// 旧单条记录（无 sources）首次升级时把顶层旧字段/eps 继承进当前源槽。
#[allow(clippy::too_many_arguments)]
fn write_online_source(
    r: &mut Map<String, Value>,
    sk: &str,
    name: &str,
    p_ep: u64,
    p_label: &str,
    single: bool,
    pos: f64,
    dur: f64,
    done: bool,
    body: &Map<String, Value>,
    at: &str,
) -> OutProg {
    let had_sources = r
        .get("sources")
        .and_then(Value::as_object)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let legacy_seed = if !had_sources && (r.get("eps").is_some() || r.get("ep").is_some()) {
        let mut s = Map::new();
        for f in ["ep", "label", "pos", "duration", "done", "at", "count", "eps", "clientUpdatedAt"] {
            if let Some(v) = r.get(f) {
                s.insert(f.to_string(), v.clone());
            }
        }
        Some(s)
    } else {
        None
    };
    if !r.get("sources").map(Value::is_object).unwrap_or(false) {
        r.insert("sources".into(), json!({}));
    }
    let count_now = r.get("count").cloned();
    let Some(sources) = r.get_mut("sources").and_then(Value::as_object_mut) else {
        return OutProg {
            pos,
            dur,
            done,
            at: at.to_string(),
            session_seq: None,
            progress_seq: None,
            client_updated_at: None,
            updated: true,
        };
    };
    let mut slot = sources
        .get(sk)
        .and_then(Value::as_object)
        .cloned()
        .or(legacy_seed)
        .unwrap_or_default();
    let prev_ep = slot
        .get("eps")
        .and_then(Value::as_object)
        .and_then(|em| em.get(&p_ep.to_string()))
        .cloned();
    let prev = prev_prog(prev_ep.as_ref());
    let req = parse_req_prog(body, pos, dur, done);
    let out = apply_progress_rules(&prev, &req, at);
    let eps = slot.entry("eps".to_string()).or_insert_with(|| json!({}));
    if !eps.is_object() {
        *eps = json!({});
    }
    if let Some(em) = eps.as_object_mut() {
        em.insert(p_ep.to_string(), progress_record_json(&out));
    }
    let mut a_ep = slot.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let a_pos = slot.get("pos").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
    let a_dur = slot.get("duration").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
    let a_done = slot.get("done").and_then(Value::as_bool).unwrap_or(false)
        || is_ep_done(a_pos, a_dur, false);
    let mut a_label = slot.get("label").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if single {
        a_ep = 1;
        a_label = "第 1 集".to_string();
    }
    let (n_ep, n_label, n_pos, n_dur, n_done) = anchor_after_progress(
        a_ep, &a_label, a_pos, a_dur, a_done, p_ep, p_label, out.pos, out.dur, out.done,
    );
    let prev_slot_at = slot.get("at").and_then(Value::as_str).unwrap_or("").to_string();
    let slot_at = if out.updated || prev_slot_at.is_empty() {
        out.at.clone()
    } else {
        prev_slot_at
    };
    let prev_cta = slot
        .get("clientUpdatedAt")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
        .filter(|&x| x > 0);
    slot.insert("name".into(), json!(name));
    slot.insert("ep".into(), json!(n_ep));
    slot.insert("label".into(), json!(n_label));
    slot.insert("pos".into(), json!(n_pos));
    slot.insert("duration".into(), json!(n_dur));
    slot.insert("done".into(), json!(n_done));
    slot.insert("at".into(), json!(slot_at));
    slot.insert("anchorV".into(), json!(2));
    if out.updated {
        if let Some(cta) = merge_cta(prev_cta, req.client_updated_at) {
            slot.insert("clientUpdatedAt".into(), json!(cta));
        }
    }
    if let Some(c) = count_now {
        if !c.is_null() {
            slot.insert("count".into(), c);
        }
    }
    for f in ["cover", "sid", "source", "year", "subject", "kind", "status", "desc", "dir"] {
        let v = body.get(f).and_then(Value::as_str).unwrap_or("").trim();
        if !v.is_empty() {
            slot.insert(f.into(), json!(v));
        }
    }
    sources.insert(sk.to_string(), Value::Object(slot));
    out
}

/// 在线番：锁内把观看记录合并进 doc（按源独立槽位 + 会话规则 + 单集收口 + 顶层锚点规则）。返回 ok JSON。
#[allow(clippy::too_many_arguments)]
fn apply_online_watch(
    root: &mut Map<String, Value>,
    body: &Map<String, Value>,
    name: &str,
    ep: u64,
    pos: f64,
    dur: f64,
    done: bool,
    at: &str,
) -> Value {
    let dir = body.get("dir").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let bgm_sid = body.get("bgmSid").and_then(Value::as_u64).filter(|&x| x > 0).unwrap_or(0);
    let key_kind = anime::title::parse_title(name).kind;
    let key = anime::identity::card_key(name, &dir, bgm_sid, key_kind);
    let label_in = body.get("label").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let kind_in = body.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
    let count_in = body.get("count").and_then(Value::as_u64).unwrap_or(0);
    let body_sid = body.get("sid").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let body_source = body.get("source").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let ow = root.entry("onlineWatch".to_string()).or_insert_with(|| json!({}));
    if !ow.is_object() {
        *ow = json!({});
    }
    let Some(m) = ow.as_object_mut() else {
        return json!({ "ok": false, "error": "onlineWatch 非对象" });
    };
    let rec = m.entry(key.clone()).or_insert_with(|| json!({}));
    if !rec.is_object() {
        *rec = json!({});
    }
    let Some(r) = rec.as_object_mut() else {
        return json!({ "ok": false, "error": "onlineWatch 记录非对象" });
    };
    let (p_ep, p_label, single) =
        collapse_online_if_single(r, ep, &label_in, count_in, &kind_in, name);
    // 旧客户端/0 秒心跳常不带 sid/source：缺失时继承记录顶层元数据，避免把同源写拆成 default 新槽。
    let prev_sid = r.get("sid").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let prev_source = r.get("source").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let sid_in = if body_sid.is_empty() { prev_sid } else { body_sid };
    let source_in = if body_source.is_empty() { prev_source } else { body_source };
    let sk = online_source_key(&sid_in, &source_in);
    let out = write_online_source(r, &sk, name, p_ep, &p_label, single, pos, dur, done, body, at);
    // 顶层 eps 兼容镜像（旧读取仍查 eps）；各源判定以 sources 槽位为准。
    let eps = r.entry("eps".to_string()).or_insert_with(|| json!({}));
    if !eps.is_object() {
        *eps = json!({});
    }
    if let Some(em) = eps.as_object_mut() {
        em.insert(p_ep.to_string(), progress_record_json(&out));
    }
    // 顶层代表镜像 = sources 中 at 最近活跃源（同 at 保留当前源），绝不按 ep 大小选。
    let smap = r.get("sources").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut rep_key = sk.clone();
    let mut best_ms = smap.get(&sk).and_then(|v| v.get("at")).map(parse_time_ms).unwrap_or(0);
    for (k2, v2) in &smap {
        let ms2 = v2.get("at").map(parse_time_ms).unwrap_or(0);
        if ms2 > best_ms {
            best_ms = ms2;
            rep_key = k2.clone();
        }
    }
    let rep = smap.get(&rep_key).cloned().unwrap_or_else(|| json!({}));
    let max_ep = rep.get("ep").and_then(Value::as_u64).unwrap_or(p_ep);
    let max_label = rep.get("label").and_then(Value::as_str).unwrap_or(&p_label).to_string();
    let max_pos = rep.get("pos").and_then(Value::as_f64).unwrap_or(out.pos).max(0.0);
    let max_dur = rep.get("duration").and_then(Value::as_f64).unwrap_or(out.dur).max(0.0);
    let max_done = rep.get("done").and_then(Value::as_bool).unwrap_or(out.done);
    let rep_at = rep.get("at").and_then(Value::as_str).unwrap_or(&out.at).to_string();
    let req = parse_req_prog(body, pos, dur, done);
    r.insert("name".into(), json!(name));
    r.insert("ep".into(), json!(max_ep));
    r.insert("label".into(), json!(max_label));
    r.insert("pos".into(), json!(max_pos));
    r.insert("duration".into(), json!(max_dur));
    r.insert("done".into(), json!(max_done));
    r.insert("at".into(), json!(rep_at));
    r.insert("anchorV".into(), json!(2));
    if let Some(cta) = rep.get("clientUpdatedAt") {
        r.insert("clientUpdatedAt".into(), cta.clone());
    }
    for f in ["cover", "sid", "source", "year", "subject", "kind", "status", "desc", "dir"] {
        if let Some(v) = rep.get(f).and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
            r.insert(f.into(), json!(v));
        }
    }
    if bgm_sid > 0 {
        r.insert("bgmSid".into(), json!(bgm_sid));
    }
    let out_count = r.get("count").and_then(Value::as_u64).unwrap_or(0);
    let mut resp = json!({
        "ok": true, "key": key, "ep": p_ep, "label": p_label,
        "pos": out.pos, "duration": out.dur, "done": out.done,
        "maxEp": max_ep, "maxLabel": max_label,
        "maxPos": max_pos, "maxDuration": max_dur, "maxDone": max_done,
        "count": out_count, "at": out.at,
    });
    insert_echo_fields(&mut resp, &req, &out.at);
    resp
}

#[allow(dead_code)]
pub(super) fn resume_progress_cmp(a: &Value, b: &Value) -> std::cmp::Ordering {
    let a_s = a.get("s").and_then(Value::as_u64).unwrap_or(0);
    let b_s = b.get("s").and_then(Value::as_u64).unwrap_or(0);
    if a_s > 0 && b_s > 0 && a_s != b_s {
        return a_s.cmp(&b_s);
    }
    let a_ep = a.get("ep").and_then(Value::as_u64).unwrap_or(0);
    let b_ep = b.get("ep").and_then(Value::as_u64).unwrap_or(0);
    if a_ep != b_ep {
        return a_ep.cmp(&b_ep);
    }
    let a_done = a.get("done").and_then(Value::as_bool).unwrap_or(false);
    let b_done = b.get("done").and_then(Value::as_bool).unwrap_or(false);
    if a_done != b_done {
        return a_done.cmp(&b_done);
    }
    let a_pos = a.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    let b_pos = b.get("pos").and_then(Value::as_f64).unwrap_or(0.0);
    a_pos.total_cmp(&b_pos)
}

/// 从目录名 / 番名里提取可信的 Bangumi sid（`[bgm-N]` 标记）。未命中回 0。
/// 仅 `[bgm-N]`（用户/生成显式写入的本地确认 sid）算可信；自动评分缓存 sid 不作持久常量合并键。
pub(super) fn bgm_sid_from_dir(dir: &str) -> u64 {
    let lower = dir.to_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i + 4 <= bytes.len() {
        if &bytes[i..i + 4] == b"bgm-" {
            let mut j = i + 4;
            let mut n: u64 = 0;
            let mut any = false;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                n = n.saturating_mul(10).saturating_add((bytes[j] - b'0') as u64);
                any = true;
                j += 1;
            }
            if any && n > 0 {
                return n;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    0
}

/// 读本地评分缓存 `anime_scores.json` 为 map；不存在/解析失败/非 object 一律按空 Map（对应查不到回 0）。
pub(super) fn scores_map(data_dir: &Path) -> Map<String, Value> {
    let Ok(raw) = std::fs::read(data_dir.join("anime_scores.json")) else {
        return Map::new();
    };
    let Ok(doc) = serde_json::from_slice::<Value>(&raw) else {
        return Map::new();
    };
    doc.as_object().cloned().unwrap_or_default()
}

/// 读本地评分缓存，按番名取 in-memory `bgmSid`（仅用于 resume 合并代表，不写回、不作持久常量键）。
/// 与 `anime_scores` 的 `key_of`/`SCORE_FILE` 对齐；读失败/无条目回 0。
pub(super) fn cached_bgm_sid(data_dir: &Path, name: &str) -> u64 {
    if name.trim().is_empty() {
        return 0;
    }
    cached_bgm_sid_in(&scores_map(data_dir), name)
}

/// 在已解析的评分缓存 map 里按番名取 `bgmSid`（纯查表，同一请求内可复用一次读盘结果）。
pub(super) fn cached_bgm_sid_in(map: &Map<String, Value>, name: &str) -> u64 {
    let name = name.trim();
    if name.is_empty() {
        return 0;
    }
    let parsed = anime::title::parse_title(name);
    let season = parsed.season.unwrap_or(1).to_string();
    // 1) 精确新键 `q:{name_key}|s{season}|zh`（与 anime_scores::key_of 同构，name_key 保留季词再剥集号）。
    // 评分缓存 key_of 的 name_key 来自 clean_name+去尾标点（非 identity::name_key 剥季版），依次尝试几种键。
    let base_nk = anime::name_key(name);
    let exact = format!("q:{base_nk}|s{season}|zh");
    let row_sid = |key: &str| -> Option<u64> {
        map.get(key)
            .and_then(|row| row.get("sid"))
            .and_then(Value::as_u64)
            .filter(|&v| v > 0)
    };
    if let Some(sid) = row_sid(&exact) {
        return sid;
    }
    // 2) 同季号且剥季基名前缀吻合的正缓存 sid（兼容「无职转生 第三季」↔「无职转生Ⅲ 到了…」同季别名）。
    let base_norm = anime::title::normalize_key(&anime::identity::name_key(name));
    if base_norm.is_empty() {
        return 0;
    }
    let mut best: Option<u64> = None;
    for (k, row) in map {
        if !k.starts_with("q:") {
            continue;
        }
        let rest = &k[2..];
        let key_name = rest.split('|').next().unwrap_or(rest).trim();
        let s_from_key = rest
            .split('|')
            .find_map(|part| part.strip_prefix('s').and_then(|n| n.parse::<u64>().ok()));
        let key_s = s_from_key.unwrap_or_else(|| {
            anime::title::season_normalize(key_name).unwrap_or(1) as u64
        });
        if key_s.to_string() != season {
            continue;
        }
        let kn_norm = anime::title::normalize_key(&anime::identity::name_key(key_name));
        let matches_name = !kn_norm.is_empty()
            && (kn_norm.starts_with(&base_norm) || base_norm.starts_with(&kn_norm));
        if !matches_name {
            continue;
        }
        if let Some(sid) = row.get("sid").and_then(Value::as_u64).filter(|&v| v > 0) {
            best = Some(best.map_or(sid, |b| b.min(sid)));
        }
    }
    best.unwrap_or(0)
}

/// 续播项的来源身份：本地按绝对路径，在线按 source+sid（缺则名字）。同身份才算同一 target。
fn target_identity(item: &Value) -> String {
    let online = item.get("online").and_then(Value::as_bool).unwrap_or(false)
        || item.get("sourceKind").and_then(Value::as_str) == Some("online");
    if online {
        let src = item.get("source").and_then(Value::as_str).unwrap_or("");
        let sid = item.get("sid").and_then(Value::as_str).unwrap_or("");
        if !src.is_empty() || !sid.is_empty() {
            return format!("online:{src}:{sid}");
        }
        let nm = item.get("name").and_then(Value::as_str).unwrap_or("");
        return format!("online:{nm}");
    }
    let p = item.get("path").and_then(Value::as_str).unwrap_or("");
    format!("local:{}", anime::norm_key(p))
}

fn at_key(v: &Value) -> i64 {
    v.get("at").map(parse_time_ms).unwrap_or(0)
}

/// 重算卡片的 representative：按可靠时间 `at` 最大选 primary（**绝不跨源比 ep**），
/// 其余进 alternates；再把 primary 的常用字段镜像到顶层，兼容旧渲染/隐藏/置顶逻辑。
fn refresh_resume_card(card: &mut Value) {
    let targets: Vec<Value> = card
        .get("targets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if targets.is_empty() {
        return;
    }
    let mut best = 0usize;
    for i in 1..targets.len() {
        if at_key(&targets[i]) > at_key(&targets[best]) {
            best = i;
        }
    }
    let primary = targets[best].clone();
    let alternates: Vec<Value> = targets
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != best)
        .map(|(_, v)| v.clone())
        .collect();
    let online = targets.iter().any(|t| {
        t.get("online").and_then(Value::as_bool).unwrap_or(false)
            || t.get("sourceKind").and_then(Value::as_str) == Some("online")
    });
    if let Some(o) = card.as_object_mut() {
        o.insert("online".into(), json!(online));
        o.insert("primaryTarget".into(), primary.clone());
        o.insert("alternates".into(), Value::Array(alternates));
        for f in [
            "sourceKind", "bgmSid", "onlineEp",
            "dir", "path", "name", "cover", "sid", "source", "subject", "year", "kind",
            "status", "desc", "ep", "s", "label", "count", "pos", "duration", "done",
            "nextUp", "fromLabel", "at",
        ] {
            if let Some(v) = primary.get(f) {
                o.insert(f.to_string(), v.clone());
            } else if f == "onlineEp" {
                o.remove(f);
            }
        }
        // 总集数取桶内各源最大值（同作品同季合并卡，避免本地磁盘只下 1 集时把总集数盖成「共1集」）；
        // 本地目录 dir 若 primary 为空则回填非空 dir，保证封面可回落到本地封面接口。
        let max_count = targets
            .iter()
            .filter_map(|t| t.get("count").and_then(Value::as_u64))
            .max()
            .unwrap_or(0);
        if max_count > 0 {
            o.insert("count".into(), json!(max_count));
        }
        let dir_empty = o.get("dir").and_then(Value::as_str).unwrap_or("").is_empty();
        if dir_empty {
            if let Some(d) = targets.iter().filter_map(|t| t.get("dir").and_then(Value::as_str)).find(|s| !s.is_empty()) {
                o.insert("dir".into(), json!(d));
            }
        }
    }
}

/// 合并同一 `card_key` 的续播项：桶内按来源身份维护 `targets`，**各源独立进度/集号**，
/// 绝不把本地 S03E14 与在线第3集做数值比较或换算；代表按 `at` 最大选（见 refresh）。
pub(super) fn merge_resume_item(map: &mut HashMap<String, Value>, key: String, item: Value) {
    let ident = target_identity(&item);
    let new_at = at_key(&item);
    let card = map
        .entry(key.clone())
        .or_insert_with(|| json!({ "key": key, "targets": [] }));
    if !card.get("targets").map(Value::is_array).unwrap_or(false) {
        if let Some(o) = card.as_object_mut() {
            o.insert("targets".into(), Value::Array(Vec::new()));
        }
    }
    if let Some(arr) = card.get_mut("targets").and_then(Value::as_array_mut) {
        if let Some(i) = arr.iter().position(|t| target_identity(t) == ident) {
            // 同一来源：只有更新的 `at` 才覆盖（同源推进合法；不同源走不同 target，不互算）
            if new_at >= at_key(&arr[i]) {
                arr[i] = item;
            }
        } else {
            arr.push(item);
        }
    }
    refresh_resume_card(card);
}

/// 老 `anime.json` 幂等无损迁移（02 §H）：旧 `name_key` 键 → 安全 `card_key`，补齐可推断字段。
/// 返回是否有改动。`_schema>=2` 直接返回 false（幂等）。watch/seen 按路径不动。
pub(crate) fn migrate_anime_root(root: &mut Map<String, Value>, recs: &[(String, Value)]) -> bool {
    if root.get("_schema").and_then(Value::as_u64).unwrap_or(0) >= 2 {
        return false;
    }
    // 反查索引：name_key → card_key（来自在线记录 + 在线观看记录里的名字）
    let mut idx: HashMap<String, String> = HashMap::new();
    for (_k, r) in recs {
        let name = r.get("name").and_then(Value::as_str).unwrap_or("").trim();
        let dir = r.get("dir").and_then(Value::as_str).unwrap_or("").trim();
        let bgm = r.get("bgmSid").and_then(Value::as_u64).unwrap_or(0);
        let nk = anime::name_key(name);
        if !nk.is_empty() {
            idx.entry(nk).or_insert_with(|| {
                anime::identity::card_key(name, dir, bgm, anime::title::parse_title(name).kind)
            });
        }
    }
    // onlineWatch：按每条自己的名字重算 card_key 并合桶（不同非 0 bgmSid 绝不合并）
    let ow_snapshot = root.get("onlineWatch").and_then(Value::as_object).cloned();
    if let Some(ow) = ow_snapshot {
        let mut new_ow: Map<String, Value> = Map::new();
        for (k, rec) in &ow {
            let name = rec.get("name").and_then(Value::as_str).unwrap_or("").trim();
            let nkey = if name.is_empty() {
                k.clone()
            } else {
                let dir = rec.get("dir").and_then(Value::as_str).unwrap_or("").trim();
                let bgm = rec.get("bgmSid").and_then(Value::as_u64).unwrap_or(0);
                let nk = anime::name_key(name);
                let ck = anime::identity::card_key(
                    name,
                    dir,
                    bgm,
                    anime::title::parse_title(name).kind,
                );
                if !nk.is_empty() {
                    idx.entry(nk).or_insert_with(|| ck.clone());
                }
                ck
            };
            merge_online_watch_rec(&mut new_ow, &nkey, rec.clone());
        }
        root.insert("onlineWatch".into(), Value::Object(new_ow));
    }
    // seriesDone / resumeHidden / resumePinned：可映射的旧键改 card_key，映射不到的原样保留（不丢条数）
    for field in ["seriesDone", "resumeHidden", "resumePinned"] {
        let snap = root.get(field).and_then(Value::as_object).cloned();
        if let Some(m) = snap {
            let mut nm: Map<String, Value> = Map::new();
            for (k, v) in &m {
                let mapped = idx.get(k).cloned().or_else(|| {
                    let nk = anime::name_key(k);
                    idx.get(&nk).cloned()
                });
                let out_k = mapped.unwrap_or_else(|| k.clone());
                let newer = nm
                    .get(&out_k)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    < v.as_str().unwrap_or("");
                if !nm.contains_key(&out_k) || newer {
                    nm.insert(out_k, v.clone());
                }
            }
            root.insert(field.to_string(), Value::Object(nm));
        }
    }
    root.insert("_schema".into(), json!(2));
    true
}

/// 合并两条 onlineWatch 记录到同一 card_key：eps 取并集、pos/duration 取大、done 取或、at 取大，
/// 标量字段缺则补。保证迁移不丢任何一集的进度。
fn merge_online_watch_rec(dst: &mut Map<String, Value>, key: &str, donor: Value) {
    let Some(dobj) = donor.as_object() else {
        return;
    };
    let slot = dst.entry(key.to_string()).or_insert_with(|| json!({}));
    if !slot.is_object() {
        *slot = json!({});
    }
    let Some(target) = slot.as_object_mut() else {
        return;
    };
    for (f, v) in dobj {
        if f.as_str() == "eps" {
            continue;
        }
        let keep = match f.as_str() {
            "pos" | "duration" => {
                let a = target.get(f).and_then(Value::as_f64).unwrap_or(0.0);
                let b = v.as_f64().unwrap_or(0.0);
                a < b
            }
            "at" => {
                let a = target.get(f).map(parse_time_ms).unwrap_or(0);
                let b = parse_time_ms(v);
                a < b
            }
            "done" => {
                !target.get(f).and_then(Value::as_bool).unwrap_or(false)
                    && v.as_bool().unwrap_or(false)
            }
            _ => !target.contains_key(f) || target.get(f).map(Value::is_null).unwrap_or(true),
        };
        if keep {
            target.insert(f.clone(), v.clone());
        }
    }
    let donor_eps = dobj.get("eps").and_then(Value::as_object).cloned();
    if let Some(de) = donor_eps {
        let eps = target.entry("eps".to_string()).or_insert_with(|| json!({}));
        if !eps.is_object() {
            *eps = json!({});
        }
        if let Some(em) = eps.as_object_mut() {
            for (n, rec) in de {
                em.insert(n, rec);
            }
        }
    }
}

/// 启动 / resume / 写路径统一入口：幂等，仅在 `_schema<2` 时加锁迁移一次，失败不动账本。
pub(crate) fn ensure_anime_migrated(data_dir: &Path) {
    // 损坏/瞬时 IO 时**不做迁移**：交给真正的写入路径 read_or_quarantine 统一隔离并拒绝写入，
    // 避免此处先隔离后又被后续写入当成 NotFound 覆盖、丢失原始损坏证据。
    match read_anime_doc_strict(data_dir) {
        Ok(doc) => {
            if doc.get("_schema").and_then(Value::as_u64).unwrap_or(0) >= 2 {
                return;
            }
        }
        Err(ReadErr::NotFound) => {}
        Err(ReadErr::Io(_)) | Err(ReadErr::Corrupt(_)) => return,
    }
    let recs = online_records(data_dir);
    let _ = with_anime_write(data_dir, |root| {
        migrate_anime_root(root, &recs);
        Value::Null
    });
}

#[cfg(test)]
mod pkg07_tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!("mh_pkg07_{}_{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        let _ = std::fs::create_dir_all(&p);
        p
    }

    #[test]
    fn same_bgm_sid_merges_two_sources_no_cross_jump() {
        let local = json!({
            "online": false, "sourceKind": "local",
            "name": "无职转生 第三季", "dir": "F:\\AAA\\无职转生 第三季",
            "path": "F:\\AAA\\无职转生 第三季\\S03E14.mkv",
            "ep": 14, "s": 3, "label": "S03E14", "count": 14,
            "pos": 120.0, "duration": 1440.0, "done": false,
            "at": "2026-01-01T00:00:00", "bgmSid": 501963
        });
        let online = json!({
            "online": true, "sourceKind": "online",
            "name": "无职转生Ⅲ 到了异世界就拿出真本事",
            "source": "girigiri", "sid": "27119", "ep": 3, "onlineEp": 3,
            "label": "第 3 集", "count": 14, "pos": 6.0, "duration": 100.0,
            "done": false, "at": "2026-01-02T00:00:00", "bgmSid": 501963
        });
        let mut map: HashMap<String, Value> = HashMap::new();
        merge_resume_item(&mut map, "bgm:501963".to_string(), local);
        merge_resume_item(&mut map, "bgm:501963".to_string(), online);
        assert_eq!(map.len(), 1, "同 bgmSid 应合成 1 张卡");
        let card = map.get("bgm:501963").unwrap();
        let targets = card["targets"].as_array().unwrap();
        assert_eq!(targets.len(), 2, "本地/在线各一个 target");
        let t_local = targets.iter().find(|t| t["sourceKind"] == "local").unwrap();
        let t_online = targets.iter().find(|t| t["sourceKind"] == "online").unwrap();
        assert_eq!(t_local["ep"].as_u64(), Some(14));
        assert!(t_local["path"].as_str().unwrap().ends_with("S03E14.mkv"));
        assert_eq!(t_online["ep"].as_u64(), Some(3));
        assert_eq!(t_online["onlineEp"].as_u64(), Some(3));
        assert_eq!(card["primaryTarget"]["sourceKind"].as_str(), Some("online"));
        assert_eq!(card["primaryTarget"]["ep"].as_u64(), Some(3));
        assert_ne!(t_local["ep"].as_u64(), t_online["ep"].as_u64());
    }

    #[test]
    fn different_bgm_sid_and_season_do_not_merge() {
        let mut map: HashMap<String, Value> = HashMap::new();
        merge_resume_item(&mut map, "bgm:1".to_string(), json!({"online":true,"sourceKind":"online","source":"a","sid":"1","ep":1,"at":"2026-01-01T00:00:00"}));
        merge_resume_item(&mut map, "bgm:2".to_string(), json!({"online":true,"sourceKind":"online","source":"a","sid":"2","ep":1,"at":"2026-01-01T00:00:00"}));
        assert_eq!(map.len(), 2, "不同非0 bgmSid 不合");
        let k_s3a = anime::identity::card_key("无职转生 第三季", "", 0, anime::title::parse_title("无职转生 第三季").kind);
        let k_s3b = anime::identity::card_key("无职转生Ⅲ", "", 0, anime::title::parse_title("无职转生Ⅲ").kind);
        let k_s2 = anime::identity::card_key("无职转生 第二季", "", 0, anime::title::parse_title("无职转生 第二季").kind);
        assert_eq!(k_s3a, k_s3b, "同季别名无 sid 应同键");
        assert_ne!(k_s3a, k_s2, "异季不合并");
    }

    #[test]
    fn migration_idempotent_preserves_watch_and_online() {
        let mut root: Map<String, Value> = json!({
            "watch": {"F:\\AAA\\ep14.mkv": {"pos": 14.0, "duration": 1440.0, "done": true, "at": "2026-01-01T00:00:00"}},
            "onlineWatch": {
                "无职转生 第三季": {"name":"无职转生 第三季","ep":3,"pos":6.0,"duration":100.0,"done":false,"at":"2026-01-02T00:00:00","bgmSid":501963,"eps":{"3":{"pos":6.0,"duration":100.0,"done":false,"at":"2026-01-02T00:00:00"}}},
                "别的番": {"name":"别的番","ep":5,"pos":9.0,"duration":100.0,"done":true,"at":"2026-01-03T00:00:00","bgmSid":470660,"eps":{}}
            },
            "seriesDone": {"无职转生": true},
            "resumePinned": {"无职转生": "2026-01-04T00:00:00"}
        }).as_object().unwrap().clone();
        let recs: Vec<(String, Value)> = vec![];
        let changed1 = migrate_anime_root(&mut root, &recs);
        assert!(changed1, "首次迁移应有改动");
        assert_eq!(root.get("_schema").and_then(Value::as_u64), Some(2));
        let ow = root.get("onlineWatch").and_then(Value::as_object).unwrap();
        assert_eq!(ow.len(), 2, "两条在线记录都应保留（不同 bgmSid 不合）");
        assert!(ow.contains_key("bgm:501963"), "无职转生记录键应改 bgm:501963");
        assert!(ow.contains_key("bgm:470660"));
        let rec = ow.get("bgm:501963").unwrap();
        assert_eq!(rec["pos"].as_f64(), Some(6.0), "旧 pos 保留");
        assert_eq!(rec["ep"].as_u64(), Some(3));
        assert!(root.get("watch").and_then(Value::as_object).unwrap().contains_key("F:\\AAA\\ep14.mkv"), "watch 不丢");
        let snap = Value::Object(root.clone());
        let changed2 = migrate_anime_root(&mut root, &recs);
        assert!(!changed2, "第二次应幂等无改动");
        assert_eq!(Value::Object(root.clone()), snap, "二次迁移内容不变");
    }

    #[test]
    fn migration_keeps_legacy_key_without_name() {
        let mut root: Map<String, Value> = json!({
            "onlineWatch": {"somelegacykey": {"ep":2,"pos":1.0,"at":"2026-01-01T00:00:00"}}
        }).as_object().unwrap().clone();
        migrate_anime_root(&mut root, &[]);
        let ow = root.get("onlineWatch").and_then(Value::as_object).unwrap();
        assert!(ow.contains_key("somelegacykey"), "无名字的 legacy 键应原样保留不丢");
    }

    #[test]
    fn save_online_watch_stores_bgm_sid() {
        let dir = tmp("online");
        let mut body: Map<String, Value> = Map::new();
        body.insert("name".into(), json!("无职转生 第三季"));
        body.insert("bgmSid".into(), json!(501963));
        body.insert("dir".into(), json!("D:\\dl\\无职"));
        let res = save_online_watch_progress(&dir, &body, "无职转生 第三季", 3, 6.0, 100.0, false, "2026-01-02T00:00:00");
        assert_eq!(res["ok"].as_bool(), Some(true));
        let doc = read_anime_doc(&dir);
        let ow = doc.get("onlineWatch").and_then(Value::as_object).unwrap();
        let rec = ow.get("bgm:501963").expect("应按 bgmSid 落 card_key");
        assert_eq!(rec.get("bgmSid").and_then(Value::as_u64), Some(501963));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn with_anime_write_rejects_corrupt_and_does_not_overwrite() {
        let dir = tmp("corrupt");
        let path = dir.join("anime.json");
        std::fs::write(&path, b"{ this is not valid json ").unwrap();
        let res = with_anime_write(&dir, |root| {
            root.insert("watch".into(), json!({}));
            Value::Null
        });
        assert!(res.is_err(), "损坏文件写入应返回 Err 绝不覆盖");
        if let Ok(raw) = std::fs::read(&path) {
            let parsed = serde_json::from_slice::<Value>(&raw);
            assert!(parsed.is_err(), "原损坏文件不应被覆盖成合法 JSON");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

