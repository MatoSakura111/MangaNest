//! MangaNest 桌面壳。
//!
//! 启动顺序（每一步都有理由，别调换）：
//! 1. 定位 `web/`、`data/`，读 `config.json`
//! 2. 起 Rust HTTP 层（静态文件 + 全部 `/api/*` + 宿主桥）
//! 3. 建 Tauri 窗口，**URL 指向 `http://127.0.0.1:<port>/`**
//!    —— 不是资源协议，否则前端所有相对路径都会 404
//! 4. 进事件循环
//!
//! `--no-window` 只起第 2 步（给 golden 测试/排障用）。
//!
//! 发布包不带外部脚本运行时；未实现的端点由 HTTP 层回 `ok:false 本版未实现`，不许回 404。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host_impl;
mod libmpv;
mod memory_policy;
mod mini_window;
mod pick_folder;
mod update_host;
mod player;
mod player_dock;
mod video_surface;
mod win_curtain;
mod win_frame;
mod win_resize;
mod win_state;

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

use mh_core::store::Store;
use mh_server::host::NullHost;
use mh_server::port::{bind_preferred, DEFAULT_PORT, PORT_SPAN};
use mh_server::state::{open_store, resolve_dirs, AppState};

#[derive(Clone, Debug)]
struct Cli {
    web: Option<PathBuf>,
    data: Option<PathBuf>,
    port: u16,
    no_window: bool,
    /// `--multi`：跳过多实例检查（验证 / 双开用，正常启动别加）
    multi: bool,
}

impl Default for Cli {
    fn default() -> Self {
        Self {
            web: None,
            data: None,
            port: DEFAULT_PORT,
            no_window: false,
            multi: false,
        }
    }
}

impl Cli {
    fn parse() -> Self {
        let mut c = Cli::default();
        let mut it = std::env::args().skip(1);
        while let Some(a) = it.next() {
            match a.as_str() {
                "--web" => c.web = it.next().map(PathBuf::from),
                "--data" => c.data = it.next().map(PathBuf::from),
                "--port" => {
                    c.port = it.next().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_PORT)
                }
                "--no-window" => c.no_window = true,
                "--multi" => c.multi = true,
                _ => {}
            }
        }
        c
    }
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}


fn init_log() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,manganest=debug,mh_server=debug".into()),
        )
        .init();
}

const CRASH_LOG_MAX_BYTES: u64 = 32 * 1024;
const CRASH_PAYLOAD_MAX_BYTES: usize = 2048;

fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn short_source_path(file: &str) -> &str {
    if let Some(i) = file.find("desktop/").or_else(|| file.find("desktop\\")) {
        &file[i..]
    } else if let Some(i) = file.find("src/").or_else(|| file.find("src\\")) {
        &file[i..]
    } else {
        file.rsplit(['/', '\\']).next().unwrap_or(file)
    }
}

// 写入有界崩溃记录并保留原 panic hook；任何 IO 错误静默忽略，绝不在 hook 内二次 panic。
fn install_panic_hook(data_dir: PathBuf) {
    let prev = std::panic::take_hook();
    let log_path = data_dir.join("crash-last.log");
    std::panic::set_hook(Box::new(move |info| {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            use std::io::Write;
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let cur = std::thread::current();
            let thread = cur.name().unwrap_or("<unnamed>");
            let raw_payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                *s
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.as_str()
            } else {
                "<non-string payload>"
            };
            let payload = truncate_utf8(raw_payload, CRASH_PAYLOAD_MAX_BYTES);
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", short_source_path(l.file()), l.line(), l.column()))
                .unwrap_or_else(|| "<unknown>".to_string());
            let entry = format!(
                "ts={ts} version={} thread={thread} location={loc} payload={payload:?}\n",
                env!("CARGO_PKG_VERSION")
            );
            let append = std::fs::metadata(&log_path)
                .map(|m| m.len().saturating_add(entry.len() as u64) <= CRASH_LOG_MAX_BYTES)
                .unwrap_or(false);
            let mut opts = std::fs::OpenOptions::new();
            opts.create(true).write(true);
            if append {
                opts.append(true);
            } else {
                opts.truncate(true);
            }
            if let Ok(mut f) = opts.open(&log_path) {
                let _ = f.write_all(entry.as_bytes());
                let _ = f.flush();
            }
        }));
        prev(info);
    }));
}

/// 起 HTTP 层，返回实际端口。
///
/// HTTP 层跑在 Tauri 已有的多线程 tokio runtime（`tauri::async_runtime`）上，
/// 不再自建独立线程 + 独立 runtime；主线程只通过 mpsc 同步拿 bind 结果。
fn spawn_server(
    web: PathBuf,
    data: PathBuf,
    host: Arc<dyn mh_server::host::HostOps>,
    store: Arc<Store>,
    preferred: u16,
) -> Option<(u16, Arc<AppState>)> {
    let (tx, rx) = mpsc::channel::<Result<(u16, Arc<AppState>), String>>();
    tauri::async_runtime::spawn(async move {
        let state = AppState::with_store(
            web,
            data,
            host,
            store,
            mh_server::auth::Auth::disabled(),
        );
        match bind_preferred(preferred, PORT_SPAN).await {
            Ok((listener, port)) => {
                let _ = tx.send(Ok((port, Arc::clone(&state))));
                if let Err(e) = mh_server::serve(state, listener).await {
                    tracing::error!(error = %e, "HTTP 服务退出");
                }
            }
            Err(e) => {
                let _ = tx.send(Err(format!("{e}")));
            }
        }
    });

    match rx.recv_timeout(Duration::from_secs(15)) {
        Ok(Ok(res)) => Some(res),
        Ok(Err(e)) => {
            tracing::error!(error = %e, "HTTP 层起不来");
            None
        }
        Err(e) => {
            tracing::error!(error = %e, "等 HTTP 层超时");
            None
        }
    }
}

/// 无窗口模式：起服务后阻塞（Ctrl+C 退出）。给 golden/排障用。
fn run_headless(web: PathBuf, data: PathBuf, port: u16) -> ! {
    let store = open_store(&data);
    let Some((p, _)) = spawn_server(
        web.clone(),
        data.clone(),
        Arc::new(NullHost),
        store,
        port,
    ) else {
        eprintln!("HTTP 层没起来");
        std::process::exit(1);
    };
    println!("LISTEN http://127.0.0.1:{p}/");
    println!("WEB    {}", web.display());
    println!("DATA   {}", data.display());
    loop {
        std::thread::sleep(Duration::from_secs(3600));
    }
}

/// 建主窗口。
///
/// ⚠ 关键：URL 指向本地 HTTP，**不是**资源协议。
/// 否则前端 145 个相对路径 fetch 全部 404。
fn on_close_requested(
    ev_win: &tauri::WebviewWindow,
    ev_store: &mh_core::store::Store,
    ev_state: &std::sync::Arc<mh_server::state::AppState>,
) {
    static ONCE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let restored = ev_store.is_restored_pending_restart();
    if !restored {
        /* 关窗前先记一次几何（必须在 hide 之前，hide 后窗口状态不可靠）。 */
        crate::win_state::save(ev_win, ev_store, true);
    }
    /* 立即隐藏主窗，让用户体感毫秒级秒退；后续收尾在不可见状态下完成。 */
    let _ = ev_win.hide();
    if !ONCE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        if !restored {
            crate::player::save_volume(ev_store);
        }
        /* 小窗先收尾再停视频层：否则主窗关闭后小窗还留着白块/残影。 */
        crate::mini_window::destroy_if_any(ev_win.app_handle());
        crate::video_surface::stop();
        crate::player::close();
        if !restored {
            mh_server::sync_api::flush_on_exit_blocking(ev_state);
        }
    }
}

fn make_window(
    app: &tauri::App,
    port: u16,
    w: u32,
    h: u32,
    maxed: bool,
    store: Arc<Store>,
    app_state: Arc<AppState>,
) -> Result<(), Box<dyn std::error::Error>> {
    /* 配置里的 start_size 是**逻辑像素**；在 150% 缩放的屏幕上 1280×860 会变成
       1920×1290 物理像素，比 1707×960 的屏幕还宽 —— 窗口右半边连同三颗标题栏
       按钮一起跑到屏幕外（2026-11-23 真机截图确认）。这里按显示器工作区
       （已扣任务栏）的逻辑尺寸再夹一次。 */
    let (mut ww, mut hh) = (w as f64, h as f64);
    let (mut min_w, mut min_h) = (
        mh_core::store::MIN_W as f64,
        mh_core::store::MIN_H as f64,
    );
    if let Some((avail_w, avail_h)) = {
        let mons = app.available_monitors().unwrap_or_default();
        player_dock::smallest_work_area(&mons)
    } {
        let cap_w = (avail_w - 24.0).max(800.0);
        let cap_h = (avail_h - 24.0).max(520.0);
        ww = ww.min(cap_w);
        hh = hh.min(cap_h);
        /* 最小尺寸只受**工作区**限制，不受"当前窗口多大"限制。
           以前写的是 `min_w.min(ww)` —— 用户曾经把窗口拉到 900 宽、winGeom
           存下来，之后每次启动最小宽度就永远被压到 900，新的 1163 形同虚设
           （2026-11-24 定最小尺寸时发现的）。 */
        min_w = min_w.min(cap_w);
        min_h = min_h.min(cap_h);
    }

    let url: tauri::Url = format!("http://127.0.0.1:{port}/").parse()?;
    let win = WebviewWindowBuilder::new(app, host_impl::MAIN, WebviewUrl::External(url))
        .additional_browser_args(&browser_args())
        .title("MangaNest")
        .inner_size(ww, hh)
        .min_inner_size(min_w, min_h)
        // 无边框 + 无阴影：现版两个坑，改成 true 会整窗全黑
        .decorations(false)
        .shadow(false)
        .resizable(true)
        /* B1 透明叠加（2026-11-24）：WebView2 背景设成 (0,0,0,0)，
           页面 `.pdstage` 留空的像素透出下面那块原生视频窗。
           页面根节点有 `background:var(--bg)`，所以非播放器区域仍是不透明的。 */
        .transparent(true)
        .center()
        .build()?;

    /* 拖放必须由宿主接：WebView2 不会把 Explorer 拖进来的**绝对路径**交给网页。
       Tauri 在 Windows 上用 OLE 注册拖放，`DragDropEvent` 直接给我们 PathBuf。
       入队后由前端 1.5s 轮询 `mh_take_drop` 取走并复制进库 —— 复制在 HTTP
       blocking 线程里做，窗口线程只入队，不卡动画。 */
    let ev_win = win.clone();
    let ev_store = store.clone();
    let ev_state = app_state.clone();
    win.on_window_event(move |event| {
        match event {
            /* 关窗先把视频层和 mpv 停掉。
               截图：播着直接退软件，屏幕上会留一块播放器大小的白矩形
               （以前的独立视频窗是系统 STATIC 类，mpv 一停画就按白底刷子重绘，
               要等进程退完才消失）。现在视频是主窗的一块合成内容，
               先停掉就跟着窗口一起消失，不存在"残留窗口"。 */
            tauri::WindowEvent::CloseRequested { .. } => {
                on_close_requested(&ev_win, &ev_store, &ev_state);
            }
            /* 焦点变化 → memory_policy：回焦立即 Normal；失焦须持续防抖且 Private 超水位才降 Low。 */
            tauri::WindowEvent::Focused(f) => crate::memory_policy::on_focus(&ev_win, *f),
            /* 拖边框 / 最大化 / 还原都走这里，700ms 节流（见 win_state）。 */
            tauri::WindowEvent::Resized(_) => {
                crate::win_state::save(&ev_win, &ev_store, false);
                /* 主窗最小化/还原联动小窗（owned 窗口系统不保证隐藏/恢复）。
                   回调里不能调 ev_win.is_minimized()（会自等主线程死锁）。 */
                crate::mini_window::on_main_resized();
            }
            tauri::WindowEvent::Moved(_) => {
                crate::win_state::save(&ev_win, &ev_store, false);
            }
            /* 主窗被销毁（非 CloseRequested 路径）时同样收掉小窗。 */
            tauri::WindowEvent::Destroyed => {
                crate::mini_window::destroy_if_any(ev_win.app_handle());
            }
            tauri::WindowEvent::DragDrop(drag) => match drag {
                tauri::DragDropEvent::Enter { .. } => {
                    let _ = ev_win.eval("window.__mhDropHint && window.__mhDropHint(true)");
                }
                tauri::DragDropEvent::Leave => {
                    let _ = ev_win.eval("window.__mhDropHint && window.__mhDropHint(false)");
                }
                tauri::DragDropEvent::Drop { paths, .. } => {
                    let _ = ev_win.eval("window.__mhDropHint && window.__mhDropHint(false)");
                    mh_core::drop::enqueue(paths.clone());
                }
                _ => {}
            },
            _ => {}
        }
    });

    if let Ok(h) = win.hwnd() {
        let hwnd = h.0 as isize;
        crate::player_dock::set_main(hwnd);
        /* Win11 的 8px 圆角 + 系统边框色。必须赶在窗口第一次显示之前
           （下面 `win.show()` 就在几行后）；晚设会先闪一帧直角。 */
        crate::win_frame::round(hwnd);
    }
    /* B1 之后视频窗在 WebView2 下面，鼠标事件全部落在网页上 —— 单击/双击/
       右键/光标位置全由 player-dock.js 的 DOM 监听处理，宿主这边不再轮询、
       也不再 eval 转发。 */
    let _ = win.show();
    /* 上次是最大化退出的：先按存下来的普通尺寸建窗，再最大化。
       直接按整屏尺寸建窗的话，"还原"时会回到整屏 —— 看起来就像还原键没反应。 */
    if maxed {
        let _ = win.maximize();
    }
    Ok(())
}

/// WebView2 浏览器参数：保持硬件合成不卡顿；收敛光栅线程数、限制 JS 堆上限（256MB 防失控且避免小堆频繁 GC），
/// 关掉无用的后台服务特性（MediaRouter 投屏发现、硬件媒体键 SMTC、网页翻译），同时保留 wry 默认禁用的 3 项。
/// 必须经 `WebviewWindowBuilder::additional_browser_args` 显式传给每个窗口：wry 总会写入
/// `AdditionalBrowserArguments`（默认串），环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 只在这里作为外部覆盖拼在最前。
pub(crate) fn browser_args() -> String {
    const EXTRA: &str = "--num-raster-threads=2 --js-flags=--max-old-space-size=256 --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,MediaRouter,HardwareMediaKeyHandling,Translate";
    match std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
        Ok(cur) if !cur.trim().is_empty() => format!("{cur} {EXTRA}"),
        _ => EXTRA.to_string(),
    }
}

/// Tauri 默认 tokio 池按 CPU 核数起 worker，桌面壳 4 个足够，省空转线程栈与调度开销。
fn configure_runtime() {
    if std::env::var_os("TOKIO_WORKER_THREADS").is_none() {
        std::env::set_var("TOKIO_WORKER_THREADS", "4");
    }
}

fn main() {
    configure_runtime();
    init_log();
    let cli = Cli::parse();
    let base = exe_dir();
    let (web_default, data_default) = resolve_dirs(&base, cli.data.as_deref());
    let web = cli.web.clone().unwrap_or(web_default);
    let data = cli.data.clone().unwrap_or(data_default);

    if !web.is_dir() {
        eprintln!("web 目录不存在：{}", web.display());
        std::process::exit(2);
    }
    let _ = std::fs::create_dir_all(&data);
    install_panic_hook(data.clone());
    /* 视频层几何日志落盘：出"画面只占左上角一块"这类问题时，截图说不清是
       表面小了还是位置偏了，只有 surface/off/shown 三个数能定死。 */
    crate::video_surface::log_to(&data.join("logs"));

    if cli.no_window {
        run_headless(web, data, cli.port);
    }

    let store = open_store(&data);
    let (win_w, win_h) = store.start_size();
    let win_max = store.win_geom2().map(|g| g.maxed).unwrap_or(false);

    let (w2, d2, port2) = (web.clone(), data.clone(), cli.port);
    let multi = cli.multi;

    /* 单实例默认开着：用户从资源管理器连点两下不该开出两个库（第二个实例
       会静默抢占端口，看起来就是"资源全没了"）。
       `--multi` 是给验证/双开留的口子 —— 开发时要拿一个干净实例对着测试
       data 跑，而用户自己的实例正开着。 */
    let mut builder = tauri::Builder::default();
    if !multi {
        /* UPD-04：旧便携（MangaNest-自用版.exe）与安装版同 identifier 时，单实例插件
           会把新进程聚焦回旧进程"像没更新"；启动前先精确结束 MangaNest* 旧进程并等待。 */
        crate::update_host::kill_stale_instances();
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // 已有实例：把它的窗口提到前面（现版靠端口静默抢占，用户会看到
            // "资源全没了"；这里显式激活，行为可预期）
            if let Some(w) = app.get_webview_window(host_impl::MAIN) {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }));
    }

    let app = builder
        .setup(move |app| {
            let handle = app.handle().clone();
            let host = Arc::new(host_impl::TauriHost::new(handle, store.clone()));
            let (port, app_state) = spawn_server(w2.clone(), d2.clone(), host, store.clone(), port2)
                .ok_or_else(|| "HTTP 层启动失败".to_string())?;
            /* 小窗页面加载同源 `/mini.html`，建窗时要用实际端口。 */
            crate::mini_window::set_port(port);
            make_window(app, port, win_w, win_h, win_max, store, app_state)?;
            /* 小窗按需创建（首次进小窗才建 WebView2），启动时只登记 AppHandle，
               冷启动不再常驻第二个隐藏 renderer 进程。 */
            crate::mini_window::init(app.handle());
            /* 起播状态迁移要立刻到页面，不能等 300ms 的进度轮询。
               libmpv 不在开机预载：它静态依赖整套 FFmpeg/Vulkan/GL（38 个 DLL），
               首次播放 load_backend 惰性加载并缓存即可，避免不播视频也常驻内存。 */
            let wake_app = app.handle().clone();
            crate::libmpv::set_wake(Box::new(move || {
                let app = wake_app.clone();
                let on_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Some(w) = on_main.get_webview_window(host_impl::MAIN) {
                        let _ = w.eval("window.__mhPlayerTick && window.__mhPlayerTick()");
                    }
                });
            }));
            tracing::info!(port, "窗口已就绪");
            Ok(())
        })
        .build(tauri::generate_context!())
        /* 启动期允许 panic：配置或资源缺失时进程没有可用的窗口与事件循环，
           继续跑只会得到一个空壳。请求路径上不许有这种调用（见
           tools/rs_panic_audit.py 的统计口径）。 */
        .expect("Tauri 初始化失败（配置或资源缺失）");

    app.run(|_app, event| {
        if let tauri::RunEvent::Exit = event {
            /* 避免后台 HTTP/tokio 线程拖慢进程退出 */
            std::process::exit(0);
        }
    });
}