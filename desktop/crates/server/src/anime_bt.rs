//! BT 相关路由。
//!
//! 决定：**不再提供 BT 边下边播** —— BT 只用于补齐缺集下载
//! （见 `anime_fill`）。所以这里：
//!
//! - `prepare` / `open` 如实回 `ok:false`，前端 2.5 秒**静默**回落在线源
//!   （不许假装准备好、也不许起播放器）；
//! - `scout` = 后台把补缺要用的搜索先跑掉（前端搜索页一打开就调，失败静默）；
//! - `cache` / `cache/clear` = 报告 / 清理 BT 缓存目录。本版不建流会话，
//!   缓存目录里可能留有历史缓存，要能看见、能清掉。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use crate::anime_onsrc::{body_obj, s_of};
use crate::btdl;
use crate::state::AppState;

/// BT 缓存根：与 `btdl` **实际写入**用的是同一个来源（`<data>/bt`，见
/// `btdl::engine` 里的 `state.data_dir.join("bt")`）。统计与清理都走这里，
/// 绝不在两处各拼各的路径 —— 否则页面统计去看一个不存在的目录，永远显示 0，
/// 而真实分片/临时媒体躺在 `data/bt` 里没人数。
pub(crate) fn bt_cache_root(state: &AppState) -> PathBuf {
    state.data_dir.join("bt")
}

/// 种子分片：BT 根目录下的 `.torrent` / `.bitv` 元数据文件。
fn is_seed_fragment(p: &Path) -> bool {
    p.is_file()
        && p.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("torrent") || s.eq_ignore_ascii_case("bitv"))
            .unwrap_or(false)
}

/// BT 缓存里**可安全清理**的条目：`downloads/`（临时媒体）+ 根目录的种子分片。
/// **不含** `session.json`（会话续传态）与 `dht/`（路由表），更不含动画库正片
/// `animeRoot/download/` —— 清理绝不碰用户动画库，这是安全红线。
pub(crate) fn bt_cache_paths(state: &AppState) -> Vec<PathBuf> {
    let root = bt_cache_root(state);
    let mut paths = vec![root.join("downloads")];
    let mut frags: Vec<PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            let p = e.path();
            if is_seed_fragment(&p) {
                frags.push(p);
            }
        }
    }
    frags.sort();
    paths.extend(frags);
    paths
}

fn dir_bytes(p: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(p) else {
        return 0;
    };
    let mut total = 0u64;
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() {
            total = total.saturating_add(dir_bytes(&e.path()));
        } else {
            total = total.saturating_add(md.len());
        }
    }
    total
}

/// 目录里的文件数（递归；不存在/读不了回 0）。
fn dir_files(p: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(p) else {
        return 0;
    };
    let mut n = 0u64;
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            n = n.saturating_add(dir_files(&e.path()));
        } else if ft.is_file() {
            n += 1;
        }
    }
    n
}

/// 路径的 `(字节, 文件数)`：单文件 = 自身长度/1；目录 = 递归；不存在回 (0,0)。
fn path_usage(p: &Path) -> (u64, u64) {
    match std::fs::metadata(p) {
        Ok(md) if md.is_file() => (md.len(), 1),
        Ok(md) if md.is_dir() => (dir_bytes(p), dir_files(p)),
        _ => (0, 0),
    }
}

/// 路径归一化键：分隔符统一 `/`、去尾斜杠、小写（Windows 大小写不敏感）。
/// 仅用于把「两个任务是否指向同一个落盘文件」对齐到同一个 key。
fn norm_fs_path(p: &Path) -> String {
    p.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// 一个未完成 BT 任务的候选残片文件（喂给 [`filter_bt_partial_files`]）。
pub(crate) struct CandidateFile {
    pub path: PathBuf,
}

/// 核心安全过滤：从候选残片里挑出**可以删**的路径。
///
/// 规则：`done_paths`（已完成任务的全部选中文件，规范化串）里出现的一律保留——
/// 防两个 torrent 共享同一落盘文件时误删已完成正片；同路径去重；空路径丢弃。
/// 只从候选里选，绝不凭空加入候选外的路径。
pub(crate) fn filter_bt_partial_files(
    candidates: Vec<CandidateFile>,
    done_paths: &BTreeSet<String>,
) -> Vec<PathBuf> {
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut out = Vec::new();
    for c in candidates {
        let key = norm_fs_path(&c.path);
        if key.is_empty() || done_paths.contains(&key) {
            continue;
        }
        if seen.insert(key) {
            out.push(c.path);
        }
    }
    out
}

/// 当前未完成 BT 任务选中文件里**真实落在盘上**的部分：`(字节, 文件数, 完整路径)`。
/// 供「bt」缓存行统计与弹窗展示共用，保证两处数字一致。
pub(crate) async fn unfinished_partial_stats(state: &AppState) -> (u64, u64, Vec<PathBuf>) {
    let tasks = btdl::unfinished_task_files(state).await;
    let mut bytes = 0u64;
    let mut files = 0u64;
    let mut paths = Vec::new();
    for t in tasks {
        for f in t.files {
            if let Ok(md) = std::fs::metadata(&f) {
                if md.is_file() {
                    bytes = bytes.saturating_add(md.len());
                    files += 1;
                    paths.push(f);
                }
            }
        }
    }
    (bytes, files, paths)
}

/// 未完成 BT 残片的完整路径集合（「bt」行 `paths` 需要展示真实落点）。
pub(crate) async fn unfinished_partial_paths(state: &AppState) -> Vec<PathBuf> {
    unfinished_partial_stats(state).await.2
}

/// 一次 BT 清理的结果。
pub(crate) struct BtPurgeOutcome {
    pub freed: u64,
    pub files: u64,
    pub errors: Vec<String>,
}

/// 安全清理 BT 缓存：`data/bt` 缓存（downloads 内容 + 根种子分片）**加上**当前未完成
/// BT 任务的残缺分片。绝不递归删番剧目录、绝不碰已完成（`done==true`）文件。
///
/// 清理未完成残片前**重新计算一遍**未完成集合（防 TOCTOU：刚下完的任务此时已 done，
/// 不在集合里就不会被误删），并排除任何同时被已完成任务选中的共享文件；随后先 `forget`
/// 未完成任务（释放 Windows 文件句柄、不删文件），再逐个删安全过滤后的残片文件。
pub(crate) async fn purge_bt_cache(state: &AppState) -> BtPurgeOutcome {
    let root = bt_cache_root(state);
    let mut freed = 0u64;
    let mut files = 0u64;
    let mut errors: Vec<String> = Vec::new();

    // 1) data/bt 缓存目录（downloads 内容 + 根种子分片），只限 bt 根内。
    for p in bt_cache_paths(state) {
        if !p.starts_with(&root) {
            errors.push(format!("{}：不在缓存根内", p.to_string_lossy()));
            continue;
        }
        if !p.exists() {
            continue;
        }
        let (b, n) = path_usage(&p);
        let res = if p.is_dir() {
            std::fs::remove_dir_all(&p)
        } else {
            std::fs::remove_file(&p)
        };
        match res {
            Ok(()) => {
                freed = freed.saturating_add(b);
                files = files.saturating_add(n);
            }
            Err(e) => errors.push(format!("{}：{e}", p.to_string_lossy())),
        }
    }

    // 2) 未完成 BT 任务残片。
    let tasks = btdl::task_file_lists(state).await;
    let mut done_paths: BTreeSet<String> = BTreeSet::new();
    for t in tasks.iter().filter(|t| t.done) {
        for f in &t.files {
            done_paths.insert(norm_fs_path(f));
        }
    }
    let mut candidates: Vec<CandidateFile> = Vec::new();
    let mut unfinished_hashes: Vec<String> = Vec::new();
    for t in tasks.iter().filter(|t| !t.done) {
        unfinished_hashes.push(t.hash.clone());
        for f in &t.files {
            if std::fs::metadata(f).map(|m| m.is_file()).unwrap_or(false) {
                candidates.push(CandidateFile { path: f.clone() });
            }
        }
    }
    for h in &unfinished_hashes {
        let _ = btdl::remove(state, h, false).await; // forget：移除任务、不删文件
    }
    for f in filter_bt_partial_files(candidates, &done_paths) {
        let len = std::fs::metadata(&f).map(|m| m.len()).unwrap_or(0);
        match std::fs::remove_file(&f) {
            Ok(()) => {
                freed = freed.saturating_add(len);
                files = files.saturating_add(1);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => errors.push(format!("{}：{e}", f.to_string_lossy())),
        }
    }

    BtPurgeOutcome {
        freed,
        files,
        errors,
    }
}

/// `GET /api/anime/bt/cache` —— 缓存总账（设置页「动画播放与 BT」弹层用）。
///
/// 字段照前端：`totalBytes / bytes / streamBytes / totalLogicalBytes /
/// limitGB / tasks / dir`。
///
/// 没有流会话，缓存目录里的分片只是历史缓存；
/// 补缺集下载的文件直接进动画库、不在缓存里。所以不再编「owned」，
/// 改成如实报**当前下载任务数**（引擎没启动过就是 0，也不冷启 DHT）。
pub async fn get_cache(State(state): State<Arc<AppState>>) -> Response {
    let root = bt_cache_root(&state);
    // 临时媒体（downloads/）+ 根目录种子分片（.torrent/.bitv），与清理白名单同一口径。
    let media = dir_bytes(&root.join("downloads"));
    let mut frags = 0u64;
    for p in bt_cache_paths(&state) {
        if p.is_file() {
            frags = frags.saturating_add(std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0));
        }
    }
    // 未完成 BT 任务实际落盘的残缺分片：与「bt」缓存行同一口径，弹窗和主行数字一致。
    let (partial_bytes, partial_files, _paths) = unfinished_partial_stats(&state).await;
    let total = media.saturating_add(frags).saturating_add(partial_bytes);
    let tasks = if btdl::started() {
        btdl::unfinished_task_files(&state).await.len()
    } else {
        0
    };
    let cfg = state.config();
    let limit = cfg
        .get("animeBtCacheGB")
        .and_then(Value::as_f64)
        .filter(|n| *n > 0.0)
        .unwrap_or(20.0);
    axum::Json(json!({
        "ok": true,
        "totalBytes": total,
        "bytes": media,
        "streamBytes": frags,
        "partialBytes": partial_bytes,
        "partialFiles": partial_files,
        "totalLogicalBytes": total,
        "limitGB": limit,
        "tasks": tasks,
        "dir": root.join("downloads").to_string_lossy(),
        "note": "统计 data/bt 缓存与当前未下完的 BT 残缺分片；清理由用户手动确认，只移除未完成分片、不影响已下完的正片",
    }))
    .into_response()
}

/// `POST /api/anime/bt/cache/clear` —— 清空 BT 缓存（只动缓存目录，不碰动画库）。
///
/// 与 `/api/cache/purge {ids:["bt"]}` 走**同一套**安全清理（[`purge_bt_cache`]）：
/// 清理 data/bt 缓存 + 当前未完成任务的残缺分片，绝不碰已完成正片与动画库。
pub async fn post_cache_clear(State(state): State<Arc<AppState>>) -> Response {
    let out = purge_bt_cache(&state).await;
    axum::Json(json!({
        "ok": out.errors.is_empty(),
        "freed": out.freed,
        "removed": out.files,
        "errors": out.errors,
    }))
    .into_response()
}

/// `POST /api/anime/bt/prepare {"name","ep"}` —— 本版不提供 BT 边下边播。
///
/// 必须**立刻**回，别让前端空等 2.5 秒的定时器；前端拿到 `ok:false` 就回落在线源。
pub async fn post_prepare(body: Bytes) -> Response {
    let b = body_obj(&body);
    axum::Json(json!({
        "ok": false,
        "bt": false,
        "why": format!(
            "本版不做 BT 边下边播（{} 第 {} 集），走在线源",
            s_of(&b, "name"),
            s_of(&b, "ep"),
        ),
    }))
    .into_response()
}

/// `POST /api/anime/bt/open {"token","title"}` —— 同上，没有 BT 流会话可交给播放器。
pub async fn post_open() -> Response {
    axum::Json(json!({
        "ok": false,
        "error": "本版不做 BT 边下边播（BT 只用于补齐缺集下载）",
    }))
    .into_response()
}

/// `POST /api/anime/bt/scout {"name","ep"}` —— 后台把补缺要用的搜索先跑掉。
pub async fn post_scout(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let name = s_of(&b, "name");
    if name.is_empty() {
        return axum::Json(json!({"ok": false, "why": "没有番名"})).into_response();
    }
    let ep = b.get("ep").and_then(Value::as_u64).unwrap_or(1);
    crate::anime_fill::warm(state, name.clone());
    axum::Json(json!({"ok": true, "queued": true, "name": name, "ep": ep})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只把 `.torrent` / `.bitv` 当种子分片；session.json / dht / 媒体都不算。
    #[test]
    fn seed_fragment_matches_only_torrent_and_bitv() {
        let base = std::env::temp_dir().join(format!("mh-bt-frag-{}", std::process::id()));
        std::fs::create_dir_all(&base).expect("建目录");
        for name in ["a.torrent", "b.BITV", "c.json", "d.mkv"] {
            std::fs::write(base.join(name), b"x").expect("写文件");
        }
        assert!(is_seed_fragment(&base.join("a.torrent")));
        assert!(is_seed_fragment(&base.join("b.BITV")));
        assert!(!is_seed_fragment(&base.join("c.json")));
        assert!(!is_seed_fragment(&base.join("d.mkv")));
        assert!(
            !is_seed_fragment(&base.join("missing.torrent")),
            "不存在的文件不算"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn dir_bytes_is_recursive_and_missing_is_zero() {
        let base = std::env::temp_dir().join(format!(
            "mh-bt-cache-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let nested = base.join("a").join("b");
        std::fs::create_dir_all(&nested).expect("建测试目录");
        std::fs::write(nested.join("x.bin"), vec![7u8; 123]).expect("写测试文件");
        assert_eq!(dir_bytes(&base), 123);
        assert_eq!(dir_bytes(&base.join("missing")), 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    fn cand(p: &str) -> CandidateFile {
        CandidateFile {
            path: PathBuf::from(p),
        }
    }
    fn paths(v: &[PathBuf]) -> Vec<String> {
        v.iter().map(|p| norm_fs_path(p)).collect()
    }

    /// 已完成任务独占文件（不在候选）绝不入选；未完成残片入选；共享文件保留；
    /// 候选之外的文件不可能被删。
    #[test]
    fn filter_bt_partial_keeps_done_and_shared_protects() {
        let done_excl = "D:/Anime/某番/E01.mkv"; // 已完成任务独占
        let shared = "D:/Anime/某番/E02.mkv"; // 未完成任务在用，但也属于某已完成任务
        let partial = "D:/Anime/某番/E03.mkv.part"; // 纯未完成残片
        let mut done_paths = BTreeSet::new();
        done_paths.insert(norm_fs_path(Path::new(done_excl)));
        done_paths.insert(norm_fs_path(Path::new(shared)));

        // 候选只给「未完成任务在用的文件」，已完成独占文件根本不在候选里
        let candidates = vec![cand(shared), cand(partial), cand(partial)];
        let out = filter_bt_partial_files(candidates, &done_paths);
        let got = paths(&out);
        assert_eq!(got, vec![norm_fs_path(Path::new(partial))], "只删未完成残片：{got:?}");
        assert!(!got.contains(&norm_fs_path(Path::new(shared))), "与已完成任务共享的文件必须保留");
        assert!(!got.contains(&norm_fs_path(Path::new(done_excl))), "已完成独占文件绝不能出现在结果里");
    }

    /// 分隔符/大小写归一：`\\` 与 `/`、大小写不同也认成同一路径（去重且排除 done）。
    #[test]
    fn filter_bt_partial_normalizes_separators_and_case() {
        let mut done = BTreeSet::new();
        done.insert("d:/anime/a/e01.mkv".to_string());
        let candidates = vec![
            cand("D:\\Anime\\A\\E01.MKV"), // 与 done 同一路径（反斜杠+大写）→ 保留
            cand("D:/Anime/A/E02.mkv"),
            cand("D:\\Anime\\A\\E02.MKV"), // 与上一条同一路径 → 去重
        ];
        let out = filter_bt_partial_files(candidates, &done);
        assert_eq!(out.len(), 1, "共享 done 的保留、重复的合并：{:?}", paths(&out));
        assert_eq!(norm_fs_path(&out[0]), "d:/anime/a/e02.mkv");
    }
}
