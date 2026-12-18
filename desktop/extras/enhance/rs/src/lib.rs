//! mh_rife_rs —— i 卡插帧引擎的 Rust 实现。
//!
//! 与 `extras/enhance/src/mh_rife.h` 字节级一致：4 个 `extern "C"` 函数 +
//! `#[repr(C)]` 的 `MhRifeCfg`。滤镜按 `<dir>/mh_rife_rs.dll` 加载，宿主
//! 侧只多一个后端名 `rs`，播放链路一行不用改。
//!
//! 推理走 ONNX Runtime + DirectML；运行期用 `load-dynamic` 加载引擎目录里的
//! `onnxruntime.dll`，不把 ORT 链进 DLL。模型目录里没有 `.onnx` 时退化成
//! A 帧直通（`stage=skeleton`），只用于验证 ABI 与加载链。
//!
//! 构建（GNU 工具链，和主工程一致）：
//! `cargo build --release --manifest-path extras/enhance/rs/Cargo.toml`
//! 产物：`extras/enhance/rs/target/x86_64-pc-windows-gnu/release/mh_rife_rs.dll`

use std::ffi::{c_char, c_int, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::OnceLock;
use std::time::Instant;

use half::f16;
use ndarray::ArrayView4;
use ort::execution_providers::directml::DirectMLExecutionProvider;
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::tensor::{PrimitiveTensorElementType, TensorElementType};
use ort::value::{TensorRef, ValueType};

/// 与 `mh_rife.h` 的 `MH_RIFE_ABI_VERSION` 同步。
const ABI_VERSION: c_int = 1;

/// `MhRifeCfg` 的 Rust 镜像；8 个 int，布局必须与 C 头一致。
#[repr(C)]
pub struct MhRifeCfg {
    pub abi_version: c_int,
    pub gpu: c_int,
    pub threads: c_int,
    pub fp16: c_int,
    pub work_w: c_int,
    pub work_h: c_int,
    pub depth: c_int,
    pub cpu: c_int,
}

/// 模型输入缓冲区。精度跟着模型走：FP16-IO 模型用 f16，老模型用 f32。
enum NchwBuf {
    F32(Vec<f32>),
    F16(Vec<f16>),
}

impl NchwBuf {
    fn new(f16_in: bool, len: usize) -> Self {
        if f16_in {
            NchwBuf::F16(vec![f16::from_f32(0.0); len])
        } else {
            NchwBuf::F32(vec![0.0; len])
        }
    }
}

/// 引擎实例。`session` 为 `None` 时是 A 帧直通的空壳。
pub struct Engine {
    w: c_int,
    h: c_int,
    depth: c_int,
    fp16: bool,
    model: String,
    last_ms: f64,
    stage: &'static str,
    session: Option<Session>,
    /// 推理用的 CPU 侧像素缓冲区，跨帧复用以避免逐帧分配。
    nchw_a: NchwBuf,
    nchw_b: NchwBuf,
}

fn set_err(err: *mut c_char, cap: c_int, msg: &str) {
    if err.is_null() || cap <= 1 {
        return;
    }
    let bytes = msg.as_bytes();
    let n = bytes.len().min((cap as usize) - 1);
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), err as *mut u8, n);
        *err.add(n) = 0;
    }
}

fn cstr(p: *const c_char) -> Option<String> {
    if p.is_null() {
        return None;
    }
    Some(unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned())
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// 紧凑 RGB24 → NCHW f32（0..1）。ONNX 模型的 `img0/img1` 就是这个布局。
#[allow(dead_code)] // 单测用；运行期走带 stride 的 raw 版本
fn rgb_to_nchw(rgb: &[u8], w: usize, h: usize, out: &mut Vec<f32>) {
    let n = w * h;
    out.clear();
    out.reserve(3 * n);
    for c in 0..3 {
        for i in 0..n {
            out.push(rgb[i * 3 + c] as f32 / 255.0);
        }
    }
}

/// 像素样本归一化到 [0,1]。`f32` 与 `f16` 两条路只差这一步转换。
///
/// 逐像素做 `u8 → f32 → f16` 的软件转换在 1080p 上要十几毫秒，
/// 所以两边都改成 256 项查表；`f16` 的转换只在建表时发生一次。
trait RgbSample: Copy {
    fn lut8() -> &'static [Self; 256];
}

impl RgbSample for f32 {
    fn lut8() -> &'static [f32; 256] {
        static LUT: OnceLock<[f32; 256]> = OnceLock::new();
        LUT.get_or_init(|| {
            let mut t = [0.0; 256];
            for (i, x) in t.iter_mut().enumerate() {
                *x = i as f32 / 255.0;
            }
            t
        })
    }
}

impl RgbSample for f16 {
    fn lut8() -> &'static [f16; 256] {
        static LUT: OnceLock<[f16; 256]> = OnceLock::new();
        LUT.get_or_init(|| {
            let mut t = [f16::from_f32(0.0); 256];
            for (i, x) in t.iter_mut().enumerate() {
                *x = f16::from_f32(i as f32 / 255.0);
            }
            t
        })
    }
}

/// 带 stride / depth 的 RGB → NCHW（0..1）。
///
/// 写入顺序为 c → y → x（先填整列 R，再填整列 G，再 B），保证
/// `out[c*n + y*w + x]` 的写入在缓冲区上是连续递增，消除跨通道跳写。
fn rgb_to_nchw_raw<T: RgbSample + 'static>(
    src: *const u8,
    w: usize,
    h: usize,
    stride: usize,
    depth: c_int,
    out: &mut Vec<T>,
) {
    let n = w * h;
    let lut = T::lut8();
    out.clear();
    out.resize(3 * n, lut[0]);
    if depth == 16 {
        for c in 0..3 {
            let plane = &mut out[c * n..c * n + n];
            for y in 0..h {
                let row = unsafe { src.add(y * stride) as *const u16 };
                for x in 0..w {
                    plane[y * w + x] = lut[(unsafe { *row.add(x * 3 + c) } >> 8) as usize];
                }
            }
        }
    } else {
        for c in 0..3 {
            let plane = &mut out[c * n..c * n + n];
            for y in 0..h {
                let row = unsafe { src.add(y * stride) };
                for x in 0..w {
                    plane[y * w + x] = lut[unsafe { *row.add(x * 3 + c) } as usize];
                }
            }
        }
    }
}

/// NCHW f32（0..1）→ 紧凑 RGB24。越界值按 0/255 截断。
fn nchw_to_rgb(src: &[f32], w: usize, h: usize, out: &mut [u8]) {
    let n = w * h;
    for i in 0..n {
        for c in 0..3 {
            let v = src[c * n + i].clamp(0.0, 1.0);
            out[i * 3 + c] = (v * 255.0 + 0.5) as u8;
        }
    }
}

fn find_onnx(dir: &Path, w: c_int, h: c_int) -> Option<PathBuf> {
    if dir.is_file() {
        return (dir.extension().and_then(|s| s.to_str()) == Some("onnx"))
            .then(|| dir.to_path_buf());
    }
    /* 模型按工作分辨率挑：包里可以同时放 1920x1080 和 1280x720 两套。 */
    if w > 0 && h > 0 {
        let exact = dir.join(format!("rife-{}x{}.onnx", w, h));
        if exact.is_file() {
            return Some(exact);
        }
    }
    let mut fallback: Option<PathBuf> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        if p.extension().and_then(|s| s.to_str()) != Some("onnx") {
            continue;
        }
        let name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if name.contains("rife") {
            return Some(p);
        }
        if fallback.is_none() {
            fallback = Some(p);
        }
    }
    fallback
}

/// ORT 运行库放在引擎目录根（模型目录往上最多两层）。
fn find_ort_dll(dir: &Path) -> Option<PathBuf> {
    let mut cur = if dir.is_dir() { Some(dir) } else { dir.parent() };
    for _ in 0..3 {
        let d = cur?;
        let p = d.join("onnxruntime.dll");
        if p.is_file() {
            return Some(p);
        }
        cur = d.parent();
    }
    None
}

static ORT_INIT: OnceLock<Result<(), String>> = OnceLock::new();

fn ensure_ort(dll: &Path) -> Result<(), String> {
    ORT_INIT
        .get_or_init(|| {
            if let Some(dir) = dll.parent() {
                /* ORT 还要加载同目录的 onnxruntime_providers_shared.dll。
                   滤镜的 SetDllDirectory 在加载完本 DLL 后就恢复了，这里把
                   引擎目录并进 PATH，保证依赖能被 Windows 找到。 */
                let old = std::env::var("PATH").unwrap_or_default();
                std::env::set_var("PATH", format!("{};{}", dir.display(), old));
            }
            ort::init_from(dll.to_string_lossy().to_string())
                .with_name("mh_rife_rs")
                .commit()
                .map(|_| ())
                .map_err(|e| format!("ORT 初始化失败：{e}"))
        })
        .clone()
}

fn open_session(onnx: &Path, w: c_int, h: c_int) -> Result<(Session, &'static str), String> {
    // DML EP 在输入维度固定时能触发 metacommand 路径，显著快于动态形状。
    // `with_dimension_override` 把 batch/height/width 锁死到当前分辨率，
    // 避免 DML 在每次推理时走通用 fallback kernel。
    let build_dml_session = || {
        Session::builder()
            .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3))
            .and_then(|b| {
                b.with_execution_providers([DirectMLExecutionProvider::default().build()])
            })
            .and_then(|b| b.with_dimension_override("batch", 1))
            .and_then(|b| b.with_dimension_override("height", h as i64))
            .and_then(|b| b.with_dimension_override("width", w as i64))
            .and_then(|b| b.commit_from_file(onnx))
    };
    match build_dml_session() {
        Ok(s) => Ok((s, "ort-dml")),
        Err(e) => {
            let s = Session::builder()
                .and_then(|b| b.with_optimization_level(GraphOptimizationLevel::Level3))
                .and_then(|b| b.commit_from_file(onnx))
                .map_err(|e2| format!("ORT 会话创建失败：DML {e}；CPU {e2}"))?;
            Ok((s, "ort-cpu"))
        }
    }
}

/// 模型 `img0` 的输入是不是 FLOAT16。FP16-IO 模型省掉 DML 每次推理的 Cast。
fn session_wants_f16(session: &Session) -> bool {
    session.inputs.iter().any(|i| {
        matches!(
            &i.input_type,
            ValueType::Tensor {
                ty: TensorElementType::Float16,
                ..
            }
        )
    })
}

/// 跑一次 RIFE：输入已经是 NCHW，输出直接转成紧凑 RGB。
fn infer_tensor<T>(
    session: &mut Session,
    a: &[T],
    b: &[T],
    hh: usize,
    ww: usize,
    dst: &mut [u8],
) -> Result<(), String>
where
    T: PrimitiveTensorElementType + std::fmt::Debug + Clone + 'static,
{
    // TensorRef 直接借用已有 Vec 的内存，无拷贝、无额外分配。
    let shape = [1usize, 3, hh, ww];
    let ta = TensorRef::from_array_view(
        ArrayView4::from_shape(shape, a).map_err(|err| format!("输入张量形状错误：{err}"))?,
    )
    .map_err(|err| format!("img0 张量创建失败：{err}"))?;
    let tb = TensorRef::from_array_view(
        ArrayView4::from_shape(shape, b).map_err(|err| format!("输入张量形状错误：{err}"))?,
    )
    .map_err(|err| format!("img1 张量创建失败：{err}"))?;

    let outputs = session
        .run(ort::inputs!["img0" => ta, "img1" => tb])
        .map_err(|err| format!("RIFE 推理失败：{err}"))?;
    let (_shape, data) = outputs["out"]
        .try_extract_tensor::<f32>()
        .map_err(|err| format!("输出张量读取失败：{err}"))?;
    nchw_to_rgb(data, ww, hh, dst);
    Ok(())
}

#[unsafe(no_mangle)]
pub extern "C" fn mh_rife_open(
    model_dir: *const c_char,
    cfg: *const MhRifeCfg,
    err: *mut c_char,
    cap: c_int,
) -> *mut Engine {
    let r = catch_unwind(AssertUnwindSafe(|| {
        if cfg.is_null() {
            set_err(err, cap, "配置为空");
            return ptr::null_mut();
        }
        let cfg = unsafe { &*cfg };
        if cfg.abi_version != ABI_VERSION {
            set_err(
                err,
                cap,
                &format!(
                    "引擎 ABI 版本不匹配（滤镜 {}，引擎 {}）",
                    cfg.abi_version, ABI_VERSION
                ),
            );
            return ptr::null_mut();
        }
        let Some(dir) = cstr(model_dir) else {
            set_err(err, cap, "模型目录为空");
            return ptr::null_mut();
        };
        if dir.is_empty() {
            set_err(err, cap, "模型目录为空");
            return ptr::null_mut();
        }

        let path = Path::new(&dir);
        let model = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| dir.clone());

        let mut session = None;
        let mut stage = "skeleton";
        if let Some(onnx) = find_onnx(path, cfg.work_w, cfg.work_h) {
            let dll = match find_ort_dll(path) {
                Some(p) => p,
                None => {
                    set_err(err, cap, "模型目录附近没有 onnxruntime.dll");
                    return ptr::null_mut();
                }
            };
            if let Err(e) = ensure_ort(&dll) {
                set_err(err, cap, &e);
                return ptr::null_mut();
            }
            match open_session(&onnx, cfg.work_w, cfg.work_h) {
                Ok((s, st)) => {
                    session = Some(s);
                    stage = st;
                }
                Err(e) => {
                    set_err(err, cap, &e);
                    return ptr::null_mut();
                }
            }
        }

        let f16_in = session.as_ref().is_some_and(session_wants_f16);
        let n_pixels = (cfg.work_w as usize) * (cfg.work_h as usize);
        Box::into_raw(Box::new(Engine {
            w: cfg.work_w,
            h: cfg.work_h,
            depth: cfg.depth,
            fp16: cfg.fp16 != 0,
            model,
            last_ms: 0.0,
            stage,
            session,
            // 预分配像素缓冲区，避免逐帧在堆上分配/释放。
            // 尺寸固定：3 通道 × (w×h)，精度跟随模型输入。
            nchw_a: NchwBuf::new(f16_in, 3 * n_pixels),
            nchw_b: NchwBuf::new(f16_in, 3 * n_pixels),
        }))
    }));
    match r {
        Ok(p) => p,
        Err(_) => {
            set_err(err, cap, "引擎初始化 panic");
            ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn mh_rife_close(r: *mut Engine) {
    if r.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
        drop(Box::from_raw(r));
    }));
}

fn infer(
    e: &mut Engine,
    a: *const u8,
    b: *const u8,
    w: c_int,
    h: c_int,
    stride: c_int,
    out: *mut u8,
) -> Result<(), String> {
    if w <= 0 || h <= 0 {
        return Err(format!("尺寸非法 {}x{}", w, h));
    }
    let depth = if e.depth == 16 { 16 } else { 8 };
    let row = w as usize * if depth == 16 { 6 } else { 3 };
    if (stride as usize) < row {
        return Err(format!("stride {} 小于一行 {}", stride, row));
    }

    let ww = w as usize;
    let hh = h as usize;
    let out_row = ww * 3;
    let t0 = Instant::now();

    let Engine {
        session,
        nchw_a,
        nchw_b,
        last_ms,
        ..
    } = e;

    if let Some(session) = session.as_mut() {
        let dst = unsafe { std::slice::from_raw_parts_mut(out, ww * hh * 3) };
        match (nchw_a, nchw_b) {
            (NchwBuf::F16(ba), NchwBuf::F16(bb)) => {
                rgb_to_nchw_raw(a, ww, hh, stride as usize, depth, ba);
                rgb_to_nchw_raw(b, ww, hh, stride as usize, depth, bb);
                infer_tensor(session, ba, bb, hh, ww, dst)?;
            }
            (NchwBuf::F32(ba), NchwBuf::F32(bb)) => {
                rgb_to_nchw_raw(a, ww, hh, stride as usize, depth, ba);
                rgb_to_nchw_raw(b, ww, hh, stride as usize, depth, bb);
                infer_tensor(session, ba, bb, hh, ww, dst)?;
            }
            _ => return Err("输入缓冲区精度与模型不一致".into()),
        }
    } else {
        // 空壳：没有 .onnx 时直接复制 A 帧，只验证 ABI 与线程模型。
        for y in 0..hh {
            unsafe {
                ptr::copy_nonoverlapping(
                    a.add(y * stride as usize),
                    out.add(y * out_row),
                    out_row,
                );
            }
        }
    }

    *last_ms = t0.elapsed().as_secs_f64() * 1000.0;
    Ok(())
}

#[unsafe(no_mangle)]
pub extern "C" fn mh_rife_interp(
    r: *mut Engine,
    a: *const u8,
    b: *const u8,
    w: c_int,
    h: c_int,
    stride: c_int,
    out: *mut u8,
    err: *mut c_char,
    cap: c_int,
) -> c_int {
    let res = catch_unwind(AssertUnwindSafe(|| {
        if r.is_null() || a.is_null() || b.is_null() || out.is_null() {
            set_err(err, cap, "参数为空");
            return -1;
        }
        let e = unsafe { &mut *r };
        match infer(e, a, b, w, h, stride, out) {
            Ok(()) => 0,
            Err(msg) => {
                set_err(err, cap, &msg);
                -1
            }
        }
    }));
    match res {
        Ok(v) => v,
        Err(_) => {
            set_err(err, cap, "插帧 panic");
            -1
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn mh_rife_info(r: *mut Engine, buf: *mut c_char, cap: c_int) -> c_int {
    if buf.is_null() || cap <= 1 {
        return 0;
    }
    let (model, fp16, w, h, depth, last_ms, stage) = if r.is_null() {
        (String::new(), false, 0, 0, 0, 0.0, "null")
    } else {
        let e = unsafe { &*r };
        (e.model.clone(), e.fp16, e.w, e.h, e.depth, e.last_ms, e.stage)
    };
    let json = format!(
        "{{\"backend\":\"rs\",\"stage\":\"{}\",\"model\":\"{}\",\"fp16\":{},\"v4\":1,\"w\":{},\"h\":{},\"depth\":{},\"last_ms\":{:.2}}}",
        stage,
        json_escape(&model),
        fp16 as i32,
        w,
        h,
        depth,
        last_ms
    );
    let bytes = json.as_bytes();
    let n = bytes.len().min((cap as usize) - 1);
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), buf as *mut u8, n);
        *buf.add(n) = 0;
    }
    n as c_int
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;

    #[test]
    fn abi_layout_matches_c_header() {
        assert_eq!(std::mem::size_of::<MhRifeCfg>(), 32);
        assert_eq!(std::mem::align_of::<MhRifeCfg>(), 4);
    }

    #[test]
    fn json_escape_keeps_paths_valid() {
        assert_eq!(json_escape("a\\b\"c"), "a\\\\b\\\"c");
    }

    #[test]
    fn rgb_nchw_roundtrip_is_stable() {
        // 2x1：红、绿
        let rgb = [255u8, 0, 0, 0, 255, 0];
        let mut nchw = Vec::new();
        rgb_to_nchw(&rgb, 2, 1, &mut nchw);
        assert_eq!(nchw.len(), 6);
        assert!((nchw[0] - 1.0).abs() < 1e-6);
        assert!((nchw[3] - 1.0).abs() < 1e-6);
        let mut back = [0u8; 6];
        nchw_to_rgb(&nchw, 2, 1, &mut back);
        assert_eq!(back, rgb);
    }

    #[test]
    fn raw_reader_handles_stride() {
        // 2x1，行尾多 2 字节填充；第二个像素是绿色
        let src = [255u8, 0, 0, 0, 255, 0, 9, 9];
        let mut nchw: Vec<f32> = Vec::new();
        rgb_to_nchw_raw(src.as_ptr(), 2, 1, 8, 8, &mut nchw);
        assert_eq!(nchw.len(), 6);
        assert!((nchw[3] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn f16_reader_matches_f32_values() {
        // 2x1：红、绿。f16 有效位少，容差放到 1e-3。
        let rgb = [255u8, 0, 0, 0, 255, 0];
        let mut n32: Vec<f32> = Vec::new();
        let mut n16: Vec<f16> = Vec::new();
        rgb_to_nchw_raw(rgb.as_ptr(), 2, 1, 6, 8, &mut n32);
        rgb_to_nchw_raw(rgb.as_ptr(), 2, 1, 6, 8, &mut n16);
        assert_eq!(n16.len(), n32.len());
        for (a, b) in n16.iter().zip(n32.iter()) {
            assert!((a.to_f32() - b).abs() < 1e-3);
        }
    }

    #[test]
    fn passthrough_copies_a_and_reports_skeleton() {
        let dir = std::env::temp_dir().join("mh-rs-abi-test");
        std::fs::create_dir_all(&dir).unwrap();
        let cdir = CString::new(dir.to_string_lossy().as_bytes()).unwrap();
        let cfg = MhRifeCfg {
            abi_version: ABI_VERSION,
            gpu: 0,
            threads: 1,
            fp16: 1,
            work_w: 4,
            work_h: 2,
            depth: 8,
            cpu: 0,
        };
        let mut err = [0 as c_char; 128];
        let e = mh_rife_open(cdir.as_ptr(), &cfg, err.as_mut_ptr(), err.len() as c_int);
        assert!(!e.is_null());

        let a: [u8; 24] = [
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
            24,
        ];
        let b = [0u8; 24];
        let mut out = [0u8; 24];
        let rc = mh_rife_interp(
            e,
            a.as_ptr(),
            b.as_ptr(),
            4,
            2,
            12,
            out.as_mut_ptr(),
            err.as_mut_ptr(),
            err.len() as c_int,
        );
        assert_eq!(
            rc,
            0,
            "err={:?}",
            unsafe { CStr::from_ptr(err.as_ptr()) }
        );
        assert_eq!(out, a);

        let mut info = [0 as c_char; 256];
        let n = mh_rife_info(e, info.as_mut_ptr(), info.len() as c_int);
        assert!(n > 0);
        let s = unsafe { CStr::from_ptr(info.as_ptr()) }.to_str().unwrap();
        assert!(s.contains("\"backend\":\"rs\""), "{s}");
        assert!(s.contains("\"stage\":\"skeleton\""), "{s}");

        mh_rife_close(e);
    }
}
