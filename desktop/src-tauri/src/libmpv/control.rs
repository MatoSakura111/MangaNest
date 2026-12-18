use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mh_mpv::{self as mpv, get_double, get_i64, get_string, Api};
use std::sync::LazyLock as Lazy;
use serde_json::{json, Value};

use super::enhance::engine_kind;
use super::{refresh_tracks, run_cmd, run_cmd_async, set_prop, Inner, PLAYER};
use crate::player::{graph, preroll};

/// 播放中 `time-pos` 最后一次移动时刻：连续 600ms 不动视为画面停滞。
struct Stall {
    pos: f64,
    at: Instant,
    stalled: bool,
}

static STALL: Lazy<Mutex<Stall>> = Lazy::new(|| {
    Mutex::new(Stall {
        pos: f64::NAN,
        at: Instant::now(),
        stalled: false,
    })
});

#[derive(Default)]
struct Hold {
    dir: i32,
    speed: f64,
    rate: f64,
    join: Option<thread::JoinHandle<()>>,
    gen: u64,
}

#[derive(Clone, Copy)]
struct PendingSeek {
    target: f64,
    at: Instant,
}

const SPEED_BYPASS_THRESHOLD: f64 = 1.25;
const SEEK_ACCUM_WINDOW: Duration = Duration::from_millis(800);
const PENDING_POS_WINDOW: Duration = Duration::from_millis(360);

static HOLD: Lazy<Mutex<Hold>> = Lazy::new(|| Mutex::new(Hold::default()));
static HOLD_CV: Lazy<Condvar> = Lazy::new(Condvar::new);
static PENDING_SEEK: Lazy<Mutex<Option<PendingSeek>>> = Lazy::new(|| Mutex::new(None));
static FAST_SEEKING: AtomicBool = AtomicBool::new(false);

pub(super) fn clear_pending_seek() {
    *PENDING_SEEK.lock().unwrap_or_else(|e| e.into_inner()) = None;
    FAST_SEEKING.store(false, Ordering::SeqCst);
}

pub(super) fn pending_seek_target() -> Option<f64> {
    let slot = *PENDING_SEEK.lock().unwrap_or_else(|e| e.into_inner());
    slot.filter(|ps| ps.at.elapsed() <= PENDING_POS_WINDOW)
        .map(|ps| ps.target)
}

pub(super) fn hold_rate() -> f64 {
    let hold = HOLD.lock().unwrap_or_else(|e| e.into_inner());
    if hold.dir != 0 {
        hold.rate
    } else {
        0.0
    }
}

/// 统一倍速策略：无论是菜单/快捷键持久调速还是长按倍速，有效速度 > 1.25× 或处于长按态时
/// 均旁路原生 RIFE 插帧并切换 `video-sync=audio`，恢复常速时再按当前执行计划还原。
fn sync_speed_policy(api: &Api, h: *mut c_void, plan: Option<&graph::Graph>, effective_speed: f64, holding: bool) {
    let bypass = holding || effective_speed > SPEED_BYPASS_THRESHOLD;
    if matches!(engine_kind(), Some(graph::Engine::Native)) {
        let _ = run_cmd(api, h, &["vf-command", "rife", "bypass", if bypass { "1" } else { "0" }]);
    }
    let want_sync = if bypass {
        graph::Sync::Audio
    } else {
        plan.map(|g| g.sync).unwrap_or(graph::Sync::Audio)
    };
    set_prop(api, h, "video-sync", want_sync.as_mpv());
}

pub(super) fn hold_stop(api: &Api, h: *mut c_void, plan: Option<&graph::Graph>) {
    let (join, was, speed) = {
        let mut hold = HOLD.lock().unwrap_or_else(|e| e.into_inner());
        let was = hold.dir;
        let speed = hold.speed;
        hold.dir = 0;
        hold.rate = 0.0;
        hold.gen += 1;
        HOLD_CV.notify_all();
        (hold.join.take(), was, speed)
    };
    if let Some(j) = join {
        let _ = j.join();
    }
    let back = if was == 1 {
        if speed > 0.05 { speed } else { 1.0 }
    } else {
        get_double(api, h, "speed").unwrap_or(1.0)
    };
    if was == 1 {
        set_prop(api, h, "speed", &format!("{back:.2}"));
    }
    sync_speed_policy(api, h, plan, back, false);
}

fn hold_start(p: &Inner, dir: i32) {
    let api = &p.backend.api;
    let h = p.handle;
    let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
    hold_stop(api, h, plan.as_ref());
    clear_pending_seek();
    sync_speed_policy(api, h, plan.as_ref(), 2.0, true);
    if dir > 0 {
        let speed = get_double(api, h, "speed").unwrap_or(1.0);
        {
            let mut hold = HOLD.lock().unwrap_or_else(|e| e.into_inner());
            hold.dir = 1;
            hold.speed = speed;
            hold.rate = 2.0;
            hold.gen += 1;
        }
        set_prop(api, h, "speed", "2.00");
        return;
    }
    // 在线源（HLS）关键帧粒度较粗，改 500ms 一拍按倍速算步长；本地文件 250ms 自适应步长。
    let is_url = p
        .meta
        .lock()
        .map(|m| m.get("kind").and_then(Value::as_str) == Some("url"))
        .unwrap_or(false);
    let gen = {
        let mut hold = HOLD.lock().unwrap_or_else(|e| e.into_inner());
        hold.dir = -1;
        hold.speed = 1.0;
        hold.rate = 2.0;
        hold.gen += 1;
        hold.gen
    };
    let backend = p.backend.clone();
    let h_addr = h as usize;
    let spawned = thread::Builder::new()
        .name("mh-rewind".into())
        .spawn(move || {
            let api = &backend.api;
            let h = h_addr as *mut c_void;
            let mut step = if is_url { 1.0 } else { 0.5 };
            let wait = Duration::from_millis(if is_url { 500 } else { 250 });
            loop {
                let rate = {
                    let hold = HOLD.lock().unwrap_or_else(|e| e.into_inner());
                    if hold.gen != gen || hold.dir != -1 {
                        break;
                    }
                    hold.rate.max(1.0)
                };
                let base = if is_url { rate * 0.5 } else { rate * 0.25 };
                if is_url {
                    step = base;
                }
                let t0 = Instant::now();
                let _ = mpv::command(
                    api,
                    h,
                    &["seek", &format!("-{step:.2}"), "relative", "keyframes"],
                );
                if !is_url {
                    let ms = t0.elapsed().as_millis();
                    if ms > 150 {
                        step = (step * 1.5).min(base * 4.0);
                    } else {
                        step = (step * 0.9).max(base * 0.5);
                    }
                }
                let guard = HOLD.lock().unwrap_or_else(|e| e.into_inner());
                if guard.gen != gen || guard.dir != -1 {
                    break;
                }
                let _ = HOLD_CV.wait_timeout(guard, wait);
            }
        });
    if let Ok(j) = spawned {
        HOLD.lock().unwrap_or_else(|e| e.into_inner()).join = Some(j);
    }
}

/// 长按中改倍速：快进直接写 mpv `speed`；倒放只记 rate，倒放线程下一拍生效。
fn hold_speed(p: &Inner, mult: f64) {
    let m = if mult.is_finite() {
        mult.clamp(1.0, 16.0)
    } else {
        2.0
    };
    let dir = {
        let mut hold = HOLD.lock().unwrap_or_else(|e| e.into_inner());
        if hold.dir == 0 {
            return;
        }
        hold.rate = m;
        hold.dir
    };
    if dir == 1 {
        set_prop(&p.backend.api, p.handle, "speed", &format!("{m:.2}"));
    }
}

fn next_seek_target(pending: Option<PendingSeek>, current_pos: f64, delta: f64, duration: Option<f64>, now: Instant) -> f64 {
    let base = match pending {
        Some(ps) if now.duration_since(ps.at) <= SEEK_ACCUM_WINDOW => ps.target,
        _ => current_pos,
    };
    let raw = (base + delta).max(0.0);
    match duration.filter(|d| d.is_finite() && *d > 0.0) {
        Some(dur) => raw.min(dur),
        None => raw,
    }
}

fn stop_fast_seek_bypass(p: &Inner) {
    if !FAST_SEEKING.swap(false, Ordering::SeqCst) {
        return;
    }
    if HOLD.lock().unwrap_or_else(|e| e.into_inner()).dir != 0 {
        return;
    }
    let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let sp = get_double(&p.backend.api, p.handle, "speed").unwrap_or(1.0);
    sync_speed_policy(&p.backend.api, p.handle, plan.as_ref(), sp, false);
}

fn seek_abs(p: &Inner, target: f64, keyframes: bool) -> Result<Value, String> {
    let target = target.max(0.0);
    *PENDING_SEEK.lock().unwrap_or_else(|e| e.into_inner()) = Some(PendingSeek {
        target,
        at: Instant::now(),
    });
    p.state.lock().unwrap_or_else(|e| e.into_inner())["pos"] = json!(target);
    if keyframes {
        if !FAST_SEEKING.swap(true, Ordering::SeqCst) {
            let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
            sync_speed_policy(&p.backend.api, p.handle, plan.as_ref(), 2.0, true);
        }
    } else {
        stop_fast_seek_bypass(p);
    }
    let mode = if keyframes { "keyframes" } else { "exact" };
    run_cmd_async(&p.backend.api, p.handle, &["seek", &format!("{target:.3}"), "absolute", mode])?;
    Ok(json!({"ok": true, "pos": target}))
}

/// 相对 seek：在连按窗口内基于待落地目标累加并异步下发 mpv 命令。
/// 单击微调走 `exact` 保证精度；连按快进（`fast=true`）走 `keyframes`
/// 并临时旁路插帧，让本地视频每一拍立即解码出帧，进度条实时同步。
fn seek_rel(p: &Inner, arg: &Value) -> Result<Value, String> {
    let (delta, fast) = if let Some(obj) = arg.as_object() {
        (
            obj.get("delta").and_then(Value::as_f64).unwrap_or(0.0),
            obj.get("fast").and_then(Value::as_bool).unwrap_or(false),
        )
    } else {
        (arg.as_f64().unwrap_or(0.0), false)
    };
    let api = &p.backend.api;
    let h = p.handle;
    let now_pos = get_double(api, h, "time-pos").unwrap_or(0.0);
    let duration = get_double(api, h, "duration");
    let now = Instant::now();
    let target = {
        let mut slot = PENDING_SEEK.lock().unwrap_or_else(|e| e.into_inner());
        let next = next_seek_target(*slot, now_pos, delta, duration, now);
        *slot = Some(PendingSeek { target: next, at: now });
        next
    };
    p.state.lock().unwrap_or_else(|e| e.into_inner())["pos"] = json!(target);
    if fast {
        if !FAST_SEEKING.swap(true, Ordering::SeqCst) {
            let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
            sync_speed_policy(api, h, plan.as_ref(), 2.0, true);
        }
        run_cmd_async(api, h, &["seek", &format!("{target:.3}"), "absolute", "keyframes"])?;
    } else {
        stop_fast_seek_bypass(p);
        run_cmd_async(api, h, &["seek", &format!("{target:.3}"), "absolute", "exact"])?;
    }
    Ok(json!({"ok": true, "pos": target}))
}

fn set_speed(p: &Inner, raw: f64) {
    let sp = if raw.is_finite() {
        raw.clamp(0.25, 4.0)
    } else {
        1.0
    };
    let holding = {
        let mut hold = HOLD.lock().unwrap_or_else(|e| e.into_inner());
        if hold.dir != 0 {
            hold.speed = sp;
            true
        } else {
            false
        }
    };
    if holding {
        return;
    }
    let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
    set_prop(&p.backend.api, p.handle, "speed", &format!("{sp:.2}"));
    sync_speed_policy(&p.backend.api, p.handle, plan.as_ref(), sp, false);
}

fn sub_cmd(p: &Inner, action: &str, arg: &Value, num: f64) -> Result<(), String> {
    let api = &p.backend.api;
    let h = p.handle;
    match action {
        "sub_add" => {
            let path = arg.as_str().unwrap_or("").trim().to_string();
            if path.is_empty() {
                return Err("没有字幕文件路径".into());
            }
            if !std::path::Path::new(&path).is_file() {
                return Err(format!("字幕文件不存在：{path}"));
            }
            run_cmd(api, h, &["sub-add", &path, "select"])?;
            thread::sleep(Duration::from_millis(180));
            let sid = get_string(api, h, "sid").unwrap_or_else(|| "auto".to_string());
            refresh_tracks(p, api, h, "sid", &sid);
        }
        "sub_delay" => {
            let d = if num.is_finite() { num.clamp(-60.0, 60.0) } else { 0.0 };
            set_prop(api, h, "sub-delay", &format!("{d:.2}"));
            p.state.lock().unwrap_or_else(|e| e.into_inner())["subDelay"] =
                json!((d * 100.0).round() / 100.0);
        }
        "sub_scale" => {
            let sc = if num.is_finite() { num.clamp(0.5, 2.0) } else { 1.0 };
            set_prop(api, h, "sub-scale", &format!("{sc:.2}"));
            p.state.lock().unwrap_or_else(|e| e.into_inner())["subScale"] =
                json!((sc * 100.0).round() / 100.0);
        }
        "sub_pos" => {
            let sp = if num.is_finite() { (num.round() as i64).clamp(60, 100) } else { 100 };
            set_prop(api, h, "sub-pos", &sp.to_string());
            p.state.lock().unwrap_or_else(|e| e.into_inner())["subPos"] = json!(sp);
        }
        _ => {}
    }
    Ok(())
}

/// `sid` / `aid` 的值：数字轨道 id 与 `no` / `auto` 字符串均按字符串下发给 mpv。
fn track_value(arg: &Value) -> String {
    if let Some(s) = arg.as_str() {
        return s.to_string();
    }
    match arg.as_i64() {
        Some(n) => n.to_string(),
        None => "no".to_string(),
    }
}

pub fn command(action: &str, arg: &Value) -> Result<Value, String> {
    let guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(p) = guard.as_ref() else {
        return Err("没有播放器".into());
    };
    let api = &p.backend.api;
    let h = p.handle;
    let s = arg.to_string();
    let num = arg.as_f64().unwrap_or(0.0);
    match action {
        "toggle" => {
            preroll::cancel();
            let ended = p
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get("ended")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if ended {
                run_cmd(api, h, &["seek", "0", "absolute", "exact"])?;
            }
            run_cmd(api, h, &["cycle", "pause"])?;
        }
        "pause" => {
            preroll::cancel();
            let on = arg.as_bool().unwrap_or(false);
            set_prop(api, h, "pause", if on { "yes" } else { "no" });
        }
        "seek" => return seek_abs(p, num, false),
        "seek_rel" => return seek_rel(p, arg),
        "seek_preview" => return seek_abs(p, num, true),
        "fast_seek_end" => stop_fast_seek_bypass(p),
        "frame_step" => {
            preroll::cancel();
            clear_pending_seek();
            let cmd = if num < 0.0 {
                "frame-back-step"
            } else {
                "frame-step"
            };
            run_cmd(api, h, &[cmd])?;
        }
        "hold" => hold_start(p, arg.as_i64().unwrap_or(0) as i32),
        "hold_speed" => hold_speed(p, num),
        "hold_end" => {
            let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
            hold_stop(api, h, plan.as_ref());
        }
        "volume" => {
            set_prop(api, h, "volume", &format!("{num:.1}"));
        }
        "mute" => {
            set_prop(
                api,
                h,
                "mute",
                if arg.as_bool().unwrap_or(false) {
                    "yes"
                } else {
                    "no"
                },
            );
        }
        "sid" => {
            let v = track_value(arg);
            set_prop(api, h, "sid", &v);
            refresh_tracks(p, api, h, "sid", &v);
        }
        "aid" => {
            let v = track_value(arg);
            set_prop(api, h, "aid", &v);
            refresh_tracks(p, api, h, "aid", &v);
        }
        "sub_add" | "sub_delay" | "sub_scale" | "sub_pos" => sub_cmd(p, action, arg, num)?,
        "speed" => set_speed(p, num),
        "aspect" => {
            let v = arg.as_str().unwrap_or("no");
            let ok = matches!(v, "no" | "-1" | "16:9" | "4:3" | "21:9" | "1:1")
                || matches!(v.parse::<f64>(), Ok(x) if x > 0.0 && x < 10.0);
            if !ok {
                return Err(format!("不认的画面比例：{v}"));
            }
            set_prop(api, h, "video-aspect-override", v);
        }
        _ => return Err(format!("未知播放命令：{action}（{s}）")),
    }
    Ok(json!({"ok": true}))
}

/// 每拍都要现读的几项画面事实：首帧是否出来、超分挂没挂上、插帧是否真生效。
pub(super) fn apply_live_facts(v: &mut Value, api: &Api, h: *mut c_void) {
    v["frameReady"] = json!(get_double(api, h, "video-pts").is_some());
    if let Some(a) = get_double(api, h, "video-params/aspect") {
        if a.is_finite() && a > 0.05 {
            v["videoAspect"] = json!((a * 1000.0).round() / 1000.0);
        }
    }
    if let Some(x) = get_string(api, h, "glsl-shaders") {
        v["srActive"] = json!(!x.trim().is_empty());
    }
    let rife_status = v
        .get("rife")
        .and_then(|r| r.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if v["frameActive"].as_bool().unwrap_or(false) && rife_status == "failed" {
        v["frameActive"] = json!(false);
    }
    if v["frameActive"].as_bool().unwrap_or(false)
        && v.get("rife").is_none()
        && v["frameReady"].as_bool().unwrap_or(false)
    {
        v["frameActive"] = json!(false);
        if v.get("frameBad")
            .and_then(Value::as_str)
            .unwrap_or("")
            .is_empty()
        {
            v["frameBad"] = json!("vf-missing");
        }
    }
}

/// 系统双击间隔（毫秒），夹下限 200ms 避免误判。
pub(super) fn double_click_ms() -> u32 {
    use windows58::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime;
    unsafe { GetDoubleClickTime().clamp(200, 900) }
}

/// 播放中 `time-pos` 连续 600ms 不动视为画面停滞。
pub(super) fn stall_probe(pos: f64, playing: bool) -> bool {
    let mut s = STALL.lock().unwrap_or_else(|e| e.into_inner());
    if !playing || !pos.is_finite() {
        s.pos = pos;
        s.at = Instant::now();
        s.stalled = false;
        return false;
    }
    if !s.pos.is_finite() || (pos - s.pos).abs() > 0.02 {
        s.pos = pos;
        s.at = Instant::now();
        s.stalled = false;
    } else if s.at.elapsed() >= Duration::from_millis(600) {
        s.stalled = true;
    }
    s.stalled
}

/// 截一张当前画面（纯视频帧），返回保存路径。
pub fn screenshot(dir: &std::path::Path) -> Result<String, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("建不了目录：{e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = dir.join(format!("MangaNest-{stamp}.png"));
    let p = path.to_string_lossy().to_string();
    let guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(pl) = guard.as_ref() else {
        return Err("没有播放器".into());
    };
    run_cmd(
        &pl.backend.api,
        pl.handle,
        &["screenshot-to-file", &p, "video"],
    )?;
    Ok(p)
}

/// 媒体详细信息（右键菜单 / 抽屉展示），全部来自 mpv 只读属性。
pub fn media_info() -> Value {
    let guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(p) = guard.as_ref() else {
        return json!({"ok": false, "error": "没有播放器"});
    };
    let api = &p.backend.api;
    let h = p.handle;
    let st = p.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut v = serde_json::Map::new();
    v.insert("ok".into(), json!(true));
    v.insert("title".into(), json!(st.get("title").cloned().unwrap_or_default()));
    v.insert("media".into(), json!(st.get("media").cloned().unwrap_or_default()));
    v.insert("kind".into(), json!(st.get("kind").cloned().unwrap_or_default()));
    for (prop, key) in [
        ("file-format", "container"),
        ("video-codec", "videoCodec"),
        ("audio-codec", "audioCodec"),
        ("audio-params/channel-count", "channels"),
        ("hwdec-current", "hwdec"),
    ] {
        if let Some(x) = get_string(api, h, prop) {
            v.insert(key.into(), json!(x));
        }
    }
    for (prop, key) in [("width", "width"), ("height", "height")] {
        if let Some(x) = get_i64(api, h, prop) {
            v.insert(key.into(), json!(x));
        }
    }
    if let Some(x) = get_double(api, h, "container-fps") {
        v.insert("fps".into(), json!((x * 1000.0).round() / 1000.0));
    }
    if let Some(x) = get_double(api, h, "duration") {
        v.insert("duration".into(), json!(x));
    }
    for (prop, key) in [("video-bitrate", "videoBitrate"), ("audio-bitrate", "audioBitrate")] {
        if let Some(x) = get_double(api, h, prop) {
            v.insert(key.into(), json!(x.round()));
        }
    }
    let tracks = st
        .get("tracks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    v.insert("tracks".into(), json!(tracks));
    Value::Object(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rapid_seek_rel_accumulates_from_pending_target() {
        let t0 = Instant::now();
        let first = next_seek_target(None, 100.0, 5.0, Some(600.0), t0);
        assert_eq!(first, 105.0);
        // 即使 time-pos 尚未更新仍读到 100.0，800ms 内连按应从 105.0 累加到 110.0、115.0。
        let second = next_seek_target(
            Some(PendingSeek { target: first, at: t0 }),
            100.0,
            5.0,
            Some(600.0),
            t0 + Duration::from_millis(200),
        );
        assert_eq!(second, 110.0);
        let third = next_seek_target(
            Some(PendingSeek { target: second, at: t0 + Duration::from_millis(200) }),
            100.0,
            5.0,
            Some(600.0),
            t0 + Duration::from_millis(400),
        );
        assert_eq!(third, 115.0);
    }

    #[test]
    fn expired_pending_seek_falls_back_to_current_pos_and_clamps() {
        let t0 = Instant::now();
        let after = next_seek_target(
            Some(PendingSeek { target: 115.0, at: t0 }),
            130.0,
            -10.0,
            Some(140.0),
            t0 + Duration::from_millis(900),
        );
        assert_eq!(after, 120.0);
        assert_eq!(next_seek_target(None, 2.0, -10.0, Some(140.0), t0), 0.0);
        assert_eq!(next_seek_target(None, 138.0, 10.0, Some(140.0), t0), 140.0);
    }
}
