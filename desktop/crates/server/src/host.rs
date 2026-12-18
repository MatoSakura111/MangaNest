//! 宿主能力（窗口、拖放、回收站…）的抽象。
//!
//! **为什么是 `call(method, args)` 而不是一堆 trait 方法**：
//! 前端要调的桥方法有 15 个，且以后还会长。用「一个入口 + 显式 match」，
//! 新增方法只改分发处，`mh-server` 不用重新编译签名，也不会有
//! "trait 里加了一个默认实现但没人记得覆盖" 的静默失效。
//!
//! 关键语义：
//! - 方法名与参数形状遵循 `window.manganest.api.mh_*` 的约定，
//!   前端 5 处调用点一行不改。
//! - 做不到的必须 `Err(原因)`，不许假装成功（CODESTYLE 第二条）。

use serde_json::Value;

pub type HostResult = Result<Value, String>;

/// 宿主跑在哪一层。
///
/// 用来回答"有没有内嵌播放器 / 自绘窗口"这类问题。**不要靠调一个方法试出来**：
/// 试错的代价是把 mpv 起在服务器上、或者把窗口操作发给浏览器。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKind {
    /// 桌面壳（`src-tauri`）：有窗口、有进程内 libmpv。
    Desktop,
    /// 网页版（`mh-server`）：只有 HTTP，播放交给浏览器。
    Web,
    /// 无窗口调试/测试宿主（`NullHost`）：没有内嵌窗口，本地播放走外部播放器。
    Headless,
}

/// 宿主实现。`src-tauri` 提供真实实现；测试/无窗口模式用 [`NullHost`]。
pub trait HostOps: Send + Sync + 'static {
    /// 这个宿主跑在哪一层（见 [`HostKind`]）。
    fn kind(&self) -> HostKind;

    /// 调用一个 `mh_*` 方法。`args` 是前端传来的位置参数数组。
    fn call(&self, method: &str, args: &[Value]) -> HostResult;
}

/// 无窗口实现：所有方法都明确报"没有窗口"。
///
/// 用于 `mh-server` 独立调试与黄金样本测试——那里没有窗口，
/// **必须让前端看到"这个后端不支持窗口"而不是超时**（`shell.js` 会据此
/// 决定画不画标题栏，看 `mh_shell_info().supported`）。
pub struct NullHost;

impl HostOps for NullHost {
    /// 测试 / 排障用的无窗口宿主：明确标为 [`HostKind::Headless`]，
    /// 本地播放走外置播放器，不误触发桌面内嵌或浏览器直出。
    fn kind(&self) -> HostKind {
        HostKind::Headless
    }

    fn call(&self, method: &str, _args: &[Value]) -> HostResult {
        match method {
            // 唯一一个必须"成功"的：告诉前端这里没有宿主。
            // 返回 supported:false，shell.js 就一个像素都不画（现版契约）。
            "mh_shell_info" => Ok(serde_json::json!({
                "ok": true,
                "frameless": false,
                "maximized": false,
                "fullscreen": false,
                "supported": false,
            })),
            "mh_take_drop" => Ok(Value::Array(Vec::new())),
            other => Err(format!("没有窗口宿主，无法执行 {other}")),
        }
    }
}

/// 从 `args` 里取第 n 个参数（越界返回 None，不 panic）。
pub fn arg<'a>(args: &'a [Value], n: usize) -> Option<&'a Value> {
    args.get(n)
}

/// 取一个布尔参数；接受 `true` / `"true"` / `1`（前端历史上三种都发过）。
pub fn arg_bool(args: &[Value], n: usize) -> Option<bool> {
    match arg(args, n)? {
        Value::Bool(b) => Some(*b),
        Value::Number(num) => Some(num.as_i64().unwrap_or(0) != 0),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => Some(true),
            "0" | "false" | "no" | "off" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

/// 取一个字符串参数。
pub fn arg_str(args: &[Value], n: usize) -> Option<&str> {
    arg(args, n)?.as_str()
}

/// 取一组字符串参数（数组或单个字符串都认）。
///
/// 前端历史上两种都发过：拖放/书源是数组，单条动作偶尔直接给字符串。
pub fn arg_list(args: &[Value], n: usize) -> Vec<String> {
    match args.get(n) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
        _ => Vec::new(),
    }
}

/// 拖放 / 入库 / 改分类 / 书源 / 回收站的唯一公共分发入口（桌面壳与网页版共用）。
///
/// 浏览器拿不到本地绝对路径，因此 `allow_drop_queue` 为 `false` 时 `mh_take_drop` 直接回 `[]`。
/// 非拖放组方法返回 `None`，交给宿主自己处理窗口/播放器分支。
pub fn dispatch_drop(
    store: &mh_core::store::Store,
    method: &str,
    args: &[Value],
    allow_drop_queue: bool,
) -> Option<HostResult> {
    match method {
        "mh_take_drop" => Some(Ok(if allow_drop_queue {
            mh_core::drop::take(store)
        } else {
            serde_json::json!([])
        })),
        "mh_copy_into_library" => Some(Ok(mh_core::drop::copy_into_library(
            store,
            &arg_list(args, 0),
            arg_str(args, 1).unwrap_or(""),
        ))),
        "mh_move_book" => Some(Ok(mh_core::drop::move_book(
            store,
            arg_str(args, 0).unwrap_or(""),
            arg_str(args, 1).unwrap_or(""),
        ))),
        "mh_source_add" => Some(Ok(mh_core::drop::source_add(store, &arg_list(args, 0)))),
        "mh_source_remove" => Some(Ok(mh_core::drop::source_remove(store, &arg_list(args, 0)))),
        "mh_recycle_path" => Some(Ok(mh_core::drop::recycle_path(
            store,
            arg_str(args, 0).unwrap_or(""),
        ))),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn null_host_reports_unsupported_not_error() {
        let h = NullHost;
        let info = h.call("mh_shell_info", &[]).unwrap();
        assert_eq!(info["supported"], json!(false));
        assert_eq!(info["frameless"], json!(false));
    }

    #[test]
    fn null_host_rejects_window_ops_with_reason() {
        let h = NullHost;
        let err = h.call("mh_shell_ctl", &[json!("max")]).unwrap_err();
        assert!(err.contains("没有窗口宿主"), "{err}");
    }

    #[test]
    fn arg_helpers_are_lenient_but_explicit() {
        assert_eq!(arg_bool(&[json!(true)], 0), Some(true));
        assert_eq!(arg_bool(&[json!("false")], 0), Some(false));
        assert_eq!(arg_bool(&[json!(1)], 0), Some(true));
        assert_eq!(arg_bool(&[json!("maybe")], 0), None);
        assert_eq!(arg_bool(&[], 0), None);
        assert_eq!(arg_str(&[json!("left")], 0), Some("left"));
    }

    #[test]
    fn null_host_kind_is_headless_and_drop_dispatch_filters_methods() {
        assert_eq!(NullHost.kind(), HostKind::Headless);
        let dir = std::env::temp_dir().join(format!("mh-host-drop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = crate::state::open_store(&dir);

        let empty = dispatch_drop(&store, "mh_take_drop", &[], false)
            .expect("mh_take_drop should match")
            .unwrap();
        assert_eq!(empty, json!([]));
        assert!(dispatch_drop(&store, "mh_shell_info", &[], true).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
