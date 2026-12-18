//! 在线播放的换源闸门。
//!
//! 不让前端用一串 error 回调决定"要不要再转一次源"。这里只有一个状态：
//! 打开时间、首帧时间、手动选择锁、自动转源冷却、本轮自动次数。
//!
//! **自动转源只认首帧时间**：`playing_at == 0` 时一律拒绝。
//! 起播慢/加载中不是"源坏了"，哪怕前端误判成失败也不会在起播中途换源。

use crate::onsrc_http::lock;
use crate::onsrc_store::now_secs;
use crate::state::AppState;

const SETTLE_SECS: f64 = 3.0;
const AUTO_COOLDOWN_SECS: f64 = 20.0;
const MANUAL_LOCK_SECS: f64 = 300.0;
const MAX_AUTO: u8 = 1;

/// 解析完成（新一集/新线路）：允许本集有一次自动转源额度。
pub(crate) fn note_play(state: &AppState) {
    let mut g = lock(&state.onsrc_guard);
    g.opened_at = now_secs();
    g.auto_count = 0;
}

/// 打开/换源：新一次起播，首帧回报之前不许自动转源。
pub(crate) fn note_open(state: &AppState) {
    let mut g = lock(&state.onsrc_guard);
    g.opened_at = now_secs();
    g.playing_at = 0.0;
}

/// 前端首帧回报：自动转源的唯一时间起点。
///
/// 不重置 `auto_count` —— 否则"自动转源 → 新源出首帧 → 又能自动转"
/// 会变成无限乒乓；额度只在新解析或用户手动选源时恢复。
pub(crate) fn note_playing(state: &AppState) {
    let mut g = lock(&state.onsrc_guard);
    g.playing_at = now_secs();
}

pub(crate) fn note_manual(state: &AppState) {
    let now = now_secs();
    let mut g = lock(&state.onsrc_guard);
    g.manual_until = now + MANUAL_LOCK_SECS;
    g.opened_at = now;
    g.playing_at = 0.0;
    g.auto_count = 0;
}

pub(crate) fn note_auto(state: &AppState) {
    let now = now_secs();
    let mut g = lock(&state.onsrc_guard);
    g.last_auto_at = now;
    g.opened_at = now;
    g.playing_at = 0.0;
    g.auto_count = g.auto_count.saturating_add(1);
}

pub(crate) fn allow_auto(state: &AppState) -> Result<(), (&'static str, String)> {
    let now = now_secs();
    let g = lock(&state.onsrc_guard);
    if now < g.manual_until {
        let left = (g.manual_until - now).ceil() as u64;
        return Err((
            "auto_blocked",
            format!("手动换源后 {left} 秒内不再自动转源"),
        ));
    }
    if g.playing_at <= 0.0 {
        return Err(("auto_blocked", "还没出画面，不自动换源".into()));
    }
    if now - g.playing_at < SETTLE_SECS {
        return Err(("auto_blocked", "刚出画面，先等稳定".into()));
    }
    if now - g.last_auto_at < AUTO_COOLDOWN_SECS {
        return Err(("auto_blocked", "自动转源冷却中".into()));
    }
    if g.auto_count >= MAX_AUTO {
        return Err((
            "auto_blocked",
            "这一集已经自动转过一次源，不再自动覆盖；请手动换源".into(),
        ));
    }
    Ok(())
}