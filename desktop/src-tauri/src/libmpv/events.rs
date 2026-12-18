use std::ffi::{c_char, c_int, CStr};
use std::sync::atomic::Ordering;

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
use super::{read_chapters, read_tracks, wake, Inner};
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
