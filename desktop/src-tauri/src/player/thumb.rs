//! 进度条悬停缩略图抽取器（基于现有 libmpv SW render API，零外部依赖）。
//!
//! 维护单个可复用的轻量离屏 mpv 实例（无音频/无字幕/仅关键帧解码），
//! 渲染 240×135 帧并编码为约 4KB JPEG 落入磁盘缓存，关播放器时立即销毁释放内存。

use std::ffi::{c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use mh_mpv::{
    self as mpv, Backend, RenderParam, API_TYPE_SW, MPV_EVENT_END_FILE, MPV_EVENT_FILE_LOADED,
    MPV_EVENT_PLAYBACK_RESTART, MPV_EVENT_SHUTDOWN, RENDER_UPDATE_FRAME, RP_API_TYPE, RP_INVALID,
    RP_SW_FORMAT, RP_SW_POINTER, RP_SW_SIZE, RP_SW_STRIDE,
};

const THUMB_W: u32 = 240;
const THUMB_H: u32 = 135;
const JPEG_QUALITY: u8 = 76;

struct ThumbWorker {
    backend: Arc<Backend>,
    handle: *mut c_void,
    render_ctx: *mut c_void,
    path: String,
    last_used: Instant,
}

unsafe impl Send for ThumbWorker {}

static WORKER: LazyLock<Mutex<Option<ThumbWorker>>> = LazyLock::new(|| Mutex::new(None));

fn destroy_worker(w: ThumbWorker) {
    let api = &w.backend.api;
    unsafe {
        if !w.render_ctx.is_null() {
            (api.render_free)(w.render_ctx);
        }
        let _ = mpv::command(api, w.handle, &["quit"]);
        (api.terminate_destroy)(w.handle);
    }
}

/// 关闭悬停预览专用 mpv 实例（随主播放器关闭一起调用，不残留后台句柄）。
pub fn close() {
    if let Some(w) = WORKER.lock().unwrap_or_else(|e| e.into_inner()).take() {
        destroy_worker(w);
    }
}

fn create_worker(backend: Arc<Backend>) -> Result<ThumbWorker, String> {
    let api = &backend.api;
    let h = unsafe { (api.create)() };
    if h.is_null() {
        return Err("缩略图 mpv_create 失败".into());
    }
    let opts = [
        ("config", "no"),
        ("terminal", "no"),
        ("load-scripts", "no"),
        ("input-default-bindings", "no"),
        ("osd-level", "0"),
        ("vo", "libmpv"),
        ("ao", "null"),
        ("aid", "no"),
        ("sid", "no"),
        ("sub-auto", "no"),
        ("hwdec", "no"),
        ("hr-seek", "no"),
        ("vd-lavc-fast", "yes"),
        ("vd-lavc-skiploopfilter", "all"),
        ("cache", "no"),
        ("keep-open", "yes"),
        ("idle", "yes"),
        ("pause", "yes"),
    ];
    for (k, v) in opts {
        let _ = unsafe { (api.set_option_string)(h, mpv::cstr(k).as_ptr(), mpv::cstr(v).as_ptr()) };
    }
    let rc = unsafe { (api.initialize)(h) };
    if rc < 0 {
        unsafe { (api.terminate_destroy)(h) };
        return Err(mpv::api_err(api, rc));
    }
    let mut api_type = API_TYPE_SW.to_vec();
    let mut params = [
        RenderParam {
            kind: RP_API_TYPE,
            data: api_type.as_mut_ptr() as *mut c_void,
        },
        RenderParam {
            kind: RP_INVALID,
            data: std::ptr::null_mut(),
        },
    ];
    let mut ctx: *mut c_void = std::ptr::null_mut();
    let rc2 = unsafe { (api.render_create)(&mut ctx, h, params.as_mut_ptr()) };
    if rc2 < 0 || ctx.is_null() {
        unsafe { (api.terminate_destroy)(h) };
        return Err(format!("软件渲染上下文建不起来（{rc2}）"));
    }
    Ok(ThumbWorker {
        backend,
        handle: h,
        render_ctx: ctx,
        path: String::new(),
        last_used: Instant::now(),
    })
}

fn wait_until(w: &ThumbWorker, want_event: c_int, timeout_ms: u64) -> bool {
    let api = &w.backend.api;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    while Instant::now() < deadline {
        let ev = unsafe { (api.wait_event)(w.handle, 0.03) };
        if ev.is_null() {
            continue;
        }
        let id = unsafe { (*ev).event_id };
        if id == want_event {
            return true;
        }
        if id == MPV_EVENT_SHUTDOWN || id == MPV_EVENT_END_FILE {
            return false;
        }
    }
    false
}

fn render_jpeg_frame(w: &ThumbWorker) -> Result<Vec<u8>, String> {
    let api = &w.backend.api;
    let mut size: [c_int; 2] = [THUMB_W as c_int, THUMB_H as c_int];
    let mut fmt = b"rgb0\0".to_vec();
    let mut stride: usize = (THUMB_W as usize) * 4;
    let mut rgba = vec![0u8; (THUMB_W as usize) * (THUMB_H as usize) * 4];
    let mut rp = [
        RenderParam {
            kind: RP_SW_SIZE,
            data: size.as_mut_ptr() as *mut c_void,
        },
        RenderParam {
            kind: RP_SW_FORMAT,
            data: fmt.as_mut_ptr() as *mut c_void,
        },
        RenderParam {
            kind: RP_SW_STRIDE,
            data: &mut stride as *mut usize as *mut c_void,
        },
        RenderParam {
            kind: RP_SW_POINTER,
            data: rgba.as_mut_ptr() as *mut c_void,
        },
        RenderParam {
            kind: RP_INVALID,
            data: std::ptr::null_mut(),
        },
    ];
    let rc = unsafe { (api.render_render)(w.render_ctx, rp.as_mut_ptr()) };
    if rc < 0 {
        return Err(format!("抽帧渲染失败（{rc}）"));
    }
    let mut rgb = Vec::with_capacity((THUMB_W as usize) * (THUMB_H as usize) * 3);
    for px in rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    let mut jpg = Vec::with_capacity(6144);
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpg, JPEG_QUALITY);
    enc.encode(&rgb, THUMB_W, THUMB_H, image::ExtendedColorType::Rgb8)
        .map_err(|e| format!("JPEG 编码失败：{e}"))?;
    Ok(jpg)
}

/// 抽取本地视频指定时间点的缩略图并写入目标缓存路径。
pub fn extract_to_file(path: &str, sec: f64, out_file: &Path) -> Result<PathBuf, String> {
    if out_file.is_file() {
        return Ok(out_file.to_path_buf());
    }
    if !Path::new(path).is_file() {
        return Err("视频文件不存在".into());
    }
    let backend = crate::libmpv::shared_backend()?;
    let mut guard = WORKER.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(create_worker(backend)?);
    }
    let Some(w) = guard.as_mut() else {
        return Err("缩略图器初始化失败".into());
    };
    w.last_used = Instant::now();
    let api = &w.backend.api;
    if w.path != path {
        let _ = mpv::set_prop(api, w.handle, "options/start", &format!("{:.1}", sec.max(0.0)));
        mpv::command(api, w.handle, &["loadfile", path, "replace"])?;
        if !wait_until(w, MPV_EVENT_FILE_LOADED, 1800) {
            return Err("缩略图文件加载超时".into());
        }
        w.path = path.to_string();
    } else {
        let _ = mpv::command(
            api,
            w.handle,
            &["seek", &format!("{:.1}", sec.max(0.0)), "absolute", "keyframes"],
        );
        let _ = wait_until(w, MPV_EVENT_PLAYBACK_RESTART, 320);
    }
    // 给解码器最多 200ms 产出新帧，避免抽到上一位置残留帧。
    let deadline = Instant::now() + Duration::from_millis(200);
    while Instant::now() < deadline {
        let flags = unsafe { (api.render_update)(w.render_ctx) };
        if flags & RENDER_UPDATE_FRAME != 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    let jpg = render_jpeg_frame(w)?;
    mh_core::atomic::atomic_bytes(out_file, &jpg).map_err(|e| format!("写缩略图缓存失败：{e}"))?;
    Ok(out_file.to_path_buf())
}
