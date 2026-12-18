//! 增强自检：在增强抽屉里跑一次真实推理，给出超分/插帧推荐。
//!
//! 为什么不用型号估算：CPU 档在用户机器上"意外地轻"，靠核数和厂商会推错。
//! 这里直接加载 extras/enhance/current 里的引擎 DLL，用合成 RGB 帧跑 10 对
//! （另 2 对预热），拿到每对毫秒数；整个过程 1–2 秒，不开窗口、不改档位。
//!
//! 与播放器共用同一份 DLL：引擎内部的模型/OpenVINO core 是进程级共享，
//! 这里多开一个实例只增加引用计数，不会和正在播放的 worker 打架。

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::Path;
use std::time::Instant;

use libloading::os::windows::{Library, Symbol, LOAD_WITH_ALTERED_SEARCH_PATH};
use serde_json::{json, Value};

/// `MhRifeCfg`（extras/enhance/src/mh_rife.h），8 个 int，ABI=1。
#[repr(C)]
struct Cfg {
    abi_version: c_int,
    gpu: c_int,
    threads: c_int,
    fp16: c_int,
    work_w: c_int,
    work_h: c_int,
    depth: c_int,
    cpu: c_int,
}

type OpenFn = unsafe extern "C" fn(*const c_char, *const Cfg, *mut c_char, c_int) -> *mut c_void;
type CloseFn = unsafe extern "C" fn(*mut c_void);
type InterpFn = unsafe extern "C" fn(
    *mut c_void,
    *const u8,
    *const u8,
    c_int,
    c_int,
    c_int,
    *mut u8,
    *mut c_char,
    c_int,
) -> c_int;

const ABI: c_int = 1;
const PAIRS: usize = 10;
const WARMUP: usize = 2;

/// 合成两帧：渐变 + 位移条纹。两帧不同，避免引擎走重复帧短路。
fn frame(w: usize, h: usize, shift: u32) -> Vec<u8> {
    let mut v = vec![0u8; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let i = (y * w + x) * 3;
            v[i] = ((x as u32 + shift) & 255) as u8;
            v[i + 1] = ((y as u32 * 255 / h.max(1) as u32) & 255) as u8;
            v[i + 2] = (((x + y) as u32 + shift * 2) & 255) as u8;
        }
    }
    v
}

fn err_text(buf: &[i8; 512]) -> String {
    let s = unsafe { CStr::from_ptr(buf.as_ptr() as *const c_char) }
        .to_string_lossy()
        .trim()
        .to_string();
    if s.is_empty() {
        "引擎没有返回原因".into()
    } else {
        s
    }
}

/// 单实例跑一次基准，返回每对毫秒数。失败返回引擎自报原因。
fn bench(dll: &Path, model: &Path, cpu: bool, w: u32, h: u32) -> Result<f64, String> {
    unsafe {
        /* 引擎 DLL 依赖同目录的 libstdc++/vulkan/openvino，必须用
        LOAD_WITH_ALTERED_SEARCH_PATH，否则 LoadLibraryEx 找不到依赖。
        这里不改全局 SetDllDirectory（会和播放器/其它库互相影响）。 */
        let lib = Library::load_with_flags(dll.as_os_str(), LOAD_WITH_ALTERED_SEARCH_PATH)
            .map_err(|e| format!("加载 {} 失败：{e}", dll.display()))?;
        let open: Symbol<OpenFn> = lib.get(b"mh_rife_open\0").map_err(|e| e.to_string())?;
        let close: Symbol<CloseFn> = lib.get(b"mh_rife_close\0").map_err(|e| e.to_string())?;
        let interp: Symbol<InterpFn> = lib.get(b"mh_rife_interp\0").map_err(|e| e.to_string())?;

        /* 模型目录也走 8.3 短路径：引擎里判断 IR 在不在用的是 ANSI 的 fopen，
        路径带中文（比如装在「…-纯净版」这种目录）会直接判定"模型目录没有
        rife-*.xml"，自检就会误报 OpenVINO 不可用。和播放链路同一个转换。 */
        let model_s = crate::player::graph::filter_dir(&model);
        let model_c =
            CString::new(model_s.as_bytes()).map_err(|e| format!("模型路径含 NUL：{e}"))?;
        let cfg = Cfg {
            abi_version: ABI,
            gpu: 0,
            threads: 1,
            fp16: 1,
            work_w: w as c_int,
            work_h: h as c_int,
            depth: 8,
            cpu: c_int::from(cpu),
        };
        let mut err = [0i8; 512];
        let inst = open(model_c.as_ptr(), &cfg, err.as_mut_ptr(), err.len() as c_int);
        if inst.is_null() {
            return Err(err_text(&err));
        }

        let a = frame(w as usize, h as usize, 0);
        let b = frame(w as usize, h as usize, 7);
        let mut out = vec![0u8; w as usize * h as usize * 3];
        let stride = w as c_int * 3;
        for _ in 0..WARMUP {
            let rc = interp(
                inst,
                a.as_ptr(),
                b.as_ptr(),
                w as c_int,
                h as c_int,
                stride,
                out.as_mut_ptr(),
                err.as_mut_ptr(),
                err.len() as c_int,
            );
            if rc < 0 {
                close(inst);
                return Err(err_text(&err));
            }
        }
        let t = Instant::now();
        for _ in 0..PAIRS {
            let rc = interp(
                inst,
                a.as_ptr(),
                b.as_ptr(),
                w as c_int,
                h as c_int,
                stride,
                out.as_mut_ptr(),
                err.as_mut_ptr(),
                err.len() as c_int,
            );
            if rc < 0 {
                close(inst);
                return Err(err_text(&err));
            }
        }
        let ms = t.elapsed().as_secs_f64() * 1000.0 / PAIRS as f64;
        close(inst);
        Ok(ms)
    }
}

/// 推荐目标：源帧率多少，每秒就需要多少对（一对出两帧）。
fn pairs_per_sec(ms: f64) -> f64 {
    if ms > 0.0 {
        1000.0 / ms
    } else {
        0.0
    }
}

#[derive(Default)]
struct Measurements {
    mvt_1080: Option<f64>,
    mvt_720: Option<f64>,
    ov_1080: Option<f64>,
}

fn benchmarks(
    dir: &Path,
    model: &Path,
    need: f64,
    backends: &[&str],
) -> (Vec<Value>, Measurements) {
    let has = |name: &str| backends.iter().any(|x| *x == name);
    let mut items = Vec::new();
    let mut measured = Measurements::default();

    if has("mvt") {
        let dll = dir.join("mh_rife_mvt.dll");
        for (w, h, label, slot, scale) in [
            (1280, 720, "MVTools · CPU 720p", &mut measured.mvt_720, 1.8),
            (
                1920,
                1080,
                "MVTools · CPU 1080p",
                &mut measured.mvt_1080,
                2.4,
            ),
        ] {
            match bench(&dll, model, false, w, h) {
                Ok(ms) => {
                    *slot = Some(ms);
                    let effective = pairs_per_sec(ms) * scale;
                    items.push(json!({
                        "label": label,
                        "state": if effective >= need * 0.95 { "ok" } else { "warn" },
                        "detail": format!("{ms:.1}ms/对 · 单实例 {:.1} 对/秒 · 多实例约 {effective:.1} 对/秒", pairs_per_sec(ms)),
                    }));
                }
                Err(e) => items.push(json!({"label": label, "state": "bad", "detail": e})),
            }
        }
    }

    if has("ov") {
        match bench(&dir.join("mh_rife_ov.dll"), model, false, 1920, 1080) {
            Ok(ms) => {
                measured.ov_1080 = Some(ms);
                items.push(json!({
                    "label": "OpenVINO · GPU 1080p",
                    "state": if pairs_per_sec(ms) >= need * 0.95 { "ok" } else { "warn" },
                    "detail": format!("{ms:.1}ms/对 · {:.1} 对/秒（1080p IR reshape 到工作域）", pairs_per_sec(ms)),
                }));
            }
            Err(e) => items.push(json!({
                "label": "OpenVINO · GPU 1080p", "state": "bad", "detail": e,
            })),
        }
    }
    (items, measured)
}

fn recommend(src_fps: f64, need: f64, measured: Measurements) -> Value {
    if src_fps >= 50.0 {
        return json!({
            "mode": "off", "height": 0, "tier": "m", "super": true,
            "reason": format!("片源 {src_fps:.1}fps 已经不需要补帧。"),
        });
    }
    if let Some(ms) = measured
        .ov_1080
        .filter(|m| pairs_per_sec(*m) >= need * 0.95)
    {
        return json!({
            "mode": "rife", "height": 0, "tier": "m", "super": true,
            "reason": format!("OpenVINO 1080p {ms:.1}ms/对（{:.1} 对/秒），够 {need:.0}fps 片源补到 {:.0}fps。", pairs_per_sec(ms), need * 2.0),
        });
    }
    if let Some(ms) = measured
        .mvt_1080
        .filter(|m| pairs_per_sec(*m) * 2.4 >= need * 0.95)
    {
        return json!({
            "mode": "cpu", "height": 0, "tier": "m", "super": true,
            "reason": format!("CPU 块匹配 1080p 单实例 {ms:.1}ms/对，多实例约 {:.1} 对/秒，够 {need:.0} 对/秒；全画质（半像素）。", pairs_per_sec(ms) * 2.4),
        });
    }
    if let Some(ms) = measured
        .mvt_720
        .filter(|m| pairs_per_sec(*m) >= need * 0.95)
    {
        return json!({
            "mode": "cpu", "height": 720, "tier": "m", "super": true,
            "reason": format!("CPU 块匹配 720p {ms:.1}ms/对（{:.1} 对/秒），够 {need:.0} 对/秒。", pairs_per_sec(ms)),
        });
    }
    json!({
        "mode": "cpu", "height": 720, "tier": "m", "super": false,
        "reason": match measured.mvt_720 {
            Some(ms) => format!("CPU 块匹配 720p 只有 {:.1} 对/秒，建议先关超分再试。", pairs_per_sec(ms)),
            None => "没有可用的 CPU 插帧引擎（mvtools 包缺失）。".to_string(),
        },
    })
}

pub fn run() -> Result<Value, String> {
    let (src_fps, src_w, src_h) = crate::libmpv::probe_source();
    let dir = crate::libmpv::native_rife_dir()
        .ok_or_else(|| "插帧引擎未安装（extras/enhance/current）".to_string())?;
    let backends = mh_core::enhance::backends_in(&dir);
    let ov_sizes = mh_core::enhance::ov_models_in(&dir);
    let version = std::fs::read_to_string(dir.join("version.txt"))
        .unwrap_or_default()
        .trim()
        .to_string();
    let model = dir.join("models").join("rife-v4.6");
    let need = if src_fps > 1.0 { src_fps } else { 24.0 };
    let has = |b: &str| backends.iter().any(|x| *x == b);

    let mut items: Vec<Value> = Vec::new();

    let backend_txt = {
        let mut v = Vec::new();
        if has("mvt") {
            v.push("MVTools(CPU)");
        }
        if has("ncnn") {
            v.push("ncnn");
        }
        if has("ov") {
            v.push("OpenVINO");
        }
        v.join(" + ")
    };
    items.push(json!({
        "label": "插帧引擎",
        "state": if backend_txt.is_empty() { "bad" } else { "ok" },
        "detail": if backend_txt.is_empty() {
            "一个引擎 DLL 都没有".to_string()
        } else {
            format!("{backend_txt}{} · 1080p IR {} 套",
                if version.is_empty() { String::new() } else { format!(" · {version}") },
                ov_sizes.len())
        },
    }));

    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(0);
    let backend_hw = if backend_txt.is_empty() {
        "无".to_string()
    } else {
        backend_txt.clone()
    };
    /* 区分显卡：预设要按厂商走（Intel→OpenVINO，其它→Vulkan），不是只看性能。 */
    let gpu_txt = match mh_core::enhance::probe_gpu() {
        Some(g) => format!(
            "{}（{} · {:.1} GB 显存）",
            g.name,
            mh_core::enhance::vendor_name(g.vendor_id),
            g.dedicated_video_memory as f64 / (1024.0 * 1024.0 * 1024.0)
        ),
        None => "未探测到独立显卡".to_string(),
    };
    items.push(json!({
        "label": "硬件",
        "state": "ok",
        "detail": format!("{gpu_txt} · CPU {cores} 核 · 可用后端 {backend_hw}"),
    }));

    if src_w > 0 && src_h > 0 {
        items.push(json!({
            "label": "片源",
            "state": "ok",
            "detail": format!("{src_w}×{src_h} · {src_fps:.2}fps · 需要 {need:.1} 对/秒"),
        }));
    } else {
        items.push(json!({
            "label": "片源",
            "state": "warn",
            "detail": "没有正在播放的视频，按 24fps 估算",
        }));
    }

    let (benchmark_items, measured) = benchmarks(&dir, &model, need, &backends);
    items.extend(benchmark_items);
    let rec = recommend(src_fps, need, measured);

    Ok(json!({ "ok": true, "items": items, "recommend": rec }))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recommendation_prefers_capable_gpu() {
        let value = recommend(
            24.0,
            24.0,
            Measurements {
                ov_1080: Some(20.0),
                mvt_1080: Some(10.0),
                mvt_720: Some(10.0),
            },
        );
        assert_eq!(value["mode"], "rife");
        assert_eq!(value["height"], 0);
    }

    #[test]
    fn recommendation_handles_high_fps_and_missing_engines() {
        assert_eq!(
            recommend(60.0, 60.0, Measurements::default())["mode"],
            "off"
        );
        let fallback = recommend(24.0, 24.0, Measurements::default());
        assert_eq!(fallback["mode"], "cpu");
        assert_eq!(fallback["super"], false);
    }

    /// 真机基准：只有设置了 `MH_ENHANCE_DIR`（指向已安装的插帧包）才跑。
    /// 普通 `cargo test` 没有该变量，直接返回，不依赖任何机器路径。
    #[test]
    fn real_probe_when_engine_present() {
        let Ok(dir) = std::env::var("MH_ENHANCE_DIR") else {
            return;
        };
        let dir = std::path::PathBuf::from(dir);
        if !dir.join("mh_rife_ncnn.dll").is_file() {
            return;
        }
        let model = dir.join("models").join("rife-v4.6");
        let ms =
            bench(&dir.join("mh_rife_ncnn.dll"), &model, true, 1280, 720).expect("ncnn 720p 基准");
        assert!(ms > 1.0 && ms < 1000.0, "ncnn 720p 每对 {ms}ms 不合理");
    }

    /// 真机自检：已装引擎时所有检测项都不许是 bad。
    /// 专门覆盖中文安装目录（如「-纯净版」）下的 MVTools 加载。
    #[test]
    fn real_selftest_has_no_bad_rows() {
        let Ok(dir) = std::env::var("MH_ENHANCE_DIR") else {
            return;
        };
        if !std::path::Path::new(&dir)
            .join("mh_rife_ncnn.dll")
            .is_file()
        {
            return;
        }
        let v = run().expect("自检");
        assert!(v["items"].as_array().map(|a| a.len()).unwrap_or(0) >= 4);
        assert!(v["recommend"]["mode"].is_string());
        for it in v["items"].as_array().cloned().unwrap_or_default() {
            assert_ne!(it["state"], "bad", "{}", it["detail"]);
        }
    }
}
