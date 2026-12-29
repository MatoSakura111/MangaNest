//! `opts::build` —— 初始化选项清单。
//!
//! 这些值必须在 `mpv_initialize` **之前**写入：`video-sync` / `hwdec` 这类
//! 选项在部分版本上初始化后再改会被静默忽略（2026-11-24 真机踩过，
//! 用户看到的就是「插帧看不出差距」）。
//!
//! 纯函数：不读环境、不碰文件。运行期的开关（静音 / 无 vo / 日志 / wid）
//! 由 [`Runtime`] 传进来，方便单测。

use super::graph::Sync;

#[derive(Clone, Copy, Debug, Default)]
pub struct Runtime {
    pub mute: bool,
    pub no_vo: bool,
    pub log: bool,
}

/// 初始化选项。`sync` 由 `graph::plan` 在**加载完这一集之后**算出；
/// 初始化时还不知道片源，先给 `Sync::Audio`，FILE_LOADED 后再改。
pub fn build(sync: Sync, rt: &Runtime) -> Vec<(String, String)> {
    let mut o: Vec<(String, String)> = Vec::new();
    let mut put = |k: &str, v: &str| o.push((k.to_string(), v.to_string()));

    put("config", "no");
    put("terminal", "no");
    put("input-default-bindings", "no");
    put("input-vo-keyboard", "no");
    put("osd-level", "0");
    put("gpu-context", "d3d11");
    put("fbo-format", "rgba16hf");
    put("gpu-shader-cache", "yes");
    put("hwdec", "auto-safe");
    put("keep-open", "yes");
    put("idle", "yes");
    put("audio-client-name", "MangaNest");
    /* 音量上限 200：前端滑块固定 0–100，按 2 倍映射到 0–200（见
       web/player-dock.js 的 VOL_SCALE）。100 以上是软件增益，可能削波。
       mpv 默认 volume-max 只有 130，这里显式放开。 */
    put("volume-max", "200");
    put("volume", "200");
    put("cache", "yes");
    put("cache-pause-initial", "no");
    put("cache-pause-wait", "1");
    put("cache-secs", "30");
    put("demuxer-readahead-secs", "30");
    put("demuxer-max-bytes", "128MiB");
    put("demuxer-max-back-bytes", "32MiB");
    put("network-timeout", "15");
    /* 本地中继（127.0.0.1）绝不能被系统 http_proxy 环境变量拖去走代理：
       内嵌 libmpv 拉的地址本来就是本机中继，空字符串 = 不进代理。 */
    put("http-proxy", "");
    put("sid", "1");
    put("aid", "1");
    put("slang", "zh,chi,zho,chs,cht,sc,tc,en,eng,jpn,jp");
    put("sub-auto", "fuzzy");

    /* 全局禁止精确 seek。播放中每次 seek 都重建滤镜链，
       就是长按 ← 卡死的根因；只有"停手 300ms 后的那一次校正"显式带 exact。 */
    put("hr-seek", "no");
    put("hr-seek-framedrop", "yes");
    /* 长按 → 真 2×：声音一起快但不变调 */
    put("audio-pitch-correction", "yes");
    /* 插帧由 vf 负责，VO 层混帧一律关掉（否则白吃一倍性能） */
    put("interpolation", "no");
    put("video-sync", sync.as_mpv());
    if sync == Sync::DisplayResample {
        put("tscale", "oversample");
    }

    if rt.log {
        put("terminal", "yes");
        put("msg-level", "all=info");
    }
    if rt.no_vo {
        put("vo", "null");
    } else {
        /* 画面不再交给任何窗口，而是走 mpv 的 render API
           （D3D11 FBO → DirectComposition）。`vo=libmpv` 就是这个模式。 */
        put("vo", "libmpv");
    }
    if rt.mute {
        put("ao", "null");
    }
    o
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get<'a>(o: &'a [(String, String)], k: &str) -> Option<&'a str> {
        o.iter().find(|(x, _)| x == k).map(|(_, v)| v.as_str())
    }

    #[test]
    fn hr_seek_is_off_globally() {
        let o = build(Sync::DisplayResample, &Runtime::default());
        assert_eq!(get(&o, "hr-seek"), Some("no"));
        assert_eq!(get(&o, "hr-seek-framedrop"), Some("yes"));
        assert_eq!(get(&o, "interpolation"), Some("no"));
        // 本地中继禁代理：空串即"不走代理"，防系统 http_proxy 把 127.0.0.1 拖出去。
        assert_eq!(get(&o, "http-proxy"), Some(""));
    }

    #[test]
    fn sync_follows_graph() {
        let o = build(Sync::DisplayResample, &Runtime::default());
        assert_eq!(get(&o, "video-sync"), Some("display-resample"));
        let o = build(Sync::Audio, &Runtime::default());
        assert_eq!(get(&o, "video-sync"), Some("audio"));
    }

    #[test]
    fn vf_is_never_an_initial_option() {
        // vf 是 obj_settings，只能走 node；写成初始化选项会被拒。
        let o = build(Sync::DisplayResample, &Runtime::default());
        assert!(get(&o, "vf").is_none());
        assert!(get(&o, "glsl-shaders").is_none());
    }

    #[test]
    fn runtime_switches() {
        let o = build(
            Sync::Audio,
            &Runtime { mute: true, no_vo: false, log: false },
        );
        assert_eq!(get(&o, "vo"), Some("libmpv"));
        assert!(get(&o, "wid").is_none(), "不再给 mpv 传窗口句柄");
        assert_eq!(get(&o, "ao"), Some("null"));

        let o = build(Sync::Audio, &Runtime { no_vo: true, ..Runtime::default() });
        assert_eq!(get(&o, "vo"), Some("null"));
    }

    #[test]
    fn network_cache_covers_segment_delivery_jitter() {
        let o = build(Sync::Audio, &Runtime::default());
        assert_eq!(get(&o, "cache"), Some("yes"));
        assert_eq!(get(&o, "cache-secs"), Some("30"));
        assert_eq!(get(&o, "demuxer-readahead-secs"), Some("30"));
        assert_eq!(get(&o, "cache-pause-wait"), Some("1"));
    }
}
