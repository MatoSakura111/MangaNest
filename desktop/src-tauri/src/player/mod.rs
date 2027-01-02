//! 播放内核。
//!
//! 分层：
//!
//! ```text
//! player::mod      对外：open / close / command / state
//!   ├─ opts        纯函数：初始化选项清单
//!   ├─ graph       纯函数：这一集挂什么（vf / 工作高度 / 目标帧率 / 同步）
//!   ├─ health      纯状态机：丢帧率 → Good/Warn/Bad → 降档
//!   ├─ sync        纯采样：音画偏差中位数 / P95 / ±20ms 校正
//!   ├─ preroll     起播门：先暂停，等首帧再放开
//!   └─ window      窗口接口：show / hide / set_rect / fullscreen
//! ```
//!
//! 真正的 mpv 句柄、事件线程、状态快照还在 `crate::libmpv`（它是"应用语义"：
//! 换集、续播、轨列表、增强菜单），本模块只做决策与对外门面。
//! 这样纯函数能被 `cargo test -p manganest` 覆盖，不用起窗口。

pub mod graph;
pub mod health;
pub mod opts;
pub mod preroll;
pub mod selftest;
pub mod sync;
pub mod thumb;
pub mod window;

use serde_json::Value;
use std::path::Path;

use mh_core::store::Store;

/// 开一集。`video` 是 STATIC 子窗口句柄（内嵌模式传 0）。
pub fn open(store: &Store, video: isize, req: &Value) -> Result<Value, String> {
    crate::libmpv::open(store, video, req)
}

/// 停 mpv（quit → 事件线程退出 → terminate_destroy）。
pub fn close() {
    thumb::close();
    crate::libmpv::shutdown();
}

/// 把当前播放音量落盘（下次起播沿用；默认 200 = 界面 100%）。
pub fn save_volume(store: &Store) {
    let st = state();
    if !st.get("alive").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    if let Some(v) = st.get("volume").and_then(Value::as_f64).filter(|v| v.is_finite()) {
        let mut patch = serde_json::Map::new();
        patch.insert("animePlayerVolume".into(), serde_json::json!(v.clamp(0.0, 200.0)));
        store.save_config(&patch);
    }
}

/// 播放控制。
pub fn command(action: &str, arg: &Value) -> Result<Value, String> {
    crate::libmpv::command(action, arg)
}

/// 状态快照（页面每 300ms 拉一次）。
pub fn state() -> Value {
    crate::libmpv::state()
}

/// 当前打开/关闭代次（服务端据此判断在飞 open 是否已过期）。
pub fn open_epoch() -> u64 {
    crate::libmpv::open_epoch()
}

/// 当前关闭代次（每次 close/shutdown 递增）。
pub fn close_epoch() -> u64 {
    crate::libmpv::close_epoch()
}

/// 运行中改增强（插帧 / 超分），立刻生效。
pub fn enhance(
    mode: &str,
    glsl: Option<&str>,
    tier: &str,
    work_h: i64,
    backend: &str,
) -> Result<(), String> {
    crate::libmpv::apply_enhance(mode, glsl, tier, work_h, backend)
}

pub fn screenshot(dir: &Path) -> Result<String, String> {
    crate::libmpv::screenshot(dir)
}

pub fn media_info() -> Value {
    crate::libmpv::media_info()
}
