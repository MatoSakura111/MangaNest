//! 轻量播放器的可选增强模块。
//!
//!  定了边界：**只要轻量 mpv**，不要 VapourSynth / RIFE 那套。
//! 所以这里只有两个模块，都能单独开关：
//!
//! - **插帧**：mpv 内置 `--interpolation` + `--video-sync=display-resample`，
//!   零体积，不下载任何东西；
//! - **Anime4K 超分**：S/M/L/VL/UL 五档，各一档三件套 GLSL，按需安装到
//!   `<data>/plugins/anime4k`。**发布包里自带全档**（`vendor/anime4k`，约 1.2 MB），
//!   换机器不依赖 mpv.net；包内缺失时才回退本机 mpv.net 的 shaders。
//!
//! 安装来源顺序：`<exe_dir>/vendor/anime4k` → 开发态 `vendor/anime4k` →
//! 本机 mpv.net 的 `portable_config/shaders`。都没有就如实提示手动放，
//! 不假装下载成功。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::anime_onsrc::body_obj;
use crate::state::AppState;

/// Anime4K 三件套文件名。**真源在 core**：在线播放和本地播放必须用同一份，
/// 否则一边超分一边不超分，界面看到的是"设置没生效"。
/// 这里保留 M 档常量；多档请用 [`ANIME4K_TIERS`] / [`tier_shaders`]。
pub use mh_core::anime_player::ANIME4K_SHADERS as SHADERS;
pub use mh_core::anime_player::ANIME4K_TIERS;

pub fn dir(state: &AppState) -> PathBuf {
    state.data_dir.join("plugins").join("anime4k")
}

/// 当前选中的超分档位（配置 `anime4kTier`，缺省 M）。
pub fn tier_of(state: &AppState) -> &'static str {
    mh_core::anime_player::anime4k_tier(&state.config())
}

/// 某一档的三件套。
pub fn tier_shaders(tier: &str) -> Vec<&'static str> {
    mh_core::anime_player::anime4k_shaders(tier)
}

/// 三个 shader 都在才算装好（缺一个就不加参数，免得 mpv 报错退出）。
pub fn installed_in(dir: &Path) -> bool {
    mh_core::anime_player::anime4k_installed(dir)
}

/// 某一档是否齐全。
pub fn installed_tier(dir: &Path, tier: &str) -> bool {
    mh_core::anime_player::anime4k_installed_tier(dir, tier)
}

/// 磁盘上已经齐全的档位（S/M/L/VL/UL 的子集）。
pub fn installed_tiers(dir: &Path) -> Vec<&'static str> {
    ANIME4K_TIERS
        .iter()
        .copied()
        .filter(|t| installed_tier(dir, t))
        .collect()
}

/// mpv 的 `--glsl-shaders` 值：三个绝对路径用 `;` 拼起来（M 档兼容入口）。
pub fn shaders_in(dir: &Path) -> Option<String> {
    mh_core::anime_player::anime4k_glsl(dir)
}

/// 某一档的 `--glsl-shaders` 值；该档不齐就回 `None`。
/// 走 `anime4k_glsl_for_gpu`：i 卡 + UL 会换成 VL 还原 + CAS 的轻量链。
pub fn shaders_tier(dir: &Path, tier: &str) -> Option<String> {
    mh_core::anime_player::anime4k_glsl_for_gpu(dir, tier)
}

fn dir_bytes(p: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(p) else {
        return 0;
    };
    let mut total = 0u64;
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() {
            total = total.saturating_add(dir_bytes(&e.path()));
        } else {
            total = total.saturating_add(md.len());
        }
    }
    total
}

/// 发布包 / 仓库自带的 Anime4K 目录。
///
/// 发布包：`<exe_dir>/vendor/anime4k`；开发态：CWD 下的 `vendor/anime4k`
/// （从仓库根启动 mh-server 时命中）。至少一档齐全才算有货。
fn bundled_shader_dir() -> Option<PathBuf> {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(base) = exe.parent() {
            cands.push(base.join("vendor").join("anime4k"));
        }
    }
    cands.push(PathBuf::from("vendor").join("anime4k"));
    cands
        .into_iter()
        .find(|d| !installed_tiers(d).is_empty())
}

/// 装 shader 的源目录：自带优先，其次本机 mpv.net。
fn source_dir(state: &AppState) -> Option<PathBuf> {
    if let Some(d) = bundled_shader_dir() {
        return Some(d);
    }
    let cfg = state.config();
    let pl = mh_core::anime_player::probe_player(&cfg);
    if !pl.found {
        return None;
    }
    let exe = Path::new(&pl.exe);
    let base = exe.parent()?;
    for rel in ["portable_config/shaders", "shaders"] {
        let d = base.join(rel);
        if d.is_dir() {
            return Some(d);
        }
    }
    None
}

fn state_doc(state: &AppState) -> Value {
    let cfg = state.config();
    let d = dir(state);
    let on = |k: &str| cfg.get(k).and_then(Value::as_bool).unwrap_or(false);
    let tier = mh_core::anime_player::anime4k_tier(&cfg);
    let mode = mh_core::anime_player::frame_mode(&cfg);
    let frame_h = mh_core::anime_player::frame_height(&cfg);
    let have = installed_tiers(&d);
    // 插帧引擎统一走按需下载的 `extras/enhance/current`。
    let enh = mh_core::enhance::installed(&mh_core::enhance::root_dir());
    let rife_ready = enh.is_some();
    let cur = mh_core::enhance::current_dir(&mh_core::enhance::root_dir());
    let backends = mh_core::enhance::backends_in(&cur);
    let recommended = mh_core::enhance::recommended_backend();
    let choice = mh_core::anime_player::rife_backend(&cfg);
    let (backend, backend_reason) = match choice {
        "ncnn" => ("ncnn", "manual"),
        "ov" => {
            if backends.contains(&"ov") {
                ("ov", "manual")
            } else {
                ("ncnn", "ov-missing")
            }
        }
        "rs" => {
            if backends.contains(&"rs") {
                ("rs", "manual")
            } else {
                ("ncnn", "rs-missing")
            }
        }
        _ => {
            if recommended == "ov" {
                if backends.contains(&"ov") {
                    ("ov", "intel")
                } else {
                    ("ncnn", "ov-missing")
                }
            } else {
                ("ncnn", "non-intel")
            }
        }
    };
    json!({
        "ok": true,
        "frameMode": mode,
        "frameGen": mode != "off",
        "frameHeight": frame_h,
        "frameHeights": mh_core::anime_player::FRAME_HEIGHTS,
        "rifeReady": rife_ready,
        "rifeBackend": backend,
        "rifeBackendReason": backend_reason,
        "rifeBackendChoice": mh_core::anime_player::rife_backend(&cfg),
        "rifeBackendChoices": mh_core::anime_player::RIFE_BACKENDS,
        "rifeBackends": backends,
        "gpuVendor": mh_core::enhance::probe_gpu().map(|g| g.vendor_id).unwrap_or(0),
        "gpuName": mh_core::enhance::probe_gpu().map(|g| g.name).unwrap_or_default(),
        "enhanceVersion": enh.as_ref().map(|(v, _)| v.clone()).unwrap_or_default(),
        "enhanceBytes": enh.as_ref().map(|(_, b)| *b).unwrap_or(0),
        "superRes": on("animeSuperRes"),
        "tier": tier,
        "tiers": ANIME4K_TIERS,
        "installedTiers": have,
        "superResInstalled": installed_tier(&d, tier),
        "superResBytes": dir_bytes(&d),
        "dir": d.to_string_lossy(),
        "shaders": tier_shaders(tier),
        "note": "插帧：libmpv 原生 vf_rife，引擎按需下载（extras/enhance/current）；Intel 默认 OpenVINO，其它显卡 Vulkan；i 卡可选装 Rust 轻量包；工作分辨率默认原画，跑不动自己降；超分是 Anime4K GLSL，S 最省 GPU，UL 最吃 GPU（i 卡 UL·i，4K 片源慎用）",
    })
}

/// `GET /api/anime/plugins` —— 两个增强模块的状态。
pub async fn get_plugins(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(state_doc(&state)).into_response()
}

/// `POST /api/anime/plugins/toggle {"frameMode","superRes","tier"}` —— 写开关与档位。
///
/// `frameMode`：off / cpu（RIFE CPU 后端）/ rife（RIFE GPU 后端）。旧的 bool `frameGen` 已删 ——
/// "开/关"表达不了"插到多少"，240Hz 屏把 24 帧补到 240 没有意义。
pub async fn post_toggle(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let mut patch = Map::new();
    if let Some(v) = b.get("frameMode").and_then(Value::as_str) {
        patch.insert(
            "animeFrameMode".into(),
            json!(mh_core::anime_player::normalize_frame_mode(v)),
        );
    }
    if let Some(v) = b.get("superRes").and_then(Value::as_bool) {
        patch.insert("animeSuperRes".into(), json!(v));
    }
    if let Some(v) = b.get("tier").and_then(Value::as_str) {
        patch.insert(
            "anime4kTier".into(),
            json!(mh_core::anime_player::normalize_tier(v)),
        );
    }
    if let Some(v) = b.get("frameHeight").and_then(Value::as_i64) {
        patch.insert(
            "animeFrameHeight".into(),
            json!(mh_core::anime_player::normalize_frame_height(v)),
        );
    }
    if let Some(v) = b.get("rifeBackend").and_then(Value::as_str) {
        patch.insert(
            "animeRifeBackend".into(),
            json!(mh_core::anime_player::normalize_rife_backend(v)),
        );
    }
    if !patch.is_empty() {
        state.store.save_config(&patch);
    }
    axum::Json(state_doc(&state)).into_response()
}

/// UL 装好后生成 gate16：从源目录的 UL 放大 shader 复制，把 1.2× 门槛提到 1.6×。
///
/// 1080p→1440p（1.33×）跳过放大，720p→1440p（2×）仍跑 UL 放大。
/// 所有厂商共用；i 卡缺这个文件时才退旧的 VL gate。
fn install_ul_gate(src: &Path, dst: &Path) -> Result<(), String> {
    let from = src.join("Anime4K_Upscale_CNN_x2_UL.glsl");
    let text = std::fs::read_to_string(&from)
        .map_err(|e| format!("UL 放大 shader 读不了（{}）：{e}", from.display()))?;
    let gated = mh_core::anime_player::gate16_shader(&text).ok_or_else(|| {
        format!(
            "{} 里没找到 1.2× 的 WHEN 门槛，无法生成 gate16",
            from.display()
        )
    })?;
    let out = dst.join(mh_core::anime_player::UL_GATE);
    std::fs::write(&out, gated).map_err(|e| format!("写不了 {}：{e}", out.display()))
}

/// `POST /api/anime/plugins/superres/install {"tier"}` —— 从发布包/mpv.net 复制该档三件套。
///
/// 不带 `tier` 就装当前配置档位；只复制所选档的三个文件，不覆盖其他档。
pub async fn post_superres_install(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> Response {
    let b = body_obj(&body);
    let tier = b
        .get("tier")
        .and_then(Value::as_str)
        .map(mh_core::anime_player::normalize_tier)
        .unwrap_or_else(|| tier_of(&state));
    let needed = tier_shaders(tier);
    let src = match source_dir(&state) {
        Some(d) => d,
        None => {
            return axum::Json(json!({
                "ok": false,
                "tier": tier,
                "error": format!(
                    "发布包和本机都没找到 Anime4K shader；请把 {} 档三件套放到 {}",
                    tier.to_ascii_uppercase(),
                    dir(&state).to_string_lossy()
                ),
            }))
            .into_response();
        }
    };
    let dst = dir(&state);
    if let Err(e) = std::fs::create_dir_all(&dst) {
        return axum::Json(json!({"ok": false, "error": format!("插件目录建不出来：{e}")}))
            .into_response();
    }
    let mut copied = 0u32;
    let mut missing: Vec<&str> = Vec::new();
    for name in &needed {
        let from = src.join(name);
        if !from.is_file() {
            missing.push(name);
            continue;
        }
        match std::fs::copy(&from, dst.join(name)) {
            Ok(_) => copied += 1,
            Err(e) => {
                return axum::Json(json!({
                    "ok": false,
                    "tier": tier,
                    "error": format!("复制 {name} 失败：{e}"),
                }))
                .into_response();
            }
        }
    }
    if !missing.is_empty() {
        return axum::Json(json!({
            "ok": false,
            "tier": tier,
            "error": format!(
                "源目录缺 {} 档文件：{}",
                tier.to_ascii_uppercase(),
                missing.join("、")
            ),
            "source": src.to_string_lossy(),
        }))
        .into_response();
    }
    /* 装 UL：顺手生成 gate16（所有厂商），否则 1.33× 仍会跑 x2 放大。 */
    if tier == "ul" {
        if let Err(e) = install_ul_gate(&src, &dst) {
            return axum::Json(json!({"ok": false, "tier": tier, "error": e})).into_response();
        }
        copied += 1;
    }
    let mut doc = state_doc(&state);
    if let Some(o) = doc.as_object_mut() {
        o.insert("copied".into(), json!(copied));
        o.insert("source".into(), json!(src.to_string_lossy()));
        o.insert("installedTier".into(), json!(tier));
    }
    axum::Json(doc).into_response()
}

/// `POST /api/anime/plugins/superres/remove` —— 删掉已安装的 shader。
pub async fn post_superres_remove(State(state): State<Arc<AppState>>) -> Response {
    let d = dir(&state);
    let freed = dir_bytes(&d);
    let r = if d.is_dir() {
        std::fs::remove_dir_all(&d)
    } else {
        Ok(())
    };
    match r {
        Ok(()) => {
            let mut doc = state_doc(&state);
            if let Some(o) = doc.as_object_mut() {
                o.insert("freed".into(), json!(freed));
            }
            axum::Json(doc).into_response()
        }
        Err(e) => axum::Json(json!({"ok": false, "error": format!("删不掉：{e}")})).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shaders_require_all_three() {
        let d = std::env::temp_dir().join(format!(
            "mh-shaders-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|x| x.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&d).expect("建测试目录");
        assert!(!installed_in(&d));
        assert!(shaders_in(&d).is_none());
        for n in SHADERS {
            std::fs::write(d.join(n), b"// glsl").expect("写测试文件");
        }
        assert!(installed_in(&d));
        let arg = shaders_in(&d).expect("三个都在要给参数");
        assert_eq!(arg.matches(';').count(), 2);
        // 只有 M 档：L 档必须如实报未安装，不能拿 M 冒充
        assert!(!installed_tier(&d, "l"));
        assert_eq!(installed_tiers(&d), vec!["m"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn every_tier_has_its_own_shader_triplet() {
        let d = std::env::temp_dir().join(format!(
            "mh-shaders-tiers-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|x| x.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&d).expect("建测试目录");
        for tier in ANIME4K_TIERS {
            let names = tier_shaders(tier);
            assert_eq!(names.len(), 3);
            assert!(names[1].to_ascii_uppercase().contains(&tier.to_ascii_uppercase()));
            for n in names {
                std::fs::write(d.join(n), b"// glsl").expect("写测试文件");
            }
            assert!(installed_tier(&d, tier), "{tier} 档应已齐全");
            assert!(shaders_tier(&d, tier).is_some());
        }
        assert_eq!(installed_tiers(&d).len(), ANIME4K_TIERS.len());
        let _ = std::fs::remove_dir_all(&d);
    }
}
