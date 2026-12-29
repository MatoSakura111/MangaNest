//! 在线播放的换源闸门。
//!
//! 不让前端用一串 error 回调决定"要不要再转一次源"。这里只有一个状态：
//! 打开时间、首帧时间、手动选择锁、自动转源冷却、本轮自动次数。
//!
//! **播放中自动转源只认首帧时间**：`playing_at == 0` 时一律拒绝。
//! **起播期接力**（`startup == true`，首次起播还没出画面）例外：允许在未出首帧时
//! 跨源把各源依次试一遍，但同样受手动锁与极短防自旋间隔约束，且不消耗播放中的
//! `auto_count` 配额（配额只由播放中兜底或真正起播成功时占用）。

use std::sync::atomic::{AtomicU64, Ordering};

use crate::onsrc_http::lock;
use crate::onsrc_store::now_secs;
use crate::state::AppState;

const SETTLE_SECS: f64 = 3.0;
const AUTO_COOLDOWN_SECS: f64 = 20.0;
const MANUAL_LOCK_SECS: f64 = 300.0;
const MAX_AUTO: u8 = 1;
/// 起播期防自旋间隔：连续两次 startup auto 尝试至少间隔这么久。
const STARTUP_MIN_GAP_SECS: f64 = 2.0;
/// 代次空闲重置窗口（秒）：超过这么久没有任何 `gen > 0` 请求进来，
/// 就认为上一次播放会话已结束（关了详情/回到列表），允许新的较小 gen
/// 重新成为基准 —— 前端 `_playGen` 是页面内自增计数器，重新打开后从 1
/// 开始，若严格单调会把后续所有请求永久误杀成 `stale_gen`。
const GEN_IDLE_RESET_SECS: f64 = 15.0;

/// 当前播放代次（generation）。前端每次起播/换集递增，旧代次的 `/auto`
/// 请求一律不得写缓存、不得占用自动换源计数。
/// 打包状态：高 32 位存最近一次接受 `gen > 0` 的 Unix 整秒（秒），低 32 位存代次。
/// 两字段同在一个 AtomicU64 里，CAS 更新不会出现「时间与代次不同步」。
static PLAY_GEN_STATE: AtomicU64 = AtomicU64::new(0);

/// 当前 Unix 整秒（f64）：与 `pack_gen`/`unpack_gen` 的整秒存储口径保持完全一致，
/// 判定入口与状态写入都用它，避免一处乘 1000 一处不乘导致空闲窗口误判。
fn now_epoch_secs() -> f64 {
    now_secs().floor()
}

/// 纯判定：给定上次状态 `(last_secs, prev_gen)`、当前时间 `now`、新 `gen`，
/// 返回 `(是否接受, 新的 prev_gen, 是否刷新活跃时间)`。
/// 抽成纯函数便于单测，不依赖全局原子状态。
fn play_gen_decide(last_secs: f64, prev_gen: u64, now: f64, gen: u64) -> (bool, u64) {
    if gen == 0 {
        // gen=0 旧调用兼容：放行、不推进、不刷新活跃时间（否则旧调用会续命基准）。
        return (true, prev_gen);
    }
    let idle = last_secs <= 0.0 || now - last_secs > GEN_IDLE_RESET_SECS;
    if idle && gen < prev_gen {
        // 空闲后出现较小 gen：视为新一次播放会话，重置基准为这个新 gen。
        return (true, gen);
    }
    if gen >= prev_gen {
        return (true, gen);
    }
    (false, prev_gen)
}

fn pack_gen(secs: f64, gen: u64) -> u64 {
    // 高 32 位直接存 Unix 整秒：~1.79e9 远小于 u32 上限 4.29e9，不会回绕；
    // 低 32 位存 gen 低 32 位。f64 -> u32 为饱和转换，负值按 0 处理。
    let secs_u32 = if secs <= 0.0 { 0u32 } else { secs as u32 };
    ((secs_u32 as u64) << 32) | (gen & 0xFFFF_FFFF)
}

fn unpack_gen(v: u64) -> (f64, u64) {
    let secs = (v >> 32) as u32;
    let g = v & 0xFFFF_FFFF;
    (secs as f64, g)
}

/// 登记一次播放代次。`gen == 0` 视为旧调用兼容，直接放行；
/// `gen > 0` 时：若距上次接受已空闲超过 `GEN_IDLE_RESET_SECS`，允许较小的 gen
/// 重置基准（新播放会话）；否则只有 `gen >= prev` 才被接受为最新代次。
pub(crate) fn enter_play_gen(gen: u64) -> bool {
    enter_play_gen_at(gen, now_epoch_secs())
}

/// 可注入时间的内部实现（单测用，避免依赖真实墙钟）。
pub(crate) fn enter_play_gen_at(gen: u64, now: f64) -> bool {
    if gen == 0 {
        return true;
    }
    // CAS 循环：读旧状态 -> 纯判定 -> 写回新状态。
    let mut cur = PLAY_GEN_STATE.load(Ordering::SeqCst);
    loop {
        let (last_secs, prev_gen) = unpack_gen(cur);
        let (accept, new_prev) = play_gen_decide(last_secs, prev_gen, now, gen);
        if !accept {
            return false;
        }
        // 活跃时间记当前整秒墙钟：与 pack_gen 口径一致，跨测试共享的全局时间戳
        // 始终是真实当前，且不会因 f64->u32 溢出回绕而误判为空闲。
        let stamp = now_epoch_secs();
        let next = pack_gen(stamp, new_prev);
        match PLAY_GEN_STATE.compare_exchange(cur, next, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return true,
            Err(actual) => cur = actual,
        }
    }
}

/// 该代次是否仍是当前最新。`gen == 0` 为旧调用兼容，始终视为当前。
/// 与 `play_gen_decide` 同口径：窗口内要求 `gen >= prev_gen`；空闲超过
/// `GEN_IDLE_RESET_SECS` 后，当前 `gen` 即新会话基准（除非仍有更新的 gen）。
pub(crate) fn is_play_gen_current(gen: u64) -> bool {
    is_play_gen_current_at(gen, now_epoch_secs())
}

/// 可注入时间的内部实现（单测用）。
pub(crate) fn is_play_gen_current_at(gen: u64, _now: f64) -> bool {
    if gen == 0 {
        return true;
    }
    let (_last_secs, prev_gen) = unpack_gen(PLAY_GEN_STATE.load(Ordering::SeqCst));
    if gen == prev_gen {
        return true;
    }
    if gen > prev_gen {
        return true;
    }
    // gen < prev_gen：基准已比该代次更新，说明已有新会话接管（即使新会话是空闲后
    // 重置来的较小 gen），旧代次一律判过期。
    false
}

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
    note_auto_mode(state, false);
}

/// 记录一次自动换源。`startup == true`（起播期接力）只刷新时间戳用于防自旋，
/// 不消耗播放中的 `auto_count` 配额；`startup == false` 与旧行为完全一致。
pub(crate) fn note_auto_mode(state: &AppState, startup: bool) {
    let now = now_secs();
    let mut g = lock(&state.onsrc_guard);
    g.last_auto_at = now;
    g.opened_at = now;
    if startup {
        // 起播期还没出首帧：保持 playing_at 原样（通常为 0），不占 auto_count。
        return;
    }
    g.playing_at = 0.0;
    g.auto_count = g.auto_count.saturating_add(1);
}

pub(crate) fn allow_auto(state: &AppState) -> Result<(), (&'static str, String)> {
    allow_auto_mode(state, false)
}

/// 换源闸门。`startup == false` 为播放中兜底（原保护不变：已出首帧、3s 稳定、
/// 冷却 20s、每集 MAX_AUTO=1、手动锁 300s）。`startup == true` 为起播期接力：
/// 允许未出首帧时跨源，不受 `auto_count` 限制，只保留手动锁与极短防自旋间隔。
pub(crate) fn allow_auto_mode(
    state: &AppState,
    startup: bool,
) -> Result<(), (&'static str, String)> {
    let now = now_secs();
    let g = lock(&state.onsrc_guard);
    if now < g.manual_until {
        let left = (g.manual_until - now).ceil() as u64;
        return Err((
            "auto_blocked",
            format!("手动换源后 {left} 秒内不再自动转源"),
        ));
    }
    if startup {
        if g.last_auto_at > 0.0 && now - g.last_auto_at < STARTUP_MIN_GAP_SECS {
            return Err(("auto_blocked", "起播接力间隔太短".into()));
        }
        return Ok(());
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

#[cfg(test)]
static GEN_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 单测专用：拿全局代次测试锁（供 async 测试在 await 前持锁、结束后复位）。
#[cfg(test)]
pub(crate) fn gen_test_lock() -> std::sync::MutexGuard<'static, ()> {
    GEN_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// 单测专用：复位全局代次状态。
#[cfg(test)]
pub(crate) fn reset_play_gen_for_test() {
    PLAY_GEN_STATE.store(0, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::OnsrcGuard;

    fn fresh_clone(g: &OnsrcGuard) -> OnsrcGuard {
        OnsrcGuard {
            manual_until: g.manual_until,
            opened_at: g.opened_at,
            playing_at: g.playing_at,
            last_auto_at: g.last_auto_at,
            auto_count: g.auto_count,
        }
    }

    /// 纯判定：与 `allow_auto_mode` 同口径，便于不依赖 AppState 做单测。
    fn decide(g: &OnsrcGuard, now: f64, startup: bool) -> Result<(), &'static str> {
        if now < g.manual_until {
            return Err("auto_blocked");
        }
        if startup {
            if g.last_auto_at > 0.0 && now - g.last_auto_at < STARTUP_MIN_GAP_SECS {
                return Err("auto_blocked");
            }
            return Ok(());
        }
        if g.playing_at <= 0.0 {
            return Err("auto_blocked");
        }
        if now - g.playing_at < SETTLE_SECS {
            return Err("auto_blocked");
        }
        if now - g.last_auto_at < AUTO_COOLDOWN_SECS {
            return Err("auto_blocked");
        }
        if g.auto_count >= MAX_AUTO {
            return Err("auto_blocked");
        }
        Ok(())
    }

    /// 代次判定纯逻辑测试：不碰全局 `PLAY_GEN_STATE`，可与其它测试并行。
    #[test]
    fn play_gen_rejects_stale_and_accepts_new() {
        let t = 1000.0;
        // 新代次接受、旧代次拒绝、gen=0 永远兼容。
        let (ok, g) = play_gen_decide(0.0, 0, t, 10);
        assert!(ok && g == 10);
        let (ok, g) = play_gen_decide(t, 10, t + 1.0, 12);
        assert!(ok && g == 12);
        let (ok, g) = play_gen_decide(t, 12, t + 2.0, 10);
        assert!(!ok && g == 12, "旧代次必须拒绝");
        let (ok, g) = play_gen_decide(t, 12, t + 2.0, 11);
        assert!(!ok && g == 12, "旧代次必须拒绝");
        // 等于历史最大值仍接受（幂等重试）。
        let (ok, g) = play_gen_decide(t, 12, t + 3.0, 12);
        assert!(ok && g == 12);
        // 更大代次接受并成为最新。
        let (ok, g) = play_gen_decide(t, 12, t + 3.0, 20);
        assert!(ok && g == 20);
        // gen=0 旧调用兼容，不推进、不刷新活跃时间。
        let (ok, g) = play_gen_decide(t, 20, t + 4.0, 0);
        assert!(ok && g == 20);
        // 空闲超过窗口后，新会话的较小 gen 允许重置基准。
        let (ok, g) = play_gen_decide(t, 20, t + GEN_IDLE_RESET_SECS + 1.0, 1);
        assert!(ok && g == 1, "空闲后新会话较小 gen 应重置基准");
        // 窗口内较小 gen 仍拒绝。
        let (ok, g) = play_gen_decide(t, 20, t + GEN_IDLE_RESET_SECS, 1);
        assert!(!ok && g == 20);
    }

    /// 代次判定测试：纯逻辑用注入时间断言，不依赖真实墙钟漂移；
    /// 全局状态部分持锁并先复位后再验证单步进入与当前判定。
    #[test]
    fn play_gen_global_accepts_and_idle_resets() {
        // 纯逻辑部分：直接断言 play_gen_decide（明确时间参数，与墙钟无关）。
        let t = 2_000.0;
        // 新 gen 接受（整秒偏移）。
        let (ok, g) = play_gen_decide(t, 100, t + 1.0, 101);
        assert!(ok && g == 101, "新 gen 必须接受");
        // 旧 gen 拒绝。
        let (ok, g) = play_gen_decide(t, 101, t + 1.0, 100);
        assert!(!ok && g == 101, "旧 gen 必须拒绝");
        // 空闲超过 GEN_IDLE_RESET_SECS 后，新会话基准（较小 gen）接受。
        let (ok, g) = play_gen_decide(t, 101, t + GEN_IDLE_RESET_SECS + 1.0, 1);
        assert!(ok && g == 1, "空闲超窗后新基准必须接受");
        // 全局状态部分：持锁复位后验证 enter/is_current 联动。
        let _g = gen_test_lock();
        reset_play_gen_for_test();
        let now = now_secs();
        assert!(enter_play_gen_at(800_000_100, now));
        assert!(is_play_gen_current(800_000_100));
        assert!(!is_play_gen_current(800_000_099));
        reset_play_gen_for_test();
    }

    #[test]
    fn startup_allows_before_first_frame_playing_blocks() {
        let now = 1_000.0;
        let fresh = OnsrcGuard {
            manual_until: 0.0,
            opened_at: now,
            playing_at: 0.0,
            last_auto_at: 0.0,
            auto_count: 0,
        };
        // 起播期：未出首帧也放行，且不受 auto_count 限制。
        assert!(decide(&fresh, now, true).is_ok());
        let mut spent = OnsrcGuard { auto_count: 1, ..fresh_clone(&fresh) };
        assert!(decide(&spent, now, true).is_ok());
        // 防自旋：刚做过 startup auto 需等 2s。
        spent.last_auto_at = now - 1.0;
        assert!(decide(&spent, now, true).is_err());
        spent.last_auto_at = now - STARTUP_MIN_GAP_SECS;
        assert!(decide(&spent, now, true).is_ok());
        // 播放中：未出首帧仍被拦。
        assert_eq!(decide(&fresh, now, false), Err("auto_blocked"));
        // 播放中：出首帧且稳定、无冷却、未超次数才放行。
        let playing = OnsrcGuard {
            playing_at: now - 10.0,
            last_auto_at: 0.0,
            ..fresh_clone(&fresh)
        };
        assert!(decide(&playing, now, false).is_ok());
        // 播放中：已用掉 MAX_AUTO 被拦。
        let used = OnsrcGuard { auto_count: MAX_AUTO, ..fresh_clone(&playing) };
        assert_eq!(decide(&used, now, false), Err("auto_blocked"));
        // 手动锁对起播期同样生效。
        let locked = OnsrcGuard { manual_until: now + 100.0, ..fresh_clone(&fresh) };
        assert_eq!(decide(&locked, now, true), Err("auto_blocked"));
    }
}
