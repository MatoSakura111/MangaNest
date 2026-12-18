use super::*;

/// 常见播放器的可执行名（按"画质党优先"排）。
pub const PLAYER_EXES: &[&str] = &[
    "mpvnet.exe",
    "mpv.exe",
    "vlc.exe",
    "PotPlayerMini64.exe",
    "PotPlayerMini.exe",
];

#[derive(Clone, Debug, Default, Serialize)]
pub struct PlayerInfo {
    pub found: bool,
    pub exe: String,
    pub name: String,
    /// `设置里指定` / `App Paths` / `PATH` / `常见目录`
    pub src: String,
}

impl PlayerInfo {
    pub(super) fn hit(exe: &str, src: &str) -> Self {
        Self {
            found: true,
            exe: exe.to_string(),
            name: Path::new(exe)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| exe.to_string()),
            src: src.to_string(),
        }
    }
}

/// 只读探测本机播放器。
pub fn probe_player(cfg: &Map<String, Value>) -> PlayerInfo {
    probe_player_with(cfg, bundled_player().as_deref())
}

/// 发布包内置的播放器：`<exe 同目录>/vendor/mpv/mpv.exe`。
///
/// 优先级仅次于"设置里指定"：用户显式选过的播放器永远排第一。开发态没有
/// 这个目录，自动回退系统探测（App Paths → PATH → 常见安装目录）。
pub fn bundled_player() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    for rel in [
        "vendor/mpv/mpv.exe",
        "vendor/mpv/mpvnet.exe",
        "vendor/mpvnet/mpvnet.exe",
    ] {
        let p = dir.join(rel);
        if p.is_file() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

/// 探测本体。测试可注入 `bundled`，不依赖发布目录。
pub fn probe_player_with(cfg: &Map<String, Value>, bundled: Option<&str>) -> PlayerInfo {
    let custom = cfg
        .get("animePlayerExe")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !custom.is_empty() && Path::new(&custom).is_file() {
        return PlayerInfo::hit(&custom, "设置里指定");
    }
    if let Some(p) = bundled {
        if Path::new(p).is_file() {
            return PlayerInfo::hit(p, "内置");
        }
    }
    for exe in PLAYER_EXES {
        if let Some(got) = app_paths(exe) {
            return PlayerInfo::hit(&got, "App Paths");
        }
    }
    for exe in PLAYER_EXES {
        if let Some(got) = which(exe) {
            return PlayerInfo::hit(&got, "PATH");
        }
    }
    let common = [
        r"C:\Program Files\mpv\mpv.exe",
        r"C:\Program Files\VideoLAN\VLC\vlc.exe",
        r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe",
        r"C:\Program Files\DAUM\PotPlayer\PotPlayerMini64.exe",
    ];
    for got in common {
        if Path::new(got).is_file() {
            return PlayerInfo::hit(got, "常见目录");
        }
    }
    PlayerInfo::default()
}

/// 注册表 `App Paths\<exe>` 的默认值（HKCU 优先，再 HKLM）。
#[cfg(windows)]
pub(super) fn app_paths(exe: &str) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::WIN32_ERROR;
    use windows::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
    };

    let sub = wide(&format!(
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{exe}"
    ));
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let mut buf = [0u16; 1024];
        let mut size = (buf.len() * 2) as u32;
        // SAFETY: 缓冲区与长度都指向本函数的栈变量，调用期间有效；返回码先判再读。
        let rc = unsafe {
            RegGetValueW(
                hive,
                PCWSTR(sub.as_ptr()),
                PCWSTR::null(),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
                Some(&mut size),
            )
        };
        if rc == WIN32_ERROR(0) {
            let len = buf.iter().position(|&c| c == 0).unwrap_or(0);
            let got = String::from_utf16_lossy(&buf[..len]);
            if !got.trim().is_empty() && Path::new(got.trim()).is_file() {
                return Some(got.trim().to_string());
            }
        }
    }
    None
}

#[cfg(not(windows))]
pub(super) fn app_paths(_exe: &str) -> Option<String> {
    None
}

pub(super) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// PATH 里找可执行文件（Windows 文件系统本身大小写不敏感）。
pub(super) fn which(exe: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let cand: PathBuf = dir.join(exe);
        if cand.is_file() {
            return Some(cand.to_string_lossy().to_string());
        }
    }
    None
}

/// 这个路径在不在本机固定磁盘上（`open` 收绝对路径，不校验就是任意文件执行）。
pub fn inside_fixed_drive(path: &str) -> bool {
    // 文件可能还不存在（还没下的集）—— realpath 不要求存在，
    // 这里也不要求：canonicalize 失败就退回字面绝对路径，别把"文件不在了"
    // 误报成"不在固定磁盘上"。
    let real = std::fs::canonicalize(path)
        .map(|p| p.to_string_lossy().to_string())
        .or_else(|_| std::path::absolute(path).map(|p| p.to_string_lossy().to_string()));
    let Ok(real) = real else {
        return false;
    };
    let mut s = real.to_lowercase();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = rest.to_string();
    }
    fixed_drives().iter().any(|d| {
        let d = d.trim_end_matches('\\').to_lowercase();
        s == d || s.starts_with(&format!("{d}\\"))
    })
}

/// Anime4K v4 的标准中等档三件套（先 Clamp，再 Restore，再 x2 Upscale）。
///
/// 放在 core：在线播放（server 拼参数）与本地播放（这里直接起进程）必须用
/// **同一份文件名**，否则会出现"在线超分开着、本地没开"的假象
/// 。
///
/// 这里保留 M 档常量作为向后兼容的"默认三件套"；多档走
/// [`anime4k_shaders`] / [`anime4k_glsl_tier`]，档位由配置 `anime4kTier` 决定。
pub const ANIME4K_SHADERS: &[&str] = &[
    "Anime4K_Clamp_Highlights.glsl",
    "Anime4K_Restore_CNN_M.glsl",
    "Anime4K_Upscale_CNN_x2_M.glsl",
];

/// Anime4K v4 支持的档位（小写）。S 最省 GPU，UL 最吃 GPU。
pub const ANIME4K_TIERS: &[&str] = &["s", "m", "l", "vl", "ul"];

/// 把配置里的档位字符串规范成 `ANIME4K_TIERS` 中的一项；不认识就回 `m`。
///
/// 为什么默认 M：发布包自带的就是 M 三件套，用户不选时行为与旧版完全一致。
pub fn normalize_tier(v: &str) -> &'static str {
    let t = v.trim().to_ascii_lowercase();
    ANIME4K_TIERS
        .iter()
        .copied()
        .find(|&x| x == t)
        .unwrap_or("m")
}

/// 配置里的超分档位（`anime4kTier`，缺省 M）。
pub fn anime4k_tier(cfg: &Map<String, Value>) -> &'static str {
    normalize_tier(
        cfg.get("anime4kTier")
            .and_then(Value::as_str)
            .unwrap_or("m"),
    )
}

/// 补帧工作分辨率（像素高）。`0` = 原画，不做任何缩放。
///
/// 只列用户真会选的三个：原画 / 1080p / 720p。**默认原画** —— 降分辨率是
/// 用户为了换帧率主动做的取舍，不能由程序替他决定（原话：
/// 「我不允许做任何限制，用户自己用不了自己会降低档位或者直接不开」）。
pub const FRAME_HEIGHTS: [i64; 3] = [0, 1080, 720];

/// 工作高度归一化：不认识的值回原画，不悄悄套一个"安全值"。
pub fn normalize_frame_height(v: i64) -> i64 {
    if FRAME_HEIGHTS.contains(&v) {
        v
    } else {
        0
    }
}

/// 配置里的补帧工作高度（`animeFrameHeight`，缺省 0 = 原画）。
pub fn frame_height(cfg: &Map<String, Value>) -> i64 {
    let v = cfg
        .get("animeFrameHeight")
        .and_then(|x| x.as_i64().or_else(|| x.as_str().and_then(|s| s.parse().ok())))
        .unwrap_or(0);
    normalize_frame_height(v)
}

/// 插帧后端选择的公开值（高级设置里的手动覆盖）。
/// `rs` 是 i 卡 Rust 引擎，缺 DLL 时规划层会回退 ncnn 并报 `rs-missing`。
pub const RIFE_BACKENDS: [&str; 4] = ["auto", "ncnn", "ov", "rs"];

/// 后端选择归一化：认不出来的一律回自动，不猜用户想用哪个。
pub fn normalize_rife_backend(v: &str) -> &'static str {
    match v.trim().to_ascii_lowercase().as_str() {
        "ncnn" | "vulkan" | "cpu" => "ncnn",
        "ov" | "openvino" | "intel" => "ov",
        "rs" | "rust" | "dml" | "directml" => "rs",
        _ => "auto",
    }
}

/// 配置里的插帧后端选择（`animeRifeBackend`，缺省 auto）。
pub fn rife_backend(cfg: &Map<String, Value>) -> &'static str {
    normalize_rife_backend(
        cfg.get("animeRifeBackend")
            .and_then(Value::as_str)
            .unwrap_or("auto"),
    )
}

/// 某一档的三件套文件名：Clamp + Restore_CNN_<T> + Upscale_CNN_x2_<T>。
pub fn anime4k_shaders(tier: &str) -> Vec<&'static str> {
    const CLAMP: &str = "Anime4K_Clamp_Highlights.glsl";
    // 文件名里的档位后缀是常量，无法在运行时拼 `&'static str`；
    // 用一张小表把合法档位映射到静态文件名（也顺手挡住任意字符串）。
    const SET: &[(&str, &str, &str)] = &[
        (
            "s",
            "Anime4K_Restore_CNN_S.glsl",
            "Anime4K_Upscale_CNN_x2_S.glsl",
        ),
        (
            "m",
            "Anime4K_Restore_CNN_M.glsl",
            "Anime4K_Upscale_CNN_x2_M.glsl",
        ),
        (
            "l",
            "Anime4K_Restore_CNN_L.glsl",
            "Anime4K_Upscale_CNN_x2_L.glsl",
        ),
        (
            "vl",
            "Anime4K_Restore_CNN_VL.glsl",
            "Anime4K_Upscale_CNN_x2_VL.glsl",
        ),
        (
            "ul",
            "Anime4K_Restore_CNN_UL.glsl",
            "Anime4K_Upscale_CNN_x2_UL.glsl",
        ),
    ];
    let t = normalize_tier(tier);
    let (_, restore, upscale) = SET
        .iter()
        .copied()
        .find(|(k, _, _)| *k == t)
        .unwrap_or(SET[1]);
    vec![CLAMP, restore, upscale]
}

/// 三个 shader 都在才算装好（缺一个就不加参数，免得 mpv 报错退出）。
pub fn anime4k_installed(dir: &Path) -> bool {
    anime4k_installed_tier(dir, "m")
}

/// 某一档是否三件套齐全。
pub fn anime4k_installed_tier(dir: &Path, tier: &str) -> bool {
    anime4k_shaders(tier)
        .iter()
        .all(|n| dir.join(n).is_file())
}

/// mpv 的 `--glsl-shaders` 值：三个绝对路径用 `;` 拼起来。
pub fn anime4k_glsl(dir: &Path) -> Option<String> {
    anime4k_glsl_tier(dir, "m")
}

/// 某一档的 `--glsl-shaders` 值；该档不齐就回 `None`（不降档冒充）。
pub fn anime4k_glsl_tier(dir: &Path, tier: &str) -> Option<String> {
    if !anime4k_installed_tier(dir, tier) {
        return None;
    }
    Some(
        anime4k_shaders(tier)
            .iter()
            .map(|n| dir.join(n).to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join(";"),
    )
}

/// i 卡（Intel）在 UL 档上的替代链路：VL 还原 + 单 pass 的 CAS 锐化。
///
/// 为什么换：实测 Arc B570（1080p 片源 → 2560x1440 窗）：
/// · `Restore_CNN_UL` 在 24fps 就吃掉 3D 引擎 41%，插帧到 47.95fps 时这一个
///   shader 就要 ~90% —— 显卡顶满、掉帧，换哪个插帧后端都救不回来；
/// · 同分辨率的 VL 是 19%，CAS 一个 pass 约 2%，合计 21% 左右。
/// 两条链在同一帧上并排看不出差别（1440p 输出时 UL 的增益本来就很小），
/// 所以 i 卡上用这条轻量链，比"顶满显卡 + 掉帧"划算得多。
/// **非 Intel 机器完全不受影响**（继续走完整 UL 链）。
pub const INTEL_UL_SHARPEN: &str = "MH_Sharpen_CAS.glsl";

/// i 卡的 UL 轻量链：Clamp → Restore_CNN_VL →（有就加）CAS →（有就加）Upscale_x2_VL。
/// 缺 VL 还原时返回 `None`，调用方回落到完整 UL 链，不悄悄降成别的档。
pub(super) fn intel_ul_lite(dir: &Path) -> Option<String> {
    let clamp = dir.join("Anime4K_Clamp_Highlights.glsl");
    let restore = dir.join("Anime4K_Restore_CNN_VL.glsl");
    let upscale = dir.join("Anime4K_Upscale_CNN_x2_VL.glsl");
    let cas = dir.join(INTEL_UL_SHARPEN);
    if !clamp.is_file() || !restore.is_file() {
        return None;
    }
    let mut list = vec![clamp, restore];
    if cas.is_file() {
        list.push(cas);
    }
    if upscale.is_file() {
        list.push(upscale);
    }
    Some(
        list.iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join(";"),
    )
}

/// i 卡 UL 的主链：Clamp → Restore_CNN_UL → gate16。
///
/// gate16 是放大 shader 的副本，只把放大门槛从 1.2× 提到 1.6×：
/// 1080p→1440p（1.33×）跳过放大，交给播放器缩放；720p→1440p（2×）才真放大。
///
/// 默认用 **UL 放大** 做 gate：2× 时仍是 UL 放大，画质和完整 UL 一样。
/// i 卡保留 VL 放大 gate 作为兜底（2× 更省），但优先 UL gate。
pub const UL_GATE: &str = "MH_Upscale_UL_gate16.glsl";

pub const VL_GATE: &str = "MH_Upscale_VL_gate16.glsl";

pub(super) fn gate_chain(dir: &Path, gate: &str) -> Option<String> {
    let clamp = dir.join("Anime4K_Clamp_Highlights.glsl");
    let restore = dir.join("Anime4K_Restore_CNN_UL.glsl");
    let gate = dir.join(gate);
    if !clamp.is_file() || !restore.is_file() || !gate.is_file() {
        return None;
    }
    Some(
        [clamp, restore, gate]
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join(";"),
    )
}

/// 把放大 shader 的 1.2× 门槛改成 1.6×，生成 gate16。
///
/// UL / VL 放大 shader 的门槛写法一致；找不到原始门槛时返回 `None`：
/// 版本对不上就报错，不生成一个假的 gate。
pub fn gate16_shader(upscale: &str) -> Option<String> {
    const FROM: &str =
        "//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *";
    const TO: &str =
        "//!WHEN OUTPUT.w MAIN.w / 1.600 > OUTPUT.h MAIN.h / 1.600 > *";
    if !upscale.contains(FROM) {
        return None;
    }
    Some(upscale.replace(FROM, TO))
}

/// 按本机显卡挑链路：UL 档优先 UL gate16；i 卡缺 UL gate 时退 VL gate / VL 轻量链。
///
/// 这个替代只发生在 `--glsl-shaders` 的选链上，档位本身（配置里的 `ul`）不变。
/// **i 卡 UL 永不静默回完整 UL**：完整 UL 在 i 卡上是 48fps 顶满的那条链。
pub fn anime4k_glsl_for_gpu(dir: &Path, tier: &str) -> Option<String> {
    let intel = crate::enhance::probe_gpu().map(|g| g.vendor_id) == Some(0x8086);
    anime4k_glsl_for(dir, tier, intel)
}

/// `anime4k_glsl_for_gpu` 的纯逻辑版本，单测不依赖真实显卡。
pub(super) fn anime4k_glsl_for(dir: &Path, tier: &str, intel: bool) -> Option<String> {
    let t = normalize_tier(tier);
    if t == "ul" {
        /* 所有厂商优先 UL 放大 gate：1.33× 跳过，2× 仍是 UL 放大。 */
        if let Some(s) = gate_chain(dir, UL_GATE) {
            return Some(s);
        }
        if intel {
            /* 旧安装没有 UL gate：先退 VL gate，再退 VL 轻量链，最后 VL / M 档。 */
            if let Some(s) = gate_chain(dir, VL_GATE) {
                return Some(s);
            }
            if let Some(s) = intel_ul_lite(dir) {
                return Some(s);
            }
            return anime4k_glsl_tier(dir, "vl").or_else(|| anime4k_glsl_tier(dir, "m"));
        }
    }
    anime4k_glsl_tier(dir, t)
}

/// 插帧档位。**单一真源是 `animeFrameMode`**（字符串）。
///
/// - `off`：关
/// - `cpu`：mvtools 块匹配（`mh_rife_mvt.dll`，VapourSynth C API，纯 C 实现；
///   不需要显卡，4K 跑不动，只作兜底）
/// - `rife`：RIFE 的 GPU 后端（ncnn/Vulkan）
///
/// 历史档位已删，别引回来：
/// · `60/120/display` 是 VO 层时间轴混帧，不生成新帧；
/// · 旧档名 `mvt` 按 `cpu` 迁移（见下），不是第二套实现。
pub const FRAME_MODES: [&str; 3] = ["off", "cpu", "rife"];

/// 档位名归一化：认不出来的一律当 `off`（宁可不动画面，也不要瞎插）。
pub fn normalize_frame_mode(v: &str) -> &'static str {
    match v.trim().to_ascii_lowercase().as_str() {
        "cpu" => "cpu",
        "rife" | "gpu" | "on" | "true" | "yes" => "rife",
        // 老 mvt 是 CPU 插帧 → 迁到 cpu；混帧三档是「开着」→ 迁到 rife。
        "mvt" => "cpu",
        "60" | "fps60" | "120" | "fps120" | "display" | "auto" => "rife",
        _ => "off",
    }
}

/// 当前插帧档位。老配置只有 `animeFrameGen: true`（没有档位）→ 按老行为开。
pub fn frame_mode(cfg: &Map<String, Value>) -> &'static str {
    if let Some(m) = cfg.get("animeFrameMode").and_then(Value::as_str) {
        return normalize_frame_mode(m);
    }
    if cfg
        .get("animeFrameGen")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return "rife";
    }
    "off"
}

/// **外部播放器**的增强参数（mpv CLI 那条旧路径；进程内的 libmpv 走 libmpv.rs）。
///
/// ⚠ 真插帧在这里**一个参数都不加**：`cpu` / `rife` 都依赖我们自己的 libmpv
/// 与 `extras/enhance` 的引擎；系统里随便一个 mpv 没有 `vf_rife`，
/// 塞进去会整集播不出来 —— 灰屏比不插帧难看得多。
///
/// 超分不受影响：shader 是 mpv 通用能力，三件套齐了才加（缺一个就跳过，
/// 否则 mpv 会因为找不到文件直接退出）。
pub fn enhance_args(cfg: &Map<String, Value>, glsl: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    if cfg
        .get("animeSuperRes")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        if let Some(list) = glsl {
            out.push(format!("--glsl-shaders={list}"));
        }
    }
    out
}

