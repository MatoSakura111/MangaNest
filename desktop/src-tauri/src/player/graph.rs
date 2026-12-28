//! `graph::plan` —— 纯函数，决定这一集挂什么。
//!
//! 输入：片源参数、用户档位、屏幕能力、已装引擎/模型。
//! 输出：vf 链、工作高度、目标帧率、同步模式、是否跑得满。
//!
//! 这里**不做任何 IO**：不读配置、不探文件、不碰 mpv。所有"有没有装"都由
//! 调用方算好放进 [`Caps`]，这样规则可以被单测钉死。
//!
//! 数据来源：
//!
//! | 源 | 工作档 | 每 job | 输出吞吐 | 相对 47.95fps |
//! |---|---|---|---|---|
//! | 1080p | 720 | 36.5 ms | 55 fps | 1.15× |
//! | 1080p | 1080 | 83 ms | 24 fps | 0.50× |
//! | 4K | 720 | 53 ms | 37 fps | 0.77× |
//!
//! 吞吐 = `2 worker × 1000 / 每job毫秒`（两个 job 在 CPU 转换 / GPU 推理上重叠）。
//! 成本表不是拟合出来的 a·pixels+b —— 实测点本身就不支持线性（4K 源多出来的是
//! 一次性缩放），直接按档位查表更诚实。

use mh_mpv::Filter;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Off,
    Rife,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Engine {
    /// libmpv 原生 `vf_rife` + `mh_rife_*.dll`
    Native,
}

/// `vf_rife` 的引擎后端。ncnn 是基础包（Vulkan / CPU），ov 是 Intel 增量包，
/// rs 是 i 卡 Rust 引擎（`mh_rife_rs.dll`，DirectML 推理）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    Ncnn,
    OpenVino,
    /// CPU 档专用：`mh_rife_mvt.dll`（VapourSynth C API + mvtools 块匹配，纯 C 实现）
    Mvt,
    /// i 卡 Rust 引擎：同一个 C ABI，内部走 ONNX Runtime + DirectML。
    Rs,
}

impl Backend {
    /// 传给滤镜 `engine=` 的值（对应 `mh_rife_<name>.dll`）。
    pub fn name(self) -> &'static str {
        match self {
            Backend::Ncnn => "ncnn",
            Backend::OpenVino => "ov",
            Backend::Mvt => "mvt",
            Backend::Rs => "rs",
        }
    }
}

/// 用户对后端的选择（高级设置里可覆盖）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackendChoice {
    Auto,
    Ncnn,
    OpenVino,
    Rs,
}

impl BackendChoice {
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "ncnn" | "vulkan" => BackendChoice::Ncnn,
            "ov" | "openvino" | "intel" => BackendChoice::OpenVino,
            "rs" | "rust" | "dml" | "directml" => BackendChoice::Rs,
            _ => BackendChoice::Auto,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Model {
    V46,
    V4,
    V412Lite,
    V412,
    V422Lite,
    V425,
    V426,
}

impl Model {
    pub fn name(self) -> &'static str {
        match self {
            Model::V46 => "v4.6",
            Model::V4 => "v4",
            Model::V412Lite => "v4.12-lite",
            Model::V412 => "v4.12",
            Model::V422Lite => "v4.22-lite",
            Model::V425 => "v4.25",
            Model::V426 => "v4.26",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        /* 插帧包里的目录名是 `rife-v4.6`（rife-ncnn-vulkan 的命名），
        配置里写的是 `v4.6`；两种都要认，否则明明装了也判 model-missing。 */
        let s = s.trim();
        let s = s.strip_prefix("rife-").unwrap_or(s);
        Some(match s {
            "v4.6" => Model::V46,
            "v4" => Model::V4,
            "v4.12-lite" => Model::V412Lite,
            "v4.12" => Model::V412,
            "v4.22-lite" => Model::V422Lite,
            "v4.25" => Model::V425,
            "v4.26" => Model::V426,
            _ => return None,
        })
    }

    /// 缺模型时的退路：先降 lite，再降最老的 lite。都没有就 off（§7.1 表）。
    pub fn fallback(self) -> [Model; 3] {
        [self, Model::V422Lite, Model::V412Lite]
    }

    /// 相对 v4.6 的算力系数（只有 v4.6/v4 有实测，其余按参数量估）。
    fn factor(self) -> f64 {
        match self {
            Model::V46 => 1.0,
            Model::V4 => 0.98,
            Model::V412Lite | Model::V422Lite => 0.72,
            Model::V412 => 1.0,
            Model::V425 | Model::V426 => 1.08,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sync {
    /// 有余量：视频当主轴，节奏锁死（`display-resample`）
    DisplayResample,
    /// 没余量：音频当主轴，允许丢帧（`audio`）
    Audio,
}

impl Sync {
    pub fn as_mpv(self) -> &'static str {
        match self {
            Sync::DisplayResample => "display-resample",
            Sync::Audio => "audio",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    Ready,
    UserOff,
    FpsTooHigh,
    EnhanceMissing,
    ModelMissing,
    GpuTooSlow,
    NoVideo,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::Ready => "ready",
            Reason::UserOff => "off",
            Reason::FpsTooHigh => "fps>=50",
            Reason::EnhanceMissing => "enhance-missing",
            Reason::ModelMissing => "model-missing",
            Reason::GpuTooSlow => "gpu-too-slow",
            Reason::NoVideo => "no-video",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Source {
    pub w: u32,
    pub h: u32,
    pub fps: f64,
}

impl Default for Source {
    fn default() -> Self {
        Self {
            w: 1920,
            h: 1080,
            fps: 23.976,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Caps {
    pub display_h: u32,
    pub display_fps: f64,
    /// 已安装的引擎；`None` = 插帧包没装。
    pub engine: Option<Engine>,
    /// 引擎目录（原生滤镜的 `engine-dir` 参数）。**必须显式传**：
    /// 滤镜里的 `getenv("MH_ENHANCE_DIR")` 读不到宿主运行期 `set_var` 的值
    /// （CRT 的 `_environ` 只在进程启动时初始化，2026-11-25 链路基准实测）。
    pub engine_dir: Option<std::path::PathBuf>,
    /// 已安装的模型（扫 `models/` 目录得到）。
    pub models: Vec<Model>,

    /// DXGI 探测到的显卡厂商（0x8086 = Intel，0 = 未知）。
    pub gpu_vendor: u32,
    /// 已安装的引擎后端（ncnn / ov）。
    pub installed_backends: Vec<Backend>,

    /// 2× 目标下能接受的吞吐余量（0.95 = 留 5%）。
    pub headroom: f64,
}

impl Default for Caps {
    fn default() -> Self {
        Self {
            display_h: 1440,
            display_fps: 60.0,
            engine: None,
            engine_dir: None,
            models: vec![Model::V46],

            gpu_vendor: 0,
            installed_backends: vec![Backend::Ncnn],

            headroom: HEADROOM,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Profile {
    pub mode: Mode,
    /// 0 = 自动（min(源高, 屏幕高)）；其余按用户选的，但不放大。
    pub height: u32,
    pub model: Model,
    /// 已经拼好的 `glsl-shaders` 值（Anime4K），原样透传。
    pub glsl: Option<String>,
    pub workers: u32,
    /// CPU 插帧档：只能走 ncnn 的 CPU 路径，ov 引擎没有 CPU 后端。
    pub cpu: bool,
    pub backend_choice: BackendChoice,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            mode: Mode::Off,
            height: 0,
            model: Model::V46,
            glsl: None,
            workers: 0,
            cpu: false,
            backend_choice: BackendChoice::Auto,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Graph {
    pub mode: Mode,
    pub engine: Option<Engine>,
    /// 本集实际使用的引擎后端（vf 的 `engine=` 参数）。
    pub backend: Backend,
    /// 为什么是这个后端（ready / cpu / manual / non-intel / ov-missing /
    /// ov-model-missing / ov-failed）。前端原样显示，不自己猜。
    pub backend_reason: &'static str,
    pub model: Model,
    pub work_h: u32,
    pub target_fps: f64,
    pub sync: Sync,
    pub vf: Vec<Filter>,
    /// 引擎实例数。720p 档 1 个就够（实测 46.5fps，CPU 0.24 核）；
    /// 1080p 档才需要 2 个。多开一个实例 = 多一份显存和 GPU 争用。
    pub workers: u32,
    /// 按实测吞吐能不能跑满目标帧率。
    pub fits: bool,
    /// 预估实际倍速（1.0 = 刚好跑满）。
    pub expected_ratio: f64,
    pub reason: Reason,
    /// 已经拼好的 Anime4K 着色器链（由调用方直接写入 mpv `glsl-shaders`）。
    pub glsl: Option<String>,
}

/// 规则 2：默认工作高度 = min(源高, 屏幕高)，用户选了就不放大。
pub fn default_work_h(src: &Source, prof: &Profile, caps: &Caps) -> u32 {
    let want = if prof.height == 0 {
        src.h.min(caps.display_h.max(1))
    } else {
        prof.height
    };
    want.min(src.h).max(2)
}

/// 规则 3：目标帧率 = 源 × 2，再挑一个能整除屏幕刷新率的最近值。
///
/// 47.952 在 235Hz 上是 4.9:1，每 5 帧抖一次；47.0（235/5）是 5:1。
/// 容差 2.5%：2.03% 的偏差要能接受，否则 §7.1 的样例（235Hz → 47.0）永远不成立。
pub fn target_fps(src_fps: f64, display_fps: f64) -> f64 {
    let base = (src_fps * 2.0).max(1.0);
    if display_fps < 1.0 {
        return round3(base);
    }
    let n = (display_fps / base).round().max(1.0);
    let cand = display_fps / n;
    if (cand - base).abs() / base <= 0.025 {
        round3(cand)
    } else {
        round3(base)
    }
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// 每 job 的实测耗时（ms）。`work_h` 不是这三档时按像素面积插值。
///
/// 后端必须分开算：ncnn 走 Vulkan/CPU，1080p 每对 83ms；OpenVINO 走 XMX，
/// 同分辨率每对 40ms 左右（B570 实测：空载 32ms，挂着 Anime4K 时 42ms）。
/// 以前共用一张 ncnn 表，i 卡一开 ov 就被判成 "GpuTooSlow" → 强制 audio 同步，
/// 明明跑得动却按"跑不动"处理。
fn job_ms(work_h: u32, src_h: u32, model: Model, backend: Backend) -> f64 {
    let base = match backend {
        Backend::Mvt => match work_h {
            /* 全画质（半像素 pel=2 + 64x32 块 + 32x16 重叠），图常驻后实测：
            720p 单实例 26.7 对/秒、双实例 49；1080p 单实例 20.8、双实例 36.8、三实例 50.5。
            这里记的是多 worker 的等效单对耗时（按选定 worker 数折算）。 */
            h if h <= 720 => 20.0,
            h if h <= 1080 => 27.0,
            h if h <= 1440 => 62.0,
            _ => 62.0 * (work_h as f64 / 1440.0).powi(2),
        },
        Backend::OpenVino => match work_h {
            h if h <= 720 => 18.0,
            h if h <= 1080 => 40.0,
            h if h <= 1440 => 71.0,
            _ => 71.0 * (work_h as f64 / 1440.0).powi(2),
        },
        /* Rust / ORT-DirectML，FP16 ONNX：720p 20ms/对，1080p 46ms/对。
        1440p 还没有对应模型，按像素面积外推。 */
        Backend::Rs => match work_h {
            h if h <= 720 => 20.0,
            h if h <= 1080 => 46.0,
            h if h <= 1440 => 82.0,
            _ => 82.0 * (work_h as f64 / 1440.0).powi(2),
        },
        Backend::Ncnn => match work_h {
            h if h <= 720 => 36.5,
            h if h <= 1080 => 83.0,
            h if h <= 1440 => 166.0,
            _ => 166.0 * (work_h as f64 / 1440.0).powi(2),
        },
    };
    /* 4K 源多出来的是 CPU swscale 读 4K 再缩到工作档：实测 720p 档 36.5 → 53ms。
    只对 4K 以上加；1080p 源的 5ms 已经含在 base 里。 */
    let conv = if src_h > 1440 {
        (src_h as f64 / 2160.0) * 16.5
    } else {
        0.0
    };
    (base + conv) * model.factor()
}

/// 两个 worker 的输出吞吐（fps，已含 1 帧进 2 帧出）。
fn throughput(work_h: u32, src_h: u32, model: Model, backend: Backend) -> f64 {
    2.0 * 1000.0 / job_ms(work_h, src_h, model, backend).max(1.0)
}

/// 2× 目标下能接受的吞吐余量（0.95 = 留 5%）。
pub const HEADROOM: f64 = 0.95;

/// 建议降档：在用户可选档（1080p / 720p）中选低于当前档且
/// `throughput * headroom >= target_fps` 的最高档；全跑不满返回 0（建议关插帧）。
pub fn recommend_downgrade_work_h(
    current_work_h: u32,
    src_h: u32,
    model: Model,
    backend: Backend,
    target_fps: f64,
    headroom: f64,
) -> u32 {
    for h in [1080u32, 720u32] {
        if h < current_work_h
            && throughput(h, src_h, model, backend) * headroom >= target_fps
        {
            return h;
        }
    }
    0
}

/// 工作域宽高（与 `vf_rife.c` 的 `reinit_format` 同口径）：
/// 高按档位，宽按源比例取偶；档位不低于源高时直接用源分辨率。
pub fn work_size(src: &Source, height: u32) -> (u32, u32) {
    let mut wh = height.min(src.h).max(2);
    let mut ww = ((src.w as f64 * wh as f64 / src.h.max(1) as f64).round() as u32 + 1) & !1;
    if ww < 16 {
        ww = src.w;
    }
    if wh >= src.h {
        wh = src.h;
        ww = src.w;
    }
    (ww, wh)
}

/// 选后端：CPU 档强制 ncnn；自动模式只对 Intel 用 ov；手动覆盖优先，
/// 但缺 DLL / 缺对应分辨率 IR 时如实回退并给出原因。
fn choose_backend(prof: &Profile, caps: &Caps, _work: (u32, u32)) -> (Backend, &'static str) {
    if prof.cpu {
        /* CPU 档不再是 ncnn 的 CPU 卷积（1080p 130~200ms/对，喂不满），
        换成本机 CPU 上跑 mvtools 块匹配：720p 实测 36ms/对、27.8 对/秒。 */
        return (Backend::Mvt, "cpu-mvt");
    }
    /* i 卡 Rust 引擎：只有用户显式选了才走，缺 DLL 就如实回退 ncnn。 */
    if prof.backend_choice == BackendChoice::Rs {
        return if caps.installed_backends.contains(&Backend::Rs) {
            (Backend::Rs, "manual")
        } else {
            (Backend::Ncnn, "rs-missing")
        };
    }
    let has_ov = caps.installed_backends.contains(&Backend::OpenVino);
    /* ov 引擎会把 IR reshape 到当前工作域（2026-11-28 真机验证：1920x1080 的 IR
    reshape 到 1440x1080 后 23.9ms/对、48fps、画面正常）。只要有 ov 引擎就走
    OpenVINO，不再按 IR 尺寸回退 ncnn；IR 缺失/reshape 失败由引擎报错回退。 */
    let want_ov = match prof.backend_choice {
        BackendChoice::Ncnn => false,
        BackendChoice::OpenVino => true,
        BackendChoice::Auto => caps.gpu_vendor == 0x8086,
        /* 上面已经提前 return；这里只为穷尽枚举。 */
        BackendChoice::Rs => false,
    };
    if !want_ov {
        return (
            Backend::Ncnn,
            if prof.backend_choice == BackendChoice::Ncnn {
                "manual"
            } else {
                "non-intel"
            },
        );
    }
    if !has_ov {
        return (Backend::Ncnn, "ov-missing");
    }
    (
        Backend::OpenVino,
        if prof.backend_choice == BackendChoice::OpenVino {
            "manual"
        } else {
            "intel"
        },
    )
}

fn worker_count(prof: &Profile, chosen: u32) -> u32 {
    if prof.cpu {
        return if chosen > 900 { 3 } else { 2 };
    }
    if prof.workers != 0 {
        return prof.workers.clamp(1, 4);
    }
    if chosen <= 720 {
        1
    } else {
        2
    }
}

fn rife_filters(g: &Graph, caps: &Caps) -> Vec<Filter> {
    let mut filter = Filter::new("rife")
        .label("rife")
        .str("model", g.model.name())
        .int("workers", g.workers as i64)
        .int("threads", 4)
        .int("height", g.work_h as i64)
        .str("fp16", "yes")
        .str("cpu", "no")
        .str("engine", g.backend.name())
        .int("gpu", -1);
    if caps.engine == Some(Engine::Native) {
        if let Some(dir) = &caps.engine_dir {
            filter = filter.str("engine-dir", &filter_dir(dir));
        }
    }
    vec![filter]
}

pub fn plan(src: Source, prof: Profile, caps: Caps) -> Graph {
    let mut g = Graph {
        mode: Mode::Off,
        engine: caps.engine,
        backend: Backend::Ncnn,
        backend_reason: "off",
        model: prof.model,
        work_h: src.h,
        target_fps: src.fps,
        sync: Sync::Audio,
        vf: Vec::new(),
        workers: 1,
        fits: true,
        expected_ratio: 1.0,
        reason: Reason::UserOff,
        glsl: prof.glsl.clone(),
    };
    if src.w == 0 || src.h == 0 {
        g.reason = Reason::NoVideo;
        return g;
    }
    if prof.mode == Mode::Off {
        return g;
    }
    /* 规则 1：片源已经 ≥50fps，没有可补的帧。 */
    if src.fps >= 50.0 {
        g.reason = Reason::FpsTooHigh;
        return g;
    }
    if caps.engine.is_none() {
        g.reason = Reason::EnhanceMissing;
        return g;
    }
    /* 模型回退：选中的没装就按 lite 阶梯退，全没有就 off。
    CPU 档（mvtools）不吃 RIFE 模型，不参与这个门槛。 */
    let model = if prof.cpu {
        prof.model
    } else {
        let Some(model) = prof
            .model
            .fallback()
            .into_iter()
            .find(|m| caps.models.contains(m))
        else {
            g.reason = Reason::ModelMissing;
            return g;
        };
        model
    };

    let target = target_fps(src.fps, caps.display_fps);
    /* 选什么档位就是啥：不再偷偷按吞吐估算把「原画 / 1080p」压到 720p，
    否则会在 Anime4K 超分之前把画面缩糊；算力是否吃紧只通过 fits/reason 如实反馈。 */
    let chosen = default_work_h(&src, &prof, &caps);
    let work = work_size(&src, chosen);
    let (backend, backend_reason) = choose_backend(&prof, &caps, work);
    let tp = throughput(chosen, src.h, model, backend);
    let fits = tp * caps.headroom >= target;

    g.mode = Mode::Rife;
    g.model = model;
    g.backend = backend;
    g.backend_reason = backend_reason;
    g.work_h = chosen;
    g.target_fps = target;
    g.sync = if fits {
        Sync::DisplayResample
    } else {
        Sync::Audio
    };
    g.fits = fits;
    g.expected_ratio = round3(tp / target);
    g.reason = if fits {
        Reason::Ready
    } else {
        Reason::GpuTooSlow
    };
    g.workers = worker_count(&prof, chosen);
    g.vf = rife_filters(&g, &caps);
    g
}

/// 传给原生滤镜的 `engine-dir` 必须是**纯 ASCII**。
///
/// 原因（2026-11-29 真机踩到）：`vf_rife.c` 判断 DLL 在不在用的是 CRT 的
/// `fopen`，它按本地代码页（GBK）解释 `char *`，而宿主传进来的是 UTF-8 字节；
/// 只要路径里有中文就 fopen 失败，日志里是"找不到插帧引擎 DLL"，然后整套
/// 插帧退回 ncnn（or 直接 passthrough）。`mh_dl_open` 那边反而是
/// `MultiByteToWideChar(CP_UTF8) + LoadLibraryW`，能处理 UTF-8 —— 所以只要
/// 把这条 ANSI 检查喂饱，中文目录就能正常工作。
///
/// 做法：转 NTFS 的 8.3 短路径（`C://PROGRA~1//...`，纯 ASCII，真实存在的
/// 同一份文件）。8.3 被关掉的卷上短路径拿不到，就退回原路径——行为和以前
/// 一致（照样失败），不会引入新问题。
#[cfg(windows)]
pub(crate) fn filter_dir(p: &std::path::Path) -> String {
    let raw = p.to_string_lossy().to_string();
    let d = short_path(&raw).unwrap_or(raw);
    d.replace('\\', "/")
}

#[cfg(not(windows))]
pub(crate) fn filter_dir(p: &std::path::Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

#[cfg(windows)]
fn short_path(s: &str) -> Option<String> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    if s.is_ascii() {
        return Some(s.to_string());
    }
    let mut wide: Vec<u16> = std::ffi::OsStr::new(s).encode_wide().collect();
    wide.push(0);
    let mut buf = vec![0u16; 4096];
    let n =
        unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if n == 0 || n >= buf.len() {
        return None;
    }
    buf.truncate(n);
    let out = std::ffi::OsString::from_wide(&buf)
        .to_string_lossy()
        .to_string();
    if out.is_ascii() {
        Some(out)
    } else {
        None
    }
}

#[cfg(windows)]
unsafe extern "system" {
    fn GetShortPathNameW(long_path: *const u16, short_path: *mut u16, buf: u32) -> u32;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caps1440(engine: Engine) -> Caps {
        Caps {
            display_h: 1440,
            display_fps: 60.0,
            engine: Some(engine),
            engine_dir: Some(std::path::PathBuf::from("D:/build/enhance-run")),
            models: vec![Model::V46, Model::V412Lite, Model::V422Lite],

            gpu_vendor: 0x8086,
            installed_backends: vec![Backend::Ncnn, Backend::OpenVino],

            headroom: 0.95,
        }
    }

    fn prof(height: u32) -> Profile {
        Profile {
            mode: Mode::Rife,
            height,
            ..Profile::default()
        }
    }

    #[test]
    fn default_height_is_min_of_source_and_display() {
        let src = Source {
            w: 3840,
            h: 2160,
            fps: 23.976,
        };
        assert_eq!(
            default_work_h(&src, &prof(0), &caps1440(Engine::Native)),
            1440
        );
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 23.976,
        };
        assert_eq!(
            default_work_h(&src, &prof(0), &caps1440(Engine::Native)),
            1080
        );
        // 用户选了 1440 也不能把 1080p 源放大
        assert_eq!(
            default_work_h(&src, &prof(1440), &caps1440(Engine::Native)),
            1080
        );
    }

    #[test]
    fn sixty_fps_source_is_not_interpolated() {
        let src = Source {
            w: 3840,
            h: 2160,
            fps: 60.0,
        };
        let g = plan(src, prof(0), caps1440(Engine::Native));
        assert_eq!(g.mode, Mode::Off);
        assert_eq!(g.reason, Reason::FpsTooHigh);
    }

    #[test]
    fn target_fps_snaps_to_display_multiple() {
        // 235 / 5 = 47.0，比 47.952 更贴 235Hz 的整数节奏
        assert_eq!(target_fps(23.976, 235.0), 47.0);
        // 60Hz 上 47.952 → 60/1 = 60，偏差 25% > 2.5%，退回 47.952
        assert_eq!(target_fps(23.976, 60.0), 47.952);
        // 144Hz：144/3 = 48，偏差 0.1%
        assert_eq!(target_fps(23.976, 144.0), 48.0);
    }

    #[test]
    fn four_k_keeps_chosen_height_and_reports_gpu_too_slow() {
        let src = Source {
            w: 3840,
            h: 2160,
            fps: 23.976,
        };
        let g = plan(src, prof(0), caps1440(Engine::Native));
        assert_eq!(g.mode, Mode::Rife);
        assert_eq!(g.work_h, 1440, "选原画不自动降档到 720");
        assert!(!g.fits);
        assert_eq!(g.workers, 2);
        assert_eq!(g.reason, Reason::GpuTooSlow);
        assert_eq!(g.sync, Sync::Audio);
        assert_eq!(g.vf.len(), 1);
        assert_eq!(g.vf[0].name, "rife");
    }

    #[test]
    fn one_oh_eight_p_keeps_chosen_height() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 23.976,
        };
        let g = plan(src, prof(0), caps1440(Engine::Native));
        assert_eq!(g.work_h, 1080, "选原画保持 1080，不偷偷降成 720");
        assert_eq!(g.workers, 2);

        let g720 = plan(src, prof(720), caps1440(Engine::Native));
        assert_eq!(g720.work_h, 720);
        assert!(g720.fits, "1080p 源 + 720 档实测 1.15×");
        assert_eq!(g720.workers, 1);
        assert_eq!(g720.sync, Sync::DisplayResample);
        assert_eq!(g720.reason, Reason::Ready);
    }

    #[test]
    fn high_work_height_needs_two_workers() {
        // 10fps 源目标只有 20fps，1080 档（24fps 吞吐）能跑满 → 2 个实例
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 10.0,
        };
        let g = plan(src, prof(0), caps1440(Engine::Native));
        assert_eq!(g.work_h, 1080);
        assert_eq!(g.workers, 2);
    }

    #[test]
    fn missing_engine_or_model_turns_off_honestly() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let mut caps = caps1440(Engine::Native);
        caps.engine = None;
        assert_eq!(plan(src, prof(0), caps).reason, Reason::EnhanceMissing);

        let mut caps = caps1440(Engine::Native);
        caps.models = vec![Model::V412Lite];
        let g = plan(
            src,
            Profile {
                model: Model::V426,
                ..prof(0)
            },
            caps,
        );
        assert_eq!(
            g.model,
            Model::V412Lite,
            "v4.26 缺失退 v4.22-lite，再退 v4.12-lite"
        );
        assert_eq!(g.mode, Mode::Rife);
    }

    #[test]
    fn user_off_wins() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let g = plan(
            src,
            Profile {
                mode: Mode::Off,
                ..Profile::default()
            },
            caps1440(Engine::Native),
        );
        assert_eq!(g.reason, Reason::UserOff);
        assert!(g.vf.is_empty());
    }

    #[test]
    fn model_names_accept_pack_prefix() {
        // 插帧包目录叫 rife-v4.6；配置里叫 v4.6
        assert_eq!(Model::parse("v4.6"), Some(Model::V46));
        assert_eq!(Model::parse("rife-v4.6"), Some(Model::V46));
        assert_eq!(Model::parse("rife-v4.22-lite"), Some(Model::V422Lite));
    }

    #[test]
    fn native_filter_carries_engine_dir() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let g = plan(src, prof(0), caps1440(Engine::Native));
        let dir = g.vf[0]
            .params
            .iter()
            .find(|(k, _)| k == "engine-dir")
            .map(|(_, v)| match v {
                mh_mpv::Param::Str(s) => s.as_str(),
                _ => "",
            });
        assert_eq!(
            dir,
            Some("D:/build/enhance-run"),
            "滤镜必须显式拿到引擎目录"
        );
    }

    #[test]
    fn glsl_passes_through() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let p = Profile {
            glsl: Some("a.glsl;b.glsl".into()),
            ..prof(0)
        };
        assert_eq!(
            plan(src, p, caps1440(Engine::Native)).glsl.as_deref(),
            Some("a.glsl;b.glsl")
        );
    }

    fn param<'a>(g: &'a Graph, key: &str) -> Option<&'a str> {
        g.vf[0]
            .params
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| match v {
                mh_mpv::Param::Str(s) => s.as_str(),
                _ => "",
            })
    }

    #[test]
    fn work_size_matches_filter_rounding() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        assert_eq!(work_size(&src, 1080), (1920, 1080));
        assert_eq!(work_size(&src, 720), (1280, 720));
        let uhd = Source {
            w: 3840,
            h: 2160,
            fps: 24.0,
        };
        assert_eq!(work_size(&uhd, 1080), (1920, 1080));
        assert_eq!(work_size(&uhd, 1440), (2560, 1440));
    }

    #[test]
    fn intel_auto_prefers_openvino() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let g = plan(src, prof(0), caps1440(Engine::Native));
        assert_eq!(g.backend, Backend::OpenVino);
        assert_eq!(g.backend_reason, "intel");
        assert_eq!(param(&g, "engine"), Some("ov"));
    }

    #[test]
    fn missing_ov_falls_back_but_any_ir_is_reshaped() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let mut caps = caps1440(Engine::Native);
        caps.installed_backends = vec![Backend::Ncnn];
        let g = plan(src, prof(0), caps);
        assert_eq!(g.backend, Backend::Ncnn);
        assert_eq!(g.backend_reason, "ov-missing");
        assert_eq!(param(&g, "engine"), Some("ncnn"));

        /* 只有 1080p IR 也能跑 720p：ov 引擎会把 IR reshape 到工作域。 */
        let g = plan(src, prof(720), caps1440(Engine::Native));
        assert_eq!(g.backend, Backend::OpenVino);
        assert_eq!(param(&g, "engine"), Some("ov"));
    }

    #[test]
    fn cpu_and_manual_choice_are_honored() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let cpu = Profile {
            cpu: true,
            ..prof(0)
        };
        let g = plan(src, cpu, caps1440(Engine::Native));
        /* CPU 档 = mvtools 块匹配，不走神经网络 */
        assert_eq!(g.backend, Backend::Mvt);
        assert_eq!(g.backend_reason, "cpu-mvt");
        assert_eq!(param(&g, "cpu"), Some("no"));
        assert_eq!(param(&g, "engine"), Some("mvt"));
        /* 1080p 全画质：单条图吃不满多核，靠 3 个实例保证 ≥24 对/秒 */
        assert_eq!(g.workers, 3);

        // 手动选通用：即使 Intel + ov 已装也用 ncnn
        let manual = Profile {
            backend_choice: BackendChoice::Ncnn,
            ..prof(0)
        };
        let g = plan(src, manual, caps1440(Engine::Native));
        assert_eq!(g.backend, Backend::Ncnn);
        assert_eq!(g.backend_reason, "manual");

        // 手动选 Intel：非 Intel 机器也允许（用户自己承担）
        let mut amd = caps1440(Engine::Native);
        amd.gpu_vendor = 0x1002;
        let manual_ov = Profile {
            backend_choice: BackendChoice::OpenVino,
            ..prof(0)
        };
        let g = plan(src, manual_ov, amd);
        assert_eq!(g.backend, Backend::OpenVino);
        assert_eq!(g.backend_reason, "manual");
    }

    #[test]
    fn manual_rs_needs_the_rust_dll() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let rs = Profile {
            backend_choice: BackendChoice::Rs,
            ..prof(0)
        };
        let g = plan(src, rs.clone(), caps1440(Engine::Native));
        assert_eq!(g.backend, Backend::Ncnn);
        assert_eq!(g.backend_reason, "rs-missing");

        let mut caps = caps1440(Engine::Native);
        caps.installed_backends.push(Backend::Rs);
        let g = plan(src, rs, caps);
        assert_eq!(g.backend, Backend::Rs);
        assert_eq!(g.backend_reason, "manual");
        assert_eq!(param(&g, "engine"), Some("rs"));
    }

    #[test]
    fn rust_cost_table_is_current() {
        assert!((job_ms(720, 720, prof(0).model, Backend::Rs) - 20.0).abs() < 0.01);
        assert!((job_ms(1080, 1080, prof(0).model, Backend::Rs) - 46.0).abs() < 0.01);
        assert!(
            job_ms(1080, 1080, prof(0).model, Backend::Rs)
                < job_ms(1080, 1080, prof(0).model, Backend::Ncnn)
        );
    }

    #[test]
    fn vf_bool_options_are_strings() {
        let src = Source {
            w: 1920,
            h: 1080,
            fps: 24.0,
        };
        let g = plan(src, prof(0), caps1440(Engine::Native));
        /* fp16/cpu 在 vf_rife 里都是 OPT_BOOL。传 INT 节点会让 mpv 拒绝整条
        vf（日志 "Creating filter 'rife' failed"），输出掉回源帧率。 */
        assert_eq!(param(&g, "fp16"), Some("yes"));
        assert_eq!(param(&g, "cpu"), Some("no"));
    }

    #[test]
    fn downgrade_picks_highest_fitting_tier_below_current() {
        let m = prof(0).model;
        // OV 1080p 吞吐约 50fps（含余量 47.5）：目标 40 时 1080 够用。
        assert_eq!(
            recommend_downgrade_work_h(1440, 1080, m, Backend::OpenVino, 40.0, HEADROOM),
            1080
        );
        // 目标 48 时 1080 不够、720 够，一次跳到 720。
        assert_eq!(
            recommend_downgrade_work_h(1440, 1080, m, Backend::OpenVino, 48.0, HEADROOM),
            720
        );
        // ncnn 1080 只有约 24fps，目标 48 直接建议 720。
        assert_eq!(
            recommend_downgrade_work_h(1080, 1080, m, Backend::Ncnn, 48.0, HEADROOM),
            720
        );
        // 当前已是 720 或目标超高：无非零档可跑满，建议关插帧。
        assert_eq!(
            recommend_downgrade_work_h(720, 1080, m, Backend::OpenVino, 48.0, HEADROOM),
            0
        );
        assert_eq!(
            recommend_downgrade_work_h(1440, 1080, m, Backend::OpenVino, 120.0, HEADROOM),
            0
        );
    }
}
