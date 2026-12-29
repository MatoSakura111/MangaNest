use super::*;

/// 判定规则版本。改判据就 +1（两边必须同步）。
pub const RULES_VER: u32 = 3;

/// 单集下限：真实动画一集至少几百 MB，15MB 已经非常宽松。
pub const MIN_EP_BYTES: u64 = 15 * 1024 * 1024;

/// 一整部加起来的下限：挡住"几个碎片凑成的伪合集"。
pub const MIN_SERIES_BYTES: u64 = 40 * 1024 * 1024;

pub const VIDEO_EXTS: &[&str] = &[
    ".mp4", ".mkv", ".avi", ".rmvb", ".rm", ".flv", ".mov", ".wmv", ".ts", ".m2ts", ".webm",
    ".m4v", ".mpg", ".mpeg",
];

/// 字幕组 / 汉化组 / 压制组：命中一个就当动画。
pub(super) const FANSUB_WORDS: &[&str] = &[
    "字幕组", "字幕社", "汉化组", "翻譯組", "翻译组", "压制组", "壓制組",
    "LoliHouse", "Lilith-Raws", "ANi", "Nekomoe", "SweetSub", "KitaujiSub",
    "Sakurato", "Nekomoe kissaten", "喵萌奶茶屋", "喵萌", "桜都字幕组", "樱都字幕组",
    "北宇治字幕组", "北宇治", "澄空学园", "华盟字幕社", "华盟", "极影字幕社", "极影",
    "轻之国度", "诸神字幕组", "诸神", "千夏字幕组", "千夏", "幻樱字幕组", "幻樱",
    "银光字幕组", "银光", "天使动漫", "动漫国字幕组", "动漫国", "漫猫字幕社", "漫猫",
    "云光字幕组", "星空字幕组", "prejudice-studio", "7³ACG", "7³acg", "DHR",
    "TSDM", "UHA-WINGS", "Airota", "Airota-Raws", "悠哈璃羽", "银光",
    "BeanSub", "JYFanSub", "HYSUB", "KTXP", "XKSUB", "FLSnow", "MCE",
    "SubsPlease", "Erai-raws", "HorribleSubs", "Judas", "Ohys-Raws",
];

/// 发布标记：只做辅证（没有字幕组、但有 SxxExx + 这些，仍未定）。
pub(super) const QUALITY_WORDS: &[&str] = &[
    "BDRip", "BDrip", "BluRay", "WEB-DL", "WEBRip", "WEB-ROOT", "1080p", "720p", "2160p",
    "HEVC", "x265", "x264", "AAC", "FLAC", "10bit", "Ma10p", "CHS", "CHT", "GB", "BIG5",
    "简繁", "简体", "繁体",
];

/// 目录名命中就整棵跳过（实测噪音来源，不是猜的）。
pub(super) const SKIP_DIRS: &[&str] = &[
    "windows", "program files", "program files (x86)", "programdata",
    "$recycle.bin", "system volume information", "recovery", "perflogs",
    "appdata", "node_modules", ".git", ".svn", "__pycache__",
    "steamlibrary", "steamapps", "wallpaper_engine", "wallpaper engine",
    "微信资料", "wechat files", "wechat", "qq文件", "tencent files",
    "照片", "录像", "camera", "dcim", "剪映视频", "图吧工具箱",
    "cache", "temp", "tmp", "thumbnails", "previews",
];

/// 目录名**前缀**命中就整棵跳过。
///
/// 这些目录带随机后缀（`btengine_e2e_jevqnohe`、`mh-anisvc-scan-25244-...`、
/// `engp_...`），精确名单记不过来；前缀足够长，不会误伤正常番名。
pub(super) const SKIP_DIR_PREFIXES: &[&str] = &[
    "btengine_e2e",
    "mh-anisvc",
    "mhscan_",
    "engp_",
];

/// 字面量正则编译失败只可能是"有人改坏了"：记一条错误、**降级**（认不出季/集），
/// 不让整个动画库打不开（与 `library::VOL_RE` 同一个口径）。
pub(super) fn compile(what: &str, pat: &str) -> Option<Regex> {
    match Regex::new(pat) {
        Ok(re) => Some(re),
        Err(e) => {
            tracing::error!(error = %e, regex = what, "动画判定的正则编译失败：该条规则降级为关闭");
            None
        }
    }
}

pub(super) static SEASON_DIR: Lazy<Option<Regex>> = Lazy::new(|| {
    compile(
        "SEASON_DIR",
        r"^(?i:season\s*0*(\d{1,2})|s0*(\d{1,2})|第\s*0*(\d{1,2})\s*季)$",
    )
});

pub(super) static MOVIE_RE: Lazy<Option<Regex>> = Lazy::new(|| {
    compile(
        "MOVIE_RE",
        r"(?i)剧场版|劇場版|电影|電影|the\s*movie|\bmovie\b",
    )
});

pub(super) static SXXE: Lazy<Option<Regex>> = Lazy::new(|| {
    compile("SXXE", r"[Ss](\d{1,2})[\s._-]*[Ee](\d{1,4})")
});

pub(super) static CN_EP: Lazy<Option<Regex>> =
    Lazy::new(|| compile("CN_EP", r"第\s*0*(\d{1,4})\s*[话話集]"));

pub(super) static BRACKET: Lazy<Option<Regex>> =
    Lazy::new(|| compile("BRACKET", r"[\[【][^\]】]{0,40}[\]】]"));

pub(super) static QUALITY_TAIL: Lazy<Option<Regex>> = Lazy::new(|| {
    compile(
        "QUALITY_TAIL",
        r"(?i)(?:[.\s_-]+(?:1080p|720p|2160p|BDRip|WEB-DL|HEVC|x265|x264|AAC).*)$",
    )
});

pub(super) static BRACKET_HINT: Lazy<Option<Regex>> =
    Lazy::new(|| compile("BRACKET_HINT", r"(?i)(?:sub|raws|字幕|汉化|压制)"));

pub(super) fn hit(re: &Lazy<Option<Regex>>, text: &str) -> bool {
    re.as_ref().map(|r| r.is_match(text)).unwrap_or(false)
}

/// 索引里的一条视频记录（与现版 `anime_index.json` 的 files[] 逐字一致）。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct AnimeFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mtime: i64,
    #[serde(default)]
    pub tag: String,
    /// 后端叠加进来的补集文件：归属固定为这一部（空 = 按所在目录归组）
    #[serde(default)]
    pub series: String,
}

/// 一集（给前端）。
#[derive(Clone, Debug, Serialize)]
pub struct Episode {
    pub path: String,
    pub name: String,
    pub s: u32,
    pub e: u32,
    pub size: u64,
    pub mtime: i64,
    pub tag: String,
}

/// 一部番（给前端）。字段名与现版 `group()` 的返回逐字一致。
#[derive(Clone, Debug, Serialize)]
pub struct Series {
    pub dir: String,
    pub name: String,
    pub folder: String,
    pub tag: String,
    pub count: usize,
    pub bytes: u64,
    pub latest: i64,
    pub eps: Vec<Episode>,
}

/// `anime_index.json`（字段与现版一致；`ver` 对不上 → 保留文件但标 `stale` 走旧版兜底）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AnimeIndex {
    #[serde(default)]
    pub at: String,
    #[serde(default)]
    pub ts: f64,
    #[serde(default)]
    pub ver: u32,
    #[serde(default)]
    pub files: Vec<AnimeFile>,
    /// 只在内存里用：没有索引 / 判定规则升级过
    #[serde(skip)]
    pub stale: bool,
}

/// 主目录：`animeRoot`，空 = `<安装目录>\download`（`data_dir` 的父目录）。
///
/// 它是**唯一**的下载落点，也是默认的管理范围。动画库不再有第二个"下载目录"
/// 键 —— 以前 `animeRoots`（扫描范围）和 `animeDlPath`（下载落点）各写一份，
/// 下载进 A、扫描看 B，下完的番永远进不了库。
pub fn anime_root(cfg: &serde_json::Map<String, Value>, data_dir: &Path) -> String {
    let raw = cfg
        .get("animeRoot")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !raw.is_empty() {
        return raw.to_string();
    }
    data_dir
        .parent()
        .unwrap_or(data_dir)
        .join("download")
        .to_string_lossy()
        .to_string()
}

/// 附加目录：`animeSources`（数组，或 `;` 分隔的字符串）。
///
/// 兼容旧的 `animeRoots`：老配置没迁过来之前按附加目录读，不会丢库。
pub fn anime_sources(cfg: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |s: &str| {
        let s = s.trim();
        if !s.is_empty() && !out.iter().any(|x: &String| x.eq_ignore_ascii_case(s)) {
            out.push(s.to_string());
        }
    };
    match cfg.get("animeSources") {
        Some(Value::Array(a)) => {
            for v in a {
                if let Some(s) = v.as_str() {
                    push(s);
                }
            }
        }
        Some(Value::String(s)) => {
            for r in s.split(';') {
                push(r);
            }
        }
        _ => {
            // 旧键：只在新键完全没出现时兜底，两者都在就以新键为准
            if let Some(Value::String(s)) = cfg.get("animeRoots") {
                for r in s.split(';') {
                    push(r);
                }
            }
        }
    }
    out
}

/// 扫描范围 = 主目录 + 附加目录（去重、保序）。
///
/// **不回落到全盘扫**：范围只由用户配置决定。留空就是主目录一个。
pub fn anime_scan_roots(cfg: &serde_json::Map<String, Value>, data_dir: &Path) -> Vec<String> {
    let mut out = vec![anime_root(cfg, data_dir)];
    for s in anime_sources(cfg) {
        if !out.iter().any(|x| x.eq_ignore_ascii_case(&s)) {
            out.push(s);
        }
    }
    out
}

/// 所有逻辑盘符（含 U 盘/光驱/网络盘）——「此电脑」抽屉用，不与扫描混用。
#[cfg(windows)]
pub fn logical_drives() -> Vec<String> {
    use windows::Win32::Storage::FileSystem::GetLogicalDrives;
    let mask = unsafe { GetLogicalDrives() };
    let mut out = Vec::new();
    for i in 0..26u32 {
        if (mask >> i) & 1 != 0 {
            out.push(format!("{}:\\", (b'A' + i as u8) as char));
        }
    }
    out
}

#[cfg(not(windows))]
pub fn logical_drives() -> Vec<String> {
    vec!["/".to_string()]
}

/// 所有**固定**磁盘（U 盘/光驱/网络盘不算 —— 插拔会让索引一直失效）。
#[cfg(windows)]
pub fn fixed_drives() -> Vec<String> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};

    let mut out = Vec::new();
    // 失败就回"C:\"：至少还能扫一个盘，不至于整个动画库空白
    let mask = unsafe { GetLogicalDrives() };
    if mask == 0 {
        return vec!["C:\\".to_string()];
    }
    for i in 0..26u32 {
        if (mask >> i) & 1 == 0 {
            continue;
        }
        let root = format!("{}:\\", (b'A' + i as u8) as char);
        let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
        // 3 = DRIVE_FIXED（定义在 Win32::System::WindowsProgramming，为一个常量多开 feature 不划算）
        if unsafe { GetDriveTypeW(PCWSTR(wide.as_ptr())) } == 3 {
            out.push(root);
        }
    }
    if out.is_empty() {
        out.push("C:\\".to_string());
    }
    out
}

#[cfg(not(windows))]
pub fn fixed_drives() -> Vec<String> {
    vec!["/".to_string()]
}

/// 大小写/分隔符归一（纯字符串归一化，避免热点循环里重复调用 canonicalize）。
pub fn norm_key(path: &str) -> String {
    path.trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

/// `path` 在不在 `prefixes` 里某一项之下（按目录边界，不是纯字符串前缀）。
///
/// `F:\动画` 不能命中 `F:\动画2`，所以比完要确认下一个字符就是分隔符。
pub fn under(path: &str, prefixes: &[String]) -> bool {
    let low = norm_key(path);
    prefixes.iter().any(|pre| {
        let pre = norm_key(pre);
        !pre.is_empty() && (low == pre || low.starts_with(&format!("{pre}\\")))
    })
}

/// 点目录与噪音目录。
pub fn skip_dir(name: &str) -> bool {
    let n = name.trim();
    if n.starts_with('.') {
        return true;
    }
    let low = n.to_lowercase();
    SKIP_DIRS.contains(&low.as_str())
        || SKIP_DIR_PREFIXES.iter().any(|p| low.starts_with(p))
}

/// 读旧索引时要剔掉的噪音目录（**故意比 `SKIP_DIRS` 窄**）。
///
/// 不动 `temp` / `cache` 这类通用名：单测和临时库常在 `%TEMP%` 下，
/// 用整份 `SKIP_DIRS` 会把正常条目一起删掉。
pub(super) const INDEX_NOISE: &[&str] = &["node_modules", "build-cache"];

pub(super) const INDEX_NOISE_PREFIXES: &[&str] = &[
    "btengine_e2e",
    "mh-anisvc",
    "mhscan_",
    "engp_",
];

pub(super) fn index_noise_dir(name: &str) -> bool {
    let low = name.trim().to_lowercase();
    INDEX_NOISE.contains(&low.as_str()) || INDEX_NOISE_PREFIXES.iter().any(|p| low.starts_with(p))
}

/// 索引里的一条记录是不是来自"已经不该再扫"的目录。
///
/// 只检查**文件所在目录链**，不看文件名本身（番名里出现 `tmp` 很常见）。
/// 旧索引里已经混进来的测试番靠这条在读取时就被剔掉 —— 不删磁盘文件。
pub fn path_skipped(path: &str) -> bool {
    let p = Path::new(path);
    let mut it = p.ancestors();
    it.next(); // 文件自身不算目录
    for a in it {
        if let Some(name) = a.file_name() {
            if index_noise_dir(&name.to_string_lossy()) {
                return true;
            }
        }
    }
    false
}

/// 文件名/路径里有没有字幕组、汉化组、压制组的标记。
///
/// ASCII 组名必须词边界匹配：`[ANi]` 认，`anime` / `paniponi` 里的 ani 不认
/// （现场：裸子串把两个普通目录整片收成了动画）。
pub fn fansub_hit(text: &str) -> String {
    let lower = text.to_lowercase();
    let lb = lower.as_bytes();
    for w in FANSUB_WORDS {
        if w.is_ascii() {
            let wl = w.to_ascii_lowercase();
            for (pos, _) in lower.match_indices(&wl) {
                let end = pos + wl.len();
                let prev_ok = pos == 0 || !lb[pos - 1].is_ascii_alphabetic();
                let next_ok = end >= lb.len() || !lb[end].is_ascii_alphabetic();
                if prev_ok && next_ok {
                    return (*w).to_string();
                }
            }
        } else if lower.contains(&w.to_lowercase()) {
            return (*w).to_string();
        }
    }
    // 通用形态：`[XXX字幕组]` / `[XXX-Raws]` / `[XXX Sub]`
    if let Some(re) = BRACKET.as_ref() {
        for m in re.find_iter(text) {
            let seg = m.as_str();
            if hit(&BRACKET_HINT, seg) {
                return seg
                    .trim_matches(|c| c == '[' || c == ']' || c == '【' || c == '】')
                    .to_string();
            }
        }
    }
    String::new()
}

/// 有没有发布质量标记（只做辅证）。
pub fn quality_hit(text: &str) -> bool {
    let low = text.to_lowercase();
    QUALITY_WORDS.iter().any(|w| low.contains(&w.to_lowercase()))
}

/// 文件名 → (季, 集)。识别顺序：`SxxExx` → `第N话/集` → 第一个独立数字。
pub fn episode_of(filename: &str) -> (u32, u32) {
    let stem = Path::new(filename)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| filename.to_string());
    if let Some(re) = SXXE.as_ref() {
        if let Some(c) = re.captures(&stem) {
            let s = c.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
            let e = c.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
            return (s, e);
        }
    }
    if let Some(re) = CN_EP.as_ref() {
        if let Some(c) = re.captures(&stem) {
            let e = c.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
            return (0, e);
        }
    }
    (0, bare_ep(&stem).unwrap_or(0))
}

/// 名字里的第一个独立数字：` - 03 [` / `[03]`。
///
/// 现版用的是带前后瞻的正则；Rust 的 regex 不支持 lookaround，所以手写一遍。
pub(super) fn bare_ep(stem: &str) -> Option<u32> {
    let chars: Vec<char> = stem.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if !chars[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && chars[i].is_ascii_digit() {
            i += 1;
        }
        let len = i - start;
        if len > 4 {
            continue;
        }
        let prev_ok = start == 0
            || matches!(
                chars[start - 1],
                ' ' | '\t' | '\n' | '\r' | '.' | '_' | '-' | '[' | '(' | '（'
            );
        let next_ok = i == chars.len()
            || matches!(
                chars[i],
                ' ' | '\t' | '\n' | '\r' | '.' | '_' | '-' | ']' | ')' | '）' | '话' | '集'
            );
        if prev_ok && next_ok {
            let s: String = chars[start..i].iter().collect();
            if let Ok(v) = s.parse::<u32>() {
                // 分辨率/画质/编码/年份 token 绝不能当集号（与 title::bare_ep 共用同一判据）。
                if super::title::is_quality_run(&chars, start, i, v) {
                    continue;
                }
                return Some(v);
            }
        }
    }
    None
}

/// 目录名 → 番名：去掉 `[字幕组][1080p]` 之类的括号段和质量尾巴。
pub fn clean_name(folder: &str) -> String {
    let s = match BRACKET.as_ref() {
        Some(re) => re.replace_all(folder, " ").to_string(),
        None => folder.to_string(),
    };
    let s = match QUALITY_TAIL.as_ref() {
        Some(re) => re.replace(&s, "").to_string(),
        None => s,
    };
    let s = {
        let mut out = String::new();
        let mut last_space = false;
        for ch in s.chars() {
            if ch.is_whitespace() {
                if !last_space {
                    out.push(' ');
                }
                last_space = true;
            } else {
                out.push(ch);
                last_space = false;
            }
        }
        out
    };
    let got = s.trim_matches(|c: char| c == ' ' || c == '.' || c == '_' || c == '-').to_string();
    if got.is_empty() {
        folder.to_string()
    } else {
        got
    }
}

/// `Season 01` / `S2` / `第3季` → 是否为季目录。
pub fn is_season_dir(name: &str) -> bool {
    season_no(name) > 0
}

/// `Season 01` / `S2` / `第3季` → 季号；不是季目录回 0。
pub fn season_no(path: &str) -> u32 {
    let base = Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let base = base.trim();
    let Some(re) = SEASON_DIR.as_ref() else {
        return 0;
    };
    let Some(c) = re.captures(base) else {
        return 0;
    };
    for i in 1..=3 {
        if let Some(m) = c.get(i) {
            if let Ok(v) = m.as_str().parse() {
                return v;
            }
        }
    }
    0
}

