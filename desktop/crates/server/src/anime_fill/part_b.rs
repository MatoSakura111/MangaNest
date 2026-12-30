use super::*;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 请求集号 → (仍缺的 remaining, 磁盘已有的 existing)。
///
/// 口径：只保留合法的正集号（>0），去重升序；`existing` = 请求里磁盘上已有视频的集，
/// `remaining` = 请求里磁盘仍缺的集。磁盘上有别的集不影响。
pub(super) fn plan_fill_eps(
    requested: &[i32],
    disk_have: &std::collections::BTreeSet<i32>,
) -> (Vec<i32>, Vec<i32>) {
    let mut want: Vec<i32> = requested.iter().copied().filter(|n| *n > 0).collect();
    want.sort_unstable();
    want.dedup();
    let mut remaining = Vec::new();
    let mut existing = Vec::new();
    for n in want {
        if disk_have.contains(&n) {
            existing.push(n);
        } else {
            remaining.push(n);
        }
    }
    (remaining, existing)
}

/// 路径归一化后比较的键：分隔符统一成 `/`、去尾部斜杠、小写（Windows 路径大小写不敏感）。
fn norm_path_key(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// 任务落点是否就是 `dir` 或在其子目录内（归一化分隔符后比较；空路径一律不算）。
fn path_in_dir(task_path: &str, dir: &str) -> bool {
    let tp = norm_path_key(task_path);
    let d = norm_path_key(dir);
    if tp.is_empty() || d.is_empty() {
        return false;
    }
    tp == d || tp.starts_with(&format!("{d}/"))
}

/// `dir` 内「仍在下载（未完成且非 error）」的活跃 BT 任务名集合。
///
/// librqbit 下载时会把文件预分配到完整长度、并以最终文件名直接写进番目录，
/// `walk_dir` 的体积过滤挡不住 99% 残片：卡 99% 强关后重开点补齐，若不排除这些残片，
/// 会被当成「本地已有」永久跳过。这里只收落点落在 `dir`（含子目录）内、`done==false`
/// 且 `state != "error"` 的任务名；`path`/`content_path` 为空的、或不属于 `dir` 的一律不计。
async fn active_partial_names(state: &AppState, dir: &str) -> std::collections::BTreeSet<String> {
    let mut out = std::collections::BTreeSet::new();
    let list = btdl::tasks(state, 2000).await;
    let Some(arr) = list.get("items").and_then(Value::as_array) else {
        return out;
    };
    for t in arr {
        let done = t.get("done").and_then(Value::as_bool).unwrap_or(false);
        let st = t.get("state").and_then(Value::as_str).unwrap_or("");
        if done || st == "error" {
            continue;
        }
        let path = t.get("path").and_then(Value::as_str).unwrap_or("");
        let content = t.get("content_path").and_then(Value::as_str).unwrap_or("");
        if !path_in_dir(path, dir) && !path_in_dir(content, dir) {
            continue;
        }
        let name = t.get("name").and_then(Value::as_str).unwrap_or("").trim();
        if !name.is_empty() {
            out.insert(name.to_string());
        }
    }
    out
}

/// 文件是否属于本目录里「仍在下载（未完成、非 error）」的活跃 BT 任务残片。
///
/// 只按「文件名 ↔ torrent 名」匹配：单文件 torrent 落盘文件名通常就是 torrent 名
/// （去扩展名后相等或互相包含）。**不按集号粗匹配**——同集可能有多个版本，同一集号下
/// 的其它完整版本必须保留；只有名字对得上的残片才排除，避免把完整老文件误杀。
fn belongs_to_active_partial(
    file_name: &str,
    active_names: &std::collections::BTreeSet<String>,
) -> bool {
    if active_names.is_empty() {
        return false;
    }
    let file = file_name.trim();
    if file.is_empty() {
        return false;
    }
    let stem = Path::new(file)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(file);
    active_names.iter().any(|n| {
        let n = n.trim();
        if n.is_empty() {
            return false;
        }
        stem == n || file.contains(n) || (n.contains(stem) && stem.len() >= 8)
    })
}

/// 单目录本地扫描 → 磁盘上已有视频的集号集合。
///
/// 直接复用 core `walk_dir`（与后台索引扫描同一个公开入口、同一套体积/命名/junction 过滤口径），
/// `loose` 传空：正式扫描的 `loose`（`loose_dirs` = 扫描根 + 固定盘符）只用来把**库根这一层**
/// 直接散落的视频判成在线缓存、不计入索引；本函数扫的是某一部番自己的目录（通常是库根下的子目录，
/// 不等于任何库根），`walk_dir` 的 `in_loose` 只对「当前目录 == loose 根」这一层生效，故对这些
/// 子目录空 `loose` 与正式扫描口径完全等价，不会改变集号集合。
/// 集号用 `mh_core::anime::episode_of(name).1`——与入库 `series_of` 里 `Episode.e` 取的是**同一个函数、
/// 同一个值**；`walk_dir` 递归整棵子树，故同季 `Season 01`/`Season 02` 子目录里的 11/12 集也照收，
/// 而 `group`/`bucket_key` 只做「按目录归部」、不按季丢集，故本地对账集号与入库集号一致。
///
/// `active_names` 是本目录内仍在下载的活跃任务名：命中这些名字的文件是残片（预分配了完整
/// 长度、实际只下了一半），一律不算「磁盘已有」，否则卡 99% 强关重开会永久跳过该集。
pub(super) fn disk_episodes(
    dir: &str,
    active_names: &std::collections::BTreeSet<String>,
) -> std::collections::BTreeSet<i32> {
    let mut out = std::collections::BTreeSet::new();
    let root = Path::new(dir);
    if !root.is_dir() {
        return out;
    }
    mh_core::anime::walk_dir(
        root,
        &[] as &[String],
        &[] as &[String],
        &|| false,
        &mut |f| {
            if belongs_to_active_partial(&f.name, active_names) {
                return;
            }
            let ep = mh_core::anime::episode_of(&f.name).1;
            if ep > 0 {
                out.insert(ep as i32);
            }
        },
        &mut || {},
    );
    out
}

/// 补齐前的磁盘预对账：先排除本目录内活跃残片，再算出「仍缺」与「已有」的集号。
///
/// 残片 = 本目录里仍在下载、未完成、非 error 的 BT 任务文件（见 `active_partial_names`）。
/// 不排除的话，卡 99% 强关重开后重开点补齐，会把只下了半集的预分配文件当成「本地已有」永久跳过。
async fn precheck_disk(state: &AppState, dir: &str, eps: &[u32]) -> (Vec<u32>, Vec<u32>) {
    let active_names = active_partial_names(state, dir).await;
    let disk_have = disk_episodes(dir, &active_names);
    let req: Vec<i32> = eps.iter().map(|n| *n as i32).collect();
    let (remaining_i, existing_i) = plan_fill_eps(&req, &disk_have);
    let existing = existing_i.iter().map(|n| *n as u32).collect();
    let remaining = remaining_i.iter().map(|n| *n as u32).collect();
    (remaining, existing)
}

/// 请求一次 `dir` 的定向后台扫描（不阻塞，索引由 worker 稍后落盘；前端轮询 list 看到新集）。
fn trigger_rescan(state: &AppState, dir: &str) {
    let roots = vec![dir.to_string()];
    let _ = state.anime.start_scan(
        state.config(),
        state.data_dir.clone(),
        Some(roots),
        "补齐缺集：刷新索引",
    );
}

/// 补齐缺集：直接下载进本番目录（不打开播放器、不落缓存）。
pub async fn fill(state: Arc<AppState>, name: &str, eps: &[u32], dir: &str) -> Value {
    if eps.is_empty() {
        return json!({"ok": false, "error": "没有要补的集"});
    }
    let name = name.trim();
    if name.is_empty() {
        return json!({"ok": false, "error": "没有番名"});
    }
    let save = dir.trim();
    if save.is_empty() || !Path::new(save).is_dir() {
        return json!({
            "ok": false,
            "error": format!("找不到这部番的目录：{}", if save.is_empty() { "（空）" } else { save }),
        });
    }

    // 磁盘预对账：先看本番目录里已有哪几集，已有的不再搜索选种/重复加种。
    // 本目录里仍在下载、未完成的 BT 残片不算「已有」，见 precheck_disk。
    let (eps, existing) = precheck_disk(&state, save, eps).await;
    if eps.is_empty() {
        // 请求的集全在磁盘上了：不搜网、不加种；只触发一次定向扫描刷新索引。
        trigger_rescan(&state, save);
        return json!({
            "ok": true,
            "mode": "skipped",
            "added": 0,
            "no": [],
            "hashes": [],
            "hash": "",
            "existing": existing,
            "dir": save,
        });
    }
    if !existing.is_empty() {
        // 部分已存在：也顺手触发定向扫描，让新补齐的集尽快入库。
        trigger_rescan(&state, save);
    }

    // 先确保 VPN/代理探路已完成，否则首次搜索 5 个 RSS 源时 nyaa/dmhy/acgnx 会走直连直接撞墙。
    let cfg = state.config();
    let _ = crate::cloud::proxy::resolve(&mh_core::store::s(cfg.get("httpProxy"))).await;

    let r = anime_resources::search_resources(state.clone(), name, 1000).await;
    let items = r
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        anime_resources::cache_drop(name);
        return json!({
            "ok": false,
            "error": "没搜到缺的这几集的资源（字幕组可能还没发），过几天再试",
            "no": eps,
            "existing": existing,
        });
    }
    let (_, local_season) = bare_query(name);
    let (singles, mut no) = pick_singles(&items, &eps, local_season);
    let pack = if no.is_empty() {
        None
    } else {
        pick_pack(&state, &items, &no, 0).await
    };
    if let Some(p) = &pack {
        no.retain(|n| !p.want.iter().any(|(e, _)| e == n));
    }
    let mut plan = Plan { singles, pack, no };
    let left: Vec<u32> = eps
        .iter()
        .copied()
        .filter(|n| !plan_covers(&plan, *n))
        .collect();
    if !left.is_empty() {
        let (bare, season) = bare_query(name);
        if !bare.is_empty() && bare != name {
            let more = anime_resources::search_resources(state.clone(), &bare, 300).await;
            if let Some(items2) = more.get("items").and_then(Value::as_array) {
                if let Some(more_pack) = pick_pack(&state, items2, &left, season).await {
                    let old = plan.pack.as_ref().map(|p| p.want.len()).unwrap_or(0);
                    if more_pack.want.len() > old {
                        plan.pack = Some(more_pack);
                    }
                }
            }
        }
    }
    plan.no = eps
        .iter()
        .copied()
        .filter(|n| !plan_covers(&plan, *n))
        .collect();
    if plan.singles.is_empty() && plan.pack.is_none() {
        anime_resources::cache_drop(name);
        let (bare, _) = bare_query(name);
        if !bare.is_empty() && bare != name {
            anime_resources::cache_drop(&bare);
        }
        return json!({
            "ok": false,
            "error": "没找到缺的这几集的资源（字幕组可能还没发），过几天再试",
            "no": plan.no,
            "existing": existing,
        });
    }
    match run_plan(&state, &plan, save).await {
        Ok((added, mode, hashes, _dup)) => json!({
            "ok": true,
            "mode": mode,
            "added": added,
            "no": plan.no,
            "hashes": hashes,
            "hash": hashes.first().cloned().unwrap_or_default(),
            "existing": existing,
            "dir": save,
        }),
        Err(e) => json!({"ok": false, "error": e, "no": plan.no, "existing": existing}),
    }
}

/// 同 query 最近多久内成功 warm 过就跳过（防详情频繁打开重复出网）。
const WARM_REUSE: Duration = Duration::from_secs(60);
/// warm 短路表最多留几条（有界，超时清理）。
const WARM_MAX: usize = 200;

fn warm_seen() -> &'static Mutex<HashMap<String, Instant>> {
    static M: std::sync::OnceLock<Mutex<HashMap<String, Instant>>> = std::sync::OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 该 query 是否在 `WARM_REUSE` 窗口内成功 warm 过（顺手清过期项，保持有界）。
fn warm_recently(q: &str) -> bool {
    let Ok(mut g) = warm_seen().lock() else {
        return false;
    };
    let now = Instant::now();
    g.retain(|_, at| now.duration_since(*at) < WARM_REUSE);
    g.contains_key(q)
}

/// 记一次成功 warm（有界：满了扔最旧一条）。
fn mark_warmed(q: &str) {
    let Ok(mut g) = warm_seen().lock() else {
        return;
    };
    let now = Instant::now();
    g.retain(|_, at| now.duration_since(*at) < WARM_REUSE);
    if g.len() >= WARM_MAX && !g.contains_key(q) {
        if let Some(old) = g.iter().min_by_key(|(_, at)| **at).map(|(k, _)| k.clone()) {
            g.remove(&old);
        }
    }
    g.insert(q.to_string(), now);
}

/// 详情页或追更页一打开就把代理与首趟搜索先跑掉（后台，不阻塞、失败静默）。
///
/// 用与页面一致的规范化 query（`name.trim()` + limit 1000）调 `search_resources`，
/// 靠其「在途单飞」把预热与页面并发请求合并成一次出网；同 query 60 秒内成功预热过则跳过。
pub fn warm(state: Arc<AppState>, name: String) {
    let key = name.trim().to_string();
    if key.is_empty() || warm_recently(&key) {
        return;
    }
    tokio::spawn(async move {
        let cfg = state.config();
        let _ = crate::cloud::proxy::resolve(&mh_core::store::s(cfg.get("httpProxy"))).await;
        let doc = anime_resources::search_resources(state, &key, 1000).await;
        if doc.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            mark_warmed(&key);
        }
    });
}

/// `POST /api/anime/fill {"name","eps","dir"}` —— 补齐缺集 / 追更。
pub async fn post_fill(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let eps: Vec<u32> = b
        .get("eps")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| {
                    v.as_u64()
                        .or_else(|| {
                            v.as_i64()
                                .and_then(|x| u32::try_from(x).ok())
                                .map(u64::from)
                        })
                        .and_then(|x| u32::try_from(x).ok())
                })
                .collect()
        })
        .unwrap_or_default();
    axum::Json(fill(state, &s_of(&b, "name"), &eps, &s_of(&b, "dir")).await).into_response()
}

/// `POST /api/anime/fill/warm {"name"}` —— 把补齐要用的搜索先在后台跑掉。
pub async fn post_fill_warm(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let name = s_of(&b, "name");
    let queued = !name.is_empty();
    if queued {
        warm(state, name);
    }
    axum::Json(json!({"ok": true, "queued": queued})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(src: &str, title: &str, seeds: u64) -> Value {
        json!({
            "src": src, "title": title, "seeders": seeds,
            "torrent": format!("https://x/{}.torrent", title.len()),
            "magnet": "",
        })
    }

    fn names(v: &[&str]) -> std::collections::BTreeSet<String> {
        v.iter().map(|s| (*s).to_string()).collect()
    }

    /// 活跃残片：文件名去扩展名后等于 torrent 名，或文件名包含 torrent 名 → 判为残片。
    #[test]
    fn active_partial_files_are_excluded() {
        let active = names(&["[组] 某番 - 01 [1080p]"]);
        assert!(belongs_to_active_partial("[组] 某番 - 01 [1080p].mkv", &active));
        assert!(belongs_to_active_partial(
            "[组] 某番 - 01 [1080p][ABCD1234].mkv",
            &active
        ));
    }

    /// 同集另一个已经下完的完整版本（名字对不上活跃残片）必须保留，不能被集号误杀。
    #[test]
    fn completed_same_episode_version_is_kept() {
        let active = names(&["Show.S01E01.720p.WEB-DL"]);
        assert!(!belongs_to_active_partial(
            "Show.S01E01.1080p.BluRay.mkv",
            &active
        ));
    }

    /// 没有活跃残片时一切原样保留。
    #[test]
    fn empty_active_names_keeps_everything() {
        let empty = std::collections::BTreeSet::<String>::new();
        assert!(!belongs_to_active_partial("任意文件 - 01.mkv", &empty));
    }

    /// 不相关的活跃 torrent 名不得误杀本目录里的正常文件。
    #[test]
    fn unrelated_active_torrent_does_not_false_kill() {
        let active = names(&["完全不相干的种子名字 XXXX"]);
        assert!(!belongs_to_active_partial(
            "[组] 某番 - 01 [1080p].mkv",
            &active
        ));
    }

    #[test]
    fn quality_trades_resolution_against_seeders() {
        let uhd = item("mikan", "[组] 某番 - 01 [2160p]", 300);
        let fhd = item("mikan", "[组] 某番 - 01 [1080p]", 300);
        let hd = item("mikan", "[组] 某番 - 01 [720p]", 300);
        assert!(quality(&uhd) > quality(&fhd));
        assert!(quality(&fhd) > quality(&hd));
        // 做种多的 720p 可以压过没人做种的 1080p
        let dead = item("acgnx", "[组] 某番 - 01 [1080p]", 0);
        assert!(
            quality(&hd) > quality(&dead),
            "200 种 720p 应该压过 0 种 1080p"
        );
    }

    #[test]
    fn bare_query_strips_only_trailing_season() {
        assert_eq!(bare_query("无职转生 第三季"), ("无职转生".into(), 3));
        assert_eq!(bare_query("无职转生 S2"), ("无职转生".into(), 2));
        assert_eq!(bare_query("无职转生 2期"), ("无职转生".into(), 2));
        assert_eq!(bare_query("无职转生 Season 3"), ("无职转生".into(), 3));
        assert_eq!(
            bare_query("无职转生 到了异世界就拿出真本事"),
            ("无职转生 到了异世界就拿出真本事".into(), 0)
        );
    }

    #[test]
    fn same_season_requires_explicit_marker() {
        assert!(same_season(3, "无职转生 第三季"));
        assert!(same_season(3, "[组] 无职转生 S03 [1080p]"));
        assert!(!same_season(3, "无职转生 S030"), "S030 不是 3");
        assert!(!same_season(3, "无职转生 第二季"));
        assert!(same_season(2, "无职转生 Ⅱ"));
        assert!(same_season(0, "什么都行"), "0 表示不限制");
    }

    /// ★ 真机 2026-11-23：本地要补第一季第 1 集，资源页里只剩 `Frieren S2 - 01`，
    /// 按"同集号 + 画质最高"选就把第二季的第 1 集下进了第一季目录。
    #[test]
    fn wrong_season_is_rejected() {
        assert_eq!(
            season_of_title("[Feibanyama] Frieren Beyond Journeys End S2 - 01 [2160p]"),
            2
        );
        assert!(
            !season_fits(0, "[组] 某番 S2 - 01 [1080p]"),
            "第一季不能补 S2"
        );
        assert!(season_fits(0, "[组] 某番 S1 - 01 [1080p]"));
        assert!(
            season_fits(0, "[组] 某番 - 01 [1080p]"),
            "没写季就按同季处理"
        );
        assert!(season_fits(2, "[组] 某番 S02 - 01 [1080p]"));
        assert!(!season_fits(2, "[组] 某番 S3 - 01 [1080p]"));
    }

    #[test]
    fn higher_season_is_not_used_for_first_season() {
        let items = vec![
            item("acgnx", "[Feibanyama] Frieren S2 - 01 [2160p]", 100),
            item("dmhy", "[组] 葬送的芙莉莲 - 01 [1080p]", 10),
        ];
        let plan = pick_singles(&items, &[1], 0);
        assert_eq!(plan.0.len(), 1);
        assert!(
            title_of(&plan.0[0].1[0]).contains("葬送的芙莉莲"),
            "必须选第一季那条：{:?}",
            plan.0[0].1
        );
    }

    /// 磁盘预对账：请求里合法正集号去重升序，磁盘已有的跳过、其余仍缺。
    #[test]
    fn plan_fill_eps_table_driven() {
        let set = |v: &[i32]| v.iter().copied().collect::<std::collections::BTreeSet<i32>>();
        let cases: Vec<(Vec<i32>, Vec<i32>, Vec<i32>, Vec<i32>)> = vec![
            (vec![11, 12], vec![11, 12], vec![], vec![11, 12]),
            (vec![11, 12], vec![11], vec![12], vec![11]),
            (vec![12, 11, 11, 0, 12], vec![11], vec![12], vec![11]),
            (vec![1, 2], vec![3, 4], vec![1, 2], vec![]),
        ];
        for (req, have, want_rem, want_ex) in cases {
            let (rem, ex) = plan_fill_eps(&req, &set(&have));
            assert_eq!(rem, want_rem, "req={req:?} have={have:?}");
            assert_eq!(ex, want_ex, "req={req:?} have={have:?}");
        }
    }

    #[test]
    fn single_episode_picks_the_best_quality() {
        let items = vec![
            item("mikan", "[组] 某番 - 01 [720p]", 10),
            item("acgnx", "[组] 某番 - 01 [1080p]", 30),
            item("dmhy", "[组] 某番 - 02 [1080p]", 5),
        ];
        let (singles, no) = pick_singles(&items, &[1, 2], 0);
        assert_eq!(singles.len(), 2);
        assert_eq!(singles[0].0, 1);
        assert!(
            title_of(&singles[0].1[0]).contains("1080p"),
            "同集要 1080p 那条"
        );
        assert!(no.is_empty());
    }
}

