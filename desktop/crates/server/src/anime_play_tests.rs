//! 播放器参数单测。

use std::path::Path;

use serde_json::{json, Map};

use crate::anime_onsrc::player_args;
use crate::anime_api::display_title;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_title_prefers_series_and_episode() {
        let p = r"F:\AnimeLibrary\学生会也有洞！ [bgm-554779]\[ANi] 學生會也有洞！ - 08 [1080P][Baha][WEB-DL][AAC AVC][CHT].mp4";
        assert_eq!(display_title(p), "学生会也有洞！ · 第 8 话");
    }

    #[test]
    fn display_title_walks_out_of_season_dir() {
        let p = r"F:\lib\葬送的芙莉莲 [bgm-1]\Season 01\S01E03.mkv";
        assert_eq!(display_title(p), "葬送的芙莉莲 · S01E03");
    }

    #[test]
    fn display_title_keeps_name_without_episode() {
        let p = r"F:\lib\某番\特典映像.mkv";
        assert_eq!(display_title(p), "某番 · 特典映像");
    }

    #[test]
    fn strip_bgm_leaves_other_brackets_alone() {
        assert_eq!(crate::anime_api::strip_bgm_tag("某番 [BD]"), "某番 [BD]");
        assert_eq!(crate::anime_api::strip_bgm_tag("某番 [bgm-12]"), "某番");
    }

    #[test]
    fn player_args_mpv_gets_title_and_ipc() {
        let a = player_args(
            "C:\\x\\mpv.exe",
            "http://127.0.0.1:1/a.m3u8",
            "葬送的芙莉莲 第1集",
            0.0,
            &Map::new(),
            Path::new(""),
        );
        assert!(a
            .iter()
            .any(|x| x == "--force-media-title=葬送的芙莉莲 第1集"));
        assert!(a.iter().any(|x| x.starts_with("--input-ipc-server=")));
        assert!(a.iter().any(|x| x == "--keep-open=yes"), "别自己关掉窗口");
        assert!(a.iter().any(|x| x == "--cache-secs=4"));
        assert_eq!(
            a.last().map(String::as_str),
            Some("http://127.0.0.1:1/a.m3u8")
        );
        assert!(
            !a.iter().any(|x| x.starts_with("--start=")),
            "pos=0 不该加 --start"
        );

        let b = player_args(
            "mpvnet.exe",
            "http://x/a.m3u8",
            "t",
            95.5,
            &Map::new(),
            Path::new(""),
        );
        assert!(
            b.iter().any(|x| x == "--start=95.500"),
            "换源要回到同一秒：{b:?}"
        );
    }

    #[test]
    fn player_args_vlc_and_potplayer() {
        let a = player_args(
            "vlc.exe",
            "http://x/a.m3u8",
            "番名",
            0.0,
            &Map::new(),
            Path::new(""),
        );
        assert!(a.iter().any(|x| x == "--one-instance"));
        assert!(a.iter().any(|x| x == "--network-caching=1500"));
        assert!(a
            .last()
            .map(|x| x.starts_with(":meta-title="))
            .unwrap_or(false));

        let b = player_args(
            "PotPlayerMini64.exe",
            "http://x/a.m3u8",
            "番名",
            0.0,
            &Map::new(),
            Path::new(""),
        );
        assert_eq!(
            b,
            vec!["http://x/a.m3u8".to_string()],
            "没验过的参数宁可不加"
        );
    }

    /// 插帧 = mpv 内置参数（零体积）；超分 = 三个 shader 都在才加。
    #[test]
    fn player_args_frame_gen_and_superres() {
        let mut cfg = Map::new();
        cfg.insert("animeFrameGen".into(), json!(true));
        let a = player_args("mpv.exe", "http://x/a.m3u8", "t", 0.0, &cfg, Path::new(""));
        /* 真插帧不外传给外部播放器：它靠 vendor/vs 的 VapourSynth 运行时，
           系统里随便一个 mpv 塞 `--vf=vapoursynth` 会整集播不出来
           （见 mh_core::anime_player::enhance_args 的注释）。
           旧的 --interpolation / --video-sync 混帧参数已整套删除。 */
        assert!(
            !a.iter().any(|x| x.starts_with("--interpolation")),
            "混帧参数已删，不该再出现"
        );
        assert!(
            !a.iter().any(|x| x.starts_with("--display-fps-override")),
            "display-fps-override 属于混帧时代，已删"
        );
        assert!(
            !a.iter().any(|x| x.starts_with("--vf=")),
            "真插帧只能由宿主 libmpv 挂，不能外传给 mpv CLI"
        );
        assert!(
            !a.iter().any(|x| x.starts_with("--glsl-shaders=")),
            "没装超分就不加"
        );

        let d = std::env::temp_dir().join(format!(
            "mh-sr-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|x| x.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&d).expect("建测试目录");
        for n in crate::anime_plugins::SHADERS {
            std::fs::write(d.join(n), b"// glsl").expect("写测试文件");
        }
        cfg.insert("animeSuperRes".into(), json!(true));
        let b = player_args("mpv.exe", "http://x/a.m3u8", "t", 0.0, &cfg, &d);
        assert!(b.iter().any(|x| x.starts_with("--glsl-shaders=")));
        let _ = std::fs::remove_dir_all(&d);
    }
}
