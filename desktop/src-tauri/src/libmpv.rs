//! 进程内 libmpv 内核封装。
//!
//! 只管「起 mpv / 开关文件 / 设属性 / 读状态」；窗口、页面、控制条在 `player_dock`
//! 与 `web/player-dock.*`。`libmpv-2.dll` 是 LGPL 构建，必须保持可替换。

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

use mh_mpv::{self as mpv, Backend};
use mh_mpv::{
    cstr, get_double, get_flag, get_i64, get_string, Api, MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG,
    MPV_FORMAT_STRING,
};
use std::sync::LazyLock as Lazy;
use serde_json::{json, Value};

use mh_core::store::Store;

use crate::player::{graph, health, opts, preroll, sync};

mod control;
mod enhance;
mod events;
mod status;

pub use control::{command, media_info, screenshot};
pub use enhance::apply_enhance;
pub(crate) use enhance::{native_rife_dir, probe_source};
pub use status::state;

use control::{clear_pending_seek, double_click_ms, hold_stop};
use enhance::{RifeApplied, RifeShape};
use events::event_loop;

struct Inner {
    backend: Arc<Backend>,
    handle: *mut c_void,
    state: Arc<Mutex<Value>>,
    alive: Arc<AtomicBool>,
    meta: Arc<Mutex<Value>>,
    rate: Arc<Mutex<Rate>>,
    plan: Arc<Mutex<Option<graph::Graph>>>,
    health: Arc<Mutex<health::Monitor>>,
    rife: Arc<Mutex<Option<RifeShape>>>,
    rife_applied: Arc<Mutex<Option<RifeApplied>>>,
}

/// 播放速率采样：`pos`/`at` 是窗口起点，`value` 是上一次算出的倍速。
struct Rate {
    pos: f64,
    at: Instant,
    value: f64,
}

impl Rate {
    fn new() -> Self {
        Self {
            pos: 0.0,
            at: Instant::now(),
            value: 1.0,
        }
    }
}

unsafe impl Send for Inner {}
unsafe impl Sync for Inner {}

static PLAYER: Lazy<Mutex<Option<Inner>>> = Lazy::new(|| Mutex::new(None));
static BACKEND: Lazy<Mutex<Option<Arc<Backend>>>> = Lazy::new(|| Mutex::new(None));
static T0: Lazy<Instant> = Lazy::new(Instant::now);
static SYNC: Lazy<Mutex<sync::Sync>> = Lazy::new(|| Mutex::new(sync::Sync::new(120)));
static VOL_LOADED: AtomicBool = AtomicBool::new(false);
static RIFE_FORCE_NCNN: AtomicBool = AtomicBool::new(false);
static RIFE_FALLBACK_DONE: AtomicBool = AtomicBool::new(false);
static EV_THREAD: Lazy<Mutex<Option<thread::JoinHandle<()>>>> = Lazy::new(|| Mutex::new(None));
static WAKE: Lazy<Mutex<Option<Box<dyn Fn() + Send + Sync>>>> = Lazy::new(|| Mutex::new(None));

fn to_wide(p: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    p.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// 找 `libmpv-2.dll`。发布包在 `<exe>/vendor/libmpv/`；开发机允许用 `MH_LIBMPV` 指过去。
fn dll_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MH_LIBMPV") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let p = exe.parent()?.join("vendor").join("libmpv").join("libmpv-2.dll");
    if p.is_file() {
        return Some(p);
    }
    None
}

fn load_backend() -> Result<Arc<Backend>, String> {
    let mut guard = BACKEND.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(b) = guard.as_ref() {
        return Ok(b.clone());
    }
    let path =
        dll_path().ok_or_else(|| "找不到 libmpv-2.dll（应在 vendor/libmpv/）".to_string())?;

    if let Some(d) = path.parent() {
        let w = to_wide(d);
        unsafe {
            let _ = windows58::Win32::System::LibraryLoader::SetDllDirectoryW(
                windows58::core::PCWSTR(w.as_ptr()),
            );
        }
    }

    let backend = Arc::new(Backend::load(&path)?);
    unsafe {
        let _ = windows58::Win32::System::LibraryLoader::SetDllDirectoryW(windows58::core::PCWSTR(
            std::ptr::null(),
        ));
    }

    *guard = Some(backend.clone());
    Ok(backend)
}

pub(crate) fn shared_backend() -> Result<Arc<Backend>, String> {
    load_backend()
}

pub fn set_wake(f: Box<dyn Fn() + Send + Sync>) {
    *WAKE.lock().unwrap_or_else(|e| e.into_inner()) = Some(f);
}

pub(crate) fn wake() {
    if let Some(f) = WAKE.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        f();
    }
}

fn base_state() -> Value {
    json!({
        "ok": true, "alive": true, "embedded": true,
        "title": "", "media": "", "kind": "file",
        "pause": false, "pos": 0.0, "duration": 0.0,
        "volume": 200.0, "mute": false,
        "sid": Value::Null, "aid": Value::Null, "tracks": [], "chapters": [],
        "subDelay": 0.0, "subScale": 1.0, "subPos": 100,
        "frameGen": false, "frameMode": "off", "superRes": false, "tier": "m",
        "rifeBackend": "ncnn", "rifeBackendReason": "off", "frameBad": "",
        "buffering": false,
        "ended": false, "error": "", "starting": false,
        "dblMs": double_click_ms(),
    })
}

/// 起播阶段唯一真源。页面只认 `phase`。
fn phase_of(v: &Value) -> &'static str {
    let has_media = v
        .get("media")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let error = v
        .get("error")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_media {
        return "idle";
    }
    if v.get("starting").and_then(Value::as_bool).unwrap_or(false) {
        return "opening";
    }
    if error {
        return "error";
    }
    if v.get("ended").and_then(Value::as_bool).unwrap_or(false) {
        return "ended";
    }
    if v.get("preroll").and_then(Value::as_bool).unwrap_or(false) {
        return "loading";
    }
    if v.get("pause").and_then(Value::as_bool).unwrap_or(false) {
        return "paused";
    }
    "playing"
}

/// 切轨后立刻刷新 `track-list`：property_change 只带 sid/aid，不带各轨 selected 位。
fn refresh_tracks(p: &Inner, api: &Api, h: *mut c_void, field: &str, val: &str) {
    let list = read_tracks(api, h);
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    s["tracks"] = json!(list);
    s[field] = json!(val);
}

fn set_prop(api: &Api, h: *mut c_void, name: &str, val: &str) -> bool {
    match mpv::set_prop(api, h, name, val) {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!(key = name, val = val, err = %e, "mpv 拒绝了这个属性");
            false
        }
    }
}

fn run_cmd(api: &Api, h: *mut c_void, args: &[&str]) -> Result<(), String> {
    mpv::command(api, h, args)
}

fn run_cmd_async(api: &Api, h: *mut c_void, args: &[&str]) -> Result<(), String> {
    mpv::command_async(api, h, args)
}

/// 读 `chapter-list`（count + 每章 title/time），供进度条章节刻度与 OP/ED 跳过使用。
fn read_chapters(api: &Api, h: *mut c_void) -> Vec<Value> {
    let n = get_i64(api, h, "chapter-list/count")
        .unwrap_or(0)
        .clamp(0, 64);
    let mut out = Vec::with_capacity(n as usize);
    for i in 0..n {
        let Some(time) = get_double(api, h, &format!("chapter-list/{i}/time")) else {
            continue;
        };
        if !time.is_finite() || time < 0.0 {
            continue;
        }
        let title = get_string(api, h, &format!("chapter-list/{i}/title")).unwrap_or_default();
        out.push(json!({
            "index": i,
            "title": title,
            "time": (time * 100.0).round() / 100.0,
        }));
    }
    out
}

/// 读 `track-list`（count + 每条轨字段），拼成前端数组。
fn read_tracks(api: &Api, h: *mut c_void) -> Vec<Value> {
    let n = get_i64(api, h, "track-list/count")
        .unwrap_or(0)
        .clamp(0, 64);
    let mut out = Vec::new();
    for i in 0..n {
        let ty = get_string(api, h, &format!("track-list/{i}/type")).unwrap_or_default();
        if ty.is_empty() {
            continue;
        }
        out.push(json!({
            "type": ty,
            "id": get_i64(api, h, &format!("track-list/{i}/id")).unwrap_or(0),
            "title": get_string(api, h, &format!("track-list/{i}/title")).unwrap_or_default(),
            "lang": get_string(api, h, &format!("track-list/{i}/lang")).unwrap_or_default(),
            "codec": get_string(api, h, &format!("track-list/{i}/codec")).unwrap_or_default(),
            "selected": get_flag(api, h, &format!("track-list/{i}/selected")).unwrap_or(false),
            "external": get_flag(api, h, &format!("track-list/{i}/external")).unwrap_or(false),
        }));
    }
    out
}

fn configure(api: &Api, h: *mut c_void) {
    let rt = opts::Runtime {
        mute: std::env::var("MH_PLAYER_MUTE").ok().as_deref() == Some("1"),
        no_vo: std::env::var("MH_PLAYER_NOVO").ok().as_deref() == Some("1"),
        log: std::env::var("MH_PLAYER_LOG").ok().as_deref() == Some("1"),
    };
    for (k, v) in opts::build(graph::Sync::Audio, &rt) {
        let rc = unsafe { (api.set_option_string)(h, cstr(&k).as_ptr(), cstr(&v).as_ptr()) };
        if rc < 0 {
            tracing::warn!(option = %k, value = %v, rc, "mpv 不接受这个初始选项");
        }
    }
}

fn observe_default_props(api: &Api, h: *mut c_void) {
    for (name, fmt) in [
        ("time-pos", MPV_FORMAT_DOUBLE),
        ("duration", MPV_FORMAT_DOUBLE),
        ("pause", MPV_FORMAT_FLAG),
        ("volume", MPV_FORMAT_DOUBLE),
        ("mute", MPV_FORMAT_FLAG),
        ("eof-reached", MPV_FORMAT_FLAG),
        ("sid", MPV_FORMAT_STRING),
        ("aid", MPV_FORMAT_STRING),
    ] {
        unsafe {
            (api.observe_property)(h, 1, cstr(name).as_ptr(), fmt);
        }
    }
}

/// 把「确保 mpv handle 已创建并初始化」这件事串行化：正常 `open` 与
/// `prewarm_handle` 共用同一把锁、同一段创建逻辑，不会出现两套状态不同步。
static ENSURE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// 返回是否真的新建了一个 handle（`true` 时调用方需负责后续 `loadfile`）。
fn ensure_handle(backend: &Arc<Backend>, requested: Value) -> Result<(PlayerView, bool), String> {
    let _one = ENSURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = guard.as_ref() {
        if p.alive.load(Ordering::SeqCst) {
            if let Err(e) = crate::video_surface::start(backend, p.handle) {
                tracing::error!(error = %e, "视频层没起来：播放器会没有画面");
            }
            *p.meta.lock().unwrap_or_else(|e| e.into_inner()) = requested;
            return Ok((
                PlayerView {
                    handle: p.handle as usize,
                    state: p.state.clone(),
                    rate: p.rate.clone(),
                },
                false,
            ));
        }
    }

    let api = &backend.api;
    let h = unsafe { (api.create)() };
    if h.is_null() {
        return Err("mpv_create 失败".into());
    }
    configure(api, h);

    let rc = unsafe { (api.initialize)(h) };
    if rc < 0 {
        unsafe { (api.terminate_destroy)(h) };
        return Err(mpv::api_err(api, rc));
    }
    let loglevel = if std::env::var("MH_PLAYER_LOG").ok().as_deref() == Some("1") {
        "info"
    } else {
        "warn"
    };
    unsafe { (api.request_log_messages)(h, cstr(loglevel).as_ptr()) };

    if let Err(e) = crate::video_surface::start(backend, h) {
        tracing::error!(error = %e, "视频层没起来：播放器会没有画面");
    }

    let state = Arc::new(Mutex::new(base_state()));
    let alive = Arc::new(AtomicBool::new(true));
    let meta = Arc::new(Mutex::new(requested));
    observe_default_props(api, h);

    let rate = Arc::new(Mutex::new(Rate::new()));
    let inner = Inner {
        backend: backend.clone(),
        handle: h,
        state: state.clone(),
        alive: alive.clone(),
        meta: meta.clone(),
        rate: rate.clone(),
        plan: Arc::new(Mutex::new(None)),
        health: Arc::new(Mutex::new(health::Monitor::new())),
        rife: Arc::new(Mutex::new(None)),
        rife_applied: Arc::new(Mutex::new(None)),
    };
    let ev_view = Inner {
        backend: inner.backend.clone(),
        handle: inner.handle,
        state: inner.state.clone(),
        alive: inner.alive.clone(),
        meta: inner.meta.clone(),
        rate: inner.rate.clone(),
        plan: inner.plan.clone(),
        health: inner.health.clone(),
        rife: inner.rife.clone(),
        rife_applied: inner.rife_applied.clone(),
    };
    let join = thread::Builder::new()
        .name("mh-libmpv".into())
        .spawn(move || event_loop(&ev_view))
        .map_err(|e| format!("启动 mpv 事件线程失败：{e}"))?;
    *EV_THREAD.lock().unwrap_or_else(|e| e.into_inner()) = Some(join);

    *guard = Some(inner);
    Ok((
        PlayerView {
            handle: h as usize,
            state,
            rate,
        },
        true,
    ))
}

fn ensure(backend: &Arc<Backend>, _video: isize, requested: Value) -> Result<PlayerView, String> {
    Ok(ensure_handle(backend, requested)?.0)
}

/// 预热：提前创建并初始化内嵌 libmpv handle（含 D3D 视频层），但不 `loadfile`、
/// 不设每集专属的 meta/opts、不抢焦点、不碰当前播放。
///
/// 幂等且不阻塞：已有存活实例（可能在播、也可能是上一次预热留下的空壳）直接返回 Ok，
/// 不重复初始化、不改它的 meta/状态。之后真正 `open` 走到 [`ensure`] 时：
/// - 若命中预热留下的实例，会重新执行 `video_surface::start` 并覆盖 `meta`，
///   随后的 opts 设置、`loadfile` 与 `FILE_LOADED` 后的增强应用照常进行；
/// - 若实例已被 `shutdown`/事件线程回收（`alive=false`），则按原路径重建。
pub fn prewarm_handle(_store: &Store, _video: isize) -> Result<(), String> {
    let _one = ENSURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    {
        let guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|p| p.alive.load(Ordering::SeqCst)) {
            return Ok(());
        }
    }
    // 预热用的占位 meta：没有任何每集专属字段，真正的 meta 由 open 在 ensure 里覆盖。
    let placeholder = json!({});
    let backend = load_backend()?;
    ensure_handle(&backend, placeholder).map(|_| ())
}

struct PlayerView {
    handle: usize,
    state: Arc<Mutex<Value>>,
    rate: Arc<Mutex<Rate>>,
}

impl PlayerView {
    fn handle(&self) -> *mut c_void {
        self.handle as *mut c_void
    }
}

fn open_meta(store: &Store, req: &Value) -> Result<Value, String> {
    let path = req.get("path").and_then(Value::as_str).unwrap_or("").trim();
    let url = req.get("url").and_then(Value::as_str).unwrap_or("").trim();
    let media = if url.is_empty() { path } else { url };
    if media.is_empty() {
        return Err("播放地址是空的".into());
    }

    let cfg = store.config();
    let plugins = crate::player_dock::plugins_dir(store);
    let tier = mh_core::anime_player::anime4k_tier(&cfg);
    let super_res = cfg
        .get("animeSuperRes")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let glsl = if super_res {
        mh_core::anime_player::anime4k_glsl_for_gpu(&plugins, tier)
    } else {
        None
    };
    Ok(json!({
        "title": req.get("title").and_then(Value::as_str).unwrap_or("MangaNest").trim(),
        "media": media,
        "kind": if req.get("url").is_some() { "url" } else { "file" },
        "frameMode": mh_core::anime_player::frame_mode(&cfg),
        "frameHeight": mh_core::anime_player::frame_height(&cfg),
        "rifeBackendChoice": mh_core::anime_player::rife_backend(&cfg),
        "superRes": super_res,
        "tier": tier,
        "plugins": plugins.to_string_lossy(),
        "glsl": glsl.unwrap_or_default(),
    }))
}

/// 打开一集。视频由 render API 输出到独立合成表面。
pub fn open(store: &Store, video: isize, req: &Value) -> Result<Value, String> {
    let meta = open_meta(store, req)?;
    let cfg = store.config();
    let media = meta["media"].as_str().unwrap_or_default().to_string();
    let title = meta["title"].as_str().unwrap_or("MangaNest").to_string();
    let frame_mode = meta["frameMode"].as_str().unwrap_or("off").to_string();
    let frame_height = meta["frameHeight"].as_i64().unwrap_or(0);
    let glsl = meta["glsl"].as_str().filter(|s| !s.is_empty());
    RIFE_FALLBACK_DONE.store(false, Ordering::SeqCst);

    let backend = load_backend()?;
    let p = ensure(&backend, video, meta.clone())?;
    let api = &backend.api;
    if !VOL_LOADED.swap(true, Ordering::SeqCst) {
        let saved_vol = cfg
            .get("animePlayerVolume")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 200.0))
            .unwrap_or(200.0);
        set_prop(api, p.handle(), "volume", &format!("{saved_vol:.1}"));
    }

    hold_stop(api, p.handle(), None);
    clear_pending_seek();
    SYNC.lock().unwrap_or_else(|e| e.into_inner()).reset();
    let (vol, muted) = (
        get_double(api, p.handle(), "volume"),
        get_flag(api, p.handle(), "mute"),
    );
    {
        let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
        *s = base_state();
        s["starting"] = json!(true);
        *p.rate.lock().unwrap_or_else(|e| e.into_inner()) = Rate::new();
        s["title"] = json!(title);
        s["media"] = json!(media);
        s["kind"] = meta["kind"].clone();
        s["frameGen"] = json!(frame_mode != "off");
        s["frameMode"] = json!(frame_mode);
        s["frameHeight"] = json!(frame_height);
        s["frameActive"] = json!(frame_mode != "off");
        s["superRes"] = json!(glsl.is_some());
        s["srActive"] = json!(glsl.is_some());
        s["tier"] = meta["tier"].clone();
        if let Some(v) = vol {
            s["volume"] = json!(v);
        }
        if let Some(b) = muted {
            s["mute"] = json!(b);
        }
    }

    let start = req.get("start").and_then(Value::as_f64).unwrap_or(0.0);
    set_prop(
        api,
        p.handle(),
        "options/start",
        &format!("{:.3}", start.max(0.0)),
    );
    set_prop(api, p.handle(), "options/pause", "yes");
    let gen = preroll::bump();
    run_cmd(api, p.handle(), &["loadfile", media.as_str(), "replace"])?;
    preroll::spawn(backend.clone(), p.handle as usize, gen);
    wake();

    Ok(json!({
        "ok": true, "embedded": true, "used": "libmpv",
        "title": title, "media": media,
    }))
}

pub fn shutdown() {
    // 与 open/prewarm 的 ensure 串行：否则 prewarm 可能刚建好 handle 还没挂进 PLAYER，
    // shutdown 就把它漏掉（或反之），留下孤儿 handle/线程。
    let _one = ENSURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    VOL_LOADED.store(false, Ordering::SeqCst);
    let mut guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    let Some(p) = guard.take() else { return };
    let api = &p.backend.api;
    preroll::cancel();
    preroll::join();
    let plan = p.plan.lock().unwrap_or_else(|e| e.into_inner()).clone();
    hold_stop(&p.backend.api, p.handle, plan.as_ref());
    crate::video_surface::stop();
    let _ = run_cmd(api, p.handle, &["quit"]);
    if let Some(t) = EV_THREAD.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = t.join();
    }
    p.alive.store(false, Ordering::SeqCst);
    unsafe { (api.terminate_destroy)(p.handle) };
}
