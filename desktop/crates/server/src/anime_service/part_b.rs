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
    if empty(o, "cover") && !d_cover.is_empty() {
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
        assert_eq!(
            c["cover"].as_str(),
            Some("https://www.akianime.cc/upload/a.jpg"),
            "本地空封面用在线封面补上"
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

pub(super) fn read_anime_doc(data_dir: &Path) -> Value {
    let path = data_dir.join("anime.json");
    let Ok(raw) = std::fs::read(&path) else {
        return json!({});
    };
    serde_json::from_slice::<Value>(&raw).unwrap_or_else(|_| json!({}))
}

pub(super) fn write_anime_doc(data_dir: &Path, doc: &Value) {
    if let Err(e) = mh_core::atomic::atomic_json(&data_dir.join("anime.json"), doc, Some(1)) {
        tracing::warn!(error = %e, "观看记录落盘失败（不影响播放）");
    }
}

/// `data/anime.json` 里的 `{seen: {路径: 时间}}`。
pub fn seen_map(data_dir: &Path) -> Value {
    read_anime_doc(data_dir)
        .get("seen")
        .cloned()
        .unwrap_or_else(|| json!({}))
}

/// `data/anime.json` 里的 `{watch: {路径: {pos, duration, done, at}}}`。
pub fn watch_map(data_dir: &Path) -> Value {
    read_anime_doc(data_dir)
        .get("watch")
        .cloned()
        .unwrap_or_else(|| json!({}))
}

/// `data/anime.json` 里的 `{onlineWatch: {name_key: {ep, label, pos, duration, done, at, eps}}}`。
/// 读取时按 `eps` 归一顶层最远进度，确保旧数据里回看过前几集也不会回退。
pub fn online_watch_map(data_dir: &Path) -> Value {
    let mut val = read_anime_doc(data_dir)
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

/// 从在线观看记录（顶层 + `eps` 映射）推导最远单调进度，返回 `(ep, label, pos, dur, done, latest_at)`。
pub(super) fn furthest_online_ep(r: &Map<String, Value>) -> (u64, String, f64, f64, bool, String) {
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
    let mut latest_at = r.get("at").and_then(Value::as_str).unwrap_or("").to_string();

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
            let e_at = v.get("at").and_then(Value::as_str).unwrap_or("");
            if e_at > latest_at.as_str() {
                latest_at = e_at.to_string();
            }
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

pub fn is_ep_done(pos: f64, duration: f64, done_flag: bool) -> bool {
    if done_flag {
        return true;
    }
    if duration > 60.0 && pos.is_finite() && pos >= 0.0 {
        (pos / duration) >= 0.90 || (duration - pos) <= 90.0
    } else {
        false
    }
}

/// 记下「看过这一集」。保留 `watch` / `onlineWatch` 字段，失败不影响播放。
pub fn mark_seen(data_dir: &Path, path: &str) {
    let mut doc = read_anime_doc(data_dir);
    if !doc.is_object() {
        doc = json!({});
    }
    if let Some(root) = doc.as_object_mut() {
        let seen = root
            .entry("seen".to_string())
            .or_insert_with(|| json!({}));
        if !seen.is_object() {
            *seen = json!({});
        }
        if let Some(map) = seen.as_object_mut() {
            map.insert(path.to_string(), json!(iso_now()));
        }
    }
    write_anime_doc(data_dir, &doc);
}

/// 记录本地剧集或在线番剧的播放进度（位置、时长、是否看完）。
pub fn save_watch_progress(data_dir: &Path, body: &Map<String, Value>) -> Value {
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
        let mut final_pos = pos;
        let mut final_dur = dur;
        let mut final_done = done;
        let mut doc = read_anime_doc(data_dir);
        if !doc.is_object() {
            doc = json!({});
        }
        if let Some(root) = doc.as_object_mut() {
            let seen = root.entry("seen".to_string()).or_insert_with(|| json!({}));
            if !seen.is_object() { *seen = json!({}); }
            if let Some(m) = seen.as_object_mut() {
                m.insert(full.clone(), json!(at));
            }
            let watch = root.entry("watch".to_string()).or_insert_with(|| json!({}));
            if !watch.is_object() { *watch = json!({}); }
            if let Some(m) = watch.as_object_mut() {
                let prev = get_path_entry(m, &full).cloned();
                let prev_pos = prev.as_ref().and_then(|v| v.get("pos")).and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
                let prev_dur = prev.as_ref().and_then(|v| v.get("duration")).and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
                let prev_done = prev.as_ref().and_then(|v| v.get("done")).and_then(Value::as_bool).unwrap_or(false);
                // 进度单调前进：单集位置与已看状态绝不因重看或起播瞬间回退
                final_dur = if dur > 0.0 { dur } else { prev_dur };
                final_pos = pos.max(prev_pos);
                final_done = prev_done || done || is_ep_done(final_pos, final_dur, false);
                m.insert(
                    full.clone(),
                    json!({ "pos": final_pos, "duration": final_dur, "done": final_done, "at": at }),
                );
            }
        }
        write_anime_doc(data_dir, &doc);
        return json!({
            "ok": true, "path": full,
            "pos": final_pos, "duration": final_dur, "done": final_done, "at": at
        });
    }

    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let ep = body.get("ep").and_then(Value::as_u64).unwrap_or(0);
    if !name.is_empty() && ep > 0 {
        return save_online_watch_progress(data_dir, body, name, ep, pos, dur, done, &at);
    }

    json!({ "ok": false, "error": "缺少 path 或 name/ep" })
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
    let key = anime::name_key(name);
    let label = body
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("第 {ep} 集"));
    let mut doc = read_anime_doc(data_dir);
    if !doc.is_object() {
        doc = json!({});
    }
    let mut out_pos = pos;
    let mut out_dur = dur;
    let mut out_done = done;
    let mut max_ep = ep;
    let mut max_label = label.clone();
    let mut max_pos = pos;
    let mut max_dur = dur;
    let mut max_done = done;
    let mut out_count = body.get("count").and_then(Value::as_u64).unwrap_or(0);
    if let Some(root) = doc.as_object_mut() {
        let ow = root.entry("onlineWatch".to_string()).or_insert_with(|| json!({}));
        if !ow.is_object() { *ow = json!({}); }
        if let Some(m) = ow.as_object_mut() {
            let rec = m.entry(key.clone()).or_insert_with(|| json!({}));
            if !rec.is_object() { *rec = json!({}); }
            if let Some(r) = rec.as_object_mut() {
                let prev_ep = r
                    .get("eps")
                    .and_then(Value::as_object)
                    .and_then(|em| em.get(&ep.to_string()))
                    .cloned();
                let prev_pos = prev_ep.as_ref().and_then(|v| v.get("pos")).and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
                let prev_dur = prev_ep.as_ref().and_then(|v| v.get("duration")).and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
                let prev_done = prev_ep.as_ref().and_then(|v| v.get("done")).and_then(Value::as_bool).unwrap_or(false);
                // 单集进度单调前进，不因重播或 0/0 起播心跳回退
                out_dur = if dur > 0.0 { dur } else { prev_dur };
                out_pos = pos.max(prev_pos);
                out_done = prev_done || done || is_ep_done(out_pos, out_dur, false);
                let eps = r.entry("eps".to_string()).or_insert_with(|| json!({}));
                if !eps.is_object() { *eps = json!({}); }
                if let Some(em) = eps.as_object_mut() {
                    em.insert(
                        ep.to_string(),
                        json!({ "pos": out_pos, "duration": out_dur, "done": out_done, "at": at }),
                    );
                }
                let (f_ep, f_label, f_pos, f_dur, f_done, _) = furthest_online_ep(r);
                max_ep = f_ep.max(ep);
                max_label = if max_ep == ep { label.clone() } else { f_label };
                max_pos = f_pos;
                max_dur = f_dur;
                max_done = f_done;
                r.insert("name".into(), json!(name));
                r.insert("ep".into(), json!(max_ep));
                r.insert("label".into(), json!(max_label));
                r.insert("pos".into(), json!(max_pos));
                r.insert("duration".into(), json!(max_dur));
                r.insert("done".into(), json!(max_done));
                r.insert("at".into(), json!(at));
                if out_count > 0 {
                    r.insert("count".into(), json!(out_count));
                } else {
                    out_count = r.get("count").and_then(Value::as_u64).unwrap_or(0);
                }
                for f in ["cover", "sid", "source", "year", "subject", "kind", "status", "desc", "dir"] {
                    let v = body.get(f).and_then(Value::as_str).unwrap_or("").trim();
                    if !v.is_empty() {
                        r.insert(f.into(), json!(v));
                    }
                }
            }
        }
    }
    write_anime_doc(data_dir, &doc);
    json!({
        "ok": true, "key": key, "ep": ep, "label": label,
        "pos": out_pos, "duration": out_dur, "done": out_done,
        "maxEp": max_ep, "maxLabel": max_label,
        "maxPos": max_pos, "maxDuration": max_dur, "maxDone": max_done,
        "count": out_count, "at": at,
    })
}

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

/// 合并同一部番的本地/在线续播记录：始终保留更靠后的观看进度（绝不回退），同时保留最新观看时间 `at`。
pub(super) fn merge_resume_item(map: &mut HashMap<String, Value>, key: String, mut item: Value) {
    let Some(old) = map.get(&key) else {
        map.insert(key, item);
        return;
    };
    let old_at = old.get("at").and_then(Value::as_str).unwrap_or("").to_string();
    let new_at = item.get("at").and_then(Value::as_str).unwrap_or("").to_string();
    let latest_at = if new_at >= old_at { new_at.clone() } else { old_at.clone() };
    let take_new = match resume_progress_cmp(&item, old) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => new_at > old_at,
    };
    if take_new {
        if let Some(o) = item.as_object_mut() {
            o.insert("at".into(), json!(latest_at));
        }
        map.insert(key, item);
    } else if latest_at > old_at {
        if let Some(existing) = map.get_mut(&key).and_then(Value::as_object_mut) {
            existing.insert("at".into(), json!(latest_at));
        }
    }
}

