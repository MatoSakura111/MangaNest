use super::*;

/// 封面选取口径的版本。**改了"挑哪张图"就 +1。**
///
/// 2：系列封面改为 目录图 → 映射 → 搜索 → 内嵌；缓存键统一归一化路径。
/// 3：搜索结果按季数挑（`无职转生 第三季` 不再套第一季海报）；搜索缓存键也带版本。
/// 挑封面的口径版本。改了档位顺序 / 判定就必须 +1，否则老缓存里的 100px 图
/// 会一直盖住新结果（同一个 key，永远不会重取）。
pub(super) const COVER_RECIPE: u32 = 4;

/// Bangumi 封面档位（顺序就是尝试顺序：`medium` 800px 最划算）。
/// Bangumi 的封面档位，**从大到小**试。
///
/// ⚠ 顺序就是画质：`small`≈50 / `medium`≈100 / `common`≈200 / `large`≈400。
/// 以前按 medium 优先，取回来 100px，`fit_width_jpeg` 只缩不放，于是库里
/// 每张卡都是 100px 硬撑到几百像素 —— 一眼糊。medium 只当最后的兜底。
pub(super) const BGM_SIZES: &[&str] = &["large", "common", "grid", "medium"];

/// 搜索缓存有效期：7 天。番名到封面的映射不会天天变。
pub(super) const SEARCH_TTL: f64 = 7.0 * 24.0 * 3600.0;

/// 连不上 Bangumi 之后静默多久。
pub(super) const DOWN_SECS: f64 = 120.0;

pub(super) const FIT_W: u32 = 480;

/// 封面输出宽度档位：≤200 走 200（联想/顶条），≤320 走 320（卡片），更大统一 480。
/// 固定档位让小尺寸请求不再落进 480 档，避免浏览器解码大图白占内存。
pub(super) fn norm_pic_width(width: u32) -> u32 {
    if width <= 200 {
        200
    } else if width <= 320 {
        320
    } else {
        FIT_W
    }
}

/// 取图并发上限。预烤命中不占闸门；远程 12 路避免慢图拖住整屏队列。
pub(super) const PIC_CONCURRENCY: usize = 12;

/// 单张图失败后多久内不再重试（秒）。10 秒：短抖动很快恢复，
/// 又不至于让一张坏图每次滚动都重发（前端 `retry=1` 可绕过它）。
pub(super) const PIC_FAIL_SECS: f64 = 10.0;

/// 单条链路（镜像 / 原站，仅 Bangumi 等海外云传输链路）失败后的熔断时长（秒）。
/// 普通源站图床按各自 host 直连拉取，不参与全局熔断连坐，避免一图超时整屏 404。
pub(super) const PIC_DOWN_SECS: f64 = 25.0;

/// 单次出网超时（秒）。镜像压缩档最慢会贴到 3 秒，3 秒会把边缘图砍成灰块；
/// 放 8 秒只影响失败路径，竞速先成功的一方仍立即返回。
pub(super) const PIC_TIMEOUT_SECS: u64 = 8;

/// 源站图床（ani7 / girigiri / akianime / 百度）超时。这条链路要浏览器 UA +
/// 跳过证书校验，慢一点，但 8 秒会把一屏封面拖成“怎么还不出来”，压到 5 秒。
pub(super) const SRC_IMAGE_TIMEOUT_SECS: u64 = 5;

/// 每隔多久重新做一次「镜像 vs 原站」竞速，感知 VPN 开关（秒）。
pub(super) const PIC_RACE_SECS: f64 = 60.0;

/// 内存热缓存条数与 TTL。磁盘命中也要走一次 read + 图片头校验，热图直接回内存；
/// 256 张 × 30~60KB 大约 8~15MB，换首屏秒开很划算。
pub(super) const HOT_MAX: usize = 256;

/// 热缓存总字节上限：单张超限不入缓存，满额按最旧淘汰。
pub(super) const HOT_MAX_BYTES: usize = 16 * 1024 * 1024;

pub(super) const HOT_TTL_SECS: f64 = 600.0;

/// 后台库封面预热的 worker 数。低并发：2 条同时出网，既比单线程快，
/// 又不会把远程 HTTP 连接池全占满。
pub(super) const WARM_WORKERS: usize = 2;

/// 联想池封面预热：2 条并发 + 逐张间隔，避免开机瞬间集中出网/解码。
pub(super) const POOL_WARM_WORKERS: usize = 2;
pub(super) const POOL_WARM_GAP_MS: u64 = 60;
/// 联想池失败记忆表上限（保留到期最晚的条目）。
pub(super) const POOL_BAD_MAX: usize = 512;
/// 取图失败记忆表上限。
pub(super) const PIC_FAILS_MAX: usize = 512;

pub(super) type PicOutcome = Option<(Vec<u8>, String)>;

#[derive(Clone)]
pub(super) struct HotEntry {
    pub(super) blob: Arc<Vec<u8>>,
    pub(super) mime: String,
    pub(super) at: f64,
}


/// 缓存 key 里的路径归一化：`\` → `/`、折叠重复斜杠、去尾斜杠、盘符小写。
///
/// 同一个目录在索引里是 `F:\x`、浏览器/手工请求里可能是 `F:/x`：
/// 不归一化就会**同一个番生成两份缓存**，界面看到的那份可能正是要淘汰的旧图
/// （2026-11-23：界面读 `f578498…`，我验证读的是另一份 `1da71ac…`，两边结论相反）。
pub(super) fn dir_key(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    while s.contains("//") {
        s = s.replace("//", "/");
    }
    let s = s.trim_end_matches('/').to_string();
    if s.len() >= 2 && s.as_bytes()[1] == b':' {
        let mut out = s.clone();
        out.replace_range(0..1, &s[..1].to_lowercase());
        return out;
    }
    s
}

/// 系列封面名字签名：保留括号副标题（`作品 (2020)` ≠ `作品 (剧场版)`），只归一空白/大小写。
pub(super) fn series_name_sig(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// 目录级封面指纹（mtime 微秒 + 字节数）；目录里换图/同名覆盖都会改 key。
pub(super) fn dir_cover_stamp(dir: &str) -> String {
    for f in ["cover.jpg", "poster.jpg", "folder.jpg"] {
        let p = Path::new(dir).join(f);
        if let Ok(m) = std::fs::metadata(&p) {
            if !m.is_file() || m.len() == 0 { continue; }
            let mt = m.modified().ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_micros()).unwrap_or(0);
            return format!("{f}:{mt}:{}", m.len());
        }
    }
    "none".to_string()
}

/// 目录名里的 `[bgm-N]` 作为源签名的一部分。
pub(super) fn dir_bgm_sig(dir: &str) -> String {
    let folder = Path::new(dir).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    if let Some(pos) = folder.find("[bgm-") {
        let id: String = folder[pos + 5..].chars().take_while(|c| c.is_ascii_digit()).collect();
        if !id.is_empty() { return format!("sid:{id}"); }
    }
    "sid:0".to_string()
}

/// 系列封面的缓存文件名：版本 + 原文签名 + 归一化目录 + 目录封面指纹 + 目录 bgm 源签名。
pub(super) fn series_cache_key(name: &str, dir: &str) -> String {
    core_covers::cache_key(&format!(
        "v{COVER_RECIPE}|{}|{}|{}|{}",
        series_name_sig(name), dir_key(dir), dir_cover_stamp(dir), dir_bgm_sig(dir)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn series_key_distinguishes_cleaned_same_names() {
        let a = series_cache_key("作品 (2020)", "D:/a");
        let b = series_cache_key("作品 (剧场版)", "D:/a");
        assert_ne!(a, b, "清理后同名不得共键");
        assert_eq!(a, series_cache_key("作品  (2020)", "D:/a"));
    }
}

#[derive(Clone, Default)]
pub(super) struct WarmState {
    pub(super) busy: bool,
    pub(super) done: usize,
    pub(super) miss: usize,
    pub(super) t0: f64,
    pub(super) last: f64,
}

/// 搜索联想候选池的封面预热进度（与库内番封面预热分开，互不抢状态）。
#[derive(Default, Clone)]
pub(super) struct PoolWarmState {
    pub(super) busy: bool,
    pub(super) done: usize,
    pub(super) miss: usize,
    pub(super) total: usize,
    pub(super) t0: f64,
    pub(super) last: f64,
    /// 失败过的封面：6 小时内不再重试（死链重试一次 8 秒，51 条就是 100 秒）
    pub(super) bad: std::collections::HashMap<String, f64>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Pick {
    Unknown,
    Mirror,
    Origin,
}

/// 单张图失败的两类原因。**只有 Down 才允许把整条链路记成熔断**：
/// 一张图 404 / 403 / 返回 HTML 错误页，是这张图自己的事，不能连坐
/// 同一图床后面所有封面 —— 否则一张坏图会让 45 秒内所有新封面都打不开。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum FetchFail {
    Down,
    Content,
}

/// 取图链路状态：自动判网 + 失败记忆 + 链路熔断。
///
///  的口径：开 VPN 走原站、没开走镜像，允许双线程兜底。
/// 首次（或每 60 秒）镜像 / 原站竞速一次，胜者记成 prefer，之后单发。
pub(super) struct NetState {
    pub(super) prefer: Pick,
    pub(super) mirror_down: f64,
    pub(super) origin_down: f64,
    pub(super) next_race: f64,
    /// `URL|宽度` → 失败记忆到期时间
    pub(super) fails: HashMap<String, f64>,
}

impl Default for NetState {
    fn default() -> Self {
        Self {
            prefer: Pick::Unknown,
            mirror_down: 0.0,
            origin_down: 0.0,
            next_race: 0.0,
            fails: HashMap::new(),
        }
    }
}

pub struct CoverService {
    pub(super) warm: Mutex<WarmState>,
    /// 联想池封面预热：候选池一次几百张，单独记进度，别和库内预热互相覆盖
    pub(super) pool_warm: Mutex<PoolWarmState>,
    /// Bangumi 熔断到期时间（epoch 秒）
    pub(super) down_until: Mutex<f64>,
    /// 搜索串行化：一屏几十张卡同时进来只该查一次
    /// BE-04：按番名分片锁，慢搜索只卡同名请求。
    pub(super) search: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// 取图链路状态（自动判网 / 失败记忆 / 熔断）
    pub(super) net: Mutex<NetState>,
    /// 取图并发闸门：8 条同时出网，其余排队
    pub(super) sem: tokio::sync::Semaphore,
    /// 内存热缓存：`URL|宽度` → 已压好的图。进程内最前面的一层，
    /// 命中时连磁盘都不碰。
    pub(super) hot: Mutex<HashMap<String, HotEntry>>,
    /// 同 URL + 宽度 的请求合并。第一个请求当 leader 去取图，
    /// 后来者只订阅结果，避免同一张图打满 8 条并发。
    pub(super) inflight: Mutex<HashMap<String, tokio::sync::watch::Sender<PicOutcome>>>,
}

impl Default for CoverService {
    fn default() -> Self {
        Self::new()
    }
}

/// leader 取图结束（成功、失败、取消）时，把同一个 key 的等待者一起叫醒。
/// 正常结束用 `finish` 发结果；如果中途 `?` / 任务被取消，Drop 会发 `None`，
/// 后来者就不会永久挂在 `changed()` 上。
pub(super) struct InflightGuard<'a> {
    pub(super) svc: &'a CoverService,
    pub(super) key: String,
    pub(super) tx: tokio::sync::watch::Sender<PicOutcome>,
    pub(super) done: bool,
}

impl<'a> InflightGuard<'a> {
    pub(super) fn finish(mut self, out: PicOutcome) {
        self.done = true;
        self.svc
            .inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
        let _ = self.tx.send(out);
    }
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        self.svc
            .inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
        let _ = self.tx.send(None);
    }
}
