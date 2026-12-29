use super::*;

/// 中继路径前缀：`GET <PREFIX><token>/<名字>`。播放器拿到的就是这条。
pub const PREFIX: &str = "/api/anime/onsrc/hls/";

/// 一个会话 = 一次播放。留足 12 个名额，确保片尾预热下一集与快速换集不会误淘汰正在播的会话。
pub(super) const MAX_SESSIONS: usize = 12;

/// 会话空闲多久算死（用户关掉播放器就不再有人来要段）。
pub(super) const SESSION_IDLE: Duration = Duration::from_secs(30 * 60);

/// 段缓存上限（每会话）。190KB × 48 ≈ 9MB —— 拖动/回退时内存直出。
pub(super) const SEG_CACHE: usize = 48;

/// 单条顺序预读保留的缓冲窗口；不增加同时打开的上游连接数。
pub(super) const LOOKAHEAD: usize = 5;

/// 主列表套主列表最多跟几层。
pub(super) const MAX_MASTER_DEPTH: usize = 4;

/// 这次会话整块剔掉的广告。前端不参与任何判定。
#[derive(Debug, Clone, Copy, Default)]
pub struct Ads {
    pub n: usize,
    pub secs: f64,
    pub urls: usize,
}

impl Ads {
    pub fn to_json(&self) -> Value {
        json!({"n": self.n, "secs": (self.secs * 10.0).round() / 10.0, "urls": self.urls})
    }
}


/// 广告路径特征（实测）：暴风的中插广告 URL 自己写着
/// `.../video/adjump/time/17932819848870000000.ts`。
///
/// ⚠ 只认「**整段**路径等于这些词」或显式的 `adjump` —— 正常目录 `/video/advent/`
/// 不能因为以 ad 开头就被当成广告。
pub(super) const AD_SEGS: &[&str] = &["ad", "ads", "adv", "advert", "preroll", "gg"];

pub(super) fn path_of(url: &str) -> String {
    let rest = match url.find("://") {
        Some(i) => &url[i + 3..],
        None => url,
    };
    let after_host = match rest.find('/') {
        Some(i) => &rest[i..],
        None => "/",
    };
    after_host
        .split(['?', '#'])
        .next()
        .unwrap_or("/")
        .to_string()
}

pub(super) fn ad_path(url: &str) -> bool {
    path_of(url)
        .split('/')
        .map(|s| s.trim().to_ascii_lowercase())
        .any(|seg| !seg.is_empty() && (AD_SEGS.contains(&seg.as_str()) || seg.contains("adjump")))
}

/// 首块只认 `adjump` 强广告路径；普通 `/ad/` 目录可能是正片内容，必须保留。
pub(super) fn ad_path_strong(url: &str) -> bool {
    path_of(url)
        .split('/')
        .map(|s| s.trim().to_ascii_lowercase())
        .any(|seg| !seg.is_empty() && seg.contains("adjump"))
}

/// `#EXT-X-DATERANGE` 里的 Apple interstitial：
/// `CLASS="com.apple.hls.interstitial"` 且带 `X-ASSET-URI` / `X-ASSET-LIST`。
/// 只删这一行标记，播放器就不会去请求广告资产；正片分段一个不动。
pub(super) fn daterange_ads(lines: &[&str]) -> (HashSet<usize>, usize, f64, usize) {
    let mut gone = HashSet::new();
    let mut secs = 0.0f64;
    for (i, line) in lines.iter().enumerate() {
        let s = line.trim();
        if !s.starts_with("#EXT-X-DATERANGE:")
            || !s.contains("CLASS=\"com.apple.hls.interstitial\"")
            || !(s.contains("X-ASSET-URI=\"") || s.contains("X-ASSET-LIST=\""))
        {
            continue;
        }
        gone.insert(i);
        if let Some(v) = attr_num(s, "DURATION") {
            secs += v;
        }
    }
    let n = gone.len();
    (gone, n, secs, n)
}

/// 取 `KEY=数字` 的属性；只用于 DURATION，解析失败就当 0。
pub(super) fn attr_num(line: &str, key: &str) -> Option<f64> {
    let pat = format!("{key}=");
    let start = line.find(&pat)? + pat.len();
    let rest = line[start..].trim_start();
    if let Some(inner) = rest.strip_prefix('"') {
        let end = inner.find('"')?;
        return inner[..end].parse::<f64>().ok();
    }
    let end = rest.find([',', '"']).unwrap_or(rest.len());
    rest[..end].trim().parse::<f64>().ok()
}

/// 按 `#EXT-X-DISCONTINUITY` 切块 → (每块的行下标, 断点行下标)。
///
/// 断点在这里是**分隔符**：删掉任一侧的块，它也要一起没 ——
/// 否则暴风 5:01 剔完中插还会剩一个空断点（实测要求剔完那里不再有断点）。
pub(super) fn pl_blocks(lines: &[&str]) -> (Vec<Vec<usize>>, Vec<usize>) {
    let mut blocks: Vec<Vec<usize>> = vec![Vec::new()];
    let mut seps = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if line.trim() == "#EXT-X-DISCONTINUITY" {
            seps.push(i);
            blocks.push(Vec::new());
            continue;
        }
        if let Some(last) = blocks.last_mut() {
            last.push(i);
        }
    }
    (blocks, seps)
}

/// 一块的 (分段数, 总时长, 有没有路径命中广告特征, 命中路径的分段数)。
pub(super) fn block_stat(lines: &[&str], idxs: &[usize], base: &str) -> (usize, f64, bool, usize) {
    let mut segs = 0usize;
    let mut dur = 0.0f64;
    let mut hit = false;
    let mut ad_segs = 0usize;
    for &i in idxs {
        let s = lines[i].trim();
        if let Some(rest) = s.strip_prefix("#EXTINF:") {
            let num = rest.split(',').next().unwrap_or("").trim();
            if let Ok(v) = num.parse::<f64>() {
                dur += v;
            }
        } else if !s.is_empty() && !s.starts_with('#') {
            segs += 1;
            if ad_path(&crate::anime_onsrc::abs_url(base, s)) {
                hit = true;
                ad_segs += 1;
            }
        }
    }
    (segs, dur, hit, ad_segs)
}

/// 标准里显式标出的广告区间：`#EXT-X-CUE-OUT` … `#EXT-X-CUE-IN`。
/// 这类标记是上游自己放的，和正片不会混淆；只认**成对闭合**的区间，
/// 没有 CUE-IN 的（截断、误标、整集就是广告）一律不删。
pub(super) fn cue_ranges(lines: &[&str]) -> (HashSet<usize>, usize, f64, usize) {
    let mut open: Option<usize> = None;
    let mut gone = HashSet::new();
    let mut segs = 0usize;
    let mut secs = 0.0f64;
    let mut islands = 0usize;
    for (i, line) in lines.iter().enumerate() {
        let s = line.trim();
        if s.starts_with("#EXT-X-CUE-OUT") && !s.starts_with("#EXT-X-CUE-OUT-CONT") {
            if open.is_none() {
                open = Some(i);
            }
            continue;
        }
        if let Some(a) = open {
            if s.starts_with("#EXT-X-CUE-IN") {
                for j in a..=i {
                    gone.insert(j);
                }
                islands += 1;
                open = None;
                continue;
            }
            if let Some(rest) = s.strip_prefix("#EXTINF:") {
                if let Ok(v) = rest.split(',').next().unwrap_or("").trim().parse::<f64>() {
                    secs += v;
                }
            } else if !s.is_empty() && !s.starts_with('#') {
                segs += 1;
            }
        }
    }
    if open.is_some() {
        return (HashSet::new(), 0, 0.0, 0);
    }
    (gone, segs, secs, islands)
}

/// 一块里有没有 `adjump` 这种强广告路径。
pub(super) fn block_strong(lines: &[&str], idxs: &[usize], base: &str) -> bool {
    idxs.iter().any(|&i| {
        let s = lines[i].trim();
        !s.is_empty()
            && !s.starts_with('#')
            && ad_path_strong(&crate::anime_onsrc::abs_url(base, s))
    })
}

/// 整块找广告 → (要丢掉的行下标, 广告统计)。
///
/// 三条实测事实：
/// 1. **路径命中广告特征**（`/video/adjump/...`、`/ads/` 这类）→ 整块删掉，
///    不管在第几段。akianime 5:02 的中插 9 段全是 `adjump` 路径。
/// 2. **标准 CUE-OUT / CUE-IN 标出的区间** → 按标记删，见 `cue_ranges`。
/// 3. **Apple interstitial DATERANGE** → 只删标记行，见 `daterange_ads`。
///
/// ⚠ 别再按「片头第一块」猜。2026-11-27 抽帧验过：anime7 和 mxdm 开头那块
/// 5 段约 20 秒是**正片**（ANIPLEX 片头 + 星空开场），删掉等于每集少 20 秒。
/// 首块只允许 `adjump` 这种强特征删，普通 `/ad/`/`/gg/` 目录名一律保留。
/// 同主机、哈希文件名的贴片没有可靠特征，宁可留着 —— 删错是丢内容，
/// 不删只是多看一眼广告。
///
/// 中间的其它断点一律不碰 —— 这些 CDN 每 5 段一个断点，是正常接缝。
pub fn ad_lines(lines: &[&str], base: &str) -> (HashSet<usize>, Ads) {
    let none = (HashSet::new(), Ads::default());
    let (cue_gone, cue_segs, cue_secs, cue_islands) = cue_ranges(lines);
    let (dr_gone, dr_n, dr_secs, dr_urls) = daterange_ads(lines);
    let (blocks, seps) = pl_blocks(lines);
    let stats: Vec<(usize, f64, bool, usize)> =
        blocks.iter().map(|b| block_stat(lines, b, base)).collect();
    let total_segs: usize = stats.iter().map(|x| x.0).sum();
    let first_content = stats.iter().position(|x| x.0 > 0);
    let mut drop: HashSet<usize> = HashSet::new();
    for (bi, (n, _d, hit, ad_segs)) in stats.iter().enumerate() {
        if !*hit {
            continue;
        }
        // 首块里只要还有正片分段，就整块保留；只有整块都是 adjump 贴片才删。
        // 这样「开场正片 + 一小段贴片」不会再因为块级判定被整块砍掉。
        if Some(bi) == first_content {
            if *ad_segs < *n || !block_strong(lines, &blocks[bi], base) {
                continue;
            }
        }
        drop.insert(bi);
    }
    if drop.is_empty() && cue_gone.is_empty() && dr_gone.is_empty() {
        return none;
    }
    let path_segs: usize = drop.iter().filter_map(|i| stats.get(*i)).map(|x| x.0).sum();
    let left_segs = total_segs.saturating_sub(path_segs + cue_segs);
    // 保险：剔完剩下不到一半（或没几段），说明特征误伤了这条线路，
    // 整份原样放行 —— 宁可带广告，也不能让播放器打不开。
    // DATERANGE 只删标记行、不删分段，不受这条保险限制。
    if (path_segs > 0 || cue_segs > 0) && (left_segs < 20 || left_segs * 2 < total_segs) {
        return none;
    }
    let mut gone = cue_gone;
    gone.extend(dr_gone);
    for &bi in &drop {
        gone.extend(blocks[bi].iter().copied());
        // 块前 / 块后各一个分隔断点
        for si in [bi.wrapping_sub(1), bi] {
            if let Some(&line_idx) = seps.get(si) {
                gone.insert(line_idx);
            }
        }
    }
    let path_secs: f64 = drop.iter().filter_map(|i| stats.get(*i)).map(|x| x.1).sum();
    (
        gone,
        Ads {
            n: drop.len() + cue_islands + dr_n,
            secs: path_secs + cue_secs + dr_secs,
            urls: drop.len() + cue_islands + dr_urls,
        },
    )
}

pub(super) struct Inner {
    /// 本机名 → 上游地址
    pub(super) urls: HashMap<String, String>,
    /// 上游地址 → 本机名
    pub(super) names: HashMap<String, String>,
    /// 本机名 → 重写后的 m3u8 文本
    pub(super) plcache: HashMap<String, String>,
    /// 资源名，按出现顺序（预读要用）
    pub(super) segs: Vec<String>,
    /// 资源名 → bytes（LRU，容量 SEG_CACHE）
    pub(super) cache: VecDeque<(String, Vec<u8>)>,
    pub(super) at: Instant,
}

pub struct Session {
    pub token: String,
    pub(super) referer: String,
    pub(super) entry: String,
    /// 直链文件（GiriGiri 的 MP4）：没有播放列表可解析，整文件透传。
    pub(super) direct: bool,
    pub(super) ads: Mutex<Ads>,
    pub(super) inner: Mutex<Inner>,
    pub(super) warming: Mutex<bool>,
    pub(super) inflight: AtomicUsize,
    /// 预读窗口锚点：下一个期望预读的起始段索引，只随播放器位置移动。
    pub(super) ahead_from: AtomicUsize,
    /// 播放器正在处理的分段请求数，预读据此让路。
    pub(super) player_inflight: AtomicUsize,
    /// 全 session 上游分段并发硬闸（最多 2 个并发分段下载）。
    pub(super) seg_permits: tokio::sync::Semaphore,
    /// 同分段单飞去重表（watch 通道无丢唤醒竞态）：预取与播放器同要一段时复用同一条上游下载。
    pub(super) inflight_segs: Mutex<HashMap<String, watch::Sender<bool>>>,
    pub(super) dead: AtomicBool,
    /// prepare 只跑一份：起播后台、播放器第一跳、体检共用同一个结果。
    pub(super) prep: OnceCell<Result<(), String>>,
    /// 签名过期重解析上下文（SRC-04，仅 play 创建的会话挂载）。
    pub(super) refresh: Mutex<Option<crate::onsrc_resolve::RefreshCtx>>,
}

impl Session {
    /// 播放器要的那条本机地址（不含 host）。
    pub fn local_path(&self, name: &str) -> String {
        format!("{PREFIX}{}/{name}", self.token)
    }

    pub fn ads(&self) -> Ads {
        *lock(&self.ads)
    }

    /// 直链文件：整文件透传，没有播放列表与分段。
    pub fn is_direct(&self) -> bool {
        self.direct
    }

    /// 入口文件名（播放列表是 `index.m3u8`，直链是 `file.<ext>`）。
    pub fn entry_name(&self) -> &str {
        &self.entry
    }

    /// 体检/测速要用的只读视图。
    pub fn referer(&self) -> &str {
        &self.referer
    }

    pub fn segs(&self) -> Vec<String> {
        lock(&self.inner).segs.clone()
    }

    pub fn url_of(&self, name: &str) -> Option<String> {
        lock(&self.inner).urls.get(name).cloned()
    }

    /// 已经重写过的播放列表文本（取分辨率用）。
    pub fn pl_texts(&self) -> Vec<String> {
        lock(&self.inner).plcache.values().cloned().collect()
    }

    /// 上游地址 → 本机名。播放列表叫 `p<N>.m3u8`，分段叫 `r<N>`。
    pub(super) fn local_name(inner: &mut Inner, url: &str) -> String {
        if let Some(got) = inner.names.get(url) {
            return got.clone();
        }
        let is_pl = path_of(url).to_ascii_lowercase().ends_with(".m3u8");
        let got = if is_pl {
            let n = inner
                .names
                .values()
                .filter(|x| x.ends_with(".m3u8"))
                .count();
            format!("p{n}.m3u8")
        } else {
            let n = format!("r{}", inner.segs.len());
            inner.segs.push(n.clone());
            n
        };
        inner.urls.insert(got.clone(), url.to_string());
        inner.names.insert(url.to_string(), got.clone());
        got
    }

    pub(super) fn seg_index(&self, name: &str) -> Option<usize> {
        lock(&self.inner).segs.iter().position(|x| x == name)
    }

    pub(super) fn cache_get(&self, name: &str) -> Option<Vec<u8>> {
        let mut inner = lock(&self.inner);
        let pos = inner.cache.iter().position(|(k, _)| k == name)?;
        let item = inner.cache.remove(pos)?;
        let body = item.1.clone();
        inner.cache.push_back(item);
        Some(body)
    }

    pub(super) fn cache_put(&self, name: &str, body: Vec<u8>) {
        let mut inner = lock(&self.inner);
        if let Some(pos) = inner.cache.iter().position(|(k, _)| k == name) {
            inner.cache.remove(pos);
        }
        inner.cache.push_back((name.to_string(), body));
        while inner.cache.len() > SEG_CACHE {
            inner.cache.pop_front();
        }
    }
}

/// token → 会话，按最近使用排序（超过 MAX_SESSIONS 淘汰最旧的）。
pub(super) struct Registry {
    pub(super) order: VecDeque<String>,
    pub(super) map: HashMap<String, Arc<Session>>,
}

pub(super) fn registry() -> &'static Mutex<Registry> {
    // HashMap::new() 不是 const，只能走 OnceLock（VecDeque::new 是 const，这里统一）
    static R: std::sync::OnceLock<Mutex<Registry>> = std::sync::OnceLock::new();
    R.get_or_init(|| {
        Mutex::new(Registry {
            order: VecDeque::new(),
            map: HashMap::new(),
        })
    })
}

pub(super) fn rand32() -> u32 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    h.write_u128(nanos);
    h.finish() as u32
}

/// 直链（MP4）还是播放列表：只有 m3u8 / m3u 才走解析与剔广告。
///
/// GiriGiri 一半条目给的是 `ana.girigirilove.com/.../01.mp4`，另一半是
/// `akua.girigirilove.com/.../playlist.m3u8` —— 两种都得能播。
pub(super) fn is_playlist(url: &str) -> bool {
    let head = url
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    head.ends_with(".m3u8") || head.ends_with(".m3u") || head.contains("m3u8")
}

/// 直链文件在本机叫什么：扩展名跟上游走（mpv 会按它挑解复用器）。
pub(super) fn file_entry(url: &str) -> String {
    let head = url
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let ext = head.rsplit('.').next().unwrap_or("");
    let ext = match ext {
        "mp4" | "mkv" | "webm" | "flv" | "mov" | "m4v" => ext,
        _ => "mp4",
    };
    format!("file.{ext}")
}

/// 起一个会话。
///
/// ★ token 必须带随机位：以前是「毫秒 + id(vurl)」，命中 90 秒直链缓存时 got 是
/// 同一个 tuple、vurl 是同一个对象 → 同一毫秒内两次调用拿到**完全相同的 token**，
/// 静默覆盖正在播的会话，播放器下一次请求分段就 404（用户看到"播着播着链接过期"）。
/// 而 warm 和 play 天然前后脚。
pub fn new_session(tag: &str, vurl: &str, referer: &str) -> Arc<Session> {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let token = format!("{tag}{:08x}{:08x}", ms & 0xFFFF_FFFF, rand32());
    let mut inner = Inner {
        urls: HashMap::new(),
        names: HashMap::new(),
        plcache: HashMap::new(),
        segs: Vec::new(),
        cache: VecDeque::new(),
        at: Instant::now(),
    };
    let direct = !is_playlist(vurl);
    let entry = if direct {
        file_entry(vurl)
    } else {
        "index.m3u8".to_string()
    };
    inner.urls.insert(entry.clone(), vurl.to_string());
    inner.names.insert(vurl.to_string(), entry.clone());
    let sess = Arc::new(Session {
        token: token.clone(),
        referer: referer.to_string(),
        entry,
        direct,
        ads: Mutex::new(Ads::default()),
        inner: Mutex::new(inner),
        warming: Mutex::new(false),
        inflight: AtomicUsize::new(0),
        ahead_from: AtomicUsize::new(0),
        player_inflight: AtomicUsize::new(0),
        seg_permits: tokio::sync::Semaphore::new(2),
        inflight_segs: Mutex::new(HashMap::new()),
        dead: AtomicBool::new(false),
        prep: OnceCell::new(),
        refresh: Mutex::new(None),
    });
    let mut reg = lock(registry());
    reg.map.insert(token.clone(), sess.clone());
    reg.order.push_back(token);
    while reg.order.len() > MAX_SESSIONS {
        if let Some(old) = reg.order.pop_front() {
            if let Some(s) = reg.map.remove(&old) {
                s.dead.store(true, Ordering::SeqCst);
            }
        }
    }
    sess
}

/// 给会话挂上签名过期强刷上下文（SRC-04）。
pub fn attach_refresh(sess: &Arc<Session>, ctx: crate::onsrc_resolve::RefreshCtx) {
    *lock(&sess.refresh) = Some(ctx);
}

pub fn get_session(token: &str) -> Option<Arc<Session>> {
    let mut reg = lock(registry());
    let sess = reg.map.get(token).cloned()?;
    if lock(&sess.inner).at.elapsed() > SESSION_IDLE {
        reg.map.remove(token);
        reg.order.retain(|t| t != token);
        return None;
    }
    // 触碰一下 LRU
    reg.order.retain(|t| t != token);
    reg.order.push_back(token.to_string());
    Some(sess)
}

/// 测试专用：把会话按「刚用过」重新挂回注册表。
///
/// 单测并行跑时几十个用例共用同一个 12 格 LRU，本用例在等 permit / 等挂起的
/// 单飞时自身不访问注册表，会被别的用例挤掉，随后 `serve` 就回 404
/// （不是产品缺陷，是测试沙箱的串味）。调用它把名额重新拿回来，语义与
/// [`new_session`] 的 LRU 淘汰保持完全一致（只淘汰最旧、不豁免任何断言）。
#[cfg(test)]
pub(super) fn revive_session(sess: &Arc<Session>) {
    let mut reg = lock(registry());
    reg.map.insert(sess.token.clone(), Arc::clone(sess));
    reg.order.retain(|t| *t != sess.token);
    reg.order.push_back(sess.token.clone());
    while reg.order.len() > MAX_SESSIONS {
        let Some(old) = reg.order.pop_front() else {
            break;
        };
        if old == sess.token {
            reg.order.push_back(old);
            break;
        }
        if let Some(s) = reg.map.remove(&old) {
            s.dead.store(true, Ordering::SeqCst);
        }
    }
}

/// 收掉一个会话（判失败 / 预热用，别让它占着名额）。
pub fn drop_session(sess: &Arc<Session>) {
    sess.dead.store(true, Ordering::SeqCst);
    let mut reg = lock(registry());
    reg.map.remove(&sess.token);
    reg.order.retain(|t| *t != sess.token);
}

/// 直链会话的入口：`Some((上游地址, Referer))` 表示这个请求要按整文件透传。
///
/// 播放列表 / 分段的请求返回 `None`，照旧走 [`serve`]。
pub fn direct_of(token: &str, name: &str) -> Option<(String, String)> {
    let sess = get_session(token)?;
    if !sess.direct || name != sess.entry {
        return None;
    }
    let up = sess.url_of(name)?;
    Some((up, sess.referer.clone()))
}
