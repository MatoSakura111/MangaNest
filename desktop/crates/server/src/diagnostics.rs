//! 本机诊断：最近请求、每路由耗时、错误、慢请求。
//!
//! 口径照现版 `diagnostics.py`，但**只放内存**，不写文件、不联网、不记请求体/query：
//! 诊断包是给排障看的，没必要把书名和 token 留在日志里。
//!
//! 记录点在中间件里（只统计 `/api/`）：路由级耗时是"哪个接口在拖"的唯一证据。

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;
use std::sync::LazyLock as Lazy;
use serde_json::{json, Value};

use mh_core::clock;

const RECENT_MAX: usize = 200;
const ERROR_MAX: usize = 100;
/// 超过这个耗时就当"慢请求"。
const SLOW_MS: f64 = 800.0;

#[derive(Default)]
struct Stat {
    count: u64,
    total_ms: f64,
    max_ms: f64,
    errors: u64,
    slow: u64,
}

#[derive(Default)]
struct Dia {
    recent: VecDeque<Value>,
    errors: VecDeque<Value>,
    stats: HashMap<String, Stat>,
}

static DIA: Lazy<Mutex<Dia>> = Lazy::new(|| Mutex::new(Dia::default()));
static START: OnceLock<(String, Instant)> = OnceLock::new();

/// 进程级起点（`app()` 第一次被调用时定下）。重复调用只认第一次。
pub fn init() {
    START.get_or_init(|| (clock::ymd_hms(), Instant::now()));
}

fn push<T>(q: &mut VecDeque<T>, row: T, cap: usize) {
    if q.len() >= cap {
        q.pop_front();
    }
    q.push_back(row);
}

/// 记一条请求（中间件调；错的/慢的会同时进 `errors`）。
pub fn record(method: &str, path: &str, status: u16, ms: f64, error: &str) {
    let ms = (ms * 10.0).round() / 10.0;
    let row = json!({
        "at": clock::ymd_hms(), "method": method, "path": path,
        "status": status, "ms": ms,
    });
    let mut g = DIA.lock().unwrap_or_else(|e| e.into_inner());
    push(&mut g.recent, row.clone(), RECENT_MAX);

    let key = format!("{method} {path}");
    if !g.stats.contains_key(&key) && g.stats.len() >= 256 {
        // 统计表上限 256 条，防止动态路径长播内存无限增长
        return;
    }
    let st = g.stats.entry(key).or_default();
    st.count += 1;
    st.total_ms += ms;
    st.max_ms = st.max_ms.max(ms);
    if status >= 500 {
        st.errors += 1;
    }
    if ms >= SLOW_MS {
        st.slow += 1;
    }
    if status >= 500 || !error.is_empty() {
        let mut e = row;
        if let Some(o) = e.as_object_mut() {
            o.insert("error".into(), json!(error.chars().take(2000).collect::<String>()));
        }
        push(&mut g.errors, e, ERROR_MAX);
    }
}

/// `/api/*` 的耗时记录中间件。
///
/// 静态资源不记：一个页面几十个 js/css，记满了全是噪音，真慢的接口反而被挤掉。
pub async fn track(req: Request, next: Next) -> Response {
    let method = req.method().as_str().to_string();
    let raw_path = req.uri().path().to_string();
    let matched = req
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .map(|m| m.as_str().to_string())
        .unwrap_or_else(|| raw_path.clone());
    // 「人在用」的判据：只认 /api/ 请求，静态资源轮询不算（否则永远不空闲）
    if raw_path.starts_with("/api/") {
        mh_core::memtrim::touch();
    }
    let t0 = Instant::now();
    let resp = next.run(req).await;
    if raw_path.starts_with("/api/") {
        record(
            &method,
            &matched,
            resp.status().as_u16(),
            t0.elapsed().as_secs_f64() * 1000.0,
            "",
        );
    }
    resp
}

/// `GET /api/diagnostics?limit=` 的主体。
pub fn snapshot(limit: usize) -> Value {
    let limit = limit.clamp(1, RECENT_MAX);
    let g = DIA.lock().unwrap_or_else(|e| e.into_inner());
    let mut routes: Vec<Value> = g
        .stats
        .iter()
        .map(|(k, s)| {
            let avg = if s.count > 0 {
                s.total_ms / s.count as f64
            } else {
                0.0
            };
            let (method, path) = k.split_once(' ').unwrap_or(("", k.as_str()));
            json!({
                "route": k, "method": method, "path": path,
                "count": s.count, "avgMs": round1(avg), "totalMs": round1(s.total_ms),
                "maxMs": round1(s.max_ms), "errors": s.errors, "slow": s.slow,
            })
        })
        .collect();
    routes.sort_by(|a, b| {
        let x = a["maxMs"].as_f64().unwrap_or(0.0);
        let y = b["maxMs"].as_f64().unwrap_or(0.0);
        y.partial_cmp(&x).unwrap_or(std::cmp::Ordering::Equal)
    });
    routes.truncate(40);

    let recent: Vec<Value> = g.recent.iter().rev().take(limit).rev().cloned().collect();
    let errors: Vec<Value> = g.errors.iter().rev().take(30).rev().cloned().collect();
    let requests: u64 = g.stats.values().map(|s| s.count).sum();
    let started = START.get();
    let (started_at, uptime) = match started {
        Some((at, t)) => (at.clone(), t.elapsed().as_secs()),
        None => (String::new(), 0),
    };
    json!({
        "ok": true,
        "startedAt": started_at,
        "uptimeSec": uptime,
        "thresholdMs": SLOW_MS,
        "recent": recent,
        "errors": errors,
        "routes": routes,
        "counts": {
            "requests": requests,
            "errors": g.errors.len(),
            "trackedRoutes": g.stats.len(),
        },
    })
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 统计是全局的：这里只断言"记进去能算对"，不假设初始为 0。
    #[test]
    fn stats_aggregate_and_slow_errors_are_kept() {
        init();
        let path = "/api/__dia_test__";
        record("GET", path, 200, 12.0, "");
        record("GET", path, 200, 900.0, "");
        record("GET", path, 500, 5.0, "炸了");

        let snap = snapshot(50);
        let row = snap["routes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["route"] == format!("GET {path}"))
            .cloned()
            .expect("应当有这条路由");
        assert_eq!(row["count"], 3);
        assert_eq!(row["errors"], 1);
        assert_eq!(row["slow"], 1, "900ms 要记成慢请求");
        assert!(row["avgMs"].as_f64().unwrap() > 300.0);

        let errs = snap["errors"].as_array().unwrap();
        assert!(
            errs.iter().any(|e| e["path"] == path && e["error"] == "炸了"),
            "{errs:?}"
        );
    }
}
