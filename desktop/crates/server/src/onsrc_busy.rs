//! 换源进行中的全局标记（页面据此在画面上显示缓冲三点）。
//!
//! 换源要解析地址、可能重开播放器、再等首帧；这段时间播放器停在旧画面上，
//! 没有 loading 也没有 paused-for-cache。计数器由各换源入口的请求作用域持有，
//! 请求结束（含失败）自动归零，src-tauri 的 `player::state()` 直接读它。

use std::sync::atomic::{AtomicU32, Ordering};

static BUSY: AtomicU32 = AtomicU32::new(0);

/// 请求作用域内的换源标记；Drop 时归零，异常路径也不会卡住。
pub struct Busy;

impl Busy {
    pub fn begin() -> Busy {
        BUSY.fetch_add(1, Ordering::SeqCst);
        Busy
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.fetch_sub(1, Ordering::SeqCst);
    }
}

pub fn busy() -> bool {
    BUSY.load(Ordering::SeqCst) > 0
}