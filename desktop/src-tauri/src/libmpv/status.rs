use super::control::{apply_live_facts, hold_rate, pending_seek_target, stall_probe};
use super::enhance::{
    apply_frame_mode, installed_models, log_enhance, native_rife_dir, record_graph,
};
use super::*;

use std::time::Duration;

static RIFE_READY_CACHE: Lazy<Mutex<(Instant, bool)>> =
    Lazy::new(|| Mutex::new((Instant::now() - Duration::from_secs(60), false)));
static MEM_CACHE: Lazy<Mutex<(Instant, f64, f64)>> =
    Lazy::new(|| Mutex::new((Instant::now() - Duration::from_secs(60), 0.0, 0.0)));
static SLOW_POLL_AT: Lazy<Mutex<Instant>> =
    Lazy::new(|| Mutex::new(Instant::now() - Duration::from_secs(60)));
static HEALTH_LOG: Lazy<Mutex<(Instant, &'static str)>> =
    Lazy::new(|| Mutex::new((Instant::now() - Duration::from_secs(60), "")));

fn should_slow_poll() -> bool {
    let mut g = SLOW_POLL_AT.lock().unwrap_or_else(|e| e.into_inner());
    if g.elapsed() >= Duration::from_millis(1500) {
        *g = Instant::now();
        true
    } else {
        false
    }
}

fn cached_rife_ready() -> bool {
    let mut g = RIFE_READY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if g.0.elapsed() < Duration::from_secs(5) {
        return g.1;
    }
    let ready = native_rife_dir()
        .map(|d| !installed_models(&d).is_empty())
        .unwrap_or(false);
    *g = (Instant::now(), ready);
    ready
}

/// 汇总一次播放器快照。各读取函数只负责一个领域，前端不自行推导这些状态。
pub fn state() -> Value {
    let guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(p) = guard.as_ref() else {
        return json!({"ok": false, "alive": false, "embedded": true, "error": "没有播放器"});
    };
    let mut v = p.state.lock().unwrap_or_else(|e| e.into_inner()).clone();

    let cache_wait = read_playback(p, &mut v);
    read_rife(p, &mut v);
    fallback_openvino(p, &mut v);
    read_memory(&mut v);
    let paused = read_play_rate(p, &mut v);
    read_frame_metrics(p, &mut v);
    read_health(p, &mut v);
    correct_sync(p, &mut v, paused);

    if preroll::active() {
        v["preroll"] = json!(true);
    }
    if let Some(b) = cache_wait {
        v["buffering"] = json!(b || v["buffering"].as_bool().unwrap_or(false));
    }
    v["phase"] = json!(phase_of(&v));
    v
}

fn read_playback(p: &Inner, v: &mut Value) -> Option<bool> {
    let api = &p.backend.api;
    // 属性观察可能漏掉 loadfile 后的一次变化，这三个现场值以 mpv 为准。
    if let Some(b) = get_flag(api, p.handle, "pause") {
        v["pause"] = json!(b);
    }
    if let Some(d) = get_double(api, p.handle, "volume") {
        v["volume"] = json!(d);
    }
    if let Some(b) = get_flag(api, p.handle, "mute") {
        v["mute"] = json!(b);
    }

    let cache_wait = get_flag(api, p.handle, "paused-for-cache");
    let playing = !v["starting"].as_bool().unwrap_or(false)
        && !v["ended"].as_bool().unwrap_or(false)
        && !v["pause"].as_bool().unwrap_or(false)
        && !preroll::active()
        && v["error"].as_str().unwrap_or("").is_empty();
    let pos = get_double(api, p.handle, "time-pos").unwrap_or(f64::NAN);
    if let Some(target) = pending_seek_target() {
        // 刚发出异步 seek 的短窗口内，若 mpv 已落近目标就用真实位置，否则保持目标值避免进度条回弹。
        if pos.is_finite() && (pos - target).abs() <= 1.5 {
            v["pos"] = json!(pos.max(0.0));
        } else {
            v["pos"] = json!(target.max(0.0));
        }
    } else if pos.is_finite() && pos >= 0.0 {
        v["pos"] = json!(pos);
    }
    v["buffering"] = json!(cache_wait.unwrap_or(false) || stall_probe(pos, playing));
    v["switching"] = json!(mh_server::onsrc_busy::busy());
    v["alive"] = json!(p.alive.load(Ordering::SeqCst));
    cache_wait
}

/// 有效片源比例（0.05..20），保留三位小数；非法值返回 None。
fn valid_aspect(a: f64) -> Option<f64> {
    (a.is_finite() && a > 0.05 && a < 20.0).then(|| (a * 1000.0).round() / 1000.0)
}

fn clear_aspect_facts(v: &mut Value) {
    if let Some(o) = v.as_object_mut() {
        o.remove("videoAspect");
        o.remove("aspect");
    }
}

/// 合并片源比例事实：有值更新，缺值保留最近一次已知值；新片加载中清掉旧比例。
fn apply_aspect_facts(v: &mut Value, override_raw: Option<&str>, live_aspect: Option<f64>) {
    if let Some(x) = override_raw {
        v["aspect"] = json!(x);
    }
    match live_aspect.and_then(valid_aspect) {
        Some(a) => v["videoAspect"] = json!(a),
        None if v["starting"].as_bool().unwrap_or(false) => clear_aspect_facts(v),
        None => {}
    }
}

/// 把本拍读到的比例事实写回持久状态，后续 fast tick 的 state() 克隆仍能拿到。
fn persist_aspect_facts(p: &Inner, v: &Value) {
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    for key in ["videoAspect", "aspect"] {
        let cur = s.get(key).cloned();
        match v.get(key) {
            Some(x) if cur.as_ref() != Some(x) => s[key] = x.clone(),
            None if cur.is_some() => {
                if let Some(o) = s.as_object_mut() {
                    o.remove(key);
                }
            }
            _ => {}
        }
    }
}

fn read_rife(p: &Inner, v: &mut Value) {
    let api = &p.backend.api;
    v["rifeReady"] = json!(cached_rife_ready());
    let slow_tick = should_slow_poll();
    let enh_on = v["frameMode"].as_str().unwrap_or("off") != "off";

    if let Some(f) = get_double(api, p.handle, "speed") {
        v["speed"] = json!(f);
    }
    let override_raw = get_string(api, p.handle, "video-aspect-override");
    let live_aspect = get_double(api, p.handle, "video-params/aspect");
    apply_aspect_facts(v, override_raw.as_deref(), live_aspect);
    let hr = hold_rate();
    if hr > 0.0 {
        v["holdRate"] = json!(hr);
    }
    if slow_tick || v.get("containerFps").is_none() {
        if let Some(f) = get_double(api, p.handle, "container-fps") {
            v["containerFps"] = json!(f);
        }
        if let Some(h) = get_i64(api, p.handle, "height") {
            v["videoHeight"] = json!(h);
            v["height"] = json!(h);
        }
        if let Some(f) = get_double(api, p.handle, "display-fps") {
            v["displayFps"] = json!(f);
        }
    }

    if enh_on || slow_tick {
        // estimated-vf-fps 是滤镜链的真实输出帧率，不是片源帧率。
        if let Some(f) = get_double(api, p.handle, "estimated-vf-fps") {
            v["vfFps"] = json!(f);
        }
        if enh_on {
            if let Some(m) = mpv::get_node(api, p.handle, "vf-metadata/rife") {
                let num = |k: &str| m.get(k).and_then(mh_mpv::NodeVal::as_f64).unwrap_or(0.0);
                let txt = |k: &str| {
                    m.get(k)
                        .and_then(mh_mpv::NodeVal::as_str)
                        .unwrap_or("")
                        .to_string()
                };
                v["rife"] = json!({
                    "engine": txt("engine"), "ms": num("ms"), "fps": num("fps"),
                    "model": txt("model"), "status": txt("status"), "workers": num("workers"),
                    "frames": num("frames"), "skipFrames": num("skip-frames"),
                    "autoSkips": num("auto-skips"), "convMs": num("conv-ms"),
                    "bypass": num("bypass") > 0.5, "error": txt("error"),
                });
            }
        }
        // 必须等 rife.status 填好，才能纠正“运行中”与实际滤镜状态的偏差。
        apply_live_facts(v, api, p.handle);
    }
    persist_aspect_facts(p, v);
}

/// OpenVINO 运行失败时，本会话改用 ncnn；重新手动选择 ov 才解除。
fn fallback_openvino(p: &Inner, v: &mut Value) {
    let failed = v.get("rifeBackend").and_then(Value::as_str) == Some("ov")
        && v.get("rife")
            .and_then(|r| r.get("status"))
            .and_then(Value::as_str)
            == Some("failed");
    if !failed || RIFE_FALLBACK_DONE.swap(true, Ordering::SeqCst) {
        return;
    }

    RIFE_FORCE_NCNN.store(true, Ordering::SeqCst);
    let mut meta = p.meta.lock().unwrap_or_else(|e| e.into_inner()).clone();
    meta["rifeBackendChoice"] = json!("ncnn");
    let mode = meta
        .get("frameMode")
        .and_then(Value::as_str)
        .unwrap_or("off")
        .to_string();
    let work_h = meta.get("frameHeight").and_then(Value::as_i64).unwrap_or(0);
    let (bad, g) = apply_frame_mode(p, &meta, &mode, work_h, None);
    record_graph(p, &g, &bad);

    if let Some(o) = v.as_object_mut() {
        o.insert("rifeBackend".into(), json!(g.backend.name()));
        o.insert("rifeBackendReason".into(), json!("ov-failed"));
        o.insert(
            "frameActive".into(),
            json!(g.mode == graph::Mode::Rife && !bad.iter().any(|x| *x == "vf")),
        );
    }
    p.state.lock().unwrap_or_else(|e| e.into_inner())["rifeBackendReason"] = json!("ov-failed");
}

fn read_memory(v: &mut Value) {
    // 私有提交量与工作集每 2 秒采样一次，避免每 300ms 调 Win32 GetProcessMemoryInfo。
    let (private, working_set) = {
        let mut g = MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if g.0.elapsed() >= Duration::from_secs(2) {
            let (p, ws) = mh_core::memtrim::counters_mb();
            *g = (Instant::now(), p, ws);
        }
        (g.1, g.2)
    };
    v["memPrivateMB"] = json!((private * 10.0).round() / 10.0);
    v["memWorkingSetMB"] = json!((working_set * 10.0).round() / 10.0);
}

/// 更新实际播放倍速，返回当前是否应暂停速率采样。
fn read_play_rate(p: &Inner, v: &mut Value) -> bool {
    let paused = v["pause"].as_bool().unwrap_or(false)
        || v["starting"].as_bool().unwrap_or(false)
        || v["buffering"].as_bool().unwrap_or(false);
    let pos = v["pos"].as_f64().unwrap_or(0.0);
    let mut rate = p.rate.lock().unwrap_or_else(|e| e.into_inner());

    // 缓冲和起播预滚不计入速率窗口；主动暂停只冻结窗口，不重置上次数值。
    if v["buffering"].as_bool().unwrap_or(false) || (!paused && pos <= 2.0) {
        rate.pos = pos;
        rate.at = Instant::now();
        rate.value = 1.0;
    } else if !paused {
        let elapsed = rate.at.elapsed().as_secs_f64();
        if elapsed >= 1.5 {
            let delta = pos - rate.pos;
            if delta > 0.0 {
                rate.value = (delta / elapsed).clamp(0.0, 4.0);
            }
            rate.pos = pos;
            rate.at = Instant::now();
        }
    }
    v["playRate"] = json!((rate.value * 100.0).round() / 100.0);
    v["slow"] = json!(
        !paused
            && v["frameMode"].as_str().unwrap_or("off") != "off"
            && rate.value > 0.05
            && rate.value < 0.85
    );
    paused
}

fn read_frame_metrics(p: &Inner, v: &mut Value) {
    if v["frameMode"].as_str().unwrap_or("off") == "off" {
        return;
    }
    let api = &p.backend.api;
    for (property, field) in [
        ("frame-drop-count", "dropped"),
        ("mistimed-frame-count", "mistimed"),
        ("decoder-frame-drop-count", "decDrop"),
    ] {
        if let Some(n) = get_i64(api, p.handle, property) {
            v[field] = json!(n);
        }
    }
    // 音画差与累计漂移同时保留，用于区分固定延迟和持续跑偏。
    for (property, field) in [("avsync", "avsync"), ("total-avsync-change", "avsyncTotal")] {
        if let Some(f) = get_double(api, p.handle, property) {
            v[field] = json!((f * 1000.0).round() / 1000.0);
        }
    }
}

fn health_line(reading: &health::Reading, dropped: u64, target: f64, vf_fps: f64) -> String {
    format!(
        "health verdict={} drop_rate={:.4} fps_ratio={:.2} drops={} target_fps={:.2} vf_fps={:.2}",
        reading.verdict.as_str(),
        reading.drop_rate,
        reading.fps_ratio,
        dropped,
        target,
        vf_fps
    )
}

/// 节流写 player.log：状态变化立即记，平稳期每 2 秒一条。
fn log_health(v: &Value, reading: &health::Reading) {
    let verdict = reading.verdict.as_str();
    let mut g = HEALTH_LOG.lock().unwrap_or_else(|e| e.into_inner());
    if g.1 == verdict && g.0.elapsed() < Duration::from_secs(2) {
        return;
    }
    *g = (Instant::now(), verdict);
    drop(g);
    log_enhance(&health_line(
        reading,
        v["dropped"].as_u64().unwrap_or(0),
        v["frameTargetFps"].as_f64().unwrap_or(0.0),
        v["vfFps"].as_f64().unwrap_or(0.0),
    ));
}

fn read_health(p: &Inner, v: &mut Value) {
    let reading = p.health.lock().unwrap_or_else(|e| e.into_inner()).sample(
        v["dropped"].as_u64().unwrap_or(0),
        T0.elapsed().as_secs_f64(),
        v["frameTargetFps"].as_f64().unwrap_or(0.0),
        v["vfFps"].as_f64().unwrap_or(0.0),
    );
    v["health"] = json!(reading.verdict.as_str());
    v["dropRate"] = json!(reading.drop_rate);
    v["fpsRatio"] = json!(reading.fps_ratio);
    if reading.verdict != health::Verdict::Unknown
        && v["frameMode"].as_str().unwrap_or("off") != "off"
        && !v["pause"].as_bool().unwrap_or(false)
        && !v["starting"].as_bool().unwrap_or(false)
        && !v["buffering"].as_bool().unwrap_or(false)
    {
        log_health(v, &reading);
    }
    if reading.verdict != health::Verdict::Bad {
        return;
    }

    let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let Some(g) = plan.filter(|g| g.mode == graph::Mode::Rife) else {
        return;
    };
    let api = &p.backend.api;
    let src_h = get_i64(api, p.handle, "video-dec-params/h")
        .or_else(|| v["videoHeight"].as_i64())
        .unwrap_or(1080)
        .max(1) as u32;
    let next = graph::recommend_downgrade_work_h(
        g.work_h,
        src_h,
        g.model,
        g.backend,
        if g.target_fps > 1.0 {
            g.target_fps
        } else {
            v["frameTargetFps"].as_f64().unwrap_or(0.0)
        },
        graph::HEADROOM,
    );
    // 只给建议，不自动改用户档位。
    v["degradeAsk"] = json!({
        "workH": next, "current": g.work_h, "off": next == 0,
        "expected": g.expected_ratio,
    });
}

fn correct_sync(p: &Inner, v: &mut Value, paused: bool) {
    let api = &p.backend.api;
    let speed = v["speed"].as_f64().unwrap_or(1.0);
    let fast_or_hold = speed > 1.05 || hold_rate() > 0.0;
    if !paused && !fast_or_hold {
        if let (Some(tp), Some(vp)) = (v["pos"].as_f64(), get_double(api, p.handle, "video-pts")) {
            SYNC.lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(sync::offset_ms(tp, vp));
        }
    }

    let mut sync = SYNC.lock().unwrap_or_else(|e| e.into_inner());
    v["avsyncP95"] = json!(sync.p95().round());
    if !fast_or_hold {
        if let Some(correction) = sync.correction() {
            let current = get_double(api, p.handle, "audio-delay").unwrap_or(0.0);
            set_prop(
                api,
                p.handle,
                "audio-delay",
                &format!("{:.3}", current + correction / 1000.0),
            );
            sync.reset();
        }
    }
    drop(sync);
    if let Some(d) = get_double(api, p.handle, "audio-delay") {
        v["audioDelay"] = json!((d * 1000.0).round());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_line_exposes_verdict_drop_and_fps() {
        let r = health::Reading {
            drop_rate: 0.0213,
            verdict: health::Verdict::Warn,
            fps_ratio: 0.87,
        };
        assert_eq!(
            health_line(&r, 120, 48.0, 41.8),
            "health verdict=warn drop_rate=0.0213 fps_ratio=0.87 drops=120 target_fps=48.00 vf_fps=41.80"
        );
    }

    #[test]
    fn aspect_persists_across_repeated_state_reads() {
        // 一次写入 4:3 后，后续 state() 克隆即便本拍缺 live 值也保持最近已知比例。
        let mut st = json!({"starting": false});
        apply_aspect_facts(&mut st, Some("no"), Some(4.0 / 3.0));
        assert_eq!(st["videoAspect"], json!(1.333));
        assert_eq!(st["aspect"], json!("no"));
        for _ in 0..5 {
            let mut v = st.clone();
            apply_aspect_facts(&mut v, Some("no"), None);
            assert_eq!(v["videoAspect"], json!(1.333));
            assert_eq!(v["aspect"], json!("no"));
        }
    }

    #[test]
    fn aspect_clears_on_new_play_and_tracks_switch() {
        let mut st = json!({"starting": false});
        apply_aspect_facts(&mut st, Some("no"), Some(16.0 / 9.0));
        assert_eq!(st["videoAspect"], json!(1.778));

        // 切到新片加载中：旧比例清空，避免残留在新一集上。
        st["starting"] = json!(true);
        apply_aspect_facts(&mut st, None, None);
        assert!(st.get("videoAspect").is_none());
        assert!(st.get("aspect").is_none());

        // 新片首帧出来后写入新比例；非法值不覆盖已知值。
        st["starting"] = json!(false);
        apply_aspect_facts(&mut st, Some("no"), Some(4.0 / 3.0));
        assert_eq!(st["videoAspect"], json!(1.333));
        apply_aspect_facts(&mut st, Some("no"), Some(0.0));
        assert_eq!(st["videoAspect"], json!(1.333));
    }
}
