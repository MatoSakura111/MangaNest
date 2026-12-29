use super::*;

pub(super) fn uri_attr(line: &str, f: impl FnMut(&str) -> String) -> String {
    static RX: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    // 字面量正则写错也只让这一行原样通过，不 panic
    let Some(re) = RX.get_or_init(|| regex::Regex::new(r#"URI="([^"]+)""#).ok()) else {
        return line.to_string();
    };
    let mut f = f;
    re.replace_all(line, |c: &regex::Captures| {
        format!("URI=\"{}\"", f(c.get(1).map(|m| m.as_str()).unwrap_or("")))
    })
    .to_string()
}

/// SRC-03：返回 `(文本, 重定向后的最终 URL)`（不改 onsrc_http，仅 relay 侧取 `resp.url()`）。
async fn net_text_final(
    url: &str,
    referer: Option<&str>,
    timeout: u64,
) -> Result<(String, String), NetErr> {
    let mut rb = crate::onsrc_http::client()
        .get(url)
        .timeout(Duration::from_secs(timeout.max(5)));
    if let Some(r) = referer {
        rb = rb.header("referer", r);
    }
    let resp = match rb.send().await {
        Ok(r) => r,
        Err(e) => {
            return Err(if e.is_timeout() {
                NetErr::Timeout
            } else {
                NetErr::Reset(e.to_string())
            });
        }
    };
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(NetErr::Http(status));
    }
    let final_url = resp.url().to_string();
    let bytes = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return Err(NetErr::Reset(e.to_string())),
    };
    Ok((String::from_utf8_lossy(&bytes).to_string(), final_url))
}

/// 把一个上游 m3u8 拉下来、把里面的地址全换成本机地址。
///
/// ⚠ 非 URI 行（分段地址）和 `#EXT-X-MAP` / `#EXT-X-KEY` 的 `URI="…"` 都要换：
/// 只换分段地址的写法在 fMP4 片上会少一个 init 段，播放器报「无法解析」。
///
/// ⚠ 同一份列表可能被**两个任务同时**要（预热 + 播放器第一跳），所以先查缓存。
pub async fn rewrite(sess: &Arc<Session>, name: &str) -> Result<String, NetErr> {
    if let Some(hit) = lock(&sess.inner).plcache.get(name) {
        return Ok(hit.clone());
    }
    let up = lock(&sess.inner).urls.get(name).cloned();
    let Some(up) = up else {
        return Err(NetErr::Other("没有这个播放列表".into()));
    };
    /* SRC-03：用重定向后的最终 URL 作为相对分片/URI 的解析基准，并回写会话映射。 */
    let (body, final_url) = net_text_final(&up, Some(&sess.referer), 15).await?;
    let base_url = final_url.clone();
    if final_url != up {
        let mut inner = lock(&sess.inner);
        inner.urls.insert(name.to_string(), final_url.clone());
        inner.names.insert(final_url.clone(), name.to_string());
    }
    let lines: Vec<&str> = body.lines().collect();
    // ⚠ 只在**媒体播放列表**上剔（有 #EXTINF 的才是）。主列表里那条唯一的
    //   非 # 行是「变体地址」，当成广告段剔掉会让 prepare 找不到分段。
    let (gone, info) = if body.contains("#EXTINF") {
        ad_lines(&lines, &base_url)
    } else {
        (HashSet::new(), Ads::default())
    };
    if info.n > 0 {
        let mut a = lock(&sess.ads);
        a.n += info.n;
        a.secs += info.secs;
        a.urls += info.urls;
    }
    let mut out = String::with_capacity(body.len() + 64);
    {
        let mut inner = lock(&sess.inner);
        for (i, line) in lines.iter().enumerate() {
            if gone.contains(&i) {
                continue;
            }
            let s = line.trim();
            if s.is_empty() {
                out.push_str(line);
                out.push('\n');
                continue;
            }
            if s.starts_with('#') {
                let base2 = base_url.clone();
                let text = uri_attr(line, |u| {
                    let abs = crate::anime_onsrc::abs_url(&base2, u);
                    let local = Session::local_name(&mut inner, &abs);
                    sess.local_path(&local)
                });
                out.push_str(&text);
            } else {
                let abs = crate::anime_onsrc::abs_url(&base_url, s);
                let local = Session::local_name(&mut inner, &abs);
                out.push_str(&sess.local_path(&local));
            }
            out.push('\n');
        }
        inner.plcache.insert(name.to_string(), out.clone());
    }
    Ok(out)
}


/// 把「主列表 → 变体」当场解析掉，并且**验一遍它真能播**。
///
/// 报「播放器闪退无任何提示」，根因就是这两跳以前放在后台线程里：
/// 播放器先开起来了，播放列表却可能是空的 / 加密的 / 干脆不是 m3u8 ——
/// 播放器窗口一闪就退，界面上一个字都不说。
///
/// 起播不再 await 它：`play` 只等 300ms 拿「明确失败」，剩下的和
/// 播放器启动并行；播放器来要 index.m3u8 时等同一份结果，**只拉一次**。
pub async fn prepare(sess: &Arc<Session>) -> Result<(), String> {
    sess.prep
        .get_or_init(|| async { prepare_inner(sess).await })
        .await
        .clone()
}

/// 后台起一次 prepare，成功后立即预拉首个分段（与播放器启动并行，压低起播首帧延迟）。
pub fn start_prepare(sess: &Arc<Session>) {
    let s = sess.clone();
    tokio::spawn(async move {
        if prepare(&s).await.is_ok() {
            prefetch_head(&s);
        }
    });
}

/// 预拉开头的缓冲窗口（含 fMP4 init 段），顺序单连接，不抢占 CDN 并发。
pub fn prefetch_head(sess: &Arc<Session>) {
    if sess.direct || sess.dead.load(Ordering::SeqCst) {
        return;
    }
    /* 迟到预热不回退玩家已推进的游标；初始游标为 0 时仍从头拉窗口。 */
    schedule_ahead(sess);
}

/// 最多等 `dur`：`Some` 是已有结论（成功/失败），`None` 是还在跑。
pub async fn wait_prepare(sess: &Arc<Session>, dur: Duration) -> Option<Result<(), String>> {
    tokio::time::timeout(dur, prepare(sess)).await.ok()
}

pub(super) async fn prepare_inner(sess: &Arc<Session>) -> Result<(), String> {
    /* 直链文件（GiriGiri 的 MP4）：没有播放列表可解析，也不存在分段剔广告，
    整文件由 HTTP 层带 Range 透传（见 `direct_of`）。 */
    if sess.direct {
        return Ok(());
    }
    for _ in 0..MAX_MASTER_DEPTH {
        let todo: Vec<String> = {
            let inner = lock(&sess.inner);
            let pending: Vec<String> = inner
                .urls
                .keys()
                .filter(|n| n.ends_with(".m3u8") && !inner.plcache.contains_key(*n))
                .cloned()
                .collect();
            if pending.iter().any(|n| n == "index.m3u8") {
                /* 第一步只重写入口主列表；挑哪个变体由共享的 select_variant_line 决定。 */
                pending.into_iter().filter(|n| n == "index.m3u8").collect()
            } else {
                /* 只重写 select_variant_line 选中的那一条变体（确定性，不再按 HashMap 顺序）；
                   嵌套主列表时在已重写的主列表里找其选中项仍待处理的那条。 */
                let sel = inner
                    .plcache
                    .values()
                    .filter_map(|m| crate::onsrc_resolve::selected_variant_name(m))
                    .find(|s| pending.iter().any(|n| n == s));
                match sel {
                    Some(sel) => pending.into_iter().filter(|n| *n == sel).collect(),
                    None => pending,
                }
            }
        };
        let Some(first) = todo.first().cloned() else {
            break;
        };
        let body = rewrite(sess, &first).await.map_err(|e| e.why())?;
        let segs = lock(&sess.inner).segs.len();
        if segs > 0 {
            if body.contains("#EXT-X-KEY") && !body.contains("METHOD=NONE") {
                return Err("这条线路是加密的（AES），换一条试试".into());
            }
            return Ok(());
        }
    }
    if lock(&sess.inner).segs.is_empty() {
        return Err("这条线路没有可用的分段（源站挂了或给了空列表）".into());
    }
    Ok(())
}

pub(super) struct SegFlightGuard<'a> {
    pub(super) sess: &'a Session,
    pub(super) name: String,
    pub(super) tx: watch::Sender<bool>,
}

impl Drop for SegFlightGuard<'_> {
    fn drop(&mut self) {
        lock(&self.sess.inflight_segs).remove(&self.name);
        self.sess.inflight.fetch_sub(1, Ordering::SeqCst);
        let _ = self.tx.send(true);
    }
}

/// 预读最多等多久拿到上游名额；拿不到就放弃这一片，把位置让给播放器。
const PREFETCH_PERMIT_WAIT: Duration = Duration::from_millis(1500);

/// 播放器实时请求的入口（`serve` 与测试用）：永远正常排队拿上游名额。
pub(super) async fn fetch_segment(sess: &Arc<Session>, name: &str) -> Result<Vec<u8>, NetErr> {
    fetch_segment_inner(sess, name, false).await
}

/// 拉一段分片。`is_prefetch` 只影响「等上游名额的耐心」：
/// 后台预读 1.5 秒拿不到空闲名额就安静跳过（返回空字节），
/// 播放器实时请求照旧排队 —— 上游分段并发仍由 `seg_permits`（2）硬锁死。
pub(super) async fn fetch_segment_inner(
    sess: &Arc<Session>,
    name: &str,
    is_prefetch: bool,
) -> Result<Vec<u8>, NetErr> {
    /* 单飞等待绝不允许无超时：预读卡住时 mpv 会连续几十秒甚至永久停住。
       最多等 1.2 秒：预读马上好的直接吃现成缓存（省一次上游下载），
       超过 1.2 秒未完成就把 bypass 打开，下一轮**不再回 `m.get` 重等**，
       直接自己走 Fetch 去上游拉，保证实时播放请求一定能拿到字节。 */
    let mut bypass = false;
    loop {
        if let Some(hit) = sess.cache_get(name) {
            return Ok(hit);
        }
        enum Action {
            Wait(watch::Receiver<bool>),
            Fetch(watch::Sender<bool>),
            Direct,
        }
        let action = if bypass {
            Action::Direct
        } else {
            let mut m = lock(&sess.inflight_segs);
            if let Some(tx) = m.get(name) {
                Action::Wait(tx.subscribe())
            } else {
                let (tx, _rx) = watch::channel(false);
                m.insert(name.to_string(), tx.clone());
                Action::Fetch(tx)
            }
        };
        let tx = match action {
            Action::Wait(mut rx) => {
                let waited = tokio::time::timeout(
                    Duration::from_millis(1200),
                    rx.wait_for(|done| *done),
                )
                .await;
                match waited {
                    /* 预读已落地：回循环开头读缓存 */
                    Ok(Ok(_)) => continue,
                    /* 超时或预读失败：不回单飞 Map，下一轮直连上游 */
                    _ => {
                        bypass = true;
                        continue;
                    }
                }
            }
            Action::Fetch(tx) => Some(tx),
            /* 绕过单飞直接拉：不进 `inflight_segs`（免得覆盖别人的条目）、
               不占 `inflight` 计数，只靠自己取 `seg_permits` 上游许可。 */
            Action::Direct => None,
        };
        let _guard = tx.map(|tx| {
            sess.inflight.fetch_add(1, Ordering::SeqCst);
            SegFlightGuard {
                sess,
                name: name.to_string(),
                tx,
            }
        });
        if let Some(hit) = sess.cache_get(name) {
            return Ok(hit);
        }
        let url = lock(&sess.inner).urls.get(name).cloned();
        let Some(url) = url else {
            return Err(NetErr::Other("没有这个分段".into()));
        };
        let _permit = if is_prefetch {
            /* 预读绝不强占播放器名额：1.5 秒抢不到空闲 permit 就安静放弃本轮这一片，
               既不报错给任何人（后台活），也不留任何残留状态（guard 随函数返回 Drop）。 */
            match tokio::time::timeout(PREFETCH_PERMIT_WAIT, sess.seg_permits.acquire()).await {
                Ok(Ok(p)) => p,
                _ => return Ok(Vec::new()),
            }
        } else {
            match sess.seg_permits.acquire().await {
                Ok(p) => p,
                Err(_) => return Err(NetErr::Other("分段并发信号量已关闭".into())),
            }
        };
        let body = crate::onsrc_http::net_segment(&url, Some(&sess.referer), 8).await?;
        if !body.is_empty() {
            sess.cache_put(name, body.clone());
        }
        return Ok(body);
    }
}

/// 有界窗口 `[from, from + LOOKAHEAD)` 内未缓存且本轮未失败的段；返回前释放锁。
fn window_missing_segments(sess: &Session, from: usize, failed: &HashSet<String>) -> Vec<String> {
    let inner = lock(&sess.inner);
    inner
        .segs
        .iter()
        .skip(from)
        .take(LOOKAHEAD)
        .filter(|name| {
            !failed.contains(*name) && !inner.cache.iter().any(|(cached, _)| cached == *name)
        })
        .cloned()
        .collect()
}

struct PlayerInflightGuard<'a> {
    sess: &'a Session,
}

impl Drop for PlayerInflightGuard<'_> {
    fn drop(&mut self) {
        self.sess.player_inflight.fetch_sub(1, Ordering::SeqCst);
    }
}

struct WarmingGuard<'a> {
    sess: &'a Session,
}

impl Drop for WarmingGuard<'_> {
    fn drop(&mut self) {
        *lock(&self.sess.warming) = false;
    }
}

/// 预读窗口只随共享游标 `ahead_from` 移动：拉满当前窗口即退出，不自行向片尾滑动。
async fn run_ahead(sess: Arc<Session>) {
    let _warming = WarmingGuard { sess: sess.as_ref() };
    let mut failed: HashSet<String> = HashSet::new();
    let mut last_from = usize::MAX;
    let mut yield_rounds: u32 = 0;
    loop {
        if sess.dead.load(Ordering::SeqCst) {
            break;
        }
        let from = sess.ahead_from.load(Ordering::SeqCst);
        if from != last_from {
            failed.clear();
            last_from = from;
        }
        let todo = window_missing_segments(&sess, from, &failed);
        if todo.is_empty() {
            /* 与 schedule_ahead 共用 warming 锁并在锁内复核游标，避免退出瞬间丢唤醒。 */
            let mut warming = lock(&sess.warming);
            let cur_from = sess.ahead_from.load(Ordering::SeqCst);
            let still_empty =
                cur_from == from && window_missing_segments(&sess, cur_from, &failed).is_empty();
            if still_empty {
                *warming = false;
                break;
            }
            continue;
        }
        if sess.player_inflight.load(Ordering::SeqCst) > 0
            || sess.inflight.load(Ordering::SeqCst) >= 2
        {
            /* 让路也要有上限：连续 37 轮（37 × 80ms ≈ 3 秒）还没轮到预读就结束本轮，
               别把后台任务永久钉在 sleep 循环里；下一次 schedule_ahead 会重新起预读。 */
            yield_rounds += 1;
            if yield_rounds >= 37 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
            continue;
        }
        yield_rounds = 0;
        /* 预读走带短超时的分支：抢不到上游名额就跳过，不占播放器的位置。 */
        if fetch_segment_inner(&sess, &todo[0], true).await.is_err() {
            failed.insert(todo[0].clone());
        }
    }
}

/// 确保当前共享游标 `ahead_from` 有一条预读任务在跑；游标只由播放器入口更新。
fn schedule_ahead(sess: &Arc<Session>) {
    {
        let mut warming = lock(&sess.warming);
        if *warming || sess.dead.load(Ordering::SeqCst) {
            return;
        }
        *warming = true;
    }
    let s = sess.clone();
    tokio::spawn(run_ahead(s));
}

/// 同一类 HLS 可能混有 TS 和 fMP4；本机 `rN` 名字不能丢失真实媒体类型。
pub(super) fn segment_content_type(url: &str) -> &'static str {
    let path = path_of(url).to_ascii_lowercase();
    if path.ends_with(".mp4") || path.ends_with(".m4s") || path.ends_with(".m4v") {
        "video/mp4"
    } else if path.ends_with(".m4a") || path.ends_with(".aac") {
        "audio/aac"
    } else if path.ends_with(".ts") || path.ends_with(".m2ts") {
        "video/mp2t"
    } else {
        "application/octet-stream"
    }
}

/// `GET /api/anime/onsrc/hls/<token>/<name>` → (状态码, content-type, body)。
///
/// URL 里只有 token 和序号，改一个字就是 404 —— **没有 SSRF 面**，
/// 不可能让它去请求任意地址。
pub async fn serve(token: &str, name: &str) -> (u16, &'static str, Vec<u8>) {
    let Some(sess) = get_session(token) else {
        return (404, TEXT, "播放链接已过期".as_bytes().to_vec());
    };
    /* 直链会话没有分段：整文件在 HTTP 层按 Range 透传（`direct_of`）。
    这里只留一句明确的话，别把几百 MB 的 MP4 当分段读进内存。 */
    if sess.direct {
        return (404, TEXT, "直链文件不走分段通道".as_bytes().to_vec());
    }
    lock(&sess.inner).at = Instant::now();
    if name.ends_with(".m3u8") {
        if !lock(&sess.inner).urls.contains_key(name) {
            return (404, TEXT, b"no playlist".to_vec());
        }
        /* 播放器第一跳与后台 prepare 共用同一份：只拉一次上游列表。 */
        let _ = prepare(&sess).await;
        return match rewrite(&sess, name).await {
            Ok(body) => (200, M3U8, body.into_bytes()),
            Err(e) => (
                502,
                TEXT,
                format!("取播放列表失败：{}", e.why()).into_bytes(),
            ),
        };
    }
    if !lock(&sess.inner).urls.contains_key(name) {
        return (404, TEXT, b"no segment".to_vec());
    }
    sess.player_inflight.fetch_add(1, Ordering::SeqCst);
    let _player_flight = PlayerInflightGuard { sess: sess.as_ref() };
    if let Some(idx) = sess.seg_index(name) {
        sess.ahead_from.store(idx + 1, Ordering::SeqCst);
    }
    /* 首轮失败后兜底重试一次：预读抢占/上游瞬时抖动不该直接把 502 甩给 mpv 断流。
       上一轮的 SegFlightGuard 已 Drop 并从单飞 Map 摘除，这里重新发起的是干净的一轮 Fetch。 */
    let mut fetched = fetch_segment(&sess, name).await;
    let mut refreshed = false;
    /* SRC-04：上游 403/410 视为签名过期，最多强刷重解析一次（禁用死循环）；
       无强刷上下文时保持原有 300ms 重试语义。 */
    if matches!(&fetched, Err(NetErr::Http(403 | 410))) {
        let ctx = lock(&sess.refresh).clone();
        if let Some(ctx) = ctx {
            refreshed = true;
            if let Ok(vurl) = crate::onsrc_resolve::refresh_url(&ctx).await {
                lock(&sess.inner).urls.insert(name.to_string(), vurl);
            }
            fetched = fetch_segment(&sess, name).await;
        }
    }
    if fetched.is_err() && !refreshed {
        tokio::time::sleep(Duration::from_millis(300)).await;
        fetched = fetch_segment(&sess, name).await;
    }
    match fetched {
        Ok(body) => {
            /* 入口已按本次请求更新游标；完成后只唤醒任务，避免乱序完成把新游标改回旧段。 */
            schedule_ahead(&sess);
            let content_type = sess
                .url_of(name)
                .map_or("application/octet-stream", |url| segment_content_type(&url));
            (200, content_type, body)
        }
        // 上游 403/404/断线：老实回 502 并留下原因，别让播放器对着 200 空体发懵
        Err(e) => {
            let why = e.why();
            if refreshed {
                (502, TEXT, format!("取分段失败（expired=true）：{why}").into_bytes())
            } else {
                (502, TEXT, format!("取分段失败：{why}").into_bytes())
            }
        }
    }
}

pub(super) const TEXT: &str = "text/plain; charset=utf-8";

pub(super) const M3U8: &str = "application/vnd.apple.mpegurl; charset=utf-8";

/// 会话的入口地址（本机相对路径）。
pub fn entry_path(sess: &Arc<Session>) -> String {
    sess.local_path(&sess.entry)
}
