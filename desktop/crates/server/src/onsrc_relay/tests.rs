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

    /// 会话：token 必须带随机位，不能同毫秒撞车。
    #[test]
    fn session_tokens_are_unique() {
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

    #[tokio::test]
    async fn direct_file_prepare_is_ok() {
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
}

