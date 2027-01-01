//! 在线源的共享口径：源开关、base、错误分类、线路排序、源级成绩。
//!
//! 搜索/解析/播放/换源都从这里取同一份判断，别再各自复制一份。

use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{json, Value};

use crate::onsrc_sites::{self as sites, Line, Site};
use crate::onsrc_store::{disk_read, now_secs, probe_cell, stats_score_at};
use crate::state::AppState;

pub(crate) const FETCH_TIMEOUT: u64 = 12;
pub(crate) const TTL_SEARCH: Duration = Duration::from_secs(600);
pub(crate) const TTL_DETAIL: Duration = Duration::from_secs(3600);
pub(crate) const PROBE_TTL: Duration = Duration::from_secs(600);
pub(crate) const PROBE_TTL_DISK: Duration = Duration::from_secs(6 * 3600);
pub(crate) const PB_VER: &str = "6";
pub(crate) const SPEED_BUDGET: Duration = Duration::from_secs(6);
pub(crate) const SPEED_CAP: usize = 400 * 1024;
pub(crate) const MAP_TTL_NAME: Duration = Duration::from_secs(30 * 24 * 3600);
pub(crate) const MAP_TTL_DETAIL: Duration = Duration::from_secs(6 * 3600);

pub(crate) fn pct(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
    const Q: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    utf8_percent_encode(s, Q).to_string()
}

/// 线路排序：先净度（无硬广优先），再固定优先级，最后看按时间衰减的历史成绩。
pub(crate) fn order_lines(state: &AppState, site: &Site, lines: Vec<Line>) -> Vec<Line> {
    order_lines_at(state, site, lines, now_secs())
}

fn order_lines_at(state: &AppState, site: &Site, lines: Vec<Line>, now: f64) -> Vec<Line> {
    let mut scored: Vec<(u8, usize, i64, Line)> = lines
        .into_iter()
        .map(|l| {
            let purity = u8::from(!site.clean_lines.contains(&l.key.as_str()));
            let prio = site
                .line_priority
                .iter()
                .position(|x| *x == l.label)
                .unwrap_or(site.line_priority.len());
            let score = stats_score_at(state, site.id, &l.key, now);
            (purity, prio, -((score * 1e6) as i64), l)
        })
        .collect();
    scored.sort_by_key(|x| (x.0, x.1, x.2));
    scored.into_iter().map(|(_, _, _, l)| l).collect()
}

pub(crate) fn source_of(state: &AppState) -> &'static str {
    let cfg = state.config();
    let got = cfg
        .get("animeOnsrcSource")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    sites::SITES
        .iter()
        .find(|s| s.id == got && source_enabled(state, s.id))
        .or_else(|| sites::SITES.iter().find(|s| source_enabled(state, s.id)))
        .map(|s| s.id)
        .unwrap_or(sites::DEFAULT_SOURCE)
}

pub(crate) fn source_enabled(state: &AppState, id: &str) -> bool {
    let cfg = state.config();
    if cfg
        .get("animeOnsrcEnabled")
        .and_then(Value::as_bool)
        == Some(false)
    {
        return false;
    }
    cfg.get("animeOnsrcSources")
        .and_then(|v| v.get(id))
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

pub(crate) fn pick_site(state: &AppState, source: &str) -> Option<&'static Site> {
    let want = if source.trim().is_empty() {
        source_of(state)
    } else {
        source.trim()
    };
    sites::site(want).filter(|s| source_enabled(state, s.id))
}

pub(crate) fn base_of(state: &AppState, site: &Site) -> String {
    let cfg = state.config();
    let got = cfg
        .get(site.base_cfg)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('/')
        .to_string();
    if got.is_empty() {
        site.base_default.to_string()
    } else {
        got
    }
}

pub(crate) fn any_source_enabled(state: &AppState) -> bool {
    sites::SITES.iter().any(|s| source_enabled(state, s.id))
}

pub(crate) fn source_error(state: &AppState, source: &str) -> Value {
    let want = if source.trim().is_empty() {
        source_of(state)
    } else {
        source.trim()
    };
    let (code, error) = if sites::site(want).is_none() {
        (
            "unknown_source",
            format!(
                "未知的在线源：{}",
                if want.is_empty() { "（空）" } else { want }
            ),
        )
    } else if !source_enabled(state, want) {
        if any_source_enabled(state) {
            ("source_disabled", format!("这个源已经关掉了：{want}"))
        } else {
            ("onsrc_closed", "在线源已关闭".to_string())
        }
    } else {
        ("unknown_source", format!("未知的在线源：{want}"))
    };
    json!({"ok": false, "source": source, "code": code, "error": error})
}

pub(crate) fn bad_source(state: &AppState, source: &str) -> Value {
    source_error(state, source)
}

pub(crate) fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

pub(crate) fn base_url(state: &AppState) -> String {
    format!("http://127.0.0.1:{}", state.port.load(Ordering::Relaxed))
}

pub(crate) fn source_quality(state: &AppState, site: &Site) -> Value {
    let now = now_secs();
    let prefix = format!("{PB_VER}|{}|", site.id);
    let mut total = 0u64;
    let mut ok = 0u64;
    let mut height = 0u64;
    let mut kbps = 0u64;
    let mut speed_n = 0u64;
    /* 平滑后的成绩：小样本不能直接 ok/total（1 次失败 = 0 分比 5 次失败 = 0 分
       还狠，而 1 次成功又像 100% 可靠）。同一份数据按年龄衰减：最近 24 小时
       权重 1，3 天内 0.6，7 天内 0.3；失败的权重再乘 1.3，让「最近刚坏过」
       比「上周坏过一次」更重。 */
    let mut good_w = 0.0f64;
    let mut bad_w = 0.0f64;
    let mut bad_recent = 0u64;
    disk_read(probe_cell(), "onsrc_probe.json", state, |doc| {
        let Some(m) = doc.as_object() else { return };
        for (k, v) in m {
            if !k.starts_with(&prefix) {
                continue;
            }
            let ts = v.get("ts").and_then(Value::as_f64).unwrap_or(0.0);
            let age = now - ts;
            if age > 7.0 * 86400.0 {
                continue;
            }
            total += 1;
            let ok_now = v.get("ok").and_then(Value::as_bool) == Some(true);
            if ok_now {
                ok += 1;
            }
            let w = if age <= 86400.0 {
                1.0
            } else if age <= 3.0 * 86400.0 {
                0.6
            } else {
                0.3
            };
            if ok_now {
                good_w += w;
            } else {
                bad_w += w * 1.3;
                if age <= 86400.0 {
                    bad_recent += 1;
                }
            }
            let h = v.get("height").and_then(Value::as_u64).unwrap_or(0);
            if h > height {
                height = h;
            }
            let kb = v.get("kbps").and_then(Value::as_u64).unwrap_or(0);
            if kb > 0 {
                kbps += kb;
                speed_n += 1;
            }
        }
    });
    /* 拉普拉斯平滑：没有样本仍是 0.5；1 次成功 0.667、1 次失败 0.333。 */
    let score = if total == 0 {
        0.5
    } else {
        (good_w + 1.0) / (good_w + bad_w + 2.0)
    };
    json!({
        "total": total,
        "ok": ok,
        "badRecent": bad_recent,
        "height": height,
        "kbps": kbps.checked_div(speed_n).unwrap_or(0),
        "score": (score * 1000.0).round() / 1000.0,
    })
}

/// 固定梯队 → 成功率 → 最高分辨率 → 注册表顺序。
pub(crate) fn ranked_sites(state: &AppState) -> Vec<&'static Site> {
    let mut rows: Vec<(u8, f64, u64, usize, &'static Site)> = sites::SITES
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let q = source_quality(state, s);
            let score = q.get("score").and_then(Value::as_f64).unwrap_or(0.5);
            let h = q.get("height").and_then(Value::as_u64).unwrap_or(0);
            (s.tier, score, h, i, s)
        })
        .collect();
    rows.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then(b.1.total_cmp(&a.1))
            .then(b.2.cmp(&a.2))
            .then(a.3.cmp(&b.3))
    });
    rows.into_iter().map(|(_, _, _, _, s)| s).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use std::sync::Arc;

    fn test_site() -> Site {
        Site {
            id: "test",
            label: "测试",
            icon: "",
            tier: 0,
            base_default: "http://example.invalid",
            base_cfg: "",
            api_default: "",
            gap: 0.0,
            insecure_tls: false,
            ttl_play: 0,
            vip_lines: &[],
            line_priority: &["主", "备"],
            clean_lines: &["clean_a", "clean_b"],
            cover_hosts: &[],
        }
    }

    fn line(key: &str, label: &str) -> Line {
        Line {
            key: key.to_string(),
            label: label.to_string(),
            line: 0,
            count: 0,
            eps: Vec::new(),
            vip: false,
        }
    }

    fn tmp_state(tag: &str) -> (Arc<AppState>, PathBuf) {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let id = SEQ.fetch_add(1, AtomicOrdering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "mh-onsrc-core-{tag}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            Hub::real(),
        );
        (st, dir)
    }

    #[test]
    fn order_lines_keeps_purity_and_priority_before_decayed_score() {
        let (st, dir) = tmp_state("order-purity");
        let now = 2_000_000_000.0f64;
        let stats = json!({
            "test|dirty": {"ok": 100, "bad": 0, "at": now},
            "test|clean_a": {"ok": 0, "bad": 100, "at": now},
        });
        std::fs::write(
            dir.join("onsrc_stats.json"),
            serde_json::to_vec(&stats).unwrap(),
        )
        .unwrap();
        let site = test_site();
        let ordered = order_lines_at(
            &st,
            &site,
            vec![
                line("dirty", "主"),
                line("clean_a", "备"),
                line("clean_b", "主"),
                line("dirty", "备"),
            ],
            now,
        );
        let keys: Vec<(&str, &str)> = ordered
            .iter()
            .map(|l| (l.key.as_str(), l.label.as_str()))
            .collect();
        assert_eq!(
            keys,
            vec![
                ("clean_b", "主"),
                ("clean_a", "备"),
                ("dirty", "主"),
                ("dirty", "备")
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn order_lines_uses_decayed_score_not_lifetime_totals() {
        let (st, dir) = tmp_state("order-decay");
        let now = 2_000_000_000.0f64;
        let stats = json!({
            "test|old_fail": {"ok": 0, "bad": 10, "at": now - 60.0 * 86400.0},
            "test|recent_bad": {"ok": 0, "bad": 1, "at": now - 60.0},
            "test|recent_ok": {"ok": 1, "bad": 0, "at": now - 60.0},
        });
        std::fs::write(
            dir.join("onsrc_stats.json"),
            serde_json::to_vec(&stats).unwrap(),
        )
        .unwrap();
        let site = test_site();
        let ordered = order_lines_at(
            &st,
            &site,
            vec![
                line("old_fail", "x"),
                line("recent_bad", "x"),
                line("no_hist", "x"),
                line("recent_ok", "x"),
            ],
            now,
        );
        let keys: Vec<&str> = ordered.iter().map(|l| l.key.as_str()).collect();
        assert_eq!(
            keys,
            vec!["recent_ok", "no_hist", "old_fail", "recent_bad"]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}