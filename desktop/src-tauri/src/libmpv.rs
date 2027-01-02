//! 进程内 libmpv 内核封装。
//!
//! 只管「起 mpv / 开关文件 / 设属性 / 读状态」；窗口、页面、控制条在 `player_dock`
//! 与 `web/player-dock.*`。`libmpv-2.dll` 是 LGPL 构建，必须保持可替换。

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

const OPEN_CANCELLED: &str = "播放已取消：播放器已关闭或已被更新的打开请求取代";

/// 打开/关闭代次闸门：新 open 与 shutdown 都递增 `epoch`；shutdown 另递增 `close_epoch`。
/// `begin_open` 与 `mark_closed` 用短锁串行，堵住「校验 close_epoch 后恰好 close」的窗口。
struct EpochGate {
    epoch: AtomicU64,
    close_epoch: AtomicU64,
    begin_lock: Mutex<()>,
}

impl EpochGate {
    const fn new() -> Self {
        Self {
            epoch: AtomicU64::new(0),
            close_epoch: AtomicU64::new(0),
            begin_lock: Mutex::new(()),
        }
    }

    fn begin_open(&self, expected_close: Option<u64>) -> Result<u64, String> {
        let _g = self.begin_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(exp) = expected_close {
            if exp != self.close_epoch.load(Ordering::SeqCst) {
                return Err(OPEN_CANCELLED.into());
            }
        }
        Ok(self.epoch.fetch_add(1, Ordering::SeqCst) + 1)
    }

    fn mark_closed(&self) {
        let _g = self.begin_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.close_epoch.fetch_add(1, Ordering::SeqCst);
        self.epoch.fetch_add(1, Ordering::SeqCst);
    }

    fn is_current(&self, epoch: u64) -> bool {
        self.epoch.load(Ordering::SeqCst) == epoch
    }

    fn close_epoch(&self) -> u64 {
        self.close_epoch.load(Ordering::SeqCst)
    }
}

static EPOCH_GATE: EpochGate = EpochGate::new();

/// 当前 open 的代次仍有效则继续，否则返回可识别的取消错误。
fn check_epoch(epoch: u64) -> Result<(), String> {
    if EPOCH_GATE.is_current(epoch) {
        Ok(())
    } else {
        Err(OPEN_CANCELLED.into())
    }
}

fn cleanup_aborted_handle(api: &mpv::Api, h: *mut c_void, alive: &AtomicBool) {
    alive.store(false, Ordering::SeqCst);
    let _ = run_cmd(api, h, &["quit"]);
    if let Some(t) = EV_THREAD.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = t.join();
    }
    unsafe { (api.terminate_destroy)(h) };
}

pub fn open_epoch() -> u64 {
    EPOCH_GATE.epoch.load(Ordering::SeqCst)
}

pub fn close_epoch() -> u64 {
    EPOCH_GATE.close_epoch()
}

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

/// 把「确保 mpv handle 已创建并初始化」这件事串行化：同一段创建逻辑只有一个入口，
/// 不会出现两套状态不同步。
static ENSURE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// 创建并初始化一个新的 mpv handle；失败时自行销毁，不留下半成品。
fn create_fresh_handle(api: &mpv::Api, epoch: u64) -> Result<*mut c_void, String> {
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
    if let Err(e) = check_epoch(epoch) {
        unsafe { (api.terminate_destroy)(h) };
        return Err(e);
    }
    let loglevel = if std::env::var("MH_PLAYER_LOG").ok().as_deref() == Some("1") {
        "info"
    } else {
        "warn"
    };
    unsafe { (api.request_log_messages)(h, cstr(loglevel).as_ptr()) };
    Ok(h)
}

fn spawn_event_thread(ev_view: Inner) -> Result<thread::JoinHandle<()>, String> {
    thread::Builder::new()
        .name("mh-libmpv".into())
        .spawn(move || event_loop(&ev_view))
        .map_err(|e| format!("启动 mpv 事件线程失败：{e}"))
}

/// 返回是否真的新建了一个 handle（`true` 时调用方需负责后续 `loadfile`）。
/// `epoch` 是本 open 捕获的代次；期间发生 close 或更新的 open 就放弃且不建/不重建 handle。
fn ensure_handle(
    backend: &Arc<Backend>,
    requested: Value,
    epoch: u64,
) -> Result<(PlayerView, bool), String> {
    let _one = ENSURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    check_epoch(epoch)?;
    let mut guard = PLAYER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = guard.as_ref() {
        if p.alive.load(Ordering::SeqCst) {
            check_epoch(epoch)?;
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

    check_epoch(epoch)?;
    let api = &backend.api;
    let h = create_fresh_handle(api, epoch)?;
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
    if let Err(e) = check_epoch(epoch) {
        crate::video_surface::stop();
        unsafe { (api.terminate_destroy)(h) };
        return Err(e);
    }
    let join = match spawn_event_thread(ev_view) {
        Ok(t) => t,
        Err(e) => {
            crate::video_surface::stop();
            unsafe { (api.terminate_destroy)(h) };
            return Err(e);
        }
    };
    *EV_THREAD.lock().unwrap_or_else(|e| e.into_inner()) = Some(join);
    if let Err(e) = check_epoch(epoch) {
        cleanup_aborted_handle(api, h, &alive);
        return Err(e);
    }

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

fn ensure(
    backend: &Arc<Backend>,
    _video: isize,
    requested: Value,
    epoch: u64,
) -> Result<PlayerView, String> {
    Ok(ensure_handle(backend, requested, epoch)?.0)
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

/// 在 ENSURE_LOCK 内做最终代次校验并下发 loadfile/preroll：与 shutdown 的销毁串行。
fn start_playback(
    backend: &Arc<Backend>,
    p: &PlayerView,
    epoch: u64,
    media: &str,
    start: f64,
) -> Result<(), String> {
    let _one = ENSURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if !EPOCH_GATE.is_current(epoch) {
        return Err(OPEN_CANCELLED.into());
    }
    let api = &backend.api;
    set_prop(api, p.handle(), "options/start", &format!("{:.3}", start.max(0.0)));
    set_prop(api, p.handle(), "options/pause", "yes");
    let gen = preroll::bump();
    if !EPOCH_GATE.is_current(epoch) {
        preroll::cancel();
        return Err(OPEN_CANCELLED.into());
    }
    if let Err(e) = run_cmd(api, p.handle(), &["loadfile", media, "replace"]) {
        preroll::cancel();
        return Err(e);
    }
    if !EPOCH_GATE.is_current(epoch) {
        preroll::cancel();
        return Err(OPEN_CANCELLED.into());
    }
    preroll::spawn(backend.clone(), p.handle, gen);
    wake();
    Ok(())
}

/// 打开一集。视频由 render API 输出到独立合成表面。
pub fn open(store: &Store, video: isize, req: &Value) -> Result<Value, String> {
    let expected_close = req.get("closeEpoch").and_then(Value::as_u64);
    let epoch = EPOCH_GATE.begin_open(expected_close)?;
    let meta = open_meta(store, req)?;
    if !EPOCH_GATE.is_current(epoch) {
        return Err(OPEN_CANCELLED.into());
    }
    let cfg = store.config();
    let media = meta["media"].as_str().unwrap_or_default().to_string();
    let title = meta["title"].as_str().unwrap_or("MangaNest").to_string();
    let frame_mode = meta["frameMode"].as_str().unwrap_or("off").to_string();
    let frame_height = meta["frameHeight"].as_i64().unwrap_or(0);
    let glsl = meta["glsl"].as_str().filter(|s| !s.is_empty());
    RIFE_FALLBACK_DONE.store(false, Ordering::SeqCst);

    let backend = load_backend()?;
    if !EPOCH_GATE.is_current(epoch) {
        return Err(OPEN_CANCELLED.into());
    }
    let p = ensure(&backend, video, meta.clone(), epoch)?;
    if !EPOCH_GATE.is_current(epoch) {
        return Err(OPEN_CANCELLED.into());
    }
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
    start_playback(&backend, &p, epoch, &media, start)?;

    Ok(json!({
        "ok": true, "embedded": true, "used": "libmpv",
        "title": title, "media": media,
    }))
}

pub fn shutdown() {
    // 先递增关闭代次（不拿 ENSURE_LOCK），让在飞 open 在下一个校验点立刻失效；
    // 随后再与 ensure 串行，避免 prewarm/旧 open 留下孤儿 handle/线程。
    EPOCH_GATE.mark_closed();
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

#[cfg(test)]
mod tests {
    use super::*;

    /// 模拟 open 各检查点：close 后旧 epoch 必须全部失效，不建 handle、不 loadfile。
    #[test]
    fn close_after_open_capture_aborts_before_handle_and_loadfile() {
        let gate = EpochGate::new();
        let epoch = gate.begin_open(None).unwrap();
        assert!(gate.is_current(epoch));
        gate.mark_closed();
        let mut handle_created = false;
        let mut loadfile_called = false;
        if gate.is_current(epoch) {
            handle_created = true;
        }
        if gate.is_current(epoch) {
            loadfile_called = true;
        }
        assert!(!gate.is_current(epoch));
        assert!(!handle_created, "关闭后旧 open 不得创建/重建 handle");
        assert!(!loadfile_called, "关闭后旧 open 不得调用 loadfile");
    }

    /// 正常 open 捕获后无 close/新 open，检查点保持有效。
    #[test]
    fn normal_open_stays_current() {
        let gate = EpochGate::new();
        let epoch = gate.begin_open(None).unwrap();
        assert!(gate.is_current(epoch));
        assert_eq!(gate.close_epoch(), 0);
        assert_eq!(gate.epoch.load(Ordering::SeqCst), epoch);
    }

    /// 两次并发 open：后发者递增代次，前者所有检查点失效，后者生效。
    #[test]
    fn newer_open_supersedes_earlier_open() {
        let gate = EpochGate::new();
        let first = gate.begin_open(None).unwrap();
        let second = gate.begin_open(None).unwrap();
        assert!(second > first);
        assert!(!gate.is_current(first), "旧 open 必须失效");
        assert!(gate.is_current(second), "后发 open 必须生效");
    }

    /// close 递增 close_epoch；带旧 closeEpoch 的晚到请求被拒绝，新代次可正常打开。
    #[test]
    fn stale_close_epoch_is_rejected_and_close_bumps_generation() {
        let gate = EpochGate::new();
        let close0 = gate.close_epoch();
        let e1 = gate.begin_open(Some(close0)).unwrap();
        assert!(gate.is_current(e1));
        gate.mark_closed();
        let close1 = gate.close_epoch();
        assert!(close1 > close0);
        let err = gate.begin_open(Some(close0)).unwrap_err();
        assert!(err.contains("已取消"), "{err}");
        let e2 = gate.begin_open(Some(close1)).unwrap();
        assert!(gate.is_current(e2));
    }
}
