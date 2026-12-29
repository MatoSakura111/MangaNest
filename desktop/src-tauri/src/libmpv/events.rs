use std::ffi::{c_char, c_int, c_void, CStr};
use std::sync::atomic::Ordering;
use std::sync::{LazyLock as Lazy, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mh_mpv::{
    self as mpv, get_double, get_string, MpvEvent, MpvEventEndFile, MpvEventLogMessage,
    MpvEventProperty, MPV_END_FILE_REASON_ERROR, MPV_END_FILE_REASON_QUIT,
    MPV_END_FILE_REASON_REDIRECT, MPV_END_FILE_REASON_STOP, MPV_EVENT_END_FILE,
    MPV_EVENT_FILE_LOADED, MPV_EVENT_LOG_MESSAGE, MPV_EVENT_PLAYBACK_RESTART,
    MPV_EVENT_PROPERTY_CHANGE, MPV_EVENT_SHUTDOWN,
    MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG, MPV_FORMAT_STRING,
};
use serde_json::{json, Value};

use super::enhance::apply_meta_enhance;
use super::{read_chapters, read_tracks, run_cmd, set_prop, wake, Inner};
use crate::player::preroll;

/// 把 mpv 日志转到 tracing，保留滤镜与解码失败的原始原因。
fn log_message(ev: &MpvEvent) {
    let lm = unsafe { &*(ev.data as *const MpvEventLogMessage) };
    let s = |p: *const c_char| -> String {
        if p.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(p) }.to_string_lossy().to_string()
        }
    };
    let text = s(lm.text).trim_end().to_string();
    if !text.is_empty() {
        tracing::info!(prefix = %s(lm.prefix), level = %s(lm.level), "{text}");
    }
}

pub(super) fn event_loop(inner: &Inner) {
    loop {
        let ev = unsafe { (inner.backend.api.wait_event)(inner.handle, 0.2) };
        if !inner.alive.load(Ordering::SeqCst) && ev.is_null() {
            break;
        }
        if ev.is_null() {
            continue;
        }
        let ev = unsafe { &*ev };
        match ev.event_id {
            MPV_EVENT_SHUTDOWN => {
                inner.alive.store(false, Ordering::SeqCst);
                break;
            }
            MPV_EVENT_LOG_MESSAGE => log_message(ev),
            MPV_EVENT_END_FILE => on_end_file(inner, ev),
            MPV_EVENT_FILE_LOADED => on_file_loaded(inner),
            MPV_EVENT_PLAYBACK_RESTART => {
                if let Some(pos) = get_double(&inner.backend.api, inner.handle, "time-pos") {
                    inner.state.lock().unwrap_or_else(|e| e.into_inner())["pos"] =
                        json!(pos.max(0.0));
                }
                wake();
            }
            MPV_EVENT_PROPERTY_CHANGE => on_property_change(inner, ev),
            _ => {}
        }
    }
}

/// 90 秒滑动窗口内最多自动续播几次；超了就交回用户手动处理，绝不刷源站。
const RECOVER_WINDOW_MS: u64 = 90_000;
const RECOVER_MAX: usize = 3;

/// 自愈时间戳（epoch ms），只记「自动续播」这几次，不新增模块。
static RECOVER_LOG: Lazy<Mutex<Vec<u64>>> = Lazy::new(|| Mutex::new(Vec::new()));

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 纯判定：这次 END_FILE 是否该用「原位置续播」自愈。
/// `fatal` 是意外错误结束；`same_play` 表示结束的仍是当前这条 URL（代次一致、
/// 没有新的一次 loadfile 在飞）；`recent` 是 90 秒窗口内已自动恢复的次数。
fn should_recover(fatal: bool, same_play: bool, recent: usize) -> bool {
    fatal && same_play && recent < RECOVER_MAX
}

/// 纯计数：丢掉窗口外的时间戳，返回窗口内已有的恢复次数。
fn prune_recent(stamps: &mut Vec<u64>, now: u64) -> usize {
    stamps.retain(|t| now.saturating_sub(*t) < RECOVER_WINDOW_MS);
    stamps.len()
}

/// 记一次恢复：先清掉窗口外的旧记录，再压入本次时间戳，返回压入后的次数。
fn record_attempt(stamps: &mut Vec<u64>, now: u64) -> usize {
    let recent = prune_recent(stamps, now);
    stamps.push(now);
    recent + 1
}

/// 续播线程：事件线程里**绝不能**发阻塞命令（核心锁可能正被事件线程的
/// wait_event 持有，直接 mpv_command 会死锁），所以把 `options/start` +
/// `loadfile` 丢给一次性线程，完全复用 play() 的两条封装（set_prop/run_cmd）。
fn spawn_resume(inner: &Inner, media: String, pos: f64) {
    let backend = inner.backend.clone();
    let handle = inner.handle as usize;
    let spawned = std::thread::Builder::new()
        .name("mpv-recover".to_string())
        .spawn(move || {
            let h = handle as *mut c_void;
            let api = &backend.api;
            set_prop(api, h, "options/start", &format!("{:.3}", pos.max(0.0)));
            set_prop(api, h, "options/pause", "no");
            if let Err(e) = run_cmd(api, h, &["loadfile", media.as_str(), "replace"]) {
                tracing::warn!(err = %e, "断流自愈的 loadfile 失败");
            }
        });
    if let Err(e) = spawned {
        tracing::warn!(err = %e, "起不来断流自愈线程");
    }
}

fn on_end_file(inner: &Inner, ev: &MpvEvent) {
    let end = unsafe { &*(ev.data as *const MpvEventEndFile) };
    // loadfile replace 换集 / 主动停止 / 重定向都会对旧文件触发 END_FILE，
    // 不能把正在加载的新集误判成 ended 或清掉 starting。
    if matches!(
        end.reason,
        MPV_END_FILE_REASON_STOP | MPV_END_FILE_REASON_QUIT | MPV_END_FILE_REASON_REDIRECT
    ) {
        return;
    }
    let failed = end.reason == MPV_END_FILE_REASON_ERROR || end.error < 0;
    if failed {
        // 加载失败时立即取消 preroll，避免起播门继续空等 15 秒才暴露错误。
        preroll::cancel();
    }

    // 代次校验：结束的必须还是当前这条 URL，且没有新的一次 loadfile 在飞。
    // 否则（用户点了下一集、上一集迟到的 END_FILE）一律忽略，绝不拉回旧集。
    let (media, starting, pos) = {
        let state = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let text = |k: &str| state[k].as_str().unwrap_or("").to_string();
        (
            text("media"),
            state["starting"].as_bool().unwrap_or(false),
            state["pos"].as_f64().unwrap_or(0.0),
        )
    };
    let path = get_string(&inner.backend.api, inner.handle, "path").unwrap_or_default();
    let same_play = !starting && (media.is_empty() || path.is_empty() || path == media);

    let recover = if failed && same_play {
        let now = now_ms();
        let mut log = RECOVER_LOG.lock().unwrap_or_else(|e| e.into_inner());
        let recent = prune_recent(&mut log, now);
        if should_recover(failed, same_play, recent) {
            record_attempt(&mut log, now);
            true
        } else {
            false
        }
    } else {
        false
    };

    if recover {
        // 分片 502 / 断流：从上次位置续播自愈，而不是停在暂停态等用户。
        tracing::warn!(pos, %media, "意外断流，自动续播");
        spawn_resume(inner, media, pos);
        let mut state = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        state["starting"] = json!(true);
        state["ended"] = json!(false);
        state["error"] = json!("");
        state["buffering"] = json!(true);
        drop(state);
        wake();
        return;
    }

    let mut state = inner.state.lock().unwrap_or_else(|e| e.into_inner());
    state["starting"] = json!(false);
    state["pause"] = json!(true);
    if failed {
        state["alive"] = json!(true);
        state["error"] = json!(mpv::api_err(&inner.backend.api, end.error));
    } else {
        state["ended"] = json!(true);
    }
    drop(state);
    wake();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_unexpected_error_of_current_play() {
        assert!(should_recover(true, true, 0));
    }

    #[test]
    fn never_recovers_user_stop_switch_or_finished_file() {
        // 主动换集/停止走不到这里；即使外层漏判也不许自愈。
        assert!(!should_recover(false, true, 0));
        // 代次不一致（上一集迟到的 END_FILE）必须忽略。
        assert!(!should_recover(true, false, 1));
    }

    #[test]
    fn gives_up_after_three_attempts_in_window() {
        assert!(should_recover(true, true, 2));
        assert!(!should_recover(true, true, 3));
    }

    #[test]
    fn window_slides_and_counts_only_recent_attempts() {
        let now = 1_000_000;
        let mut stamps = Vec::new();
        assert_eq!(record_attempt(&mut stamps, now - 120_000), 1);
        assert_eq!(record_attempt(&mut stamps, now - 100_000), 2);
        // 两次都在 90 秒窗口外，清空后只算本次。
        assert_eq!(record_attempt(&mut stamps, now), 1);
        assert_eq!(prune_recent(&mut stamps, now + 200), 1);
    }

    #[test]
    fn three_recent_attempts_block_until_window_expires() {
        let now = 2_000_000;
        let mut stamps = Vec::new();
        record_attempt(&mut stamps, now - 60_000);
        record_attempt(&mut stamps, now - 30_000);
        record_attempt(&mut stamps, now - 1_000);
        assert_eq!(prune_recent(&mut stamps, now), 3);
        assert!(!should_recover(true, true, 3));
        // 91 秒后窗口整体滑走，重新允许自愈。
        let later = now + 91_000;
        assert_eq!(prune_recent(&mut stamps, later), 0);
        assert!(should_recover(true, true, 0));
    }
}

fn on_file_loaded(inner: &Inner) {
    {
        let api = &inner.backend.api;
        let mut state = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        state["starting"] = json!(false);
        state["ended"] = json!(false);
        state["error"] = json!("");
        if let Some(d) = get_double(api, inner.handle, "duration") {
            state["duration"] = json!(d);
        }
        // 音轨可能在属性观察生效前已选好，加载完成后主动补读。
        for key in ["sid", "aid"] {
            state[key] =
                get_string(api, inner.handle, key).map_or(Value::Null, |value| json!(value));
        }
        state["tracks"] = json!(read_tracks(api, inner.handle));
        state["chapters"] = json!(read_chapters(api, inner.handle));
        if let Some(sd) = get_double(api, inner.handle, "sub-delay") {
            state["subDelay"] = json!((sd * 100.0).round() / 100.0);
        }
        if let Some(sc) = get_double(api, inner.handle, "sub-scale") {
            state["subScale"] = json!((sc * 100.0).round() / 100.0);
        }
        if let Some(sp) = mh_mpv::get_i64(api, inner.handle, "sub-pos") {
            state["subPos"] = json!(sp);
        }
    }
    let meta = inner.meta.lock().unwrap_or_else(|e| e.into_inner()).clone();
    apply_meta_enhance(inner, &meta);
    // 等滤镜链就绪后再放行 preroll，避免视频链二次重配导致开头音画不同步。
    preroll::on_file_loaded();
    wake();
}

fn on_property_change(inner: &Inner, ev: &MpvEvent) {
    let property = unsafe { &*(ev.data as *const MpvEventProperty) };
    if property.name.is_null() || property.data.is_null() {
        return;
    }
    let name = unsafe { CStr::from_ptr(property.name) }
        .to_string_lossy()
        .to_string();
    let mut state = inner.state.lock().unwrap_or_else(|e| e.into_inner());
    match (name.as_str(), property.format) {
        ("time-pos", MPV_FORMAT_DOUBLE) => {
            state["pos"] = json!(unsafe { *(property.data as *const f64) }.max(0.0));
        }
        ("duration", MPV_FORMAT_DOUBLE) => {
            let value = unsafe { *(property.data as *const f64) };
            if value > 0.0 {
                state["duration"] = json!(value);
            }
        }
        ("volume", MPV_FORMAT_DOUBLE) => {
            state["volume"] = json!(unsafe { *(property.data as *const f64) });
        }
        ("pause", MPV_FORMAT_FLAG)
        | ("mute", MPV_FORMAT_FLAG)
        | ("eof-reached", MPV_FORMAT_FLAG) => {
            let value = unsafe { *(property.data as *const c_int) } != 0;
            let field = if name == "eof-reached" {
                "ended"
            } else {
                &name
            };
            state[field] = json!(value);
        }
        ("sid", MPV_FORMAT_STRING) | ("aid", MPV_FORMAT_STRING) => {
            let ptr = unsafe { *(property.data as *const *const c_char) };
            state[&name] = if ptr.is_null() {
                Value::Null
            } else {
                json!(unsafe { CStr::from_ptr(ptr) }.to_string_lossy().to_string())
            };
        }
        _ => {}
    }
    let notify = matches!(name.as_str(), "pause" | "eof-reached");
    drop(state);
    if notify {
        wake();
    }
}
