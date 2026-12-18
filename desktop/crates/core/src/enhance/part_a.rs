use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub version: String,
    #[serde(rename = "totalBytes", default)]
    pub total_bytes: u64,
    pub files: Vec<FileEntry>,
    #[serde(default)]
    pub backends: Vec<Backend>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// 一个可下载的后端。`vendor_ids` 为空 = 基础后端（所有人必装），
/// 否则只在对应厂商的机器上作为增量安装。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Backend {
    pub id: String,
    #[serde(rename = "vendorIds", default)]
    pub vendor_ids: Vec<u32>,
    #[serde(default)]
    pub zip: String,
    #[serde(default)]
    pub files: Vec<String>,
}

impl Manifest {
    /// 本次安装要落盘的后端：显式指定时**只装该后端**（Intel 选 ov 就不再拖 ncnn 基础包）；
    /// 没指定才退回「全部基础后端」。旧清单（没有 backends）返回空列表，表示整包安装。
    pub fn install_backends(&self, want: &str) -> Result<Vec<&Backend>, String> {
        if self.backends.is_empty() {
            return Ok(Vec::new());
        }
        if !want.trim().is_empty() {
            let b = self
                .backends
                .iter()
                .find(|b| b.id == want.trim())
                .ok_or_else(|| format!("清单里没有后端 {}", want.trim()))?;
            return Ok(vec![b]);
        }
        let out: Vec<&Backend> = self
            .backends
            .iter()
            .filter(|b| b.vendor_ids.is_empty())
            .collect();
        if out.is_empty() {
            return Err("清单没有基础后端（vendorIds 为空的后端）".into());
        }
        Ok(out)
    }

    /// 本次安装应校验的文件（顶层 `files` 与选中后端 `files` 的交集）。
    pub fn files_for(&self, want: &str) -> Result<Vec<&FileEntry>, String> {
        if self.backends.is_empty() {
            return Ok(self.files.iter().collect());
        }
        let picked = self.install_backends(want)?;
        let mut paths: Vec<&str> = Vec::new();
        for b in &picked {
            for p in &b.files {
                if !paths.contains(&p.as_str()) {
                    paths.push(p);
                }
            }
        }
        let mut out = Vec::new();
        for f in &self.files {
            if paths.contains(&f.path.as_str()) {
                out.push(f);
            }
        }
        if out.len() != paths.len() {
            for p in &paths {
                if !self.files.iter().any(|f| f.path == *p) {
                    return Err(format!("后端文件不在清单 files 里：{p}"));
                }
            }
        }
        Ok(out)
    }

    /// 本次安装要下载的 zip（基础后端 + 选中增量后端）。
    pub fn zips_for(&self, want: &str) -> Result<Vec<String>, String> {
        if self.backends.is_empty() {
            return Ok(vec![format!("enhance-{}.zip", self.version)]);
        }
        let picked = self.install_backends(want)?;
        let mut out = Vec::new();
        for b in picked {
            if b.zip.trim().is_empty() {
                return Err(format!("后端 {} 没写 zip 文件名", b.id));
            }
            if !out.contains(&b.zip) {
                out.push(b.zip.clone());
            }
        }
        Ok(out)
    }

    /// 选中文件的总字节数（下载进度用；旧包回退到清单 totalBytes）。
    pub fn bytes_for(&self, want: &str) -> Result<u64, String> {
        let files = self.files_for(want)?;
        let sum: u64 = files.iter().map(|f| f.size).sum();
        Ok(if sum == 0 { self.total_bytes } else { sum })
    }
}

pub fn parse_manifest(bytes: &[u8]) -> Result<Manifest, String> {
    let m: Manifest =
        serde_json::from_slice(bytes).map_err(|e| format!("清单不是合法 JSON：{e}"))?;
    if m.version.trim().is_empty() {
        return Err("清单缺 version".into());
    }
    if m.files.is_empty() {
        return Err("清单里没有文件".into());
    }
    for f in &m.files {
        if safe_rel(&f.path).is_none() {
            return Err(format!("清单里有不安全的路径：{}", f.path));
        }
        if f.sha256.len() != 64 || !f.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!("{} 的 sha256 格式不对", f.path));
        }
    }
    if !m.backends.is_empty() {
        let mut ids: Vec<&str> = Vec::new();
        let mut zips: Vec<&str> = Vec::new();
        for b in &m.backends {
            let id = b.id.trim();
            if id.is_empty() {
                return Err("后端 id 为空".into());
            }
            if ids.contains(&id) {
                return Err(format!("后端 id 重复：{id}"));
            }
            ids.push(id);
            let z = b.zip.trim();
            if z.is_empty() {
                return Err(format!("后端 {id} 没写 zip"));
            }
            if safe_rel(z).is_none() {
                return Err(format!("后端 {id} 的 zip 路径不安全：{z}"));
            }
            if zips.contains(&z) {
                return Err(format!("后端 zip 重复：{z}"));
            }
            zips.push(z);
            if b.files.is_empty() {
                return Err(format!("后端 {id} 没有文件列表"));
            }
            for p in &b.files {
                if safe_rel(p).is_none() {
                    return Err(format!("后端 {id} 的文件路径不安全：{p}"));
                }
                if !m.files.iter().any(|f| f.path == *p) {
                    return Err(format!("后端 {id} 的文件不在清单 files 里：{p}"));
                }
            }
        }
        if !m.backends.iter().any(|b| b.vendor_ids.is_empty()) {
            return Err("清单缺少基础后端（vendorIds 为空）".into());
        }
    }
    Ok(m)
}

/// 把清单里的相对路径变成安全的本地路径：拒绝绝对路径、盘符、`..`。
pub fn safe_rel(rel: &str) -> Option<PathBuf> {
    if rel.trim().is_empty() {
        return None;
    }
    let p = Path::new(rel);
    if p.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(x) => {
                let s = x.to_string_lossy();
                if s.contains(':') {
                    return None;
                }
                out.push(x);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

pub fn sha256_file(p: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(p).map_err(|e| format!("打不开 {}：{e}", p.display()))?;
    let mut h = Sha256::new();
    std::io::copy(&mut f, &mut h).map_err(|e| format!("读 {} 失败：{e}", p.display()))?;
    Ok(format!("{:x}", h.finalize()))
}

pub fn dir_bytes(p: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(p) else {
        return 0;
    };
    let mut total = 0u64;
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() {
            total = total.saturating_add(dir_bytes(&e.path()));
        } else {
            total = total.saturating_add(md.len());
        }
    }
    total
}

/// 逐文件核对大小 + SHA256。返回总字节数。
///
/// 下载完和解压完各调一次：第一次防半包，第二次防解压坏。
pub fn verify_dir(dir: &Path, m: &Manifest) -> Result<u64, String> {
    verify_files(dir, m, &m.files.iter().collect::<Vec<_>>())
}

/// 只校验本次安装选中的文件（Intel 增量包不会带 ncnn 的文件）。
pub fn verify_selected(dir: &Path, m: &Manifest, backend: &str) -> Result<u64, String> {
    let files = m.files_for(backend)?;
    verify_files(dir, m, &files)
}

pub fn verify_files(
    dir: &Path,
    _m: &Manifest,
    files: &[&FileEntry],
) -> Result<u64, String> {
    let mut total = 0u64;
    for f in files {
        let rel = safe_rel(&f.path).ok_or_else(|| format!("不安全路径：{}", f.path))?;
        let p = dir.join(&rel);
        let md = std::fs::metadata(&p).map_err(|_| format!("缺文件：{}", f.path))?;
        if md.len() != f.size {
            return Err(format!("{} 大小不对：{} != {}", f.path, md.len(), f.size));
        }
        let got = sha256_file(&p)?;
        if !got.eq_ignore_ascii_case(&f.sha256) {
            return Err(format!("{} SHA256 不对", f.path));
        }
        total = total.saturating_add(md.len());
    }
    Ok(total)
}

/// 插帧包根目录：`<exe>/extras/enhance`（开发态回退到仓库的 `extras/enhance`）。
pub fn root_dir() -> PathBuf {
    if let Ok(d) = std::env::var("MH_ENHANCE_DIR") {
        let p = PathBuf::from(d);
        if p.is_dir() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(base) = exe.parent() {
            return base.join("extras").join("enhance");
        }
    }
    PathBuf::from("extras").join("enhance")
}

/// 正在用的引擎目录（安装器把校验通过的版本换名到这里）。
pub fn current_dir(root: &Path) -> PathBuf {
    root.join("current")
}

/// 上一版引擎目录（安装器保留一份，便于手工回退）。
pub fn previous_dir(root: &Path) -> PathBuf {
    root.join("previous")
}

/// 已安装版本（`current/version.txt`）。`None` = 没装。
pub fn installed(root: &Path) -> Option<(String, u64)> {
    let d = current_dir(root);
    let v = std::fs::read_to_string(d.join("version.txt")).ok()?;
    let v = v.trim().to_string();
    if v.is_empty() || !engine_present(&d) {
        return None;
    }
    Some((v, dir_bytes(&d)))
}

/// 目录里有没有至少一个插帧引擎 DLL（ncnn 基础包、ov / rs 增量包或 mvt）。
pub fn engine_present(dir: &Path) -> bool {
    dir.join("mh_rife_ncnn.dll").is_file()
        || dir.join("mh_rife_ov.dll").is_file()
        || dir.join("mh_rife_rs.dll").is_file()
        || dir.join("mh_rife_mvt.dll").is_file()
}

/// 已装后端（按文件判断，不信任文本记录）。
pub fn backends_in(dir: &Path) -> Vec<&'static str> {
    let mut out = Vec::new();
    if dir.join("mh_rife_ncnn.dll").is_file() {
        out.push("ncnn");
    }
    /* i 卡 Rust 引擎：自带 DirectML/ORT 依赖，目录里有 DLL 就算可用。 */
    if dir.join("mh_rife_rs.dll").is_file() {
        out.push("rs");
    }
    /* mvtools 后端：引擎 DLL + 自带的 VapourSynth C 核 + mv 插件 */
    if dir.join("mh_rife_mvt.dll").is_file()
        && dir.join("mvt").join("VapourSynth.dll").is_file()
        && dir
            .join("mvt")
            .join("vapoursynth64")
            .join("plugins")
            .join("libmvtools.dll")
            .is_file()
    {
        out.push("mvt");
    }
    if dir.join("mh_rife_ov.dll").is_file()
        && dir.join("openvino_c.dll").is_file()
        && dir.join("openvino.dll").is_file()
    {
        out.push("ov");
    }
    out
}

/// 某个后端在当前目录是否可用。ov 还要求 OpenVINO 运行库齐全。
pub fn backend_ready(dir: &Path, id: &str) -> bool {
    backends_in(dir).iter().any(|x| *x == id)
}

/// 已安装的 OpenVINO IR 分辨率（`models/<model>/rife-<w>x<h>.xml` + 同名 .bin）。
/// 只有对应分辨率有 IR 时才能把该档交给 ov；否则回退 ncnn。
pub fn ov_models_in(dir: &Path) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    let Ok(models) = std::fs::read_dir(dir.join("models")) else {
        return out;
    };
    for m in models.flatten() {
        if !m.path().is_dir() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(m.path()) else {
            continue;
        };
        for f in files.flatten() {
            let name = f.file_name().to_string_lossy().to_string();
            let Some(stem) = name.strip_prefix("rife-").and_then(|x| x.strip_suffix(".xml"))
            else {
                continue;
            };
            let Some((w, h)) = stem.split_once('x') else {
                continue;
            };
            let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>()) else {
                continue;
            };
            if f.path().with_extension("bin").is_file() && !out.contains(&(w, h)) {
                out.push((w, h));
            }
        }
    }
    out.sort_unstable();
    out
}

/// DXGI 探测到的显卡信息（进程级缓存）。
#[derive(Debug, Clone, Serialize)]
pub struct GpuInfo {
    pub vendor_id: u32,
    pub device_id: u32,
    pub name: String,
    pub dedicated_video_memory: u64,
}

/// 厂商名（日志/界面用）。
pub fn vendor_name(id: u32) -> &'static str {
    match id {
        0x8086 => "Intel",
        0x10DE => "NVIDIA",
        0x1002 => "AMD",
        0x1414 => "Microsoft",
        _ => "未知",
    }
}

/// 推荐的插帧后端：Intel → ov，其余 → ncnn。
///
/// 这里只负责“应该装哪套”，不判断是否已经安装——下载器会先补基础包，
/// 再按这个结果补 Intel 增量包；播放侧会再按目录里的实际文件回退。
pub fn recommended_backend() -> &'static str {
    match probe_gpu() {
        Some(g) if g.vendor_id == 0x8086 => "ov",
        _ => "ncnn",
    }
}

/// 读 DXGI 适配器（进程只探测一次；DXGI 枚举本身是毫秒级，不写配置）。
pub fn probe_gpu() -> Option<GpuInfo> {
    static CACHE: std::sync::OnceLock<Option<GpuInfo>> = std::sync::OnceLock::new();
    CACHE.get_or_init(probe_gpu_uncached).clone()
}

pub(super) fn is_virtual_adapter(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    ["mumu", "gameviewer", "virtual", "remote", "basic render", "spacedesk"]
        .iter()
        .any(|k| n.contains(k))
}

#[cfg(windows)]
pub(super) fn probe_gpu_uncached() -> Option<GpuInfo> {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
    };

    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let mut best: Option<GpuInfo> = None;
        let mut i = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(i) {
            i += 1;
            let Ok(desc) = adapter.GetDesc1() else {
                continue;
            };
            if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                continue;
            }
            let name = String::from_utf16_lossy(
                &desc.Description[..desc
                    .Description
                    .iter()
                    .position(|c| *c == 0)
                    .unwrap_or(desc.Description.len())],
            );
            if desc.VendorId == 0 || is_virtual_adapter(&name) {
                continue;
            }
            let info = GpuInfo {
                vendor_id: desc.VendorId,
                device_id: desc.DeviceId,
                name,
                dedicated_video_memory: desc.DedicatedVideoMemory as u64,
            };
            let better = match &best {
                None => true,
                Some(b) => {
                    info.dedicated_video_memory > b.dedicated_video_memory
                        || (info.dedicated_video_memory == b.dedicated_video_memory
                            && b.vendor_id == 0x1414)
                }
            };
            if better {
                best = Some(info);
            }
        }
        best
    }
}

#[cfg(not(windows))]
pub(super) fn probe_gpu_uncached() -> Option<GpuInfo> {
    None
}

