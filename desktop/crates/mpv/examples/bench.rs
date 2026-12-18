//! 链路级基准。
//!
//! 这是开发期示例程序，不进发布包：里面的 `unwrap` 是量测脚本的写法，
//! 不用 `tools/rs_panic_audit.py` 的「请求路径零 unwrap」口径要求它。
//!
//! 直接用 libmpv 播一集，挂 `vf=rife`，读**滤镜自报**的耗时/帧率与 mpv 的
//! `estimated-vf-fps` / `frame-drop-count`。不起窗口、不出声（`vo=null`），
//! 所以可以在任何机器上跑。
//!
//! 用法：
//! ```text
//! cargo run -p mh-mpv --example bench -- \
//!   --file "D:\path\ep.mkv" \
//!   --vf "rife=model=v4.6:workers=2:height=720" \
//!   --enhance "D:\build\enhance-run" \
//!   --seconds 15
//! ```
//!
//! `--vf` 留空 = 不插帧（基线对照）。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mh_mpv::{Backend, Filter, Player};

fn arg(name: &str) -> Option<String> {
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        if a == name {
            return it.next();
        }
        if let Some(v) = a.strip_prefix(&format!("{name}=")) {
            return Some(v.to_string());
        }
    }
    None
}

/// `rife=model=v4.6:workers=2:height=720` → Filter
fn parse_vf(s: &str) -> Option<Filter> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let (head, rest) = s.split_once('=').unwrap_or((s, ""));
    let mut f = Filter::new(head.trim());
    if head == "rife" {
        f = f.label("rife");
    }
    for kv in rest.split(':').filter(|x| !x.is_empty()) {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        let k = k.trim();
        let v = v.trim();
        if let Ok(n) = v.parse::<i64>() {
            f = f.int(k, n);
        } else {
            f = f.str(k, v);
        }
    }
    Some(f)
}

fn dll_path() -> PathBuf {
    if let Some(p) = arg("--lib") {
        return PathBuf::from(p);
    }
    if let Ok(p) = std::env::var("MH_LIBMPV") {
        return PathBuf::from(p);
    }
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("vendor")
        .join("libmpv")
        .join("libmpv-2.dll")
}

#[cfg(windows)]
fn set_dll_dir(dir: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::System::LibraryLoader::SetDllDirectoryW;
    let w: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        let _ = SetDllDirectoryW(PCWSTR(w.as_ptr()));
    }
}

/// 本进程累计 CPU 秒（user + kernel）。用来量化「插帧到底多吃 CPU」。
#[cfg(windows)]
fn cpu_seconds() -> f64 {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    unsafe {
        let (mut c, mut e, mut k, mut u) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        if GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u).is_ok() {
            let f = |ft: FILETIME| {
                (((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64) as f64 / 1e7
            };
            f(k) + f(u)
        } else {
            0.0
        }
    }
}

#[cfg(not(windows))]
fn cpu_seconds() -> f64 {
    0.0
}

/// (私有字节, 工作集) MB —— 内存排查用。
///
/// **两个都得看**：任务管理器的「内存」是工作集，被 Windows 压过会显得很小；
/// 真泄漏看 Private（= PagefileUsage，提交量），它只由分配/释放决定。
#[cfg(windows)]
fn mem_mb() -> (f64, f64) {
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let mut c = PROCESS_MEMORY_COUNTERS::default();
        c.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb).is_ok() {
            (
                c.PagefileUsage as f64 / 1048576.0,
                c.WorkingSetSize as f64 / 1048576.0,
            )
        } else {
            (0.0, 0.0)
        }
    }
}

#[cfg(not(windows))]
fn mem_mb() -> (f64, f64) {
    (0.0, 0.0)
}

/// 内存采样：每 `--mem-every` 秒一行；`--off-at` 到点把 vf 摘掉，
/// 专门量「关掉插帧后到底还不还内存」；末尾给一张对照表。
struct MemProbe {
    every: f64,
    off_at: f64,
    off_done: bool,
    last: Instant,
    rows: Vec<(f64, f64, f64)>, // (时刻, 私有, 工作集)
}

impl MemProbe {
    fn new() -> Self {
        let off_at = arg("--off-at").and_then(|s| s.parse().ok()).unwrap_or(-1.0);
        let every = arg("--mem-every").and_then(|s| s.parse().ok()).unwrap_or(1.0);
        MemProbe {
            every: if every > 0.0 { every } else { 1.0 },
            off_at,
            off_done: off_at < 0.0,
            last: Instant::now(),
            rows: Vec::new(),
        }
    }

    fn tick(&mut self, p: &Player, elapsed: f64) {
        // 用 set_vf(&[])（整条链归零）而不是 vf remove <label>：
        // 前者会让 mpv 直接销毁滤镜图 —— 正是用户点「关插帧」的路径。
        if !self.off_done && elapsed >= self.off_at {
            self.off_done = true;
            let (pv, ws) = mem_mb();
            match p.clear_vf() {
                Ok(()) => println!(
                    "[off] t={:.0}s 已摘掉 vf（此刻 私有={pv:.0} 工作集={ws:.0} MB）",
                    self.off_at
                ),
                Err(e) => println!("[off] 摘 vf 失败：{e}"),
            }
        }
        if self.last.elapsed().as_secs_f64() < self.every {
            return;
        }
        self.last = Instant::now();
        let (pv, ws) = mem_mb();
        self.rows.push((elapsed, pv, ws));
        println!("[mem] t={elapsed:>5.1}s  私有={pv:>7.1}  工作集={ws:>7.1} MB");
    }

    fn report(&self) {
        let Some(&first) = self.rows.first() else {
            return;
        };
        let Some(&last) = self.rows.last() else {
            return;
        };
        if self.rows.len() < 2 || last.0 <= first.0 + 1.0 {
            return;
        }
        println!("---- 内存（私有 / 工作集，MB）----");
        println!("起        {:>8.1} / {:>8.1}   t={:.1}s", first.1, first.2, first.0);
        let rate = |a: (f64, f64, f64), b: (f64, f64, f64)| (b.1 - a.1) / ((b.0 - a.0) / 60.0);
        let gate = if self.off_at > 0.0 {
            self.rows.iter().filter(|r| r.0 <= self.off_at).next_back().copied()
        } else {
            None
        };
        match gate {
            Some(g) if g.0 > first.0 + 1.0 => {
                println!(
                    "关vf前    {:>8.1} / {:>8.1}   t={:.1}s   （{:.0} MB/分）",
                    g.1,
                    g.2,
                    g.0,
                    rate(first, g)
                );
                println!("关vf后    {:>8.1} / {:>8.1}   t={:.1}s", last.1, last.2, last.0);
                println!("关掉释放  {:>8.1} / {:>8.1}   （负=已归还）", last.1 - g.1, last.2 - g.2);
            }
            _ => {
                println!(
                    "终        {:>8.1} / {:>8.1}   t={:.1}s   （{:.0} MB/分）",
                    last.1,
                    last.2,
                    last.0,
                    rate(first, last)
                );
            }
        }
    }
}

fn main() {
    let Some(file) = arg("--file") else {
        eprintln!("缺 --file <视频>");
        std::process::exit(2);
    };
    let seconds: f64 = arg("--seconds").and_then(|s| s.parse().ok()).unwrap_or(12.0);
    let vf = arg("--vf").unwrap_or_default();
    let enhance = arg("--enhance");
    let mut filter = parse_vf(&vf);
    if let (Some(f), Some(d)) = (filter.as_mut(), enhance.clone()) {
        /* 滤镜的 getenv 看不到宿主运行期 set_var（CRT 的 _environ 只在启动时读），
           所以目录必须作为参数传。 */
        *f = f.clone().str("engine-dir", &d.replace('\\', "/"));
    }
    /* 切换复现：--switch-at <秒> + --switch-vf <新参数>，模拟用户在抽屉里换档。
       切换后把 MH_RIFE_DUMP 指向新路径，抓「新 vf 实例」的中段帧。 */
    let mut switch_filter = arg("--switch-vf").and_then(|s| parse_vf(&s));
    if let (Some(f), Some(d)) = (switch_filter.as_mut(), enhance.clone()) {
        *f = f.clone().str("engine-dir", &d.replace('\\', "/"));
    }
    let switch_at: f64 = arg("--switch-at").and_then(|s| s.parse().ok()).unwrap_or(0.0);
    let switch_shot = arg("--switch-shot").unwrap_or_default();
    let mut switched = false;

    let dll = dll_path();
    if !dll.is_file() {
        eprintln!("找不到 libmpv：{}", dll.display());
        std::process::exit(2);
    }
    #[cfg(windows)]
    if let Some(dir) = dll.parent() {
        set_dll_dir(dir);
    }

    let backend = Arc::new(Backend::load(&dll).expect("加载 libmpv"));
    /* 默认 vo=null 只量滤镜；量 Anime4K 这类渲染期着色器时用 --vo=gpu-next
       并配 --glsl/--geom，否则 VO 根本不跑。 */
    let vo = arg("--vo").unwrap_or_else(|| "null".to_string());
    let mut opts = vec![
        ("config".to_string(), "no".to_string()),
        ("terminal".to_string(), "no".to_string()),
        ("msg-level".to_string(), "all=info".to_string()),
        ("vo".to_string(), vo),
        ("ao".to_string(), arg("--ao").unwrap_or_else(|| "null".to_string())),
        ("idle".to_string(), "yes".to_string()),
        ("cache".to_string(), "yes".to_string()),
        ("hr-seek".to_string(), "no".to_string()),
        ("video-sync".to_string(), arg("--vs").unwrap_or_else(|| "audio".to_string())),
    ];
    if let Some(r) = arg("--referer") {
        opts.push(("http-header-fields".to_string(), format!("Referer: {r}")));
    }
    if let Some(g) = arg("--glsl") {
        opts.push(("glsl-shaders".to_string(), g));
    }
    if let Some(g) = arg("--fbo") {
        opts.push(("fbo-format".to_string(), g));
    }
    if let Some(g) = arg("--geom") {
        opts.push(("geometry".to_string(), format!("{g}+0+0")));
        opts.push(("no-border".to_string(), "yes".to_string()));
        opts.push(("ontop".to_string(), "no".to_string()));
    }
    if let Some(s) = arg("--shot") {
        /* 让 vf_rife 在 DLL 里也能读到：排障时把中段插帧输出写成 PPM。 */
        unsafe { std::env::set_var("MH_RIFE_DUMP", &s); }
    }
    let p = Player::new(backend.clone(), &opts).expect("mpv_initialize");
    p.request_log("info");

    p.command(&["loadfile", &file, "replace"]).expect("loadfile");
    let t0 = Instant::now();
    let mut loaded = false;
    let mut applied = false;
    let mut last = Instant::now();
    let mut samples: Vec<(f64, f64, f64, u64)> = Vec::new();
    let mut meta = String::new();
    let mut src_info = String::new();
    let seek_at: f64 = arg("--seek-at").and_then(|s| s.parse().ok()).unwrap_or(0.0);
    let seek_to: f64 = arg("--seek-to").and_then(|s| s.parse().ok()).unwrap_or(0.0);
    let mut seeked = false;
    let shot = arg("--shot").unwrap_or_default();
    let shot_at: f64 = arg("--shot-at").and_then(|s| s.parse().ok()).unwrap_or(2.5);
    let mut shot_done = false;

    /* 内存排查：每秒采一次 (时刻, 私有, 工作集)。 */
    let mut probe = MemProbe::new();

    while t0.elapsed().as_secs_f64() < seconds {
        if switch_at > 0.0 && !switched && t0.elapsed().as_secs_f64() >= switch_at {
            switched = true;
            if let Some(f) = switch_filter.take() {
                match p.set_vf(std::slice::from_ref(&f)) {
                    Ok(()) => println!("[switch] {}", f.to_arg()),
                    Err(e) => println!("[switch] 失败：{e}"),
                }
                if !switch_shot.is_empty() {
                    unsafe { std::env::set_var("MH_RIFE_DUMP", &switch_shot); }
                }
            }
        }
        if !shot.is_empty() && !shot_done && t0.elapsed().as_secs_f64() >= shot_at {
            shot_done = true;
            match p.command(&["screenshot-to-file", &shot, "video"]) {
                Ok(()) => println!("[shot] {shot}"),
                Err(e) => println!("[shot] 失败：{e}"),
            }
        }
        if let Some(ev) = p.wait_event(0.2) {
            if ev.event_id == mh_mpv::MPV_EVENT_FILE_LOADED && !loaded {
                loaded = true;
                if let Some(f) = filter.take() {
                    match p.set_vf(std::slice::from_ref(&f)) {
                        Ok(()) => println!("[vf] 已挂上（node）：{}", f.to_arg()),
                        Err(e) => {
                            println!("[vf] node 失败：{e}；改走 vf add");
                            match p.command(&["vf", "add", &f.to_arg()]) {
                                Ok(()) => println!("[vf] 已挂上（command）：{}", f.to_arg()),
                                Err(e2) => println!("[vf] command 也失败：{e2}"),
                            }
                        }
                    }
                    applied = true;
                }
            }
            if ev.event_id == mh_mpv::MPV_EVENT_END_FILE {
                println!("[end] 文件结束");
                break;
            }
            if ev.event_id == mh_mpv::MPV_EVENT_LOG_MESSAGE && !ev.data.is_null() {
                let lm = unsafe { &*(ev.data as *const mh_mpv::MpvEventLogMessage) };
                let s = |p: *const std::ffi::c_char| -> String {
                    if p.is_null() {
                        String::new()
                    } else {
                        unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().to_string()
                    }
                };
                let text = s(lm.text);
                if text.contains("rife")
                    || text.contains("RIFE")
                    || text.contains("filter")
                    || text.contains("已出")
                    || text.contains("工作分辨率")
                    || text.contains("creenshot")
                {
                    println!("[log:{}] {}", s(lm.level), text.trim_end());
                }
            }
        }
        if last.elapsed() >= Duration::from_millis(500) {
            last = Instant::now();
            if seek_at > 0.0 && !seeked && t0.elapsed().as_secs_f64() >= seek_at {
                let to = format!("{seek_to:.3}");
                let _ = p.command(&["seek", &to, "absolute"]);
                seeked = true;
                println!("[seek] -> {seek_to:.1}s（验证 reset 后统计窗口）");
            }
            let fps = p.get_double("estimated-vf-fps").unwrap_or(0.0);
            let drops = p.get_i64("frame-drop-count").unwrap_or(0);
            let pos = p.get_double("time-pos").unwrap_or(0.0);
            samples.push((t0.elapsed().as_secs_f64(), pos, fps, drops as u64));
            if std::env::var_os("MH_BENCH_SAMPLES").is_some() {
                println!(
                    "[sample] t={:.1} pos={:.2} fps={:.2} drops={drops}",
                    t0.elapsed().as_secs_f64(),
                    pos,
                    fps
                );
            }
            if let Some(m) = p.get_node("vf-metadata/rife") {
                let num = |k: &str| m.get(k).and_then(mh_mpv::NodeVal::as_f64).unwrap_or(0.0);
                let txt = |k: &str| {
                    m.get(k).and_then(mh_mpv::NodeVal::as_str).unwrap_or("").to_string()
                };
                meta = format!(
                    "ms={:.1} fps={:.1} model={} workers={:.0} frames={:.0} skips={:.0}+{:.0} status={}",
                    num("ms"),
                    num("fps"),
                    txt("model"),
                    num("workers"),
                    num("frames"),
                    num("skip-frames"),
                    num("auto-skips"),
                    txt("status")
                );
            }
            src_info = format!(
                "source    {}x{} (params {}x{}) fmt={} interlaced={}",
                p.get_i64("width").unwrap_or(0),
                p.get_i64("height").unwrap_or(0),
                p.get_i64("video-params/w").unwrap_or(0),
                p.get_i64("video-params/h").unwrap_or(0),
                p.get_string("video-params/pixelformat").unwrap_or_default(),
                p.get_node("video-frame-info")
                    .map(|m| m.get("interlaced").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.5)
                    .unwrap_or(false)
            );
        }
        probe.tick(&p, t0.elapsed().as_secs_f64());
    }

    let (pos, fps, drops) = samples
        .last()
        .map(|s| (s.1, s.2, s.3))
        .unwrap_or((0.0, 0.0, 0));
    let wall = t0.elapsed().as_secs_f64();
    /* 稳态（最后 5s）：启动时的 shader 编译 / 管线预热会虚增丢帧和拉低推进倍速，
       只有稳态数据能判断「能不能跑满」。 */
    let steady = samples
        .iter()
        .rev()
        .find(|s| s.0 <= wall - 5.0)
        .map(|a| {
            let b = samples.last().unwrap();
            let secs = (b.0 - a.0).max(0.001);
            ((b.1 - a.1) / secs, b.3.saturating_sub(a.3), b.2)
        });
    let cpu = cpu_seconds();
    println!("---- 结果 ----");
    println!("file      {file}");
    println!("vf        {}", if vf.is_empty() { "(off)" } else { &vf });
    println!("applied   {applied}");
    println!("wall      {wall:.1}s   pos {pos:.1}s   推进 {:.2}×", pos / wall.max(0.001));
    println!(
        "display   fps {:.3}  video-sync {}",
        p.get_double("display-fps").unwrap_or(0.0),
        arg("--vs").unwrap_or_else(|| "audio".into())
    );
    println!("cpu       {cpu:.1}s（{:.2} 核，{:.0}% 单核）", cpu / wall.max(0.001), cpu / wall.max(0.001) * 100.0);
    println!("vf-fps    {fps:.3}");
    println!("drops     {drops}");
    if !src_info.is_empty() {
        println!("{src_info}");
    }
    if let Some((adv, d, f)) = steady {
        println!("steady    推进 {adv:.2}×  丢帧 {d}/5s  vf-fps {f:.2}");
    }
    if !meta.is_empty() {
        println!("rife      {meta}");
    } else {
        println!("rife      (没有 vf-metadata/rife)");
    }
    if let Some(s) = p.get_string("vf") {
        println!("vf-prop   {s}");
    }
    for label in ["rife", "rife.00"] {
        if let Some(m) = p.get_node(&format!("vf-metadata/{label}")) {
            println!("meta[{label}] {m:?}");
        }
    }
    probe.report();

    let _ = p.command(&["quit"]);
    std::thread::sleep(Duration::from_millis(100));
    p.terminate();
}
