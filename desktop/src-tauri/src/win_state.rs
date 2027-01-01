//! 主窗几何记忆。
//!
//! 「软件不保留上次的窗口大小，以及默认大小就是软件现在的模样」。
//!
//! 两件事分开：
//!   · **默认**尺寸：`config_lite` 的 `DEF_W/DEF_H`，真机量出来的 1683×888
//!     （逻辑像素，见那里的注释）；
//! · **记得上次**：`winGeom2`（逻辑像素）。旧 `winGeom` 是 物理像素，
//!     3.0 读进来会被工作区一夹变成"每次铺满屏幕"，所以另开一个键。
//!
//! 为什么存逻辑像素：Tauri 的 `inner_size()` 吃 DIP。存物理值再按 scale 换回来，
//! 跨屏（100%/150% 混合）时会漂；存 DIP 就永远和创建窗口那一行同一个单位。
//!
//! 写盘节流：拖边框时 `Resized` / `Moved` 每帧都来，而 config.json 是整份
//! 原子写 —— 不能每帧落一次。700ms 一次 + 关窗无条件一次。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use tauri::WebviewWindow;

use mh_core::store::Store;

/// 上一次落盘时间（`force = false` 时节流用）。
static LAST: Mutex<Option<Instant>> = Mutex::new(None);
/// 上一次**非最大化**的尺寸。最大化期间 `inner_size` 报的是整屏，
/// 不能拿它覆盖"还原后该多大"。
static NORMAL: Mutex<Option<(u32, u32)>> = Mutex::new(None);

/// 记一次几何。`force = true` 跳过节流（关窗前用）。
///
/// 全屏时不记：那时 `inner_size` 是屏幕尺寸，退出全屏后窗口会按它还原，
/// 下次启动就是一块铺满屏幕的窗口。
/// 坐标有效性：Windows 最小化时会报 `-32000,-32000` 之类的哨兵值，
/// 写进配置会让下次启动窗口落在屏幕外。
fn pos_valid(x: i64, y: i64) -> bool {
    let ok = |v: i64| (-29_999..100_000).contains(&v);
    ok(x) && ok(y)
}

pub fn save(win: &WebviewWindow, store: &Store, force: bool) {
    // 最小化时 outer_position 是 -32000,-32000：跳过保存，保留上次几何。
    if win.is_minimized().unwrap_or(false) {
        return;
    }
    if win.is_fullscreen().unwrap_or(false) {
        return;
    }
    if !force {
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(t) = *last {
            if t.elapsed() < Duration::from_millis(700) {
                return;
            }
        }
        *last = Some(Instant::now());
    }

    let maxed = win.is_maximized().unwrap_or(false);
    let (w, h) = match size_now(win, maxed, store) {
        Some(v) => v,
        None => return,
    };
    let scale = win.scale_factor().unwrap_or(1.0);
    let pos = win
        .outer_position()
        .map(|p| ((p.x as f64 / scale).round() as i64, (p.y as f64 / scale).round() as i64))
        .unwrap_or((0, 0));
    if !pos_valid(pos.0, pos.1) {
        return;
    }

    let mut g = Map::new();
    g.insert("v".into(), json!(2));
    g.insert("x".into(), json!(pos.0));
    g.insert("y".into(), json!(pos.1));
    g.insert("w".into(), json!(w));
    g.insert("h".into(), json!(h));
    g.insert("max".into(), json!(maxed));
    g.insert("full".into(), json!(false));
    g.insert("scale".into(), json!((scale * 1000.0).round() / 1000.0));

    let mut patch = Map::new();
    patch.insert("winGeom2".into(), Value::Object(g));
    store.save_config(&patch);
}

/// 要存进去的尺寸（逻辑像素）。
///
/// 最大化时不能用 `inner_size`（那是整屏），沿用：
///   1. 本次进程里最后一次非最大化尺寸；
///   2. 都没有（一启动就是最大化）→ 已经落盘的 `winGeom2`。
fn size_now(win: &WebviewWindow, maxed: bool, store: &Store) -> Option<(u32, u32)> {
    if maxed {
        if let Some(v) = *NORMAL.lock().unwrap_or_else(|e| e.into_inner()) {
            return Some(v);
        }
        let cfg = store.config();
        let g = cfg.get("winGeom2")?.as_object()?;
        let w = g.get("w").and_then(Value::as_i64).unwrap_or(0);
        let h = g.get("h").and_then(Value::as_i64).unwrap_or(0);
        return (w > 0 && h > 0).then_some((w as u32, h as u32));
    }
    let scale = win.scale_factor().ok()?;
    let s = win.inner_size().ok()?;
    let w = (s.width as f64 / scale).round() as u32;
    let h = (s.height as f64 / scale).round() as u32;
    if w == 0 || h == 0 {
        return None;
    }
    *NORMAL.lock().unwrap_or_else(|e| e.into_inner()) = Some((w, h));
    Some((w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_minimized_sentinel_and_offscreen_positions() {
        assert!(!pos_valid(-32_000, -32_000));
        assert!(!pos_valid(-30_000, 100));
        assert!(!pos_valid(100, -30_001));
        assert!(!pos_valid(100_000, 0));
        // 多屏负坐标仍合法，普通屏幕内坐标有效。
        assert!(pos_valid(-1_920, 0));
        assert!(pos_valid(0, 0));
        assert!(pos_valid(1_683, 888));
    }
}
