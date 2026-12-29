use super::*;

#[cfg(test)]
mod tests {
    use super::*;

    /// ★ 用**真实的 ffzy 媒体列表切片**验广告剔除。
    ///
    /// 真实全量是 366 段 / 1461.7 秒 / 61 个断点。这里把片头换成小一号的等价形状
    /// （5 段 / 20 秒）：形状一样，但结论必须是**整份放行** —— 那块是正片开头。
    fn head_ad_playlist() -> String {
        let mut s = String::from(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-DISCONTINUITY\n",
        );
        for i in 0..5 {
            s.push_str(&format!("#EXTINF:4.000,\nhead{i}.ts?hash=x\n"));
        }
        s.push_str("#EXT-X-DISCONTINUITY\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:8.000,\nseg{i}.ts?hash=y\n"));
        }
        s
    }

    /// 片头那一块是**正片**，不许删。
    ///
    /// 2026-11-27 对 anime7 734 第 1 集抽帧：块首 1 秒是 ANIPLEX 片头，8 秒是
    /// 星空开场；mxdm 17428 第 1 集块首也是正片。以前按「第一块 5~60 秒就删」
    /// 会每集砍掉开头 20 秒。
    #[test]
    fn head_block_is_content() {
        let body = head_ad_playlist();
        let lines: Vec<&str> = body.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert!(gone.is_empty(), "片头不能删：{gone:?}");
        assert_eq!(info.n, 0);
        assert!((info.secs - 0.0).abs() < 0.01);
    }

    /// 路径命中广告特征（暴风 5:01 的中插）→ 必删，不管在第几段。
    #[test]
    fn adjump_segment_is_dropped() {
        let mut s = String::from("#EXTM3U\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        s.push_str(
            "#EXT-X-DISCONTINUITY\n#EXTINF:10.000,\n/video/adjump/time/17932819848870000000.ts\n",
        );
        s.push_str("#EXT-X-DISCONTINUITY\n");
        for i in 40..80 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert_eq!(info.urls, 1, "路径命中 1 块：{info:?}");
        assert_eq!(info.n, 1);
        let adj = lines.iter().position(|l| l.contains("adjump")).unwrap_or(0);
        assert!(gone.contains(&adj), "adjump 那段必须删掉");
    }

    /// 首块只允许 `adjump` 强特征；普通 `/ad/` 目录名可能是正片开头，保留。
    /// 首块普通 `/ad/` 目录必须保留。
    #[test]
    fn first_block_generic_ad_path_is_kept() {
        let mut s = String::from("#EXTM3U\n#EXT-X-DISCONTINUITY\n");
        for i in 0..5 {
            s.push_str(&format!("#EXTINF:4.000,\n/video/ad/head{i}.ts\n"));
        }
        s.push_str("#EXT-X-DISCONTINUITY\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert!(gone.is_empty(), "首块普通 /ad/ 路径不能删：{gone:?}");
        assert_eq!(info.n, 0);
    }

    /// 首块是「开场正片 + 一小段 adjump」的混合块：整块保留，不能连正片一起砍。
    #[test]
    fn first_block_mixed_content_and_adjump_is_kept() {
        let mut s = String::from("#EXTM3U\n#EXT-X-DISCONTINUITY\n");
        for i in 0..4 {
            s.push_str(&format!("#EXTINF:4.000,\nhead{i}.ts\n"));
        }
        s.push_str("#EXTINF:4.000,\n/video/adjump/head4.ts\n");
        s.push_str("#EXT-X-DISCONTINUITY\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert!(gone.is_empty(), "首块混合时不能整块删：{gone:?}");
        assert_eq!(info.n, 0);
    }

    /// 首块明确是 `adjump` 贴片，仍然删。
    #[test]
    fn first_block_adjump_is_dropped() {
        let mut s = String::from("#EXTM3U\n#EXT-X-DISCONTINUITY\n");
        for i in 0..5 {
            s.push_str(&format!("#EXTINF:4.000,\n/video/adjump/head{i}.ts\n"));
        }
        s.push_str("#EXT-X-DISCONTINUITY\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert_eq!(info.n, 1, "首块 adjump 贴片应删：{info:?}");
        let adj = lines.iter().position(|l| l.contains("adjump")).unwrap_or(0);
        assert!(gone.contains(&adj));
    }

    /// Apple interstitial：只删 DATERANGE 标记行，分段一个不动。
    #[test]
    fn daterange_interstitial_is_dropped() {
        let mut s = String::from("#EXTM3U\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        s.push_str(
            "#EXT-X-DATERANGE:ID=\"ad1\",CLASS=\"com.apple.hls.interstitial\",START-DATE=\"2026-01-01T00:00:00Z\",DURATION=15.0,X-ASSET-URI=\"https://ads.example/a.m3u8\"\n",
        );
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert_eq!(info.n, 1, "一个 DATERANGE 广告标记：{info:?}");
        assert_eq!(info.urls, 1);
        assert!((info.secs - 15.0).abs() < 0.01);
        let dr = lines
            .iter()
            .position(|l| l.starts_with("#EXT-X-DATERANGE"))
            .unwrap_or(0);
        assert!(gone.contains(&dr), "DATERANGE 标记行必须删");
        let seg = lines
            .iter()
            .position(|l| l.contains("seg39.ts"))
            .unwrap_or(0);
        assert!(!gone.contains(&seg), "DATERANGE 不能删正片分段");
    }

    /// 没有 X-ASSET-URI / X-ASSET-LIST 的 DATERANGE 不是广告资产，保留。
    #[test]
    fn daterange_without_asset_is_kept() {
        let mut s = String::from("#EXTM3U\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        s.push_str(
            "#EXT-X-DATERANGE:ID=\"note\",CLASS=\"com.apple.hls.interstitial\",START-DATE=\"2026-01-01T00:00:00Z\",DURATION=15.0\n",
        );
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert!(gone.is_empty(), "没有资产 URI 不能删：{gone:?}");
        assert_eq!(info.n, 0);
    }

    /// DATERANGE 只删标记行，即使播放列表很短也不该被「剩余不足 20 段」拦掉。
    #[test]
    fn daterange_short_playlist_is_dropped() {
        let mut s = String::from("#EXTM3U\n");
        for i in 0..10 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        s.push_str(
            "#EXT-X-DATERANGE:ID=\"ad1\",CLASS=\"com.apple.hls.interstitial\",DURATION=15.0,X-ASSET-LIST=\"https://ads.example/list.json\"\n",
        );
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert_eq!(info.n, 1, "短列表也要删 DATERANGE 标记：{info:?}");
        let dr = lines
            .iter()
            .position(|l| l.starts_with("#EXT-X-DATERANGE"))
            .unwrap_or(0);
        assert!(gone.contains(&dr));
    }

    /// 标准 CUE-OUT / CUE-IN：上游自己标的广告，按区间删，不靠猜。
    #[test]
    fn cue_out_range_is_dropped() {
        let mut s = String::from("#EXTM3U\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        s.push_str("#EXT-X-CUE-OUT:DURATION=9.000\n");
        for i in 40..43 {
            s.push_str(&format!("#EXTINF:3.000,\nad{i}.ts\n"));
        }
        s.push_str("#EXT-X-CUE-IN\n");
        for i in 43..80 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert_eq!(info.n, 1, "一个 CUE 广告岛：{info:?}");
        assert!((info.secs - 9.0).abs() < 0.01);
        let ad = lines
            .iter()
            .position(|l| l.contains("ad40.ts"))
            .unwrap_or(0);
        assert!(gone.contains(&ad), "CUE 区间里的分段必须删");
        let tail = lines
            .iter()
            .position(|l| l.contains("seg43.ts"))
            .unwrap_or(0);
        assert!(!gone.contains(&tail), "CUE-IN 之后的正片不能动");
    }

    /// 没有 CUE-IN 的区间不可信（可能整集都是广告 / 标记截断）：整份放行。
    #[test]
    fn unclosed_cue_is_kept() {
        let mut s = String::from("#EXTM3U\n");
        for i in 0..40 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        s.push_str("#EXT-X-CUE-OUT:DURATION=12.000\n");
        for i in 40..43 {
            s.push_str(&format!("#EXTINF:4.000,\nad{i}.ts\n"));
        }
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert!(gone.is_empty(), "没闭合就不删：{gone:?}");
        assert_eq!(info.n, 0);
    }

    /// ⚠ 误伤保险：正常目录 `/video/advent/` 不能因为以 ad 开头就被当广告。
    #[test]
    fn advent_is_not_an_ad() {
        assert!(!ad_path("https://cdn/video/advent/1.ts"));
        assert!(ad_path("https://cdn/video/ad/1.ts"));
        assert!(ad_path("https://cdn/ads/x.ts"));
        assert!(ad_path("https://cdn/a/adjump/t/1.ts"));
        assert!(!ad_path("https://cdn/video/x.ts?ad=1"));
    }

    /// 剔完剩下不到一半就整份放行 —— 宁可带广告，也不能让播放器打不开。
    #[test]
    fn over_drop_is_reverted() {
        let mut s = String::from("#EXTM3U\n");
        // 30 段正常 + 一个巨大的「广告」块（路径命中）占了 25 段
        for i in 0..30 {
            s.push_str(&format!("#EXTINF:4.000,\nseg{i}.ts\n"));
        }
        s.push_str("#EXT-X-DISCONTINUITY\n");
        for i in 0..25 {
            s.push_str(&format!("#EXTINF:4.000,\nad{i}.ts\n"));
        }
        let lines: Vec<&str> = s.lines().collect();
        let (gone, info) = ad_lines(&lines, "https://cdn/x/index.m3u8");
        assert!(gone.is_empty(), "剔太多要整份放行");
        assert_eq!(info.n, 0);
    }

    #[test]
    fn discontinuity_blocks() {
        let lines = vec!["#EXTM3U", "a.ts", "#EXT-X-DISCONTINUITY", "b.ts"];
        let (blocks, seps) = pl_blocks(&lines);
        assert_eq!(blocks.len(), 2);
        assert_eq!(seps, vec![2]);
        assert_eq!(blocks[0], vec![0, 1]);
        assert_eq!(blocks[1], vec![3]);
    }

    /// 测试专用：串行化所有会创建 / 复活会话的用例。
    ///
    /// `onsrc_relay` 有一份进程级全局会话注册表（`registry()`，只有 12 格 LRU）。
    /// `cargo test --lib` 并行跑几百个用例时，多个用例同时 `new_session` 会把本用例
    /// 的会话挤出 12 格 LRU 并置 `dead=true`：随后 `serve()` 因注册表查不到而回 404
    /// （即 `persistent_upstream_failure...` 的 `404 != 502`），预读任务也因 `dead`
    /// 直接退出（`hls_ahead_retargets_to_seek_position` 永远等不到 seg51..55）。
    /// 这不是产品缺陷，而是测试沙箱共享了同一份全局状态导致串味；这里用一把测试锁
    /// 把这些用例串行化，各自断言一概不改。`unwrap_or_else(into_inner)` 容忍锁中毒。
    static SESSION_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn session_test_lock() -> std::sync::MutexGuard<'static, ()> {
        SESSION_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 会话：token 必须带随机位，不能同毫秒撞车。
    #[test]
    fn session_tokens_are_unique() {
        let _session_guard = session_test_lock();
        let a = new_session("age", "https://x/a.m3u8", "https://x/");
        let b = new_session("age", "https://x/a.m3u8", "https://x/");
        assert_ne!(a.token, b.token, "同一毫秒同一地址也必须拿到不同 token");
        assert!(a.token.starts_with("age"));
        // tag(3) + 毫秒(8) + 随机(8)
        assert_eq!(a.token.len(), 19, "token 形状：{}", a.token);
        assert!(a.token[3..].bytes().all(|b| b.is_ascii_hexdigit()));
        drop_session(&a);
        drop_session(&b);
        assert!(get_session(&a.token).is_none(), "收掉的会话不该还能取到");
    }

    /// 本机名：播放列表 p<N>.m3u8、分段 r<N>，同一个上游地址只发一个名。
    #[test]
    fn local_names_are_stable() {
        let _session_guard = session_test_lock();
        let s = new_session("age", "https://cdn/index.m3u8", "https://x/");
        let mut inner = lock(&s.inner);
        let a = Session::local_name(&mut inner, "https://cdn/a.ts");
        let b = Session::local_name(&mut inner, "https://cdn/a.ts");
        assert_eq!(a, "r0");
        assert_eq!(b, "r0", "同一个地址不能拿两个名");
        let c = Session::local_name(&mut inner, "https://cdn/b.ts");
        assert_eq!(c, "r1");
        let p = Session::local_name(&mut inner, "https://cdn/v.m3u8?x=1");
        assert_eq!(p, "p1.m3u8", "index 已占 p0");
        drop(inner);
        drop_session(&s);
    }

    /// 会话名额上限：超过 6 个要淘汰最旧的。
    #[test]
    fn session_registry_caps() {
        let _session_guard = session_test_lock();
        let mut made = Vec::new();
        for i in 0..9 {
            made.push(new_session(
                "age",
                &format!("https://x/{i}.m3u8"),
                "https://x/",
            ));
        }
        let alive = made
            .iter()
            .filter(|s| get_session(&s.token).is_some())
            .count();
        assert!(
            alive <= MAX_SESSIONS,
            "最多留 {MAX_SESSIONS} 个，实际 {alive}"
        );
        for s in &made {
            drop_session(s);
        }
    }

    #[test]
    fn path_extraction() {
        assert_eq!(path_of("https://cdn/a/b/c.ts?x=1"), "/a/b/c.ts");
        assert_eq!(path_of("https://cdn/a.m3u8"), "/a.m3u8");
        assert_eq!(path_of("https://cdn"), "/");
    }

    /// 直链 MP4（GiriGiri 一半条目）：会话标成透传，入口名跟扩展名，
    /// `prepare` 不再以「不是 m3u8」拒绝。
    #[test]
    fn direct_file_session_is_passthrough() {
        let _session_guard = session_test_lock();
        let s = new_session(
            "girigiri",
            "https://ana.girigirilove.com/zijian/a/01.mp4",
            "https://ani.girigirilove.com/",
        );
        assert!(s.is_direct());
        assert_eq!(s.entry_name(), "file.mp4");
        let got = direct_of(&s.token, "file.mp4").expect("直链入口要能透传");
        assert_eq!(got.0, "https://ana.girigirilove.com/zijian/a/01.mp4");
        assert_eq!(got.1, "https://ani.girigirilove.com/");
        assert!(direct_of(&s.token, "index.m3u8").is_none());
        drop_session(&s);

        let p = new_session("age", "https://cdn/x/index.m3u8", "https://x/");
        assert!(!p.is_direct());
        assert_eq!(p.entry_name(), "index.m3u8");
        assert!(
            direct_of(&p.token, "index.m3u8").is_none(),
            "播放列表不走透传"
        );
        drop_session(&p);
    }

    #[test]
    fn segment_types_follow_upstream_media_not_local_aliases() {
        assert_eq!(
            segment_content_type("https://cdn/init.mp4?token=x"),
            "video/mp4"
        );
        assert_eq!(segment_content_type("https://cdn/media.M4S#x"), "video/mp4");
        assert_eq!(
            segment_content_type("https://cdn/001.ts?token=x"),
            "video/mp2t"
        );
        assert_eq!(segment_content_type("https://cdn/audio.aac"), "audio/aac");
        assert_eq!(
            segment_content_type("https://cdn/chunk/001"),
            "application/octet-stream"
        );
    }

    #[tokio::test]
    async fn serial_lookahead_keeps_filling_and_deduplicates_player_requests() {
        let _session_guard = session_test_lock();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let active_server = Arc::clone(&active);
        let peak_server = Arc::clone(&peak);
        let server = tokio::spawn(async move {
            loop {
                let (mut stream, _) = tokio::select! {
                    accepted = listener.accept() => accepted.unwrap(),
                    _ = stop_rx.changed() => break,
                };
                let active = Arc::clone(&active_server);
                let peak = Arc::clone(&peak_server);
                tokio::spawn(async move {
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    let mut buf = [0u8; 2048];
                    let n = stream.read(&mut buf).await.unwrap();
                    let request = String::from_utf8_lossy(&buf[..n]);
                    let seg = request.split_whitespace().nth(1).unwrap_or("/");
                    let number: usize = seg.trim_start_matches('/').parse().unwrap_or(0);
                    let playlist = "#EXTM3U\n#EXT-X-MAP:URI=\"0\"\n#EXTINF:4,\n1\n#EXTINF:4,\n2\n#EXTINF:4,\n3\n#EXTINF:4,\n4\n";
                    let (len, body): (usize, String) = if seg == "/index.m3u8" {
                        (playlist.len(), playlist.into())
                    } else {
                        tokio::time::sleep(Duration::from_millis(30)).await;
                        (number + 1, "x".repeat(number + 1))
                    };
                    stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n{body}").as_bytes()).await.unwrap();
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });

        let s = new_session("test", &format!("http://127.0.0.1:{port}/index.m3u8"), "");
        prepare(&s).await.unwrap();
        prefetch_head(&s);
        prefetch_head(&s);
        tokio::time::sleep(Duration::from_millis(40)).await;
        let _ = serve(&s.token, "r1").await;
        let waited = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if (0..5).all(|i| s.cache_get(&format!("r{i}")).is_some()) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        if waited.is_err() {
            panic!(
                "单条预读未推进到窗口末端：cached={:?} ahead_from={} inflight={} player_inflight={} warming={} segs={:?}",
                (0..5).map(|i| s.cache_get(&format!("r{i}")).is_some()).collect::<Vec<_>>(),
                s.ahead_from.load(Ordering::SeqCst),
                s.inflight.load(Ordering::SeqCst),
                s.player_inflight.load(Ordering::SeqCst),
                *lock(&s.warming),
                lock(&s.inner).segs
            );
        }
        assert!(
            peak.load(Ordering::SeqCst) <= 2,
            "实际 TCP 连接峰值超过播放器与预读两条"
        );
        assert!(
            s.inflight.load(Ordering::SeqCst) <= 2,
            "播放器与预读仍最多两条上游下载"
        );
        drop_session(&s);
        let _ = stop_tx.send(true);
        server.abort();
    }

    struct SegUpstream {
        url: String,
        hits: Arc<Mutex<Vec<String>>>,
        peak: Arc<AtomicUsize>,
        stop: tokio::task::JoinHandle<()>,
    }

    async fn start_seg_upstream(nsegs: usize, delay_ms: u64) -> SegUpstream {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(Mutex::new(Vec::<String>::new()));
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);
        let active_srv = Arc::clone(&active);
        let peak_srv = Arc::clone(&peak);
        let stop = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                let hits = Arc::clone(&hits_srv);
                let active = Arc::clone(&active_srv);
                let peak = Arc::clone(&peak_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = match stream.read(&mut buf).await {
                        Ok(n) if n > 0 => n,
                        _ => return,
                    };
                    let path = String::from_utf8_lossy(&buf[..n])
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("/")
                        .to_string();
                    if path == "/index.m3u8" {
                        let mut pl = String::from("#EXTM3U\n#EXT-X-TARGETDURATION:4\n");
                        for i in 0..nsegs {
                            pl.push_str(&format!("#EXTINF:4,\nseg{i}.ts\n"));
                        }
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\nContent-Type: application/vnd.apple.mpegurl\r\n\r\n{}",
                            pl.len(),
                            pl
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    lock(&hits).push(path.trim_start_matches('/').to_string());
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    let body = vec![b'x'; 512];
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\nContent-Type: video/mp2t\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        SegUpstream {
            url: format!("http://{addr}/index.m3u8"),
            hits,
            peak,
            stop,
        }
    }

    fn seg_number(hit: &str) -> Option<usize> {
        hit.strip_prefix("seg")?
            .strip_suffix(".ts")?
            .parse::<usize>()
            .ok()
    }

    #[tokio::test]
    async fn hls_ahead_window_stays_bounded_without_player_requests() {
        let _session_guard = session_test_lock();
        let up = start_seg_upstream(40, 15).await;
        let s = new_session("bounded", &up.url, "");
        prepare(&s).await.unwrap();
        let (code, _, _) = serve(&s.token, "r0").await;
        assert_eq!(code, 200);
        tokio::time::sleep(Duration::from_millis(2000)).await;
        let hits = lock(&up.hits).clone();
        let max_seg = hits.iter().filter_map(|h| seg_number(h)).max().unwrap_or(0);
        assert!(
            max_seg <= LOOKAHEAD,
            "预读不应超出有界窗口 LOOKAHEAD={LOOKAHEAD}，实际最大段号 {max_seg}，请求={hits:?}"
        );
        assert!(
            hits.len() >= 4 && hits.len() <= 8,
            "只请求 1 段时应预读窗口内数段但不拉全剧，实际上游分段请求数 {}（{hits:?}）",
            hits.len()
        );
        drop_session(&s);
        up.stop.abort();
    }

    #[tokio::test]
    async fn hls_ahead_retargets_to_seek_position() {
        let _session_guard = session_test_lock();
        let up = start_seg_upstream(100, 100).await;
        let s = new_session("seek", &up.url, "");
        prepare(&s).await.unwrap();
        prefetch_head(&s);
        tokio::time::sleep(Duration::from_millis(50)).await;
        let (code, _, _) = serve(&s.token, "r50").await;
        assert_eq!(code, 200);
        lock(&up.hits).clear();
        let waited = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let near = {
                    let hits = lock(&up.hits);
                    (51..=55)
                        .filter(|i| hits.iter().any(|h| h.as_str() == format!("seg{i}.ts")))
                        .count()
                };
                if near >= 3 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
        if waited.is_err() {
            let hits = lock(&up.hits).clone();
            panic!(
                "跳播后预读未转向 seg51..seg55：hits={hits:?} ahead_from={} inflight={} player_inflight={} warming={} segs={}",
                s.ahead_from.load(Ordering::SeqCst),
                s.inflight.load(Ordering::SeqCst),
                s.player_inflight.load(Ordering::SeqCst),
                *lock(&s.warming),
                lock(&s.inner).segs.len()
            );
        }
        drop_session(&s);
        up.stop.abort();
    }

    #[tokio::test]
    async fn hls_player_concurrent_segments_cap_upstream_at_two() {
        let _session_guard = session_test_lock();
        let up = start_seg_upstream(80, 200).await;
        let s = new_session("cap2", &up.url, "");
        prepare(&s).await.unwrap();
        prefetch_head(&s);
        tokio::time::sleep(Duration::from_millis(40)).await;
        up.peak.store(0, Ordering::SeqCst);
        let (a, b) = tokio::join!(serve(&s.token, "r30"), serve(&s.token, "r31"));
        assert_eq!(a.0, 200);
        assert_eq!(b.0, 200);
        let peak = up.peak.load(Ordering::SeqCst);
        assert!(peak <= 2, "上游同时在途分段请求峰值必须 <=2，实际 {peak}");
        drop_session(&s);
        up.stop.abort();
    }

    #[tokio::test]
    async fn direct_file_prepare_is_ok() {
        let _session_guard = session_test_lock();
        let s = new_session("girigiri", "https://ana/x/01.mp4", "https://ani/");
        assert_eq!(prepare(&s).await, Ok(()));
        drop_session(&s);
    }

    #[test]
    fn playlist_detection() {
        assert!(is_playlist("https://x/a/index.m3u8?t=1"));
        assert!(is_playlist("https://x/a/index.m3u"));
        assert!(!is_playlist("https://x/a/01.mp4"));
        assert!(!is_playlist("https://x/a/01.mp4?tag=m3u8"));
        assert_eq!(file_entry("https://x/a/01.MKV?x=1"), "file.mkv");
        assert_eq!(file_entry("https://x/a/play"), "file.mp4");
    }

    /// 可编排的 mock 上游：同一路径的首个请求可以挂住 `first_delay_ms`，
    /// 前 `fail_first` 次请求直接回 500，其余正常返回该路径的字节。
    async fn start_scripted_upstream(
        nsegs: usize,
        first_delay_ms: u64,
        fail_first: usize,
    ) -> SegUpstream {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(Mutex::new(Vec::<String>::new()));
        let peak = Arc::new(AtomicUsize::new(0));
        let stat = Arc::new(Mutex::new(Vec::<(String, usize)>::new()));
        let hits_srv = Arc::clone(&hits);
        let stat_srv = Arc::clone(&stat);
        let stop = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let hits = Arc::clone(&hits_srv);
                let stat = Arc::clone(&stat_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = match stream.read(&mut buf).await {
                        Ok(n) if n > 0 => n,
                        _ => return,
                    };
                    let path = String::from_utf8_lossy(&buf[..n])
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("/")
                        .to_string();
                    if path == "/index.m3u8" {
                        let mut pl = String::from("#EXTM3U\n#EXT-X-TARGETDURATION:4\n");
                        for i in 0..nsegs {
                            pl.push_str(&format!("#EXTINF:4,\nseg{i}.ts\n"));
                        }
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            pl.len(),
                            pl
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    let (first, seq) = {
                        let mut st = lock(&stat);
                        match st.iter_mut().find(|(p, _)| *p == path) {
                            Some((_, n)) => {
                                *n += 1;
                                (false, *n)
                            }
                            None => {
                                st.push((path.clone(), 1));
                                (true, 1)
                            }
                        }
                    };
                    lock(&hits).push(path.trim_start_matches('/').to_string());
                    if first && first_delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(first_delay_ms)).await;
                    }
                    if seq <= fail_first {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        return;
                    }
                    let body = path.clone().into_bytes();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                });
            }
        });
        SegUpstream {
            url: format!("http://{addr}/index.m3u8"),
            hits,
            peak,
            stop,
        }
    }

    /// 预读把单飞握在手里 10 秒不吐字节时，播放器请求也必须自己直连上游拿到分片。
    ///
    /// 单飞等待已收紧到 1.2 秒：播放器最多等这么久就 bypass 直连上游，
    /// 实测约 1.3~2.5 秒交卷（以前是 4 秒 + 2 秒余量）。
    #[tokio::test]
    async fn player_is_not_stuck_by_hung_prefetch() {
        let _session_guard = session_test_lock();
        let up = start_scripted_upstream(8, 10_000, 0).await;
        let s = new_session("hung", &up.url, "");
        prepare(&s).await.unwrap();
        let pre = tokio::spawn({
            let s = Arc::clone(&s);
            async move { fetch_segment(&s, "r1").await }
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            s.inflight_segs.lock().map(|m| m.contains_key("r1")).unwrap_or(false),
            "预读应已占住 r1 的单飞"
        );
        /* 并行跑单测时 12 格会话 LRU 会被别的用例挤满，等挂起预读的这段时间本会话
           可能已被淘汰；重新挂回注册表，避免 `serve` 因淘汰而非业务原因回 404。 */
        revive_session(&s);
        let started = std::time::Instant::now();
        let served = tokio::time::timeout(Duration::from_secs(5), serve(&s.token, "r1")).await;
        let elapsed = started.elapsed();
        let (code, _ctype, body) = served.expect("播放器请求不能被挂住的预读拖到 5 秒以上");
        assert_eq!(code, 200, "播放器应拿到自己直连上游的分片");
        assert_eq!(body, b"/seg1.ts".to_vec());
        assert!(
            elapsed < Duration::from_secs(4),
            "播放器等了 {elapsed:?}，单飞等待收紧到 1.2 秒后不该超过 4 秒"
        );
        pre.abort();
        drop_session(&s);
        up.stop.abort();
    }

    /// 上游名额（`seg_permits` = 2）全被占时，预读必须 1.5 秒左右安静放弃、
    /// 不向上游发请求；名额一放开，播放器立刻能拿到片。
    #[tokio::test]
    async fn prefetch_gives_up_when_permits_are_taken_by_player() {
        let _session_guard = session_test_lock();
        let up = start_seg_upstream(8, 0).await;
        let s = new_session("permit", &up.url, "");
        prepare(&s).await.unwrap();
        let p1 = s.seg_permits.acquire().await.unwrap();
        let p2 = s.seg_permits.acquire().await.unwrap();
        let started = std::time::Instant::now();
        let skipped =
            tokio::time::timeout(Duration::from_secs(4), fetch_segment_inner(&s, "r1", true))
                .await
                .expect("预读不能在 permit 上无限等");
        let elapsed = started.elapsed();
        assert!(
            skipped.map(|b| b.is_empty()).unwrap_or(false),
            "拿不到空闲 permit 时预读应安静跳过（空字节），绝不报错"
        );
        assert!(
            elapsed < Duration::from_millis(2500),
            "预读应在约 1.5 秒放弃，实际 {elapsed:?}"
        );
        assert!(
            lock(&up.hits).is_empty(),
            "预读放弃时不许向上游发请求：{:?}",
            lock(&up.hits)
        );
        assert!(
            lock(&s.inflight_segs).is_empty(),
            "预读放弃后单飞 Map 必须清干净"
        );
        drop(p1);
        drop(p2);
        /* 并行跑单测时别的用例会把 12 格会话 LRU 挤满，等待期间本会话会被淘汰；
           这里重新挂回去再让播放器请求，否则 `serve` 只因注册表淘汰就回 404。 */
        revive_session(&s);
        let (code, _ctype, body) =
            tokio::time::timeout(Duration::from_secs(5), serve(&s.token, "r1"))
                .await
                .expect("播放器请求不能被预读的放弃拖住");
        assert_eq!(code, 200, "预读让位后播放器必须拿到片");
        assert_eq!(body, vec![b'x'; 512]);
        drop_session(&s);
        up.stop.abort();
    }

    /// 预读让路循环必须有上限：播放器长期占着实时通道时约 3 秒就退出，不空转死循环。
    #[tokio::test]
    async fn prefetch_yield_loop_gives_up_within_a_few_seconds() {
        let _session_guard = session_test_lock();
        let up = start_scripted_upstream(40, 0, 0).await;
        let s = new_session("yield", &up.url, "");
        prepare(&s).await.unwrap();
        s.player_inflight.fetch_add(1, Ordering::SeqCst);
        prefetch_head(&s);
        let exited = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if !*lock(&s.warming) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        assert!(exited.is_ok(), "预读让路循环应在约 3 秒后退出，不能永久空转");
        s.player_inflight.fetch_sub(1, Ordering::SeqCst);
        drop_session(&s);
        up.stop.abort();
    }

    /// 上游同一分片第一次 500、第二次正常：兜底重试必须救回 200，不向 mpv 抛 502。
    #[tokio::test]
    async fn transient_upstream_failure_is_retried_not_502() {
        let _session_guard = session_test_lock();
        let up = start_scripted_upstream(8, 0, 1).await;
        let s = new_session("flaky", &up.url, "");
        prepare(&s).await.unwrap();
        let served = tokio::time::timeout(Duration::from_secs(10), serve(&s.token, "r2"))
            .await
            .expect("serve 不能挂住");
        assert_eq!(served.0, 200, "瞬时失败应被兜底重试救回，不该抛 502");
        assert_eq!(served.2, b"/seg2.ts".to_vec());
        drop_session(&s);
        up.stop.abort();
    }

    /// 上游持续失败：有限次尝试后返回 502，单飞 Map 清干净，下一次请求不被残留项卡死。
    #[tokio::test]
    async fn persistent_upstream_failure_is_bounded_and_clears_flight_map() {
        let _session_guard = session_test_lock();
        let up = start_scripted_upstream(8, 0, usize::MAX).await;
        let s = new_session("dead", &up.url, "");
        prepare(&s).await.unwrap();
        let first = tokio::time::timeout(Duration::from_secs(10), serve(&s.token, "r3"))
            .await
            .expect("首轮失败后必须及时返回");
        assert_eq!(first.0, 502);
        assert!(lock(&s.inflight_segs).is_empty(), "失败后单飞 Map 必须清干净");
        let second = tokio::time::timeout(Duration::from_secs(10), serve(&s.token, "r3"))
            .await
            .expect("第二次请求不能被残留的失败项卡住");
        assert_eq!(second.0, 502);
        assert!(lock(&s.inflight_segs).is_empty());
        drop_session(&s);
        up.stop.abort();
    }

    /// 缓存判定的构造器：206 + 一条 content-range 头 + 正文。
    fn cached_range(
        body: &'static [u8],
        at: std::time::Instant,
    ) -> crate::anime_onsrc::CachedRange {
        crate::anime_onsrc::CachedRange {
            status: 206,
            heads: vec![(
                axum::http::HeaderName::from_static("content-range"),
                axum::http::HeaderValue::from_static("bytes 0-3/100"),
            )],
            body: axum::body::Bytes::from_static(body),
            at,
        }
    }

    /// 直链小 Range 缓存只吃「206 + 体积明确 ≤1.5MB」：200 全量、403 错误页、
    /// 超大片、没给长度的流式块一律不缓存（缓存错响应比不缓存糟得多）。
    #[test]
    fn range_cache_accepts_only_small_partial_responses() {
        use crate::anime_onsrc::should_cache_range;
        assert!(should_cache_range(206, Some(1_000)), "小 206 必须缓存");
        assert!(
            should_cache_range(206, Some(1_500_000)),
            "1.5MB 上限内仍是小元数据"
        );
        assert!(
            !should_cache_range(206, Some(1_500_001)),
            "超 1.5MB 是大流块，必须流式透传"
        );
        assert!(!should_cache_range(206, None), "没有长度不能缓存");
        assert!(!should_cache_range(206, Some(0)), "空响应没必要缓存");
        assert!(!should_cache_range(200, Some(100)), "200 全量响应不缓存");
        assert!(!should_cache_range(403, Some(10)), "403 错误页绝不缓存");
    }

    /// 命中直接给内存字节并保留原状态码/响应头；不同 Range / 不同文件绝不串数据。
    #[test]
    fn range_cache_hits_without_mixing_ranges() {
        use crate::anime_onsrc::{range_key, RangeCache};
        let now = std::time::Instant::now();
        let mut c = RangeCache::default();
        let k1 = range_key("https://cdn/01.mp4", "https://ani/", "bytes=0-99");
        let k2 = range_key("https://cdn/01.mp4", "https://ani/", "bytes=900-999");
        let other = range_key("https://cdn/02.mp4", "https://ani/", "bytes=0-99");
        assert_ne!(k1, k2, "不同 Range 必须是不同 key");
        assert!(c.get(&k1, now).is_none(), "空缓存不能命中");
        c.put(k1.clone(), cached_range(b"moov", now));
        c.put(k2.clone(), cached_range(b"tail", now));
        assert_eq!(
            c.get(&k1, now).map(|x| x.body.to_vec()),
            Some(b"moov".to_vec()),
            "不同 Range 之间不能串数据"
        );
        assert_eq!(
            c.get(&k2, now).map(|x| x.body.to_vec()),
            Some(b"tail".to_vec())
        );
        let hit = c.get(&k1, now).expect("命中要给回缓存响应");
        assert_eq!(hit.status, 206, "命中要保留原 206 状态码");
        assert!(
            hit.heads
                .iter()
                .any(|(k, _)| k.as_str() == "content-range"),
            "命中要保留 content-range 等响应头"
        );
        assert!(c.get(&other, now).is_none(), "不同文件不能串数据");
    }

    /// 容量上限 16 条（超了淘汰最旧），TTL 60 秒（过期即清）。
    #[test]
    fn range_cache_caps_entries_and_expires() {
        use crate::anime_onsrc::RangeCache;
        let now = std::time::Instant::now();
        let mut c = RangeCache::default();
        for i in 0..20 {
            c.put(format!("k{i}"), cached_range(b"x", now));
        }
        let (n, bytes) = c.stats();
        assert_eq!(n, 16, "容量上限 16 条，实际 {n}");
        assert_eq!(bytes, 16, "淘汰后占用字节要跟着减，实际 {bytes}");
        assert!(c.get("k0", now).is_none(), "最旧的必须被淘汰");
        assert!(c.get("k19", now).is_some(), "最新的必须留着");
        let mut t = RangeCache::default();
        let old = now
            .checked_sub(std::time::Duration::from_secs(61))
            .expect("61 秒前的时间点");
        t.put("stale".into(), cached_range(b"x", old));
        assert!(t.get("stale", now).is_none(), "超过 60 秒必须失效");
        assert_eq!(t.stats().0, 0, "过期条目要顺手清掉");
    }
}

