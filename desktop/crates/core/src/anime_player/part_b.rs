use super::*;

/// 本地外置播放器（mpv/VLC/PotPlayer/系统默认）不建进度上报通道，响应必须如实标注。
fn external_open_payload(name: &str, used: &str, player: &PlayerInfo, label: &str) -> Value {
    json!({
        "ok": true,
        "name": name,
        "used": used,
        "player": player,
        "label": label,
        "embedded": false,
        "progressSupported": false,
    })
}

/// 交给播放器打开，并返回"用的是谁"。**不做任何转码/代理**。
///
/// `plugins` = `<data>/plugins/anime4k`；缺省表示没装超分，插帧仍可用。
pub fn open_ep(path: &str, cfg: &Map<String, Value>, plugins: Option<&Path>) -> Value {
    let path = path.trim();
    if path.is_empty() {
        return json!({"ok": false, "error": "没给文件路径"});
    }
    let full = std::path::absolute(path)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.to_string());
    let ext = Path::new(&full)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if !VIDEO_EXTS.contains(&ext.as_str()) {
        return json!({"ok": false, "error": "不是认识的视频格式"});
    }
    if !inside_fixed_drive(&full) {
        return json!({"ok": false, "error": "这个文件不在本机的固定磁盘上"});
    }
    if !Path::new(&full).is_file() {
        let name = Path::new(&full)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        return json!({"ok": false, "error": format!("文件不在了：{name}")});
    }

    let pl = probe_player(cfg);
    let spawned = if pl.found {
        /* 增强参数只在 mpv 系加：VLC/PotPlayer 不认，会把地址当第二个文件。
           这里以前只 arg(full)，所以设置里勾了插帧/超分，本地库播放**完全不生效**
           。 */
        let is_mpv = pl.name.to_lowercase().contains("mpv");
        let args = if is_mpv {
            let tier = anime4k_tier(cfg);
            let glsl = plugins.and_then(|d| anime4k_glsl_for_gpu(d, tier));
            enhance_args(cfg, glsl.as_deref())
        } else {
            Vec::new()
        };
        Command::new(&pl.exe).args(args).arg(&full).spawn()
    } else {
        // 没有认识的播放器 → 交给系统"打开方式"（等价 os.startfile）
        Command::new("explorer.exe").arg(&full).spawn()
    };
    if let Err(e) = spawned {
        return json!({
            "ok": false,
            "error": format!("播放器没打开：{e}"),
            "needPlayer": !pl.found,
            "player": pl,
        });
    }
    let used = if pl.found {
        pl.name.clone()
    } else {
        "系统默认播放器".to_string()
    };
    let name = Path::new(&full)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let (s, e) = episode_of(&name);
    let label = if s > 0 && e > 0 {
        format!("S{s:02}E{e:02}")
    } else if e > 0 {
        format!("第 {e} 集")
    } else {
        String::new()
    };
    external_open_payload(&name, &used, &pl, &label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_video_and_outside_paths() {
        let cfg = Map::new();
        assert_eq!(open_ep("", &cfg, None)["ok"], false);
        assert_eq!(open_ep("C:\\x\\a.txt", &cfg, None)["ok"], false);
        // 不存在的视频：格式对、但文件不在（这里不该真去起播放器）
        let r = open_ep("C:\\definitely\\missing\\ep01.mkv", &cfg, None);
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap_or("").contains("文件不在了"));
    }

    #[test]
    fn external_local_open_never_claims_embedded_or_progress() {
        let pl = PlayerInfo {
            found: true,
            exe: r"C:\mpv\mpv.exe".into(),
            name: "mpv.exe".into(),
            src: "设置里指定".into(),
        };
        let got = external_open_payload("ep01.mkv", "mpv.exe", &pl, "第 1 集");
        assert_eq!(got["ok"], true);
        assert_eq!(got["embedded"], false);
        assert_eq!(got["progressSupported"], false);
        assert_eq!(got["used"], "mpv.exe");
        assert_eq!(got["label"], "第 1 集");
    }

    #[test]
    fn frame_mode_migrates_legacy_values() {
        let mut cfg = Map::new();
        assert_eq!(frame_mode(&cfg), "off");
        // 老配置只有 bool：他本来就是开着的，迁到真插帧而不是关掉
        cfg.insert("animeFrameGen".into(), json!(true));
        assert_eq!(frame_mode(&cfg), "rife");
        // 老 mvt（CPU+mvtools）→ cpu；混帧三档（60/120/display）→ rife
        cfg.insert("animeFrameMode".into(), json!("MVT"));
        assert_eq!(frame_mode(&cfg), "cpu");
        for old in ["60", "120", "display"] {
            cfg.insert("animeFrameMode".into(), json!(old));
            assert_eq!(frame_mode(&cfg), "rife", "旧档位 {old} 应迁到 rife");
        }
        // 三个现行档位都要认
        for (raw, want) in [
            ("rife", "rife"),
            ("GPU", "rife"),
            ("cpu", "cpu"),
            ("CPU", "cpu"),
        ] {
            cfg.insert("animeFrameMode".into(), json!(raw));
            assert_eq!(frame_mode(&cfg), want, "{raw} 应归一成 {want}");
        }
        cfg.insert("animeFrameMode".into(), json!("瞎写"));
        assert_eq!(frame_mode(&cfg), "off");
    }

    #[test]
    fn host_only_frame_flags_never_leak_to_external_players() {
        /* 真插帧靠 libmpv 的原生 vf_rife 引擎（extras/enhance），
           外部 mpv 没有这套 vf —— 塞进去只会整集播不出来。
           所以 enhance_args 对 cpu / rife 都必须**一个参数都不给**。 */
        for mode in ["cpu", "rife"] {
            let mut cfg = Map::new();
            cfg.insert("animeFrameMode".into(), json!(mode));
            let a = enhance_args(&cfg, None);
            assert!(a.is_empty(), "{mode} 不该给外部播放器塞参数：{a:?}");
        }
        // 混帧档位已经从枚举里删干净，别让它在别处复活
        assert_eq!(FRAME_MODES, ["off", "cpu", "rife"]);
        assert!(!FRAME_MODES.contains(&"display"));
        assert!(!FRAME_MODES.contains(&"120"));
    }

    #[test]
    fn enhance_args_are_shared_and_gated_by_installed_shaders() {
        let mut cfg = Map::new();
        cfg.insert("animeFrameMode".into(), json!("mvt"));
        cfg.insert("animeSuperRes".into(), json!(true));

        // 开着超分但 shader 没装：不能加 --glsl-shaders（mpv 会报错退出）
        let a = enhance_args(&cfg, None);
        assert!(!a.iter().any(|x| x.starts_with("--glsl-shaders")));

        // 装好了才加
        let a = enhance_args(&cfg, Some(r"C:\p\a.glsl;C:\p\b.glsl"));
        assert!(a.iter().any(|x| x == r"--glsl-shaders=C:\p\a.glsl;C:\p\b.glsl"));

        let d = std::env::temp_dir().join(format!("mh-anime4k-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        assert!(!anime4k_installed(&d));
        assert!(anime4k_glsl(&d).is_none());
        for n in ANIME4K_SHADERS {
            std::fs::write(d.join(n), b"//x").unwrap();
        }
        assert!(anime4k_installed(&d));
        assert!(anime4k_glsl(&d).unwrap().contains("Anime4K_Restore_CNN_M.glsl"));
        // 只有 M 档时，选 L 档必须如实返回未安装（不能拿 M 冒充）
        assert!(!anime4k_installed_tier(&d, "l"));
        assert!(anime4k_glsl_tier(&d, "l").is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn anime4k_tiers_map_to_distinct_shaders_and_fall_back_to_m() {
        assert_eq!(normalize_tier(" S "), "s");
        assert_eq!(normalize_tier("UL"), "ul");
        assert_eq!(normalize_tier("ultra"), "m");
        assert_eq!(anime4k_tier(&Map::new()), "m");

        let s = anime4k_shaders("s");
        let m = anime4k_shaders("m");
        let ul = anime4k_shaders("ul");
        assert_eq!(s[0], "Anime4K_Clamp_Highlights.glsl");
        assert!(s[1].ends_with("_S.glsl"));
        assert!(m[1].ends_with("_M.glsl"));
        assert!(ul[1].ends_with("_UL.glsl"));
        assert_ne!(s[1], m[1]);
        assert_ne!(m[1], ul[1]);

        // 真源与 server 的默认三件套保持一致（M）
        assert_eq!(anime4k_shaders("m"), ANIME4K_SHADERS.to_vec());
    }

    #[test]
    fn ul_gate_is_preferred_and_intel_never_falls_back_to_full_ul() {
        let d = std::env::temp_dir().join(format!("mh-anime4k-gate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        for n in anime4k_shaders("ul") {
            std::fs::write(d.join(n), b"//x").unwrap();
        }
        for n in anime4k_shaders("vl") {
            std::fs::write(d.join(n), b"//x").unwrap();
        }

        // 没有任何 gate：i 卡退 VL 轻量链，不回完整 UL
        let s = anime4k_glsl_for(&d, "ul", true).unwrap();
        assert!(s.contains("Anime4K_Restore_CNN_VL.glsl"), "{s}");
        assert!(!s.contains("Anime4K_Upscale_CNN_x2_UL.glsl"), "{s}");

        // 只有 VL gate（旧安装）：i 卡用 UL 还原 + VL gate
        std::fs::write(d.join(VL_GATE), b"//x").unwrap();
        let s = anime4k_glsl_for(&d, "ul", true).unwrap();
        assert!(s.contains("Anime4K_Restore_CNN_UL.glsl"), "{s}");
        assert!(s.contains(VL_GATE), "{s}");

        // 有 UL gate：所有厂商都优先它，且不跑 UL 放大
        std::fs::write(d.join(UL_GATE), b"//x").unwrap();
        for intel in [true, false] {
            let s = anime4k_glsl_for(&d, "ul", intel).unwrap();
            assert!(s.contains(UL_GATE), "{s}");
            assert!(!s.contains(VL_GATE), "{s}");
            assert!(!s.contains("Anime4K_Upscale_CNN_x2_UL.glsl"), "{s}");
        }

        // 非 i 卡且没有 UL gate：回到完整 UL
        std::fs::remove_file(d.join(UL_GATE)).unwrap();
        let s = anime4k_glsl_for(&d, "ul", false).unwrap();
        assert!(s.contains("Anime4K_Upscale_CNN_x2_UL.glsl"), "{s}");

        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn gate16_raises_upscale_threshold() {
        let src = "//!WHEN OUTPUT.w MAIN.w / 1.200 > OUTPUT.h MAIN.h / 1.200 > *\n";
        let out = gate16_shader(src).unwrap();
        assert!(out.contains("1.600 >"), "{out}");
        assert!(!out.contains("1.200 >"), "{out}");
        // 版本对不上：不生成
        assert!(gate16_shader("//!DESC Anime4K").is_none());
    }

    #[test]
    fn frame_height_defaults_to_native_and_rejects_junk() {
        let mut cfg = Map::new();
        // 默认原画：不缩放，画质优先
        assert_eq!(frame_height(&cfg), 0);
        for (raw, want) in [(json!(720), 720), (json!(1080), 1080), (json!(0), 0)] {
            cfg.insert("animeFrameHeight".into(), raw);
            assert_eq!(frame_height(&cfg), want);
        }
        // 1440 / 2160 这些没在 UI 里出现的值不能偷偷生效
        for junk in [json!(1440), json!(2160), json!(-1), json!("abc")] {
            cfg.insert("animeFrameHeight".into(), junk);
            assert_eq!(frame_height(&cfg), 0);
        }
        // 老配置里可能是字符串
        cfg.insert("animeFrameHeight".into(), json!("720"));
        assert_eq!(frame_height(&cfg), 720);
    }

    #[test]
    fn rife_backend_normalizes_and_defaults_to_auto() {
        let mut cfg = Map::new();
        assert_eq!(rife_backend(&cfg), "auto");
        for (raw, want) in [
            ("auto", "auto"),
            ("ncnn", "ncnn"),
            ("Vulkan", "ncnn"),
            ("ov", "ov"),
            ("OpenVINO", "ov"),
            ("intel", "ov"),
            ("rs", "rs"),
            ("Rust", "rs"),
            ("dml", "rs"),
            ("nonsense", "auto"),
        ] {
            cfg.insert("animeRifeBackend".into(), json!(raw));
            assert_eq!(rife_backend(&cfg), want, "{raw}");
        }
    }

    #[test]
    fn probe_never_launches_and_reports_shape() {
        let mut cfg = Map::new();
        cfg.insert("animePlayerExe".into(), json!("C:\\definitely\\none.exe"));
        let p = probe_player(&cfg);
        // 找不到就如实说找不到，不编一个 exe
        if !p.found {
            assert!(p.exe.is_empty() && p.name.is_empty());
        }
    }

    #[test]
    fn bundled_player_wins_over_system_probe() {
        let d = std::env::temp_dir().join(format!("mh-player-{}", std::process::id()));
        std::fs::create_dir_all(&d).expect("建测试目录");
        let exe = d.join("mpv.exe");
        std::fs::write(&exe, b"").expect("写占位");
        let p = probe_player_with(&Map::new(), Some(exe.to_str().expect("临时路径")));
        assert!(p.found);
        assert_eq!(p.src, "内置");
        assert!(p.exe.ends_with("mpv.exe"));

        // 不存在的内置路径不能冒充；要么回退系统，要么如实没找到
        let p2 = probe_player_with(&Map::new(), Some("C:\\definitely\\no\\mpv.exe"));
        assert_ne!(p2.src, "内置");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn episode_label_formatting_is_stable() {
        assert_eq!(episode_of("某番 - S03E01 [1080p].mkv"), (3, 1));
        assert_eq!(episode_of("[ANi] 某番 - 08.mp4"), (0, 8));
    }
}

