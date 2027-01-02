//! 播放器进程/内嵌窗口的启动与去重。
//!
//! 只负责"把中继地址交给播放器"，不解析、不选源、不改线路。

use std::path::Path;
use std::process::Child;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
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

/// 服务端打开请求序号：每个新请求递增；旧请求在进入宿主前/返回后据此放弃。
static OPEN_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn next_open_seq() -> u64 {
    OPEN_SEQ.fetch_add(1, Ordering::SeqCst) + 1
}

pub(crate) fn is_latest_open_seq(seq: u64) -> bool {
    OPEN_SEQ.load(Ordering::SeqCst) == seq
}

pub(crate) fn open_cancelled_result(reason: &str) -> Value {
    json!({"ok": false, "cancelled": true, "error": reason})
}

/// 从宿主 `mh_player_epoch` 响应解析关闭代次；缺字段/失败返回 None（兼容旧宿主/测试）。
pub(crate) fn parse_close_epoch(v: &Value) -> Option<u64> {
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    v.get("closeEpoch").and_then(Value::as_u64)
}

/// 查询宿主当前关闭代次；宿主不支持或查询失败返回 None（不阻断打开）。
pub(crate) fn host_close_epoch(host: &Arc<dyn crate::host::HostOps>) -> Option<u64> {
    match host.call("mh_player_epoch", &[]) {
        Ok(v) => parse_close_epoch(&v),
        Err(_) => None,
    }
}

/// 请求到达时登记：拿到服务端序号 + 宿主关闭代次。
pub(crate) fn begin_open_guard(host: &Arc<dyn crate::host::HostOps>) -> (u64, Option<u64>) {
    let seq = next_open_seq();
    let close_epoch = host_close_epoch(host);
    (seq, close_epoch)
}

/// 请求是否仍是最新且期间没有发生关闭。
pub(crate) fn open_still_valid(
    host: &Arc<dyn crate::host::HostOps>,
    seq: u64,
    close_epoch: Option<u64>,
) -> bool {
    if !is_latest_open_seq(seq) {
        return false;
    }
    match close_epoch {
        Some(exp) => match host_close_epoch(host) {
            Some(cur) => cur == exp,
            None => true,
        },
        None => true,
    }
}

/// 给宿主请求补上关闭代次字段（宿主据此拒绝晚到的打开）。
pub(crate) fn attach_close_epoch(req: &mut Value, close_epoch: Option<u64>) {
    if let (Some(ce), Some(obj)) = (close_epoch, req.as_object_mut()) {
        obj.insert("closeEpoch".into(), json!(ce));
    }
}

const EXTERNAL_DEDUP_WINDOW: Duration = Duration::from_millis(1200);
const EXTERNAL_EXIT_PROBE_DELAY: Duration = Duration::from_millis(1800);

#[derive(Clone, Debug, PartialEq, Eq)]
struct ExternalPlayerState {
    pid: u32,
    exited: bool,
    exit_code: Option<i32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExitObservation {
    StillRunning,
    Exited(i32),
    ProbeFailed,
}

struct PlayGuard {
    at: Instant,
    url: String,
    start_ms: i64,
    external_at: Instant,
    external_url: String,
    external_start_ms: i64,
    external_state: Option<ExternalPlayerState>,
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
            external_start_ms: -1,
            external_state: None,
        })
    })
}

fn reset_embed_guard() {
    lock(play_guard()).at = Instant::now() - Duration::from_secs(600);
}

/// 内嵌播放器只拦 250ms 内完全相同 (url, start) 的双击抖动；换集、换源、跳秒一律放行。
fn should_skip_embed(prev_url: &str, prev_start_ms: i64, elapsed: Duration, url: &str, start_ms: i64) -> bool {
    prev_url == url && prev_start_ms == start_ms && elapsed < Duration::from_millis(250)
}

/// 外置播放器只拦 1.2s 内完全相同 (url, start) 的双击抖动；
/// url 或起播秒数任一变化都视为真实切集/重试，必须启动新播放器。
fn should_skip_external(
    prev_url: &str,
    prev_start_ms: i64,
    elapsed: Duration,
    url: &str,
    start_ms: i64,
) -> bool {
    !prev_url.is_empty()
        && prev_url == url
        && prev_start_ms == start_ms
        && elapsed < EXTERNAL_DEDUP_WINDOW
}

fn clear_external_reservation(url: &str, start_ms: i64) {
    let mut g = lock(play_guard());
    if g.external_url == url && g.external_start_ms == start_ms {
        g.external_at = Instant::now() - Duration::from_secs(600);
        g.external_url.clear();
        g.external_start_ms = -1;
    }
}

fn apply_exit_observation(
    current: &mut Option<ExternalPlayerState>,
    pid: u32,
    observation: ExitObservation,
) {
    let Some(state) = current.as_mut() else {
        return;
    };
    if state.pid != pid {
        return;
    }
    match observation {
        ExitObservation::StillRunning => {}
        ExitObservation::Exited(code) => {
            state.exited = true;
            state.exit_code = Some(code);
        }
        ExitObservation::ProbeFailed => {
            state.exited = true;
            state.exit_code = None;
        }
    }
}

/// 外部播放器退出状态（后台 1.8s 探针写入；路由/排障可按需回传）。
pub fn external_player_status() -> Option<Value> {
    let g = lock(play_guard());
    g.external_state.as_ref().map(|s| {
        json!({
            "pid": s.pid,
            "exited": s.exited,
            "exitCode": s.exit_code,
        })
    })
}

/// spawn 后不让请求线程睡眠：后台等 1.8s 再非阻塞 try_wait，只记录当前那一个 pid 的结果。
fn watch_external_exit(mut child: Child, pid: u32) {
    let spawned = std::thread::Builder::new()
        .name("mh-external-player-watch".into())
        .spawn(move || {
            std::thread::sleep(EXTERNAL_EXIT_PROBE_DELAY);
            let observation = match child.try_wait() {
                Ok(Some(status)) => ExitObservation::Exited(status.code().unwrap_or(-1)),
                Ok(None) => ExitObservation::StillRunning,
                Err(e) => {
                    tracing::warn!("外部播放器退出状态读取失败：{e}");
                    ExitObservation::ProbeFailed
                }
            };
            let mut g = lock(play_guard());
            apply_exit_observation(&mut g.external_state, pid, observation);
        });
    if let Err(e) = spawned {
        tracing::warn!("外部播放器后台监视线程没起来：{e}");
    }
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
    let (seq, close_epoch) = begin_open_guard(&state.host);
    if !open_still_valid(&state.host, seq, close_epoch) {
        reset_embed_guard();
        return open_cancelled_result("已取消：播放器已关闭或被更新的打开请求取代");
    }
    let mut req = json!({"url": url, "title": title, "start": start, "kind": "url"});
    attach_close_epoch(&mut req, close_epoch);
    let embed = state.host.call("mh_player_open", &[req]);
    if !open_still_valid(&state.host, seq, close_epoch) {
        reset_embed_guard();
        return open_cancelled_result("已取消：播放器已关闭或被更新的打开请求取代");
    }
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
        if should_skip_external(
            &g.external_url,
            g.external_start_ms,
            g.external_at.elapsed(),
            url,
            start_ms,
        ) {
            return json!({
                "ok": true, "used": "播放器", "title": title, "url": url,
                "embedded": false, "progressSupported": false, "reused": true,
            });
        }
        g.external_at = Instant::now();
        g.external_url = url.to_string();
        g.external_start_ms = start_ms;
    }

    let cfg = state.config();
    let pl = mh_core::anime_player::probe_player(&cfg);
    if !pl.found {
        reset_embed_guard();
        clear_external_reservation(url, start_ms);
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
    let child = match spawned {
        Ok(c) => c,
        Err(e) => {
            reset_embed_guard();
            clear_external_reservation(url, start_ms);
            return json!({"ok": false, "error": format!("播放器没打开：{e}")});
        }
    };
    let pid = child.id();
    {
        let mut g = lock(play_guard());
        g.external_state = Some(ExternalPlayerState {
            pid,
            exited: false,
            exit_code: None,
        });
    }
    watch_external_exit(child, pid);
    json!({
        "ok": true, "used": pl.name, "title": title, "url": url,
        "embedded": false, "progressSupported": false,
        "pending": true, "pid": pid,
    })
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

    #[test]
    fn external_guard_keys_on_url_and_start_not_global_burst() {
        let u1 = "http://127.0.0.1:9/hls/a/index.m3u8";
        let u2 = "http://127.0.0.1:9/hls/b/index.m3u8";
        assert!(!should_skip_external(u1, 0, Duration::from_millis(50), u2, 0));
        assert!(should_skip_external(u1, 0, Duration::from_millis(50), u1, 0));
        assert!(!should_skip_external(u1, 0, Duration::from_millis(1500), u1, 0));
        assert!(!should_skip_external(u1, 0, Duration::from_millis(50), u1, 5));
        assert!(!should_skip_external("", 0, Duration::from_millis(50), "", 0));
        assert!(!should_skip_external(u1, 0, Duration::from_millis(1200), u1, 0));
    }

    #[test]
    fn parse_close_epoch_reads_only_ok_response_with_number() {
        assert_eq!(
            parse_close_epoch(&json!({"ok": true, "closeEpoch": 7})),
            Some(7)
        );
        assert_eq!(parse_close_epoch(&json!({"ok": true})), None);
        assert_eq!(
            parse_close_epoch(&json!({"ok": false, "closeEpoch": 7})),
            None
        );
        assert_eq!(
            parse_close_epoch(&json!({"ok": true, "closeEpoch": "7"})),
            None
        );
    }

    #[test]
    fn attach_close_epoch_adds_field_only_when_present() {
        let mut req = json!({"path": "a.mkv"});
        attach_close_epoch(&mut req, Some(3));
        assert_eq!(req.get("closeEpoch"), Some(&json!(3)));
        let mut req2 = json!({"path": "b.mkv"});
        attach_close_epoch(&mut req2, None);
        assert!(req2.get("closeEpoch").is_none());
    }

    #[test]
    fn open_seq_only_latest_is_valid() {
        let a = next_open_seq();
        assert!(is_latest_open_seq(a));
        let b = next_open_seq();
        assert!(b > a);
        assert!(!is_latest_open_seq(a), "旧请求必须失效");
        assert!(is_latest_open_seq(b), "后发请求生效");
    }

    #[test]
    fn external_exit_probe_records_only_current_pid_and_keeps_running_state() {
        let mut state = Some(ExternalPlayerState {
            pid: 10,
            exited: false,
            exit_code: None,
        });
        apply_exit_observation(&mut state, 10, ExitObservation::StillRunning);
        assert_eq!(
            state.as_ref().map(|s| (s.exited, s.exit_code)),
            Some((false, None))
        );
        // 旧播放器退出晚到，不能覆盖新播放器的状态
        apply_exit_observation(&mut state, 99, ExitObservation::Exited(7));
        assert_eq!(
            state.as_ref().map(|s| (s.exited, s.exit_code)),
            Some((false, None))
        );
        apply_exit_observation(&mut state, 10, ExitObservation::Exited(2));
        assert_eq!(
            state.as_ref().map(|s| (s.exited, s.exit_code)),
            Some((true, Some(2)))
        );
        let mut failed = Some(ExternalPlayerState {
            pid: 11,
            exited: false,
            exit_code: None,
        });
        apply_exit_observation(&mut failed, 11, ExitObservation::ProbeFailed);
        assert_eq!(
            failed.as_ref().map(|s| (s.exited, s.exit_code)),
            Some((true, None))
        );
        let mut empty: Option<ExternalPlayerState> = None;
        apply_exit_observation(&mut empty, 11, ExitObservation::Exited(1));
        assert!(empty.is_none());
    }
}