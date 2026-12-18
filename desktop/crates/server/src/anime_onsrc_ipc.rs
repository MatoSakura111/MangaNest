//! mpv 家族 IPC 读写（从 `anime_onsrc.rs` 拆出，守 2000 行红线）。
//!
//! 只有 mpv 能告诉我们"现在播到第几秒"；播放器不是 mpv / 管道没起来时，
//! 所有函数都静默返回 `None` / `false`，让调用方走"重开播放器"那条路。

use std::time::{Duration, Instant};

use serde_json::{json, Value};

/// mpv 家族的 IPC 管道名（只有它能告诉我们"现在播到第几秒"）。
pub(crate) fn ipc_pipe() -> String {
    format!(r"\\.\pipe\mhnest-{}-ipc", std::process::id())
}

pub(crate) async fn ipc_ask(cmd: Vec<String>, timeout: Duration) -> Option<Value> {
    if !cfg!(windows) {
        return None;
    }
    let pipe = ipc_pipe();
    tokio::task::spawn_blocking(move || ipc_ask_blocking(&pipe, &cmd, timeout))
        .await
        .ok()
        .flatten()
}

fn ipc_ask_blocking(pipe: &str, cmd: &[String], timeout: Duration) -> Option<Value> {
    use std::io::{BufRead, BufReader, Write};
    let f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(pipe)
        .ok()?;
    let mut w = f.try_clone().ok()?;
    let msg = json!({"command": cmd, "request_id": 7});
    writeln!(w, "{msg}").ok()?;
    let start = Instant::now();
    let mut r = BufReader::new(f);
    while start.elapsed() < timeout {
        let mut line = String::new();
        if r.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let Ok(doc) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        if doc.get("request_id").and_then(Value::as_i64) == Some(7) {
            return Some(doc);
        }
    }
    None
}

pub(crate) async fn ipc_send(cmds: &[Vec<String>]) -> bool {
    if !cfg!(windows) || cmds.is_empty() {
        return false;
    }
    let pipe = ipc_pipe();
    let cmds = cmds.to_vec();
    tokio::task::spawn_blocking(move || ipc_send_blocking(&pipe, &cmds))
        .await
        .unwrap_or(false)
}

fn ipc_send_blocking(pipe: &str, cmds: &[Vec<String>]) -> bool {
    use std::io::Write;
    let Ok(mut f) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(pipe)
    else {
        return false; // 静默：没有管道就走"重开播放器"那条路
    };
    for (i, c) in cmds.iter().enumerate() {
        if i > 0 {
            // loadfile 之后立刻 seek 会打到旧文件上
            std::thread::sleep(Duration::from_millis(250));
        }
        let msg = json!({"command": c});
        if writeln!(f, "{msg}").is_err() {
            return false;
        }
    }
    true
}

/// 播放器现在播到第几秒。拿不到就 0（= 不知道，不假装知道）。
pub(crate) async fn player_pos() -> f64 {
    let Some(r) = ipc_ask(
        vec!["get_property".into(), "time-pos".into()],
        Duration::from_millis(1500),
    )
    .await
    else {
        return 0.0;
    };
    let v = r.get("data").and_then(Value::as_f64).unwrap_or(0.0);
    if v > 0.0 {
        v
    } else {
        0.0
    }
}