//! 播放器进程/内嵌窗口的启动与去重。
//!
//! 只负责"把中继地址交给播放器"，不解析、不选源、不改线路。

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::anime_onsrc_ipc::ipc_pipe;
use crate::onsrc_core::base_url;
use crate::onsrc_guard::note_open;
use crate::onsrc_http::lock;
use crate::onsrc_relay as relay;
use crate::state::AppState;

pub fn player_args(
    exe: &str,
    url: &str,
    title: &str,
    start: f64,
    cfg: &Map<String, Value>,
    plugins: &Path,
) -> Vec<String> {
    let stem = Path::new(exe)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let t = title.trim();
    if stem.starts_with("mpv") {
        let mut args: Vec<String> = Vec::new();
        if !t.is_empty() {
            args.push(format!("--force-media-title={t}"));
            args.push(format!("--title={t}"));
        }
        args.extend(
            [
                format!("--input-ipc-server={}", ipc_pipe()),
                "--cache=yes".into(),
                "--cache-pause-initial=no".into(),
                "--hr-seek=yes".into(),
                "--keep-open=yes".into(),
                "--hwdec=auto-safe".into(),
                "--sid=1".into(),
                "--slang=zh,chi,zho,chs,cht,sc,tc,en,eng,jpn,jp".into(),
                "--sub-auto=fuzzy".into(),
                "--cache-secs=4".into(),
                "--demuxer-readahead-secs=4".into(),
                "--demuxer-max-bytes=48MiB".into(),
            ]
            .map(String::from),
        );
        let tier = mh_core::anime_player::anime4k_tier(cfg);
        let glsl = crate::anime_plugins::shaders_tier(plugins, tier);
        args.extend(mh_core::anime_player::enhance_args(cfg, glsl.as_deref()));
        if start > 0.0 {
            args.push(format!("--start={start:.3}"));
        }
        args.push(url.to_string());
        return args;
    }
    if stem.starts_with("vlc") {
        let mut args: Vec<String> = vec![
            "--one-instance".into(),
            "--network-caching=1500".into(),
            "--sub-track=0".into(),
            "--sub-language=chi,zho,zh,chs,cht".into(),
            url.to_string(),
        ];
        if !t.is_empty() {
            args.push(format!(":meta-title={t}"));
        }
        return args;
    }
    vec![url.to_string()]
}

struct PlayGuard {
    at: Instant,
    url: String,
    start_ms: i64,
    external_at: Instant,
    external_url: String,
}

fn play_guard() -> &'static Mutex<PlayGuard> {
    static M: OnceLock<Mutex<PlayGuard>> = OnceLock::new();
    let past = Instant::now() - Duration::from_secs(600);
    M.get_or_init(|| {
        Mutex::new(PlayGuard {
            at: past,
            url: String::new(),
            start_ms: -1,
            external_at: past,
            external_url: String::new(),
        })
    })
}

/// 内嵌播放器只拦 250ms 内完全相同 (url, start) 的双击抖动；换集、换源、跳秒一律放行。
fn should_skip_embed(prev_url: &str, prev_start_ms: i64, elapsed: Duration, url: &str, start_ms: i64) -> bool {
    prev_url == url && prev_start_ms == start_ms && elapsed < Duration::from_millis(250)
}

pub fn spawn_player(state: &AppState, url: &str, title: &str, start: f64) -> Value {
    let start_ms = (start.max(0.0) * 1000.0).round() as i64;
    {
        let mut g = lock(play_guard());
        if should_skip_embed(&g.url, g.start_ms, g.at.elapsed(), url, start_ms) {
            return json!({
                "ok": true, "used": "内嵌播放器", "title": title, "url": url,
                "embedded": true, "reused": true,
            });
        }
        g.at = Instant::now();
        g.url = url.to_string();
        g.start_ms = start_ms;
    }
    let embed = state.host.call(
        "mh_player_open",
        &[json!({"url": url, "title": title, "start": start, "kind": "url"})],
    );
    match embed {
        Ok(v) if v.get("ok").and_then(Value::as_bool) == Some(true) => {
            return json!({
                "ok": true, "used": "内嵌播放器", "title": title, "url": url,
                "embedded": true,
            });
        }
        Err(e) if e.contains("没有窗口宿主") => {
            tracing::info!("没有桌面宿主，改用外部播放器");
        }
        Ok(v) => {
            lock(play_guard()).at = Instant::now() - Duration::from_secs(600);
            return json!({"ok": false, "error": format!(
                "页面播放器没接上：{}",
                v.get("error").and_then(Value::as_str).unwrap_or("未返回原因")
            )});
        }
        Err(e) => {
            lock(play_guard()).at = Instant::now() - Duration::from_secs(600);
            return json!({"ok": false, "error": format!("页面播放器没接上：{e}")});
        }
    }

    {
        let mut g = lock(play_guard());
        let same = g.external_url == url && g.external_at.elapsed() < Duration::from_secs(10);
        let burst = g.external_at.elapsed() < Duration::from_millis(1200);
        if same || burst {
            return json!({"ok": true, "used": "播放器", "title": title, "url": url, "reused": true});
        }
        g.external_at = Instant::now();
        g.external_url = url.to_string();
    }

    let cfg = state.config();
    let pl = mh_core::anime_player::probe_player(&cfg);
    if !pl.found {
        return json!({
            "ok": false, "needPlayer": true,
            "error": "没检测到桌面播放器，也没找到外部 mpv / VLC",
        });
    }
    let args = player_args(
        &pl.exe,
        url,
        title,
        start,
        &cfg,
        &crate::anime_plugins::dir(state),
    );
    let spawned = std::process::Command::new(&pl.exe).args(&args).spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => {
            lock(play_guard()).at = Instant::now() - Duration::from_secs(600);
            return json!({"ok": false, "error": format!("播放器没打开：{e}")});
        }
    };
    std::thread::sleep(Duration::from_millis(1800));
    match child.try_wait() {
        Ok(Some(status)) => {
            let code = status.code().unwrap_or(-1);
            if code != 0 {
                lock(play_guard()).at = Instant::now() - Duration::from_secs(600);
                return json!({
                    "ok": false, "url": url,
                    "error": format!("播放器两秒内就退出了（退出码 {code}）"),
                });
            }
            json!({"ok": true, "used": pl.name, "title": title, "url": url})
        }
        _ => json!({"ok": true, "used": pl.name, "title": title, "url": url}),
    }
}

pub fn open_player(state: std::sync::Arc<AppState>, token: &str, title: &str, start: f64) -> Value {
    let Some(sess) = relay::get_session(token.trim()) else {
        return json!({"ok": false, "error": "这个播放链接已过期，再点一次那一集"});
    };
    if state.port.load(Ordering::Relaxed) == 0 {
        return json!({"ok": false, "error": "本机服务端口没起来（内部错误），重启软件再试"});
    }
    let url = format!("{}{}", base_url(&state), relay::entry_path(&sess));
    let out = spawn_player(&state, &url, title, start);
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        note_open(&state);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embed_guard_allows_rapid_switch_and_blocks_exact_double_click() {
        let u1 = "http://127.0.0.1:9/hls/a/index.m3u8";
        let u2 = "http://127.0.0.1:9/hls/b/index.m3u8";
        assert!(!should_skip_embed(u1, 0, Duration::from_millis(50), u2, 0));
        assert!(!should_skip_embed(u1, 0, Duration::from_millis(50), u1, 120_000));
        assert!(should_skip_embed(u1, 0, Duration::from_millis(100), u1, 0));
        assert!(!should_skip_embed(u1, 0, Duration::from_millis(300), u1, 0));
    }
}