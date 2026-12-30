//! 网页版宿主：`mh-server` 在没有窗口的情况下实现 `mh_*` 方法。
//!
//! 桌面壳（`src-tauri`）用 Tauri 窗口做宿主；网页版没有窗口，
//! 但**业务动作必须照样能用**，否则浏览器里删书、改分类、登记书源全是死的。
//!
//! 分工口径（与 `host.rs` 的注释一致：做不到必须 `Err`，不许假装成功）：
//!
//! | 组 | 网页版行为 |
//! |---|---|
//! | 入库 / 改分类 / 书源 / 回收站 | **真实现**，直接调 `mh_core::drop`（与桌面壳同一份） |
//! | `mh_pick_folder` / `mh_pick_sub` | `Err` → `/api/browse` 回 `needInternal`，前端用内置选择器 |
//! | `mh_pick_save` | `Err` → 导出落盘接口回 unavailable，前端回退浏览器下载 |
//! | `mh_take_drop` | 回 `[]`：浏览器拿不到本地绝对路径，本来就没有可取的队列 |
//! | `mh_shell_*` / `mh_player_*` | `Err`：没有窗口，也没有进程内 libmpv |
//!
//! ⚠ 不在这里实现播放器。浏览器里要复现原生播放面是另一件事
//! （服务端转封装，或把 `mh_player_*` 实现成网页视频面，二选一），
//! 用「先假装能播、再报错」糊过去比不做更糟。网页版的播放走
//! `/api/anime/stream` + 浏览器自己的播放器，前端在 `MH_WEB` 分支里开新标签。

use std::sync::Arc;

use serde_json::{json, Value};

use mh_core::store::Store;

use crate::host::{dispatch_drop, HostKind, HostOps, HostResult};

pub struct WebHost {
    store: Arc<Store>,
}

impl WebHost {
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }
}

impl HostOps for WebHost {
    fn kind(&self) -> HostKind {
        HostKind::Web
    }

    fn call(&self, method: &str, args: &[Value]) -> HostResult {
        if let Some(res) = dispatch_drop(&self.store, method, args, false) {
            return res;
        }
        match method {
            // ---- 必须"成功"的一条：告诉前端这里没有自绘标题栏 ----
            // `supported:false` 时 shell.js 一个像素都不画（现版契约）。
            "mh_shell_info" => Ok(json!({
                "ok": true,
                "frameless": false,
                "maximized": false,
                "fullscreen": false,
                "supported": false,
            })),

            // ---- 选目录：明确报"没有原生对话框" ----
            // `/api/browse` 见到 Err 会回 `needInternal`，前端改用内置目录选择器
            // （`web/core.js::internalPickFolder`），功能不退化。
            "mh_pick_folder" | "mh_pick_sub" => {
                Err("网页版没有系统文件夹对话框，请用内置选择器".into())
            }
            "mh_pick_save" => {
                Err("网页版没有系统保存对话框，请用浏览器下载".into())
            }

            // ---- 窗口组：没有窗口 ----
            m if m.starts_with("mh_shell_") => Err(format!("网页版没有窗口，无法执行 {m}")),
            "mh_set_fullscreen" | "mh_reader_full" => {
                Err("网页版没有原生窗口，全屏请用浏览器自己的".into())
            }

            // ---- 播放器组：没有进程内 libmpv ----
            m if m.starts_with("mh_player_") => {
                Err(format!("网页版没有原生播放器，无法执行 {m}"))
            }

            other => Err(format!("网页版宿主不支持 {other}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(tag: &str) -> (WebHost, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("mh-webhost-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        (WebHost::new(crate::state::open_store(&dir)), dir)
    }

    #[test]
    fn reports_no_window_instead_of_error() {
        let (h, dir) = host("shell");
        let v = h.call("mh_shell_info", &[]).unwrap();
        assert_eq!(v["supported"], false);
        assert_eq!(v["frameless"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pick_folder_fails_so_browse_falls_back_to_internal() {
        let (h, dir) = host("pick");
        assert!(h.call("mh_pick_folder", &[json!("")]).is_err());
        assert!(h.call("mh_pick_sub", &[json!("")]).is_err());
        assert!(h.call("mh_pick_save", &[json!("a.json")]).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn player_and_shell_methods_are_explicitly_unsupported() {
        let (h, dir) = host("player");
        assert!(h.call("mh_player_open", &[]).is_err());
        assert!(h.call("mh_player_layout", &[]).is_err());
        assert!(h.call("mh_shell_ctl", &[json!("min")]).is_err());
        assert!(h.call("mh_set_fullscreen", &[json!(true)]).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn drop_queue_is_empty_in_browser() {
        let (h, dir) = host("drop");
        assert_eq!(h.call("mh_take_drop", &[]).unwrap(), json!([]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recycle_refuses_protected_path() {
        let (h, dir) = host("recycle");
        // 库根还没设 → 一切都在保护区里，不许删
        let v = h
            .call("mh_recycle_path", &[json!(dir.to_string_lossy())])
            .unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["reason"], "protected");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_book_outside_root_says_outside() {
        // `open_store` 首启会把 mangaRoot 落到 `<data>/manga`，
        // 所以"库外的书"应当回 outside（前端据此改走复制进库）。
        let (h, dir) = host("move");
        let v = h
            .call("mh_move_book", &[json!("C:/nope/book"), json!("分类")])
            .unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["reason"], "outside");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
