//! 真内嵌视频层：mpv 用 D3D11 render API 画进**我们自己的纹理**，
//! 再通过 DirectComposition 合成进主窗 —— 和网页同一个合成树，没有第二个窗口。
//!
//! 为什么换掉独立弹窗（拍板）：
//!   · 独立顶层窗靠 16ms 轮询跟随主窗，拖快一点画面就甩在后面（用户截图）；
//!   · 四角靠页面 box-shadow 遮罩兜，差 1px 就露直角；
//!   · 退出时窗口还没销毁、mpv 已经停画 → 露出 STATIC 类的白底；
//!   · 视频窗永远盖不住「任务栏预览 / 录屏 / 截图工具」这些合成层。
//! DComp 把这四条一起解决：画面就是主窗的一块内容，和窗口同一个合成时钟。
//!
//! 坐标口径（**这里最容易错**）：
//!   · 页面给的是 CSS px + devicePixelRatio；
//!   · 表面按**物理像素**建（css × 客户区物理宽 ÷ 视口宽）；
//!   · **offset / clip / 圆角也全是物理像素**：实测 `CreateTargetForHwnd` 的
//!     坐标空间不按 DIP 缩放（2026-11-25 真机：除 1.5 后画面缩成 2/3、整体偏
//!     左上；加 1/scale 矩阵同样缩成 2/3）。别自作聪明乘任何 DPI。
//!
//! 线程模型：所有 D3D/DComp 对象都归渲染线程（`render_loop`）独占；
//! 页面侧只写 [`Geom`] / [`WANT`] 这两个原子量。COM 在渲染线程里按 MTA 初始化。

use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use std::sync::LazyLock as Lazy;
use windows58::core::Interface;
use windows58::Win32::Foundation::{HWND, POINT, RECT};
use windows58::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows58::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
    D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_SDK_VERSION, D3D11_SUBRESOURCE_DATA, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
};
use windows58::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice, IDCompositionDevice, IDCompositionRectangleClip,
    IDCompositionScaleTransform, IDCompositionSurface, IDCompositionTarget, IDCompositionVisual,
};
use windows58::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_IGNORE, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows58::Win32::Graphics::Dxgi::IDXGIDevice;
use windows58::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
use windows58::Win32::UI::HiDpi::GetDpiForWindow;

use mh_mpv::{
    Api, RenderParam, API_TYPE_D3D11, RP_API_TYPE, RP_D3D11_FBO, RP_D3D11_INIT_PARAMS, RP_INVALID,
};

// ------ 几何状态与共享句柄 ------

/// 页面报上来的矩形（CSS px）+ dpr + 圆角（CSS px）。
#[derive(Clone, Copy, Default)]
pub struct Geom {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub dpr: f64,
    /// 页面视口尺寸（CSS px）。CSS→物理的真实比例只认它和客户区宽度的比值。
    pub vw: f64,
    pub vh: f64,
    pub radius: f64,
}

/// 客户区物理像素（主窗）。
fn client_size(main: isize) -> (i32, i32) {
    use windows58::Win32::Foundation::RECT;
    use windows58::Win32::UI::WindowsAndMessaging::GetClientRect;
    let mut rc = RECT::default();
    unsafe {
        if GetClientRect(HWND(main as *mut _), &mut rc).is_ok() {
            ((rc.right - rc.left).max(1), (rc.bottom - rc.top).max(1))
        } else {
            (1, 1)
        }
    }
}

/// 页面 CSS px → 物理像素 的真实比例：主窗客户区物理宽 / 页面视口 CSS 宽。
/// WebView 的实际排版比例可能和 `GetDpiForWindow` 不同（本机 DPI 150% 而排版 180%），
/// 小窗按这个比例算尺寸才能和主页面里 320×180 CSS 的旧小窗一样大；拿不到页面
/// 视口时回退主窗 DPI。
pub fn css_px_scale() -> f64 {
    let main = MAIN.load(Ordering::SeqCst);
    if main == 0 {
        return 1.0;
    }
    let (cw, _) = client_size(main);
    let vw = GEOM.lock().unwrap_or_else(|e| e.into_inner()).vw;
    if vw > 10.0 {
        let s = cw as f64 / vw;
        if (0.5..=4.0).contains(&s) {
            return s;
        }
    }
    dpi_scale(main)
}

static MAIN: AtomicIsize = AtomicIsize::new(0);
/// 当前合成目标 HWND：0 = 主窗，非 0 = 小窗（见 `mini_window`）。
/// 只存目标值；真正的 target 重建在渲染线程下一拍做（`Layer::bind_target`）。
static TARGET_HWND: AtomicIsize = AtomicIsize::new(0);
static GEOM: Lazy<Mutex<Geom>> = Lazy::new(|| Mutex::new(Geom::default()));
/// 页面想不想看见画面（载入中会临时 false，让三点动画露出来）。
static WANT: AtomicBool = AtomicBool::new(true);
/// 背衬要不要上屏。启动预热时保持 false（页面还是主界面），
/// 播放器外壳打开后由 `show_backdrop()` 置 true，`stop()` 复位。
static BACKDROP: AtomicBool = AtomicBool::new(false);
static STOP: AtomicBool = AtomicBool::new(false);
static RUNNING: AtomicBool = AtomicBool::new(false);
static JOIN: Lazy<Mutex<Option<std::thread::JoinHandle<()>>>> = Lazy::new(|| Mutex::new(None));
/// `warm()` 的初始化锁：并发进来时等第一份设备/背衬就绪。
static WARM_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// mpv 的 D3D11 render context。**挂上之前视频层只有背衬**：
/// 播放器一 attach 就有黑底，mpv 起没起来都不影响 —— 这是用户
/// 2026-11-25「初始化会透出桌面，干脆一黑到底」的硬保证。
#[derive(Clone, Copy)]
struct MpvHandle {
    api: Api,
    ctx: *mut std::ffi::c_void,
}
/// 裸指针只是"渲染线程自己创建的 context"，跨线程只搬一次，且全程归渲染线程使用/销毁。
unsafe impl Send for MpvHandle {}

/// 渲染线程等 mpv 的 context。页面 attach 时先起线程（只画背衬），
/// `start()` 再把 context 填进来 —— 中间几秒窗口也绝不会透出桌面。
static LINK: Lazy<Mutex<Option<MpvHandle>>> = Lazy::new(|| Mutex::new(None));

/// 建 context 要用**同一台** D3D 设备（mpv 的 d3d11 后端硬要求）。
struct DeviceSend(ID3D11Device);
unsafe impl Send for DeviceSend {}
static DEVICE: Lazy<Mutex<Option<DeviceSend>>> = Lazy::new(|| Mutex::new(None));

/// 主窗建好后由 `main.rs` 回填（和 player_dock 时期同一个入口）。
pub fn set_main(hwnd: isize) {
    MAIN.store(hwnd, Ordering::SeqCst);
}

/// 主窗句柄（抢焦点、算尺寸时要用）。
pub fn main_hwnd() -> isize {
    MAIN.load(Ordering::SeqCst)
}

/// 切合成目标：`hwnd = 0` 回主窗，非 0 指向小窗。只存值 + 唤醒渲染线程，
/// 重建 target / 重绑根视觉层在渲染线程里做（COM 对象归渲染线程独占）。
pub fn set_target(hwnd: isize) {
    TARGET_HWND.store(hwnd, Ordering::SeqCst);
    notify_render();
}

/// 当前目标 HWND（0 = 主窗）。
pub fn target_hwnd() -> isize {
    TARGET_HWND.load(Ordering::SeqCst)
}

/// 窗口 DPI 比例（1.0 / 1.25 / 1.5 …）。0 或拿不到时按 1.0。
fn dpi_scale(hwnd: isize) -> f64 {
    let dpi = unsafe { GetDpiForWindow(HWND(hwnd as *mut _)) };
    if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 }
}

static WAKE_SIGNAL: (Mutex<bool>, std::sync::Condvar) =
    (Mutex::new(false), std::sync::Condvar::new());

pub(crate) fn notify_render() {
    let (lock, cv) = &WAKE_SIGNAL;
    let mut dirty = lock.lock().unwrap_or_else(|e| e.into_inner());
    *dirty = true;
    cv.notify_one();
}

fn wait_render(timeout: Duration) {
    let (lock, cv) = &WAKE_SIGNAL;
    let mut dirty = lock.lock().unwrap_or_else(|e| e.into_inner());
    if !*dirty {
        let (guard, _) = cv
            .wait_timeout(dirty, timeout)
            .unwrap_or_else(|e| e.into_inner());
        dirty = guard;
    }
    *dirty = false;
}

unsafe extern "C" fn on_mpv_render_update(_ctx: *mut std::ffi::c_void) {
    notify_render();
}

/// 摆位置。任意线程可调；真正生效在渲染线程的下一拍。
pub fn layout(g: Geom) {
    if ![g.x, g.y, g.w, g.h, g.dpr, g.vw, g.vh, g.radius].iter().all(|v| v.is_finite()) {
        return;
    }
    *GEOM.lock().unwrap_or_else(|e| e.into_inner()) = g;
    notify_render();
}

// ------ 几何日志 ------

/// 几何日志的落点（`data/logs/vsurface.log`）。`None` = 还没设过。
///
/// 为什么必须是文件：发布包里没有任何 `tracing` 订阅者，`tracing::info!` 写出去
/// 就是丢进虚空 —— 出问题时手上一个数都没有，只能靠截图猜"表面小了还是位置偏了"。
struct LogFile {
    path: std::path::PathBuf,
    file: std::fs::File,
}

static LOGF: Lazy<Mutex<Option<LogFile>>> = Lazy::new(|| Mutex::new(None));
/// 上次落盘时间：拖窗口时几何每帧都在变，日志必须节流，不能每帧同步写盘。
/// 显隐/开关这类状态变化走 force，不节流。
static LOG_AT: Lazy<Mutex<Option<Instant>>> = Lazy::new(|| Mutex::new(None));
const LOG_MAX_BYTES: u64 = 1 << 20;
const LOG_MIN_GAP: Duration = Duration::from_millis(200);

/// 打开几何日志（启动时调一次）。失败就静默降级：日志不是功能。
pub fn log_to(dir: &std::path::Path) {
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("vsurface.log");
    if let Ok(f) = open_log(&path) {
        *LOGF.lock().unwrap_or_else(|e| e.into_inner()) = Some(LogFile { path, file: f });
    }
}

/// 超过 1MB 就轮转成 `.log.1`（只留一份旧的），然后重新开空文件。
fn open_log(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    if std::fs::metadata(path)
        .map(|m| m.len() > LOG_MAX_BYTES)
        .unwrap_or(false)
    {
        let old = path.with_extension("log.1");
        let _ = std::fs::remove_file(&old);
        let _ = mh_core::atomic::atomic_rename(path, &old);
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
}

/// 往几何日志写一行（没打开就什么都不做）。
///
/// `force = false` 时两次写入至少间隔 [`LOG_MIN_GAP`]；状态位（want/shown）变化
/// 必须传 `true`，否则排查"窗口有没有真正显示"会缺关键帧。
fn log_line(s: &str, force: bool) {
    use std::io::Write;
    let now = Instant::now();
    {
        let mut at = LOG_AT.lock().unwrap_or_else(|e| e.into_inner());
        if !force {
            if let Some(t) = *at {
                if now.duration_since(t) < LOG_MIN_GAP {
                    return;
                }
            }
        }
        *at = Some(now);
    }
    let mut g = LOGF.lock().unwrap_or_else(|e| e.into_inner());
    let Some(log) = g.as_mut() else {
        return;
    };
    let _ = writeln!(log.file, "{s}");
    let _ = log.file.flush();
    if log
        .file
        .metadata()
        .map(|m| m.len() > LOG_MAX_BYTES)
        .unwrap_or(false)
    {
        let path = log.path.clone();
        if let Ok(f) = open_log(&path) {
            *log = LogFile { path, file: f };
        }
    }
}

/// 把当前几何打一行日志（1 秒一次）。排查「视频只占播放区一部分」这类问题时，
/// 光看截图永远说不清是表面小了、裁剪小了还是位置偏了 —— 三个数一起打。
fn log_geom(
    tag: &str,
    g: &Geom,
    px_per_css: f64,
    w: u32,
    h: u32,
    ox: f32,
    oy: f32,
    scale: f64,
    mini: bool,
) {
    tracing::info!(
        tag,
        tgt = if mini { "mini" } else { "main" },
        css = format!("{:.0}x{:.0}@{:.0},{:.0}", g.w, g.h, g.x, g.y),
        vw = g.vw,
        vh = g.vh,
        dpr = g.dpr,
        px_per_css,
        surface = format!("{w}x{h}"),
        off = format!("{ox:.0},{oy:.0}"),
        win_scale = scale,
        "视频层几何"
    );
}

/// 显示 / 隐藏画面。隐藏 = 视觉层 opacity 0，**不是**销毁表面：
/// 载入中要反复切，重建表面太贵（一帧 4K 的分配）。
pub fn set_visible(on: bool) {
    WANT.store(on, Ordering::SeqCst);
    notify_render();
}

// ------ 生命周期：warm / start / stop ------

/// 只起视频层（D3D 设备 + 合成目标 + 背衬 + 渲染线程），**不碰 mpv**。
///
/// 页面的 `mh_player_attach` 一进来就调它：从这一刻起整块客户区下面永远垫着
/// #07090c。之后页面怎么挖洞、WebView2 怎么重排，底都是黑的，不是桌面
/// （初始化播放时「能透过软件看到桌面」）。
///
/// 幂等：已经在跑就直接返回。
///
/// `mh_player_warm`（页面线程）和 `mh_player_open`（服务端线程）会同时进来：
/// 用一把锁让后到者**等第一份设备/背衬真正就绪**再返回，而不是看到 RUNNING
/// 就先走 —— 否则 `start()` 拿到的 DEVICE 还是 None。
struct ComGuard(bool);

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

static MPV_HANDLE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn create_render_ctx(
    api: Api,
    handle: *mut std::ffi::c_void,
    device: &ID3D11Device,
) -> Result<*mut std::ffi::c_void, String> {
    let mut api_type = API_TYPE_D3D11.to_vec();
    let mut init = mh_mpv::D3d11InitParams {
        device: device.as_raw() as *mut _,
    };
    let mut params = [
        RenderParam {
            kind: RP_API_TYPE,
            data: api_type.as_mut_ptr() as *mut _,
        },
        RenderParam {
            kind: RP_D3D11_INIT_PARAMS,
            data: &mut init as *mut _ as *mut _,
        },
        RenderParam {
            kind: RP_INVALID,
            data: std::ptr::null_mut(),
        },
    ];
    let mut ctx: *mut std::ffi::c_void = std::ptr::null_mut();
    let rc = unsafe { (api.render_create)(&mut ctx, handle, params.as_mut_ptr()) };
    if rc < 0 || ctx.is_null() {
        return Err(format!("mpv 的 D3D11 渲染上下文建不起来（{rc}）"));
    }
    unsafe {
        (api.render_set_update_callback)(ctx, Some(on_mpv_render_update), std::ptr::null_mut());
    }
    Ok(ctx)
}

pub fn warm() -> Result<(), String> {
    let _one = WARM_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    STOP.store(false, Ordering::SeqCst);

    let main = MAIN.load(Ordering::SeqCst);
    if main == 0 {
        RUNNING.store(false, Ordering::SeqCst);
        return Err("视频层拿不到主窗句柄（main_hwnd 还是 0）".into());
    }

    // D3D/DComp 创建与渲染全程绑定到 mh-vsurface（MTA），避免调用方 STA/MTA 冲突。
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
    let join = std::thread::Builder::new()
        .name("mh-vsurface".into())
        .spawn(move || {
            let _com = ComGuard(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok());
            let layer = match Layer::new(main) {
                Ok(layer) => layer,
                Err(e) => {
                    *DEVICE.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    RUNNING.store(false, Ordering::SeqCst);
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            *DEVICE.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(DeviceSend(layer.device.clone()));
            let _ = ready_tx.send(Ok(()));
            render_loop(layer);
        })
        .map_err(|e| {
            *DEVICE.lock().unwrap_or_else(|e| e.into_inner()) = None;
            RUNNING.store(false, Ordering::SeqCst);
            format!("启动视频层线程失败：{e}")
        })?;

    match ready_rx.recv() {
        Ok(Ok(())) => {
            *JOIN.lock().unwrap_or_else(|e| e.into_inner()) = Some(join);
            tracing::info!("视频层背衬就绪（等 mpv 挂 render context）");
            Ok(())
        }
        Ok(Err(e)) => {
            let _ = join.join();
            Err(e)
        }
        Err(_) => {
            let _ = join.join();
            *DEVICE.lock().unwrap_or_else(|e| e.into_inner()) = None;
            RUNNING.store(false, Ordering::SeqCst);
            Err("视频层初始化线程意外退出".into())
        }
    }
}

/// 建 mpv 的 D3D11 渲染上下文并交给渲染线程。**必须在 attach / [`warm`] 之后调**。
///
/// 顺序固定：设备（我们的）→ mpv render ctx（绑这台设备）→ 填 LINK。
/// mpv 的 d3d11 后端要求 FBO 纹理和 init params 的 device 是同一台，
/// 所以设备只能有一台，且必须先建好再交给 mpv。
pub fn start(backend: &mh_mpv::Backend, handle: *mut std::ffi::c_void) -> Result<(), String> {
    warm()?;
    /* 已经挂过 render context：ensure 每集都会调一次，不能重复 render_create。 */
    if LINK.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        return Ok(());
    }
    /* 设备只借不取：渲染线程还在用它画背衬，这里克隆一份（AddRef）交给 mpv。 */
    let device = {
        let g = DEVICE.lock().unwrap_or_else(|e| e.into_inner());
        match g.as_ref() {
            Some(d) => d.0.clone(),
            None => return Err("视频层没有 D3D 设备（warm 没跑成）".into()),
        }
    };
    let api = backend.api;
    let ctx = create_render_ctx(api, handle, &device)?;
    MPV_HANDLE.store(handle as usize, Ordering::SeqCst);
    *LINK.lock().unwrap_or_else(|e| e.into_inner()) = Some(MpvHandle { api, ctx });
    notify_render();
    tracing::info!("mpv 渲染上下文已挂上");
    Ok(())
}

/// 播放器外壳已经打开：把整窗黑背衬露出来（页面此时已隐藏主界面）。
pub fn show_backdrop() {
    BACKDROP.store(true, Ordering::SeqCst);
    notify_render();
}

/// 小窗态关闭主窗背衬：小窗是独立顶层透明窗，主窗那块整窗深色底不能留。
pub fn hide_backdrop() {
    BACKDROP.store(false, Ordering::SeqCst);
    notify_render();
}

/// 停：先让线程收尾（它会 free render ctx、销毁视觉层），再回收句柄。
pub fn stop() {
    /* 与 warm() 共用一把锁：快速「关→开」时，warm 可能刚把 RUNNING 置 true、
    还没 spawn 渲染线程；旧的 stop 会看到 RUNNING=true，却拿不到 JOIN，
    于是清掉 DEVICE/RUNNING 走人，留下一个半初始化态。串行化之后，
    stop 要么在 warm 之前（看到 RUNNING=false 直接返回），要么等 warm 真正
    起完再完整收掉。 */
    let _one = WARM_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    BACKDROP.store(false, Ordering::SeqCst);
    if !RUNNING.load(Ordering::SeqCst) {
        return;
    }
    STOP.store(true, Ordering::SeqCst);
    notify_render();
    if let Some(j) = JOIN.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = j.join();
    }
    *LINK.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *DEVICE.lock().unwrap_or_else(|e| e.into_inner()) = None;
    MPV_HANDLE.store(0, Ordering::SeqCst);
    RUNNING.store(false, Ordering::SeqCst);
}

// ------ DComp 视觉层与背衬 ------

/// 渲染线程持有的整套对象。
struct Layer {
    device: ID3D11Device,
    ctx: ID3D11DeviceContext,
    dcomp: IDCompositionDevice,
    _target: IDCompositionTarget,
    /// 根视觉层：切目标时整棵视觉树（背衬 + 视频）从旧 target 挪到新 target。
    root: IDCompositionVisual,
    /// 当前合成目标 HWND（用于检测目标切换）。
    bound_hwnd: isize,
    visual: IDCompositionVisual,
    /// **整窗背衬**（见 `Layer::make_back`）：页面挖洞之后，没有它，
    /// 视频表面还没跟上尺寸的那几帧就直通桌面。
    back: IDCompositionVisual,
    back_surf: IDCompositionSurface,
    back_clip: IDCompositionRectangleClip,
    /// 1×1 表面的放大件：`SetTransform` 只收**变换对象**（矩阵那条重载要
    /// `Foundation_Numerics` feature，这里不为一件事开一个 feature）。
    back_xf: IDCompositionScaleTransform,
    /// 背衬当前铺开的物理尺寸与圆角位表示（cw, ch, radius_bits）。变了才重写缩放与裁剪。
    back_size: (u32, u32, u32),
    /// 背衬此刻显不显示（和视频同进同退）
    back_shown: bool,

    clip: IDCompositionRectangleClip,
    /// 视觉层的缩放变换。**过渡期专用**：新尺寸的表面还没画热时，把旧表面
    /// 按新矩形拉一下顶上，画面只歪几十毫秒，不会黑。
    xf: IDCompositionScaleTransform,
    stretch: (f32, f32),
    /// 屏幕上正在显示的表面。**只有画过至少一帧才会挂上来**（见 `activate`）。
    surf: Option<Surf>,
    /// 新尺寸的表面：已经建好、在等第一帧。拿到就整组原子换上去。
    /// 「任意导致播放器大小变动都黑屏式闪屏」的根因就是
    /// 旧实现把这个顺序做反了：先 SetContent(空表面) 再等 mpv 出帧。
    pending: Option<Surf>,
    /// pending 对应的目标尺寸（用来判断"尺寸又变了，白建"）
    pending_target: Option<(u32, u32)>,
    /// 这个目标尺寸是什么时候开始要的（稳定 40ms 才真分配）
    pending_since: Instant,
    /// 窗口 DPI 比例（1.0 / 1.25 / 1.5 …）：DIP ↔ 物理像素的桥。
    scale: f64,
    offset: Option<(f32, f32)>,
    clip_key: (u32, u32, f32),
    shown: bool,
}

struct Surf {
    w: u32,
    h: u32,
    surface: IDCompositionSurface,
    tex: ID3D11Texture2D,
}

/// 整窗背衬：1×1 深色表面 + 一个把它放大到客户区的缩放变换。
///
/// 「软件窗口大小调整与播放器全屏导致播放器部分透明」。
/// 根因是主窗 `transparent(true)`：页面给视频挖了个洞，而拖拽缩放 / 进出全屏的
/// 那几百毫秒里 WebView2 还没重排、视频表面还是旧尺寸 —— 洞比画面大，多出来的
/// 部分**直通桌面**。背衬永远垫在视频下面，把这部分填成和视频区一样的深色。
///
/// 1×1 而不是全尺寸：全尺寸表面在 4K 上每次缩放都要重分配几十 MB；
/// 1×1 只换一个缩放系数，随便怎么拖都是零分配。
#[cfg(windows)]
fn make_back(
    dcomp: &IDCompositionDevice,
    device: &ID3D11Device,
    ctx: &ID3D11DeviceContext,
) -> Result<
    (
        IDCompositionVisual,
        IDCompositionSurface,
        IDCompositionScaleTransform,
    ),
    String,
> {
    unsafe {
        let visual = dcomp
            .CreateVisual()
            .map_err(|e| format!("建背衬视觉层失败：{e}"))?;
        let surf = dcomp
            .CreateSurface(1, 1, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_ALPHA_MODE_IGNORE)
            .map_err(|e| format!("建背衬表面失败：{e}"))?;
        /* BGRA → #07090c，和 `.pdock.vid-off .pdstage` 的底色同一个值：
        载入中/重排中的那一瞬间，画面区和背衬是同一种黑，看不出接缝。 */
        let px: [u8; 4] = [0x0c, 0x09, 0x07, 0xff];
        let desc = D3D11_TEXTURE2D_DESC {
            Width: 1,
            Height: 1,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let data = D3D11_SUBRESOURCE_DATA {
            pSysMem: px.as_ptr() as *const std::ffi::c_void,
            SysMemPitch: 4,
            SysMemSlicePitch: 4,
        };
        let mut tex = None;
        device
            .CreateTexture2D(&desc, Some(&data), Some(&mut tex))
            .map_err(|e| format!("建背衬纹理失败：{e}"))?;
        let tex = tex.ok_or("背衬纹理为空")?;
        let mut po = POINT { x: 0, y: 0 };
        let rect = RECT {
            left: 0,
            top: 0,
            right: 1,
            bottom: 1,
        };
        if let Ok(dst) = surf.BeginDraw::<ID3D11Texture2D>(Some(&rect), &mut po) {
            ctx.CopySubresourceRegion(&dst, 0, 0, 0, 0, &tex, 0, None);
            let _ = surf.EndDraw();
        }
        /* 内容由 `back_show(true)` 挂上：启动预热时背衬必须**不可见**，
        否则整个主界面会被一块黑盖住。 */
        /* 变换只能给**变换对象**（矩阵那条重载要 `Foundation_Numerics` feature）。
        中心默认 (0,0)，所以 scale = 客户区尺寸就等于把 1×1 铺满。 */
        let xf = dcomp
            .CreateScaleTransform()
            .map_err(|e| format!("建背衬缩放失败：{e}"))?;
        visual
            .SetTransform(&xf)
            .map_err(|e| format!("装背衬缩放失败：{e}"))?;
        Ok((visual, surf, xf))
    }
}

impl Layer {
    fn new(main: isize) -> Result<Layer, String> {
        unsafe {
            let mut dev = None;
            let mut ctx = None;
            /* 不给 feature level 列表 = 让 D3D 自己挑（11_1 在少数驱动上会 E_INVALIDARG）。 */
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                None,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut dev),
                None,
                Some(&mut ctx),
            )
            .map_err(|e| format!("D3D11CreateDevice 失败：{e}"))?;
            let device = dev.ok_or("D3D11 设备为空")?;
            let ctx = ctx.ok_or("D3D11 上下文为空")?;

            let dxgi: IDXGIDevice = device.cast().map_err(|e| format!("取 IDXGIDevice：{e}"))?;
            let dcomp: IDCompositionDevice =
                DCompositionCreateDevice(&dxgi).map_err(|e| format!("建合成设备失败：{e}"))?;
            /* ⚠ `topmost` 必须是 **false**：true = 合成内容画在窗口内容（WebView2 子窗）
            之上，页面里的胶囊/按钮全被视频盖住（2026-11-25 真机：屏幕上只剩视频，
            什么控件都看不见，但点击还能命中页面 —— 典型的"看得见 hit-test 不到"）。
            false = 画在窗口内容之下，页面透明的地方才透出画面。 */
            let target = dcomp
                .CreateTargetForHwnd(HWND(main as *mut _), false)
                .map_err(|e| format!("合成设备绑主窗失败：{e}"))?;
            let root = dcomp
                .CreateVisual()
                .map_err(|e| format!("建视觉层失败：{e}"))?;
            let visual = dcomp
                .CreateVisual()
                .map_err(|e| format!("建视觉层失败：{e}"))?;
            let clip = dcomp
                .CreateRectangleClip()
                .map_err(|e| format!("建裁剪失败：{e}"))?;
            let back_clip = dcomp
                .CreateRectangleClip()
                .map_err(|e| format!("建背衬裁剪失败：{e}"))?;

            let (back, back_surf, back_xf) = make_back(&dcomp, &device, &ctx)?;
            back.SetClip(&back_clip)
                .map_err(|e| format!("装背衬裁剪失败：{e}"))?;

            /* 先挂背衬、再挂视频：同一棵视觉树里**先加的在下**，
            所以背衬永远在画面底下（`AddVisual` 的参考为空 = 追加到末尾/顶层）。 */
            root.AddVisual(&back, false, None)
                .map_err(|e| format!("挂背衬失败：{e}"))?;
            root.AddVisual(&visual, false, None)
                .map_err(|e| format!("挂视觉层失败：{e}"))?;
            target
                .SetRoot(&root)
                .map_err(|e| format!("设根视觉层失败：{e}"))?;
            visual
                .SetClip(&clip)
                .map_err(|e| format!("装裁剪失败：{e}"))?;
            /* 画面自己的缩放：过渡期把旧表面拉到新矩形用（见 render_loop 第 2 步）。
            和背衬那台同一个道理 —— 变换只收**变换对象**。 */
            let xf = dcomp
                .CreateScaleTransform()
                .map_err(|e| format!("建画面缩放失败：{e}"))?;
            /* 显式写 1:1，不赌 transform 对象的默认值 —— 万一默认是 0，
            视觉层会缩成一个点，表现就是"只有声音没有画面"。 */
            let _ = xf.SetScaleX2(1.0);
            let _ = xf.SetScaleY2(1.0);
            visual
                .SetTransform(&xf)
                .map_err(|e| format!("装画面缩放失败：{e}"))?;

            let dpi = GetDpiForWindow(HWND(main as *mut _));
            let scale = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };

            /* ⚠ **不设任何缩放矩阵**：实测这个 HWND 合成目标的坐标空间就是
            **物理像素**，系统不会替你再乘一次 DPI。
            · 设 1/scale 矩阵 → 画面缩成 2/3（2026-11-25 真机：视频只占
              播放区左边一块，右边露底色）；
            · 完全不设 + 偏移也用物理像素 → 表面 1px 正好落 1 物理像素。
            `scale` 只留给日志/排障，不参与摆放。 */
            dcomp.Commit().map_err(|e| format!("Commit 失败：{e}"))?;

            Ok(Layer {
                device,
                ctx,
                dcomp,
                _target: target,
                root,
                bound_hwnd: main,
                visual,
                back,
                back_surf,
                back_clip,
                back_xf,
                back_size: (0, 0, 0),
                back_shown: false,
                clip,
                xf,
                stretch: (1.0, 1.0),
                surf: None,
                pending: None,
                pending_target: None,
                pending_since: Instant::now(),
                scale,
                offset: None,
                clip_key: (0, 0, 0.0),
                shown: false,
            })
        }
    }

    /// 背衬铺满客户区（物理像素）并按目标窗口圆角裁剪。返回是否改过（改过才要 Commit）。
    fn back_cover(&mut self, cw: u32, ch: u32, radius_px: f32) -> bool {
        let key = (cw, ch, radius_px.to_bits());
        if self.back_size == key {
            return false;
        }
        /* 中心默认 (0,0)：把 1×1 的表面按客户区尺寸放大，正好铺满。 */
        unsafe {
            let _ = self.back_xf.SetScaleX2(cw as f32);
            let _ = self.back_xf.SetScaleY2(ch as f32);
            let _ = self.back.SetOffsetX2(0.0);
            let _ = self.back.SetOffsetY2(0.0);
        }
        let (dw, dh, dr) = (cw as f32, ch as f32, radius_px.max(0.0));
        unsafe {
            let _ = self.back_clip.SetLeft2(0.0);
            let _ = self.back_clip.SetTop2(0.0);
            let _ = self.back_clip.SetRight2(dw);
            let _ = self.back_clip.SetBottom2(dh);
            let _ = self.back_clip.SetTopLeftRadiusX2(dr);
            let _ = self.back_clip.SetTopLeftRadiusY2(dr);
            let _ = self.back_clip.SetTopRightRadiusX2(dr);
            let _ = self.back_clip.SetTopRightRadiusY2(dr);
            let _ = self.back_clip.SetBottomLeftRadiusX2(dr);
            let _ = self.back_clip.SetBottomLeftRadiusY2(dr);
            let _ = self.back_clip.SetBottomRightRadiusX2(dr);
            let _ = self.back_clip.SetBottomRightRadiusY2(dr);
        }
        self.back_size = key;
        true
    }

    /// 背衬显隐：**和画面同进同退**。
    /// 画面藏着时背衬也藏着，否则"只有播放器挖了洞"就变成"整窗永远垫一块深色"。
    fn back_show(&mut self, on: bool) -> bool {
        if self.back_shown == on {
            return false;
        }
        unsafe {
            if on {
                let _ = self.back.SetContent(&self.back_surf);
            } else {
                let _ = self.back.SetContent(None::<&windows58::core::IUnknown>);
            }
        }
        self.back_shown = on;
        true
    }

    /// 切换合成目标 HWND（主窗 ↔ 小窗）。表面/visual/背衬全部复用，只重建
    /// target 并把同一棵根视觉层挂上去。失败只记日志并保留旧目标（不黑屏）。
    fn bind_target(&mut self, hwnd: isize) -> bool {
        if hwnd == 0 || self.bound_hwnd == hwnd {
            return false;
        }
        unsafe {
            let target = match self
                .dcomp
                .CreateTargetForHwnd(HWND(hwnd as *mut _), false)
            {
                Ok(t) => t,
                Err(e) => {
                    tracing::warn!(error = %e, hwnd, "视频层切目标失败，保留旧目标");
                    return false;
                }
            };
            /* 根视觉层只能挂在一棵树上：先把旧 target 的根摘掉再挂新的，
               挂新失败就把旧根恢复回去。 */
            let _ = self._target.SetRoot(None::<&IDCompositionVisual>);
            if let Err(e) = target.SetRoot(&self.root) {
                tracing::warn!(error = %e, hwnd, "视频层切目标挂根失败，保留旧目标");
                let _ = self._target.SetRoot(&self.root);
                return false;
            }
            self._target = target;
            self.bound_hwnd = hwnd;
            self.offset = None;
            self.clip_key = (0, 0, 0.0);
            self.back_size = (0, 0, 0);
            self.scale = dpi_scale(hwnd);
            /* 切目标首帧就带上背衬（小窗圆角黑底）再 Commit：窗口露出第一拍
               就不透桌面/主窗内容，不必等下一次渲染循环醒来。 */
            let _ = backdrop_for(self, hwnd, hwnd != MAIN.load(Ordering::SeqCst));
            let _ = self.dcomp.Commit();
        }
        tracing::info!(hwnd, "视频层合成目标已切换");
        true
    }

    /// 按物理像素建一张**新的**表面 + 离屏纹理。
    ///
    /// 它不碰任何正在显示的对象 —— 换上去是 `activate` 的事，而且必须等到
    /// 这张纹理里已经画进一帧。旧实现把这两步合成一步（建完立刻 SetContent），
    /// 换上去的是一张**从未画过**的纹理：从那一刻到 mpv 吐出下一帧之间，
    /// 屏幕上就是一块纯黑 —— 「任意导致播放器大小出现变动的
    /// 情况都会导致黑屏式的闪屏，我估计是极速的重新加载」。猜得对，就是它。
    fn build(
        dcomp: &IDCompositionDevice,
        device: &ID3D11Device,
        w: u32,
        h: u32,
    ) -> Result<Surf, String> {
        unsafe {
            let surface: IDCompositionSurface = dcomp
                .CreateSurface(w, h, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_ALPHA_MODE_IGNORE)
                .map_err(|e| format!("建合成表面失败：{e}"))?;
            let desc = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut tex = None;
            device
                .CreateTexture2D(&desc, None, Some(&mut tex))
                .map_err(|e| format!("建渲染纹理失败：{e}"))?;
            let tex = tex.ok_or("渲染纹理为空")?;
            Ok(Surf { w, h, surface, tex })
        }
    }

    /// 把一张**已经画过热**的表面换到屏幕上（`pending` → `surf`）。
    /// 返回是否成功；失败就把旧的留在屏上，下一拍再试 —— 宁可尺寸旧，不黑。
    fn activate(&mut self, s: Surf, radius_px: f32) -> bool {
        let (w, h) = (s.w, s.h);
        unsafe {
            if self.visual.SetContent(&s.surface).is_err() {
                return false;
            }
        }
        self.surf = Some(s);
        self.shown = true;
        /* ★ 换屏这一帧必须把过渡拉伸归 1。
        旧表面在等待新表面期间被 `set_stretch(w/old_w, h/old_h)` 拉到了目标矩形；
        新表面本身就是目标尺寸，如果还留着旧比例，它会被再拉一次，下一帧才归 1。
        这一帧正是拖拽快停 / 全屏落定时看到的闪。 */
        self.set_stretch(1.0, 1.0);
        /* 尺寸换了：裁剪要按新表面的物理尺寸重设（clip 和内容是同一个坐标空间） */
        self.clip_key = (0, 0, 0.0);
        self.clip_fit(w, h, radius_px);
        true
    }

    /// 圆角裁剪：DComp 的圆角是矢量的（带抗锯齿），这是四角瑕疵的根治。
    /// clip 和表面同一个坐标空间（物理像素），不除 scale —— 这个 HWND
    /// 目标的坐标本来就是物理像素，除 1.5 只会把画面裁成 2/3。
    /// 返回是否改过（改过才要 Commit）。
    fn clip_fit(&mut self, w: u32, h: u32, radius_px: f32) -> bool {
        if !radius_px.is_finite() || radius_px < 0.0 {
            return false;
        }
        if self.clip_key == (w, h, radius_px) {
            return false;
        }
        let dw = w as f32;
        let dh = h as f32;
        let dr = radius_px;
        unsafe {
            self.clip.SetLeft2(0.0).ok();
            self.clip.SetTop2(0.0).ok();
            self.clip.SetRight2(dw).ok();
            self.clip.SetBottom2(dh).ok();
            self.clip.SetTopLeftRadiusX2(dr).ok();
            self.clip.SetTopLeftRadiusY2(dr).ok();
            self.clip.SetTopRightRadiusX2(dr).ok();
            self.clip.SetTopRightRadiusY2(dr).ok();
            self.clip.SetBottomLeftRadiusX2(dr).ok();
            self.clip.SetBottomLeftRadiusY2(dr).ok();
            self.clip.SetBottomRightRadiusX2(dr).ok();
            self.clip.SetBottomRightRadiusY2(dr).ok();
        }
        self.clip_key = (w, h, radius_px);
        true
    }

    /// 视觉层缩放：过渡期把旧表面按新矩形拉一下顶上。
    /// 返回是否改过（改过才要 Commit）。
    fn set_stretch(&mut self, sx: f32, sy: f32) -> bool {
        if !sx.is_finite() || !sy.is_finite() || sx <= 0.0 || sy <= 0.0 {
            return false;
        }
        if (self.stretch.0 - sx).abs() < 0.0005 && (self.stretch.1 - sy).abs() < 0.0005 {
            return false;
        }
        unsafe {
            let _ = self.xf.SetScaleX2(sx.max(0.01));
            let _ = self.xf.SetScaleY2(sy.max(0.01));
        }
        self.stretch = (sx, sy);
        true
    }

    /// 把 offset（物理 px）写进视觉层；非有限输入直接拒绝。
    fn place(&mut self, ox: f32, oy: f32) -> bool {
        if !ox.is_finite() || !oy.is_finite() {
            return false;
        }
        if self.offset
            .map(|(x, y)| (x - ox).abs() < 0.01 && (y - oy).abs() < 0.01)
            .unwrap_or(false)
        {
            return false;
        }
        unsafe {
            self.visual.SetOffsetX2(ox).ok();
            self.visual.SetOffsetY2(oy).ok();
        }
        self.offset = Some((ox, oy));
        true
    }

    /// 显隐：**不碰透明度**（本机的 `IDCompositionVisual3` QI 直接 0x80004002，
    /// Win10 1809 以下也没有 SetOpacity 的 float 版本）。改「有没有内容」——
    /// 没内容就是一个不画东西的视觉层，效果等价且全平台都有。
    fn show(&mut self, on: bool) -> bool {
        if self.shown == on {
            return false;
        }
        if let Some(surf) = self.surf.as_ref() {
            unsafe {
                if on {
                    let _ = self.visual.SetContent(&surf.surface);
                } else {
                    let _ = self.visual.SetContent(None::<&windows58::core::IUnknown>);
                }
            }
        }
        self.shown = on;
        true
    }
}

// ------ mpv 渲染与表面拷贝 ------

/// 让 mpv 把当前帧画进这张表面的离屏纹理。返回是否成功。
///
/// mpv 只认「初始化时那台设备 + 同设备的 2D 纹理」。画进我们自己的纹理，
/// 再拷到合成表面 —— 这样 mpv 永远不碰 DComp 的对象，不用赌状态不被踩。
fn render_into(api: Api, ctx: *mut std::ffi::c_void, s: &Surf) -> bool {
    let mut fbo = mh_mpv::D3d11Fbo {
        tex: s.tex.as_raw() as *mut _,
    };
    let mut rp = [
        RenderParam {
            kind: RP_D3D11_FBO,
            data: &mut fbo as *mut _ as *mut _,
        },
        RenderParam {
            kind: RP_INVALID,
            data: std::ptr::null_mut(),
        },
    ];
    unsafe { (api.render_render)(ctx, rp.as_mut_ptr()) >= 0 }
}

/// 把离屏纹理拷进合成表面（BeginDraw → CopySubresourceRegion → EndDraw）。
/// 返回是否成功；**失败时表面里还是上一帧，调用方不能拿它去换屏幕**。
fn blit(ctx: &ID3D11DeviceContext, s: &Surf) -> bool {
    unsafe {
        let mut po = POINT { x: 0, y: 0 };
        let rect = RECT {
            left: 0,
            top: 0,
            right: s.w as i32,
            bottom: s.h as i32,
        };
        match s.surface.BeginDraw::<ID3D11Texture2D>(Some(&rect), &mut po) {
            Ok(dst) => {
                ctx.CopySubresourceRegion(&dst, 0, po.x as u32, po.y as u32, 0, &s.tex, 0, None);
                let _ = s.surface.EndDraw();
                true
            }
            Err(e) => {
                tracing::warn!("BeginDraw 失败：{e}");
                false
            }
        }
    }
}

/// 背衬铺满客户区并上屏。返回是否要 Commit。
///
/// **不跟 WANT 走**：视频藏着（载入中 / 换集）也留着。页面任何透明区域
/// 露出来的都是这层 #07090c，不是桌面 —— 的硬要求。
fn backdrop(layer: &mut Layer, main: isize) -> bool {
    if !BACKDROP.load(Ordering::SeqCst) {
        /* 预热态：背衬还没到该露的时候，保持不可见（整窗仍是页面）。 */
        return layer.back_show(false);
    }
    let (cw, ch) = client_size(main);
    let mut dirty = layer.back_cover(cw.max(1) as u32, ch.max(1) as u32, 0.0);
    dirty |= layer.back_show(true);
    dirty
}

/// 尺寸稳定窗：连续缩放/动画期间保持旧表面拉伸，停稳约 4 帧后才重建清晰表面。
const SURFACE_SETTLE: Duration = Duration::from_millis(64);

fn surface_settle(has_surface: bool) -> Duration {
    if has_surface {
        SURFACE_SETTLE
    } else {
        Duration::ZERO
    }
}

fn surface_wait(has_surface: bool, elapsed: Duration) -> Duration {
    surface_settle(has_surface)
        .saturating_sub(elapsed)
        .max(Duration::from_millis(1))
}

/// 目标尺寸变了就准备一张新表面（`pending`），等它画出第一帧再上屏。
///
/// ⚠ 黑屏的根在这里。旧实现只要 (w,h) 变一个像素就
/// CreateSurface + CreateTexture2D + SetContent 一步做完 ——
/// 换上去的是一张**从未画过**的纹理，从 resize 到 mpv 吐出下一帧之间，
/// 屏幕上就是纯黑。新顺序：新表面先建好、等它画出第一帧、再原子切过去；
/// 中间那几十毫秒继续显示旧表面（按新矩形拉伸），一帧都不黑。
///
/// 尺寸稳定一个防抖窗才真分配：拖窗口 / 过渡动画期间每帧都是新尺寸，
/// 每帧建一张 4K 表面等于把 GPU 分配器打爆。连续拖动时仍走拉伸，不会每帧建。
/// 第一次（还没有任何表面）不等 —— 那几十毫秒就是白等开局。
fn ensure_surface(layer: &mut Layer, w: u32, h: u32) {
    let target = (w, h);
    if layer.surf.as_ref().map(|s| (s.w, s.h)) == Some(target) {
        /* 尺寸又回到当前表面：把还没建好的那个作废 */
        if layer.pending_target.is_some() {
            layer.pending_target = None;
            layer.pending = None;
        }
        return;
    }
    if layer.pending_target != Some(target) {
        layer.pending_target = Some(target);
        layer.pending = None; /* 尺寸又变了，之前那张白建 */
        layer.pending_since = Instant::now();
    }
    let settle = surface_settle(layer.surf.is_some());
    if layer.pending.is_none() && layer.pending_since.elapsed() >= settle {
        match Layer::build(&layer.dcomp, &layer.device, w, h) {
            Ok(s) => {
                /* 一律先当 pending：连第一次也一样。等它画出第一帧
                再 SetContent —— 绝不让"没内容的表面"上屏。 */
                layer.pending = Some(s);
            }
            Err(e) => {
                tracing::error!("{e}");
                layer.pending_target = None;
            }
        }
    }
}

/// 这一拍的出图结果。
struct Drew {
    /// 合成表面里有新像素，必须 Commit（Commit 才是真正提给合成器）。
    dirty: bool,
    /// 没画出来（mpv 还在准备 / 设备丢了），只用来节流日志。
    failed: bool,
    /// 刚把一张新表面换到屏幕上（也要 Commit）。
    switched: bool,
}

/// 出图：有 `pending` 就先往它上面画，画进去 + 拷进表面都成功才换屏；
/// 否则只有 `fresh`（mpv 说这一拍有新帧）才重画当前表面。
///
/// mpv 的 `render_render` 是"把当前帧画到你给的纹理"，暂停时也能出图，
/// 所以不用干等 FRAME 标志。
fn draw(layer: &mut Layer, api: Api, ctx: *mut std::ffi::c_void, fresh: bool, r_px: f32) -> Drew {
    if let Some(p) = layer.pending.as_ref() {
        let ok = render_into(api, ctx, p) && blit(&layer.ctx, p);
        if !ok {
            return Drew {
                dirty: false,
                failed: true,
                switched: false,
            };
        }
        if let Some(p) = layer.pending.take() {
            layer.activate(p, r_px);
            layer.pending_target = None;
            return Drew {
                dirty: false,
                failed: false,
                switched: true,
            };
        }
        return Drew {
            dirty: false,
            failed: true,
            switched: false,
        };
    }
    if !fresh {
        return Drew {
            dirty: false,
            failed: false,
            switched: false,
        };
    }
    let ok = match layer.surf.as_ref() {
        Some(s) => render_into(api, ctx, s) && blit(&layer.ctx, s),
        None => false,
    };
    Drew {
        dirty: ok,
        failed: !ok,
        switched: false,
    }
}

// ------ 目标坐标与渲染节流 ------

type SurfaceKey = (bool, bool, i32, i32, i32, i32, Option<(u32, u32)>, bool);

#[derive(Clone, Copy)]
struct Target {
    scale: f64,
    w: u32,
    h: u32,
    x: f32,
    y: f32,
    radius: f32,
}

impl Target {
    fn new(main: isize, g: &Geom) -> Option<Self> {
        // 最小化、几何未就绪或含非有限值时跳过表面重建，保留已有有效表面。
        let (client_width, client_height) = client_size(main);
        if client_width < 24 || client_height < 24 || g.w < 24.0 || g.h < 24.0 {
            return None;
        }
        if ![g.x, g.y, g.w, g.h, g.vw, g.dpr, g.radius].iter().all(|v| v.is_finite()) {
            return None;
        }
        let scale = pixels_per_css(client_width, g.vw, g.dpr);
        if !scale.is_finite() || scale <= 0.0 {
            return None;
        }
        let (x, y, radius) = ((g.x * scale) as f32, (g.y * scale) as f32, (g.radius * scale) as f32);
        if !x.is_finite() || !y.is_finite() || !radius.is_finite() {
            return None;
        }
        Some(Self {
            scale,
            w: ((g.w * scale).round() as i64).clamp(2, 16384) as u32,
            h: ((g.h * scale).round() as i64).clamp(2, 16384) as u32,
            x,
            y,
            radius,
        })
    }
}

/// 小窗 CSS→物理缩放：与页面 devicePixelRatio 同源，异常时回落窗口 DPI。
fn mini_scale(hwnd: isize) -> f64 {
    let mut scale = css_px_scale();
    if !(0.5..=4.0).contains(&scale) {
        scale = dpi_scale(hwnd);
    }
    scale
}

/// 小窗态几何：小窗客户区铺满（0,0 起），圆角 14 逻辑 px。
/// 返回 (Geom, 客户区物理宽高)；客户区过小（最小化/未建好）返回 None。
fn mini_geom(hwnd: isize) -> Option<(Geom, (i32, i32))> {
    let (cw, ch) = client_size(hwnd);
    if cw < 24 || ch < 24 {
        return None;
    }
    let scale = mini_scale(hwnd);
    let w = cw as f64 / scale;
    let h = ch as f64 / scale;
    Some((
        Geom {
            x: 0.0,
            y: 0.0,
            w,
            h,
            dpr: scale,
            vw: w,
            vh: h,
            radius: 14.0,
        },
        (cw, ch),
    ))
}

/// 优先使用客户区物理宽度与页面视口宽度之比；缺少视口时才采用有效 DPR。
fn pixels_per_css(client_width: i32, viewport_width: f64, dpr: f64) -> f64 {
    if viewport_width > 10.0 {
        client_width as f64 / viewport_width
    } else if (0.5..=4.0).contains(&dpr) {
        dpr
    } else {
        1.0
    }
}

struct RenderPace {
    last_log: Instant,
    last_error: Option<Instant>,
}

impl RenderPace {
    fn new() -> Self {
        Self {
            last_log: Instant::now(),
            last_error: None,
        }
    }

    /// 返回（是否需要 Commit，是否向 mpv 报告 swap）。
    fn draw(
        &mut self,
        layer: &mut Layer,
        api: Api,
        ctx: *mut std::ffi::c_void,
        target: Target,
    ) -> (bool, bool) {
        let flags = unsafe { (api.render_update)(ctx) };
        let fresh = flags & mh_mpv::RENDER_UPDATE_FRAME != 0;
        let drew = draw(layer, api, ctx, fresh, target.radius);
        if drew.failed
            && self
                .last_error
                .map(|at| at.elapsed() >= Duration::from_secs(2))
                .unwrap_or(true)
        {
            self.last_error = Some(Instant::now());
            tracing::warn!(
                "mpv 这一拍没画出内容（目标 {}x{}，当前表面 {:?}）",
                target.w,
                target.h,
                layer.surf.as_ref().map(|s| (s.w, s.h))
            );
        }
        (drew.dirty || drew.switched, drew.dirty || drew.switched)
    }
}

fn log_surface_state(
    layer: &Layer,
    g: &Geom,
    want: bool,
    mini: bool,
    last: &mut Option<SurfaceKey>,
) {
    let key = (
        mini,
        want,
        g.x.round() as i32,
        g.y.round() as i32,
        g.w.round() as i32,
        g.h.round() as i32,
        layer.surf.as_ref().map(|s| (s.w, s.h)),
        layer.shown,
    );
    if *last == Some(key) {
        return;
    }
    // 可见性迁移 / 切目标强制落盘；连续几何变化由 log_line 节流。
    let force = last
        .map(|old| old.0 != key.0 || old.1 != key.1 || old.7 != key.7)
        .unwrap_or(true);
    *last = Some(key);
    let off = layer.offset.map(|(x, y)| format!("{x:.0},{y:.0}")).unwrap_or_else(|| "-,-".into());
    log_line(
        &format!(
            "tgt={} want={want} css={:.0}x{:.0}@{:.0},{:.0} dpr={:.2} vw={:.0} surf={} off=({off}) shown={} back={}",
            if mini { "mini" } else { "main" },
            g.w, g.h, g.x, g.y, g.dpr, g.vw,
            layer.surf.as_ref().map(|s| format!("{}x{}", s.w, s.h)).unwrap_or_else(|| "-".into()),
            layer.shown, layer.back_shown
        ),
        force,
    );
}

/// 拉伸旧表面覆盖目标矩形，直到新表面的第一帧准备好。
fn fit_surface(layer: &mut Layer, target: Target) -> bool {
    let Some((sw, sh)) = layer.surf.as_ref().map(|s| (s.w, s.h)) else {
        return false;
    };
    let mut dirty = layer.set_stretch(
        target.w as f32 / sw.max(1) as f32,
        target.h as f32 / sh.max(1) as f32,
    );
    let clip_radius = target.radius * (sw.max(1) as f32 / target.w as f32);
    dirty |= layer.clip_fit(sw, sh, clip_radius);
    dirty
}

/// 加载/换集隐藏期间离屏预绘第一帧：不挂到视觉层（保持三点加载态），
/// 但提前把新集首帧画进表面并通知 preroll 放行，消除 2.5 秒首帧死锁与旧帧残留。
fn predraw_first_frame(
    layer: &mut Layer,
    api: Api,
    ctx: *mut std::ffi::c_void,
    active: isize,
    g: &Geom,
) {
    if g.w < 24.0 || g.h < 24.0 || !crate::player::preroll::needs_first_frame() {
        return;
    }
    let Some(target) = Target::new(active, g) else {
        return;
    };
    ensure_surface(layer, target.w, target.h);
    let flags = unsafe { (api.render_update)(ctx) };
    let fresh = flags & mh_mpv::RENDER_UPDATE_FRAME != 0;
    let mut drew = false;
    if let Some(p) = layer.pending.as_ref() {
        if render_into(api, ctx, p) && blit(&layer.ctx, p) {
            if let Some(p) = layer.pending.take() {
                let (w, h) = (p.w, p.h);
                layer.surf = Some(p);
                layer.pending_target = None;
                layer.set_stretch(1.0, 1.0);
                layer.clip_key = (0, 0, 0.0);
                layer.clip_fit(w, h, target.radius);
                drew = true;
            }
        }
    } else if fresh {
        if let Some(s) = layer.surf.as_ref() {
            drew = render_into(api, ctx, s) && blit(&layer.ctx, s);
        }
    }
    if drew {
        unsafe { (api.render_report_swap)(ctx) };
        crate::player::preroll::on_frame_ready();
    }
}

// ------ 渲染主循环与设备重建 ------

const MAX_DEV_LOST_RETRIES: u32 = 5;

fn recover_device_lost(
    main: isize,
    layer: &mut Layer,
    device_lost: windows58::core::Result<()>,
    saved_api: &mut Option<Api>,
    retries: &mut u32,
) -> bool {
    if let Err(reason) = device_lost {
        *retries += 1;
        tracing::warn!(error = %reason, retry = *retries, "D3D11 设备丢失，正在重建");
        if let Some(old) = LINK.lock().unwrap_or_else(|e| e.into_inner()).take() {
            unsafe {
                (old.api.render_set_update_callback)(old.ctx, None, std::ptr::null_mut());
                (old.api.render_free)(old.ctx);
            }
            *saved_api = Some(old.api);
        }
        match Layer::new(main) {
            Ok(new_layer) => {
                *DEVICE.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(DeviceSend(new_layer.device.clone()));
                *layer = new_layer;
            }
            Err(e) => {
                tracing::error!(error = %e, retry = *retries, "D3D11 设备重建失败");
                if *retries >= MAX_DEV_LOST_RETRIES {
                    tracing::error!(retries = *retries, "D3D11 设备重建重试已耗尽，停止重试渲染");
                    return true;
                }
                std::thread::sleep(Duration::from_millis(250));
                return false;
            }
        }
    } else {
        *retries += 1;
        tracing::warn!(retry = *retries, "mpv 渲染上下文尚未恢复，正在重试绑定");
    }

    let mpv_ptr = MPV_HANDLE.load(Ordering::SeqCst) as *mut std::ffi::c_void;
    let Some(api) = *saved_api else {
        *retries = 0;
        return false;
    };
    if mpv_ptr.is_null() {
        *saved_api = None;
        *retries = 0;
        return false;
    }
    match create_render_ctx(api, mpv_ptr, &layer.device) {
        Ok(new_ctx) => {
            *LINK.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(MpvHandle { api, ctx: new_ctx });
            *saved_api = None;
            *retries = 0;
        }
        Err(e) => {
            tracing::error!(error = %e, retry = *retries, "重建 mpv 渲染上下文失败");
            if *retries >= MAX_DEV_LOST_RETRIES {
                tracing::error!(retries = *retries, "D3D11 渲染上下文重建重试已耗尽，停止重试渲染");
                return true;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    false
}

/// 当前要绑定到的目标 HWND：页面请求的小窗优先，0 回落主窗。
fn requested_target(main: isize) -> isize {
    let t = TARGET_HWND.load(Ordering::SeqCst);
    if t != 0 { t } else { main }
}

/// 当前这一拍实际绑定的目标几何：小窗读客户区铺满，主窗读页面报的 GEOM。
fn active_geom(active: isize, main: isize) -> Geom {
    if active != main {
        mini_geom(active)
            .map(|(g, _)| g)
            .unwrap_or(Geom { radius: 14.0, ..Default::default() })
    } else {
        *GEOM.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 小窗背衬：铺满小窗客户区、裁 14 逻辑 px 圆角，垫在视频下面。
/// 载入中/首帧未到时它就是小窗的黑色底（与主播放器初始 `#07090c` 同源），
/// 画面出来后继续垫在下方，不再切回主窗背衬或留透明洞。
fn backdrop_for(layer: &mut Layer, active: isize, is_mini: bool) -> bool {
    if is_mini {
        let (cw, ch) = client_size(active);
        if cw <= 0 || ch <= 0 {
            return layer.back_show(false);
        }
        let r = (14.0 * mini_scale(active)) as f32;
        let mut dirty = layer.back_cover(cw as u32, ch as u32, r);
        dirty |= layer.back_show(true);
        dirty
    } else {
        backdrop(layer, active)
    }
}

fn render_loop(mut layer: Layer) {
    let main = MAIN.load(Ordering::SeqCst);
    let mut pace = RenderPace::new();
    let mut last_key = None;
    let mut dev_lost_retries = 0u32;
    let mut dev_lost_exhausted = false;
    // 跨重试保留 mpv API 表，避免某次重建失败后丢失句柄导致永久无画面。
    let mut saved_api: Option<Api> = None;

    while !STOP.load(Ordering::SeqCst) {
        if dev_lost_exhausted {
            wait_render(Duration::from_secs(5));
            continue;
        }
        let device_lost = unsafe { layer.device.GetDeviceRemovedReason() };
        let link_missing = LINK.lock().unwrap_or_else(|e| e.into_inner()).is_none();
        if device_lost.is_err() || (saved_api.is_some() && link_missing) {
            dev_lost_exhausted = recover_device_lost(
                main,
                &mut layer,
                device_lost,
                &mut saved_api,
                &mut dev_lost_retries,
            );
            continue;
        }
        /* 目标切换：只重建 target 并把根视觉层挂过去；失败时 bound_hwnd 不变，
           下面按实际绑定的目标取几何，保证画面与目标一致。 */
        let requested = requested_target(main);
        if requested != 0 && layer.bound_hwnd != requested {
            layer.bind_target(requested);
        }
        let active = layer.bound_hwnd;
        let is_mini = active != main;

        let link = *LINK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(handle) = link else {
            if backdrop_for(&mut layer, active, is_mini) {
                unsafe { layer.dcomp.Commit().ok() };
            }
            wait_render(Duration::from_millis(100));
            continue;
        };
        let (api, ctx) = (handle.api, handle.ctx);
        let g = active_geom(active, main);
        // 与页面 MIN_STAGE 共用 24 CSS px 门槛，避免半开状态留下空洞。
        let want = WANT.load(Ordering::SeqCst) && g.w >= 24.0 && g.h >= 24.0;
        log_surface_state(&layer, &g, want, is_mini, &mut last_key);

        let mut dirty = backdrop_for(&mut layer, active, is_mini);
        if !want {
            dirty |= layer.show(false);
            // 隐藏时同时移出客户区，防止任何漏发 hide 的路径留下残块。
            dirty |= layer.place(-1.0e4, -1.0e4);
            if dirty {
                unsafe { layer.dcomp.Commit().ok() };
            }
            predraw_first_frame(&mut layer, api, ctx, active, &g);
            let idle = !BACKDROP.load(Ordering::SeqCst) && !layer.shown;
            wait_render(Duration::from_millis(if idle { 100 } else { 32 }));
            continue;
        }

        let Some(target) = Target::new(active, &g) else {
            if dirty {
                unsafe { layer.dcomp.Commit().ok() };
            }
            wait_render(Duration::from_millis(100));
            continue;
        };
        ensure_surface(&mut layer, target.w, target.h);
        if pace.last_log.elapsed() >= Duration::from_secs(1) {
            pace.last_log = Instant::now();
            log_geom(
                "每秒",
                &g,
                target.scale,
                target.w,
                target.h,
                target.x,
                target.y,
                layer.scale,
                is_mini,
            );
        }
        dirty |= layer.place(target.x, target.y);
        dirty |= layer.show(true);
        dirty |= fit_surface(&mut layer, target);

        let (draw_dirty, drew_frame) = pace.draw(&mut layer, api, ctx, target);
        dirty |= draw_dirty;
        if dirty {
            unsafe { layer.dcomp.Commit().ok() };
        }
        if drew_frame {
            // 自绘上屏必须通知 mpv，视频同步才能按真实呈现计时。
            unsafe { (api.render_report_swap)(ctx) };
            crate::player::preroll::on_frame_ready();
        }
        /* pending 表面还在等稳定窗时按剩余时间短睡唤醒，不能睡满 100ms
           干等下一次鼠标移动/轮询，否则小窗缩放画面明显滞后于窗口。 */
        let wait = if layer.pending_target.is_some() && layer.pending.is_none() {
            surface_wait(layer.surf.is_some(), layer.pending_since.elapsed())
        } else {
            Duration::from_millis(100)
        };
        wait_render(wait);
    }

    unsafe {
        if let Some(h) = *LINK.lock().unwrap_or_else(|e| e.into_inner()) {
            (h.api.render_set_update_callback)(h.ctx, None, std::ptr::null_mut());
            (h.api.render_free)(h.ctx);
        }
    }
    tracing::info!("视频层已停");
}

// ------ 单元测试 ------

#[cfg(test)]
mod tests {
    use super::{pixels_per_css, surface_settle, surface_wait, SURFACE_SETTLE};

    #[test]
    fn css_scale_prefers_actual_viewport_ratio() {
        assert_eq!(pixels_per_css(1920, 1600.0, 1.8), 1.2);
    }

    #[test]
    fn css_scale_has_bounded_dpr_fallback() {
        assert_eq!(pixels_per_css(1920, 0.0, 1.5), 1.5);
        assert_eq!(pixels_per_css(1920, 0.0, 9.0), 1.0);
    }

    #[test]
    fn first_surface_has_no_settle_wait() {
        assert_eq!(surface_settle(false), std::time::Duration::ZERO);
        assert_eq!(surface_settle(true), SURFACE_SETTLE);
        assert_eq!(SURFACE_SETTLE, std::time::Duration::from_millis(64));
    }

    #[test]
    fn pending_wait_uses_remaining_settle_time() {
        let elapsed = std::time::Duration::from_millis(20);
        assert_eq!(SURFACE_SETTLE - elapsed, surface_wait(true, elapsed));
        assert_eq!(std::time::Duration::from_millis(1), surface_wait(true, SURFACE_SETTLE));
    }
}
