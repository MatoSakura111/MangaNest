//! 作品身份 / 安全合并键（02 §B 权威实现，PKG-06 契约冻结）。
//!
//! `card_key` 是 resume / manage / 卡片 DTO 的统一键（PKG-07 起调用点切到这里）。
//! 优先级与铁律严格照 §B：
//! 1. `bgm_sid > 0` → `bgm:{sid}`（Bangumi 每季独立 subject，天然防串季；**仅同非 0 sid 合并**）。
//! 2. 无 sid 且有名 → `title:{base}#S{season}`（kind 非 Tv 时加隔离前缀，防 movie/ova 并入 tv）。
//! 3. 无名 → `dir:{norm_key(dir)}`。
//!
//! `base` 直接用 `title::parse_title(name).base`（已剥季词/集号/edition/标点，保留可辨识括号子标题）。
//! **season 默认按第 1 季 `#S1`**（`parse_title` 含尾部数字季推断）；这样无季号作品与显式「第1季」
//! 不再裂成 `#S0`/`#S1` 两张卡（WB2 硬伤返修；异季 S2≠S3 仍不合并）。`movie/ova` 恒用隔离前缀。

use super::title::{self, TitleKind};

/// 名称比对键：清洗 → 去季词 → 只留字母数字/CJK。保留括号子标题，空则回空串。
pub fn name_key(name: &str) -> String {
    let cleaned = title::clean_title(name);
    let stripped = title::strip_season_words(&cleaned);
    title::normalize_key(&stripped)
}

/// 统一安全合并键（02 §B `card_key`）。
pub fn card_key(name: &str, dir: &str, bgm_sid: u64, kind: TitleKind) -> String {
    if bgm_sid > 0 {
        return format!("bgm:{bgm_sid}");
    }
    let parsed = title::parse_title(name);
    if parsed.base.is_empty() {
        return format!("dir:{}", super::norm_key(dir));
    }
    let base = &parsed.base;
    let season = parsed.season.unwrap_or(1);
    match kind {
        TitleKind::Tv => format!("title:{base}#S{season}"),
        TitleKind::Movie => format!("title:movie:{base}#S{season}"),
        TitleKind::OvaSp => format!("title:ova:{base}#S{season}"),
    }
}

/// 薄封装：与 `title::strip_season_words` 同义（供身份/季匹配调用点统一入口）。
pub fn strip_season_words(s: &str) -> String {
    title::strip_season_words(s)
}
