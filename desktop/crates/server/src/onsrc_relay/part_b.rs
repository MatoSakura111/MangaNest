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
    let body = net_text(&up, Some(&sess.referer), 15).await?;
    let lines: Vec<&str> = body.lines().collect();
    // ⚠ 只在**媒体播放列表**上剔（有 #EXTINF 的才是）。主列表里那条唯一的
    //   非 # 行是「变体地址」，当成广告段剔掉会让 prepare 找不到分段。
    let (gone, info) = if body.contains("#EXTINF") {
        ad_lines(&lines, &up)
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
                let up2 = up.clone();
                let text = uri_attr(line, |u| {
                    let abs = crate::anime_onsrc::abs_url(&up2, u);
                    let local = Session::local_name(&mut inner, &abs);
                    sess.local_path(&local)
                });
                out.push_str(&text);
            } else {
                let abs = crate::anime_onsrc::abs_url(&up, s);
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

/// 预拉开头 1~2 段（含 fMP4 `#EXT-X-MAP` init 段 + 首个媒体段），顺序单连接，不抢占 CDN 并发。
pub fn prefetch_head(sess: &Arc<Session>) {
    if sess.direct || sess.dead.load(Ordering::SeqCst) {
        return;
    }
    if sess.warming.swap(true, Ordering::SeqCst) {
        return;
    }
    let s = sess.clone();
    tokio::spawn(async move {
        let head: Vec<String> = lock(&s.inner).segs.iter().take(2).cloned().collect();
        for name in head {
            if s.dead.load(Ordering::SeqCst) {
                break;
            }
            if lock(&s.inner).cache.iter().any(|(k, _)| *k == name) {
                continue;
            }
            if fetch_segment(&s, &name).await.is_err() {
                break;
            }
        }
        s.warming.store(false, Ordering::SeqCst);
    });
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
            inner
                .urls
                .keys()
                .filter(|n| n.ends_with(".m3u8") && !inner.plcache.contains_key(*n))
                .cloned()
                .collect()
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

pub(super) async fn fetch_segment(sess: &Arc<Session>, name: &str) -> Result<Vec<u8>, NetErr> {
    loop {
        if let Some(hit) = sess.cache_get(name) {
            return Ok(hit);
        }
        enum Action {
            Wait(watch::Receiver<bool>),
            Fetch(watch::Sender<bool>),
        }
        let action = {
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
                let _ = rx.wait_for(|done| *done).await;
                continue;
            }
            Action::Fetch(tx) => tx,
        };
        sess.inflight.fetch_add(1, Ordering::SeqCst);
        let _guard = SegFlightGuard {
            sess,
            name: name.to_string(),
            tx,
        };
        if let Some(hit) = sess.cache_get(name) {
            return Ok(hit);
        }
        let url = lock(&sess.inner).urls.get(name).cloned();
        let Some(url) = url else {
            return Err(NetErr::Other("没有这个分段".into()));
        };
        let body = crate::onsrc_http::net_segment(&url, Some(&sess.referer), 20).await?;
        if !body.is_empty() {
            sess.cache_put(name, body.clone());
        }
        return Ok(body);
    }
}

/// 把 name 之后的 1~2 段补进缓存（顺序单任务 + 与主请求总并发 ≤ 2，既不卡顿也不触发 CDN 限流）。
pub(super) fn lookahead(sess: &Arc<Session>, name: &str) {
    let Some(idx) = sess.seg_index(name) else {
        return;
    };
    if sess.warming.swap(true, Ordering::SeqCst) {
        return;
    }
    let s = sess.clone();
    tokio::spawn(async move {
        let segs: Vec<String> = lock(&s.inner).segs.clone();
        for n in (idx + 1)..(idx + 1 + LOOKAHEAD).min(segs.len()) {
            let other = segs[n].clone();
            if s.inflight.load(Ordering::SeqCst) >= 2
                || s.dead.load(Ordering::SeqCst)
                || lock(&s.inner).cache.iter().any(|(k, _)| *k == other)
            {
                break;
            }
            if fetch_segment(&s, &other).await.is_err() {
                break;
            }
        }
        s.warming.store(false, Ordering::SeqCst);
    });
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
    match fetch_segment(&sess, name).await {
        Ok(body) => {
            lookahead(&sess, name);
            (200, TS, body)
        }
        // 上游 403/404/断线：老实回 502 并留下原因，别让播放器对着 200 空体发懵
        Err(e) => (502, TEXT, format!("取分段失败：{}", e.why()).into_bytes()),
    }
}

pub(super) const TEXT: &str = "text/plain; charset=utf-8";

pub(super) const M3U8: &str = "application/vnd.apple.mpegurl; charset=utf-8";

pub(super) const TS: &str = "video/mp2t";

/// 会话的入口地址（本机相对路径）。
pub fn entry_path(sess: &Arc<Session>) -> String {
    sess.local_path(&sess.entry)
}

