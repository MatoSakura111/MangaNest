//! 端口选择（K5）。
//!
//! 现版事故残留的旧后端占着 8790，新窗口也"绑"上了 8790，
//! 浏览器把请求交给**先绑的那个** —— 界面是新的，数据/版本却是旧的，
//! 用户看到「我的资源全没了」，其实一条没少。
//!
//! 由此定下两条：
//! 1. 默认 8790，被占则往上找 40 个（`8790..=8829`）。
//! 2. **Windows 上不许设 `SO_REUSEADDR`** —— 在那边的语义是"允许与正在
//!    监听的套接字共用端口"，探测永远成功、真 bind 也不报错。
//!
//! `tokio::net::TcpListener::bind` 走 `std::net::TcpListener::bind`，
//! 标准库不设该选项，所以这里直接 bind 就是对的做法：
//! 它同时完成了"探测 + 占用"，没有 TOCTOU 窗口。

use std::io;
use std::net::{Ipv4Addr, SocketAddr};

use tokio::net::TcpListener;

/// 默认端口（不是 8765 —— 那是原后端的口，撞上会静默抢占）。
pub const DEFAULT_PORT: u16 = 8790;
/// 往上找多少个。
pub const PORT_SPAN: u16 = 40;

#[derive(Debug, thiserror::Error)]
pub enum PortError {
    #[error("从 {preferred} 起连续 {span} 个端口都被占用")]
    AllBusy { preferred: u16, span: u16 },
    #[error("绑定端口失败：{0}")]
    Io(#[from] io::Error),
}

/// 在 `127.0.0.1` 上从 `preferred` 起找一个能 bind 的端口。
///
/// 返回的 listener 已经处于监听态，直接交给 axum。
pub async fn bind_preferred(preferred: u16, span: u16) -> Result<(TcpListener, u16), PortError> {
    bind_on(Ipv4Addr::LOCALHOST, preferred, span).await
}

/// 在**指定网卡**上找端口。`host` 传 `0.0.0.0` 就是对外监听（网页版 / 手机连）。
///
/// ⚠ 对外监听会把这个进程的全部 API 暴露给同一网段的任何人 —— 包括
/// `/api/list_dir`（能列主机任意目录）和 `/api/config`（回明文密钥）。
/// 所以调用方**必须**同时开认证（见 `auth`），这不是可选项。
pub async fn bind_on(
    host: Ipv4Addr,
    preferred: u16,
    span: u16,
) -> Result<(TcpListener, u16), PortError> {
    let mut last_err: Option<io::Error> = None;
    for offset in 0..span {
        let port = preferred.saturating_add(offset);
        let addr = SocketAddr::from((host, port));
        match TcpListener::bind(addr).await {
            Ok(l) => {
                tracing::info!(%addr, "已绑定");
                return Ok((l, port));
            }
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                tracing::warn!(port, "端口被占用，试下一个");
                last_err = Some(e);
            }
            // 其它错误（权限、地址不可用）不该静默跳过
            Err(e) => return Err(PortError::Io(e)),
        }
    }
    let _ = last_err;
    Err(PortError::AllBusy { preferred, span })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn picks_next_when_default_busy() {
        // 先占住一个端口，再让 bind_preferred 从它开始找
        let squatter = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let busy = squatter.local_addr().unwrap().port();

        let (_l, got) = bind_preferred(busy, 5).await.expect("应当找到别的端口");
        assert_ne!(got, busy, "不能复用被占的端口");
        assert!(got > busy, "应当是往上找");
    }

    #[tokio::test]
    async fn reports_all_busy() {
        // span=0 等价于"一个都不试" → 必然 AllBusy
        let err = bind_preferred(1, 0).await.unwrap_err();
        assert!(matches!(err, PortError::AllBusy { .. }));
    }
}
