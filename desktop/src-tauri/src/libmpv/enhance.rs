use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::Instant;

use mh_mpv::{self as mpv, get_double, get_i64, Api};
use serde_json::{json, Value};

use super::{
    run_cmd, set_prop, Inner, PLAYER, RIFE_FALLBACK_DONE, RIFE_FORCE_NCNN,
};
use crate::player::graph;

/// 已经挂在 mpv 上的 rife 滤镜「形状」。
///
/// 只有换引擎 / 换模型 / 换引擎目录才需要重设 `vf`（低频）；换档位、开关插帧
/// 都走 `vf-command`，不重建视频链（运行期重建链会踩坏内存导致花屏或崩溃）。
#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct RifeShape {
    pub engine: String,
    pub model: String,
    pub dir: String,
}

/// 当前已生效的插帧完整参数：形状 + 档位 / worker / CPU 模式。
/// 与目标完全一致时不再调用 mpv 的 `reconfig` / `set_vf`。
#[derive(Clone, PartialEq, Eq)]
pub(super) struct RifeApplied {
    pub shape: RifeShape,
    pub work_h: u32,
    pub workers: u32,
    pub cpu: bool,
}

/// 自检用：只读片源帧率与解码尺寸（不触发 ov 回退或写入 `p.state`）。
pub(crate) fn probe_source() -> (f64, u32, u32) {
    let guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(p) = guard.as_ref() else {
        return (0.0, 0, 0);
    };
    let api = &p.backend.api;
    let h = p.handle;
    let fps = get_double(api, h, "container-fps").unwrap_or(0.0);
    let w = get_i64(api, h, "video-dec-params/w")
        .or_else(|| get_i64(api, h, "video-params/w"))
        .or_else(|| get_i64(api, h, "width"))
        .unwrap_or(0)
        .max(0) as u32;
    let hh = get_i64(api, h, "video-dec-params/h")
        .or_else(|| get_i64(api, h, "video-params/h"))
        .or_else(|| get_i64(api, h, "height"))
        .unwrap_or(0)
        .max(0) as u32;
    (fps, w, hh)
}

/// 原生插帧引擎目录：`MH_ENHANCE_DIR` 优先，其次 exe 同级 `extras/enhance/current`。
pub(crate) fn native_rife_dir() -> Option<PathBuf> {
    if let Ok(d) = std::env::var("MH_ENHANCE_DIR") {
        let p = PathBuf::from(d);
        if mh_core::enhance::engine_present(&p) {
            return Some(p);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let p = exe.parent()?.join("extras").join("enhance").join("current");
    if mh_core::enhance::engine_present(&p) {
        return Some(p);
    }
    None
}

/// 已安装的模型（扫 `models/<name>` 目录）。空 = 只有骨架、不能插帧。
pub(super) fn installed_models(dir: &Path) -> Vec<graph::Model> {
    let Ok(rd) = std::fs::read_dir(dir.join("models")) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in rd.flatten() {
        if !e.path().is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if let Some(m) = graph::Model::parse(&name) {
            out.push(m);
        }
    }
    out
}

pub(super) fn engine_kind() -> Option<graph::Engine> {
    native_rife_dir().map(|_| graph::Engine::Native)
}

fn set_vf_native(api: &Api, h: *mut c_void, filters: &[mpv::Filter]) -> Result<(), String> {
    mpv::set_vf(api, h, filters)
}

fn source_now(api: &Api, h: *mut c_void) -> graph::Source {
    // 宽高必须用解码器输出尺寸（`video-dec-params`），不能用 `video-params`（那是滤镜链输出）。
    let w = get_i64(api, h, "video-dec-params/w")
        .or_else(|| get_i64(api, h, "video-params/w"))
        .or_else(|| get_i64(api, h, "width"))
        .unwrap_or(0)
        .max(0) as u32;
    let hh = get_i64(api, h, "video-dec-params/h")
        .or_else(|| get_i64(api, h, "video-params/h"))
        .or_else(|| get_i64(api, h, "height"))
        .unwrap_or(0)
        .max(0) as u32;
    let fps = get_double(api, h, "container-fps")
        .or_else(|| get_double(api, h, "estimated-vf-fps"))
        .unwrap_or(0.0);
    graph::Source { w, h: hh, fps }
}

fn caps_now(api: &Api, h: *mut c_void) -> graph::Caps {
    let (_dw, dh) = crate::player::window::screen_size();
    let dfps = get_double(api, h, "display-fps").unwrap_or(0.0);
    let engine_dir = native_rife_dir();
    let models = engine_dir
        .as_ref()
        .map(|d| installed_models(d))
        .unwrap_or_default();
    let installed_backends = engine_dir
        .as_ref()
        .map(|d| {
            mh_core::enhance::backends_in(d)
                .into_iter()
                .map(|id| match id {
                    "ov" => graph::Backend::OpenVino,
                    "rs" => graph::Backend::Rs,
                    "mvt" => graph::Backend::Mvt,
                    _ => graph::Backend::Ncnn,
                })
                .collect()
        })
        .unwrap_or_default();

    graph::Caps {
        display_h: dh,
        display_fps: if dfps > 1.0 { dfps } else { 60.0 },
        engine: engine_kind(),
        engine_dir,
        models,
        gpu_vendor: mh_core::enhance::probe_gpu()
            .map(|g| g.vendor_id)
            .unwrap_or(0),
        installed_backends,
        headroom: graph::HEADROOM,
    }
}

fn profile_now(meta: &Value, mode: &str, work_h: i64, glsl: Option<String>) -> graph::Profile {
    let model = meta
        .get("rifeModel")
        .and_then(Value::as_str)
        .and_then(graph::Model::parse)
        .or_else(|| {
            std::env::var("MH_RIFE_MODEL")
                .ok()
                .and_then(|s| graph::Model::parse(&s))
        })
        .unwrap_or(graph::Model::V46);
    let workers = std::env::var("MH_RIFE_WORKERS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0u32);
    graph::Profile {
        mode: if mode == "off" {
            graph::Mode::Off
        } else {
            graph::Mode::Rife
        },
        height: work_h.max(0) as u32,
        model,
        glsl,
        workers,
        cpu: mode == "cpu",
        backend_choice: if RIFE_FORCE_NCNN.load(Ordering::SeqCst) {
            graph::BackendChoice::Ncnn
        } else {
            graph::BackendChoice::parse(
                meta.get("rifeBackendChoice")
                    .and_then(Value::as_str)
                    .unwrap_or("auto"),
            )
        },
    }
}

/// 增强排障日志：写到 `exe/data/logs/player.log`，超过 4MB 清空重记。
pub(super) fn log_enhance(line: &str) {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe.parent() else { return };
    let path = dir.join("data").join("logs").join("player.log");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    const LOG_MAX: u64 = 4 * 1024 * 1024;
    if std::fs::metadata(&path)
        .map(|m| m.len() > LOG_MAX)
        .unwrap_or(false)
    {
        let _ = std::fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&path);
    }
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{secs}] {line}");
    }
}

/// 插帧档位落到 mpv 属性。返回（被拒的属性, 这一集的 plan）。
pub(super) fn apply_frame_mode(
    p: &Inner,
    meta: &Value,
    mode: &str,
    work_h: i64,
    glsl: Option<String>,
) -> (Vec<&'static str>, graph::Graph) {
    let api = &p.backend.api;
    let g = graph::plan(
        source_now(api, p.handle),
        profile_now(meta, mode, work_h, glsl),
        caps_now(api, p.handle),
    );
    std::env::set_var("MH_RIFE_CPU", if mode == "cpu" { "1" } else { "0" });

    for (key, value) in [
        ("interpolation", "no"),
        ("display-fps-override", "0"),
        ("video-sync", g.sync.as_mpv()),
    ] {
        if !set_prop(api, p.handle, key, value) {
            tracing::warn!(key, value, "同步/混帧选项没被接受（继续）");
        }
    }

    let result = match g.mode {
        graph::Mode::Off => disable_rife(p, &g),
        graph::Mode::Rife => match g.engine {
            Some(graph::Engine::Native) => apply_native_rife(p, mode, &g),
            None => {
                tracing::warn!(reason = g.reason.as_str(), "插帧包没装，本集不插帧");
                let _ = set_vf_native(api, p.handle, &[]);
                Err("rife")
            }
        },
    };
    (result.err().into_iter().collect(), g)
}

fn disable_rife(p: &Inner, g: &graph::Graph) -> Result<(), &'static str> {
    *p.rife_applied.lock().unwrap_or_else(|e| e.into_inner()) = None;
    // 滤镜保持挂载但 enable=0，避免关闭时重建视频链。
    let attached = p.rife.lock().unwrap_or_else(|e| e.into_inner()).is_some();
    if attached
        && run_cmd(
            &p.backend.api,
            p.handle,
            &["vf-command", "rife", "enable", "0"],
        )
        .is_err()
    {
        tracing::warn!("关插帧（enable 0）没被接受");
        return Err("vf");
    }
    if g.reason != graph::Reason::UserOff {
        tracing::info!(reason = g.reason.as_str(), "本集不插帧");
    }
    Ok(())
}

fn apply_native_rife(p: &Inner, mode: &str, g: &graph::Graph) -> Result<(), &'static str> {
    let api = &p.backend.api;
    let shape = RifeShape {
        engine: g.backend.name().to_string(),
        model: g.model.name().to_string(),
        dir: g
            .vf
            .first()
            .and_then(|f| f.params.iter().find(|(k, _)| k == "engine-dir"))
            .and_then(|(_, v)| match v {
                mpv::Param::Str(s) => Some(s.clone()),
                _ => None,
            })
            .unwrap_or_default(),
    };
    let applied = RifeApplied {
        shape: shape.clone(),
        work_h: g.work_h,
        workers: g.workers,
        cpu: mode == "cpu",
    };
    let current = p.rife.lock().unwrap_or_else(|e| e.into_inner()).clone();

    if current.as_ref() == Some(&shape) {
        if *p.rife_applied.lock().unwrap_or_else(|e| e.into_inner()) == Some(applied.clone()) {
            return Ok(());
        }
        let arg = format!(
            "h={};w={};c={}",
            g.work_h,
            g.workers,
            if mode == "cpu" { 1 } else { 0 }
        );
        let started = Instant::now();
        let ok = run_cmd(api, p.handle, &["vf-command", "rife", "reconfig", &arg]).is_ok()
            && run_cmd(api, p.handle, &["vf-command", "rife", "enable", "1"]).is_ok();
        log_enhance(&format!(
            "apply mode={mode} backend={} work_h={} path=reconfig ok={ok} took={}ms arg={arg}",
            g.backend.name(),
            g.work_h,
            started.elapsed().as_millis()
        ));
        if !ok {
            *p.rife_applied.lock().unwrap_or_else(|e| e.into_inner()) = None;
            tracing::warn!(arg, "reconfig / enable 没被接受");
            return Err("vf");
        }
        *p.rife_applied.lock().unwrap_or_else(|e| e.into_inner()) = Some(applied);
        tracing::info!(arg, "vf_rife 就地改档（未重建 vf）");
        return Ok(());
    }

    if current.is_some() {
        let _ = run_cmd(api, p.handle, &["vf-command", "rife", "enable", "0"]);
    }
    let started = Instant::now();
    let result = set_vf_native(api, p.handle, &g.vf);
    log_enhance(&format!(
        "apply mode={mode} backend={} work_h={} path=set_vf ok={} took={}ms vf={}",
        g.backend.name(),
        g.work_h,
        result.is_ok(),
        started.elapsed().as_millis(),
        mpv::describe(&g.vf)
    ));
    match result {
        Ok(()) => {
            *p.rife.lock().unwrap_or_else(|e| e.into_inner()) = Some(shape);
            *p.rife_applied.lock().unwrap_or_else(|e| e.into_inner()) = Some(applied);
            tracing::info!(
                vf = %mpv::describe(&g.vf), work_h = g.work_h, target = g.target_fps,
                fits = g.fits, ratio = g.expected_ratio, "原生 vf_rife 已挂上"
            );
            Ok(())
        }
        Err(e) => {
            *p.rife_applied.lock().unwrap_or_else(|e| e.into_inner()) = None;
            tracing::warn!(err = %e, vf = %mpv::describe(&g.vf), "挂原生 vf_rife 失败");
            log_enhance(&format!("apply failed mode={mode} err={e}"));
            Err("vf")
        }
    }
}

/// 把 plan 的结果写回状态快照（前端抽屉只读这里，不自己算）。
pub(super) fn record_graph(p: &Inner, g: &graph::Graph, bad: &[&'static str]) {
    let active = g.mode == graph::Mode::Rife && !bad.iter().any(|x| *x == "vf" || *x == "rife");
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    s["frameMode"] = json!(if g.mode == graph::Mode::Rife {
        if g.backend == graph::Backend::Mvt {
            "cpu"
        } else {
            "rife"
        }
    } else {
        "off"
    });
    s["frameGen"] = json!(g.mode == graph::Mode::Rife);
    s["frameActive"] = json!(active);
    s["frameBad"] = json!(bad.join(","));
    s["frameWork"] = json!(g.work_h);
    s["frameWorkers"] = json!(g.workers);
    s["frameTargetFps"] = json!(g.target_fps);
    s["frameFits"] = json!(g.fits);
    s["frameReason"] = json!(g.reason.as_str());
    s["expectedRate"] = json!(g.expected_ratio);
    s["rifeModel"] = json!(g.model.name());
    s["rifeBackend"] = json!(g.backend.name());
    s["rifeBackendReason"] = json!(g.backend_reason);
    s["frameEngine"] = json!(match g.engine {
        Some(graph::Engine::Native) => "native",
        None => "none",
    });
    *p.plan.lock().unwrap_or_else(|e| e.into_inner()) = Some(g.clone());
    p.health.lock().unwrap_or_else(|e| e.into_inner()).reset();
}

/// 应用增强参数：插帧档 + Anime4K。每次 `loadfile` 后调用，换集不会串档。
pub(super) fn apply_meta_enhance(p: &Inner, meta: &Value) {
    let api = &p.backend.api;
    let h = p.handle;
    let mode = meta
        .get("frameMode")
        .and_then(Value::as_str)
        .unwrap_or("off");
    let work_h = meta.get("frameHeight").and_then(Value::as_i64).unwrap_or(0);
    let want = meta.get("tier").and_then(Value::as_str).unwrap_or("m");
    let tier = mh_core::anime_player::normalize_tier(want);
    let sr = meta
        .get("superRes")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let glsl = match meta.get("plugins").and_then(Value::as_str) {
        Some(dir) if sr => {
            mh_core::anime_player::anime4k_glsl_for_gpu(Path::new(dir), tier)
        }
        _ => None,
    };
    let (bad, g) = apply_frame_mode(p, meta, mode, work_h, glsl);
    if !bad.is_empty() {
        tracing::warn!(?bad, mode, "插帧参数没全被 mpv 接受");
    }
    set_prop(api, h, "glsl-shaders", g.glsl.as_deref().unwrap_or(""));
    record_graph(p, &g, &bad);
}

/// 播放中改画质增强（插帧 / 超分），立刻生效，不重建整集播放。
pub fn apply_enhance(
    mode: &str,
    glsl: Option<&str>,
    tier: &str,
    work_h: i64,
    backend: &str,
) -> Result<(), String> {
    if mode != "off" && engine_kind().is_none() {
        return Err("插帧引擎未安装（extras/enhance/current）—— 先在设置里下载插帧包".into());
    }
    let guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(p) = guard.as_ref() else {
        return Err("没有播放器".into());
    };
    let api = &p.backend.api;
    let h = p.handle;
    let work_h = mh_core::anime_player::normalize_frame_height(work_h);
    let gs = glsl.unwrap_or("");
    let chain = if gs.contains("MH_Upscale_UL_gate16.glsl") {
        "ul-gate16"
    } else if gs.contains("MH_Upscale_VL_gate16.glsl") {
        "vl-gate16"
    } else if gs.contains("Anime4K_Upscale_CNN_x2_UL.glsl") {
        "ul-full"
    } else if gs.contains("Anime4K_Upscale_CNN_x2_VL.glsl") {
        "vl-full"
    } else if gs.trim().is_empty() {
        "off"
    } else {
        "other"
    };
    let video_h = get_i64(api, h, "height").unwrap_or(0);
    log_enhance(&format!(
        "glsl chain={chain} tier={tier} work_h={work_h} video_h={video_h}"
    ));
    let backend = mh_core::anime_player::normalize_rife_backend(backend);
    let mut meta = p.meta.lock().unwrap_or_else(|e| e.into_inner()).clone();
    meta["rifeBackendChoice"] = json!(backend);
    *p.meta.lock().unwrap_or_else(|e| e.into_inner()) = meta.clone();
    RIFE_FALLBACK_DONE.store(false, Ordering::SeqCst);
    // 预热留下的空 handle 上（meta 里没有 frameMode）还没真正起播：
    // 只记下选择，真正的滤镜/插帧等 loadfile 后由 FILE_LOADED 统一应用。
    if meta.get("frameMode").and_then(Value::as_str).is_none() {
        return Ok(());
    }
    if backend == "ov" {
        RIFE_FORCE_NCNN.store(false, Ordering::SeqCst);
    }
    let (mut bad, g) = apply_frame_mode(p, &meta, mode, work_h, glsl.map(str::to_string));
    if !set_prop(api, h, "glsl-shaders", g.glsl.as_deref().unwrap_or("")) {
        bad.push("glsl-shaders");
    }
    record_graph(p, &g, &bad);
    {
        let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
        s["superRes"] = json!(glsl.is_some());
        s["srActive"] = json!(glsl.is_some());
        s["tier"] = json!(tier);
        s["frameHeight"] = json!(work_h);
    }
    if !bad.is_empty() {
        return Err(format!("mpv 不接受这些参数：{}", bad.join("、")));
    }
    if mode != "off" && g.mode == graph::Mode::Off {
        let msg = match g.reason {
            graph::Reason::EnhanceMissing => {
                "插帧引擎未安装（extras/enhance/current）—— 先在设置里下载插帧包"
            }
            graph::Reason::ModelMissing => "插帧包缺模型（models/ 是空的）—— 重新下载插帧包",
            graph::Reason::FpsTooHigh => "片源已经 ≥50fps，没有可补的帧，本片不插帧",
            _ => "这一集不满足插帧条件",
        };
        return Err(msg.to_string());
    }
    Ok(())
}
