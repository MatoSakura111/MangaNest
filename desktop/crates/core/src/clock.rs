//! 本地时间小工具。
//!
//! 为什么不用 UTC 凑：追更的"今天"、备份文件名的日期、"今天该看星期几"，
//! 判据都是**用户本地日历**。拿 UTC 算，东八区在 00:00–08:00 这段会把缓存记到前一天，
//! 用户会看到"今天明明还没查过，却说已经查过"。
//!
//! 不引第三方时间库：Windows 直接调 `GetLocalTime`，其它平台退回 UTC。

/// `(年, 月, 日, 时, 分, 秒)`
pub type Parts = (i64, i64, i64, i64, i64, i64);

#[cfg(windows)]
pub fn local_now() -> Parts {
    use windows::Win32::System::SystemInformation::GetLocalTime;
    let st = unsafe { GetLocalTime() };
    (
        st.wYear as i64,
        st.wMonth as i64,
        st.wDay as i64,
        st.wHour as i64,
        st.wMinute as i64,
        st.wSecond as i64,
    )
}

#[cfg(not(windows))]
pub fn local_now() -> Parts {
    let secs = now_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    (y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

/// 当前 Unix 时间戳（整数秒）。
pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 当前 Unix 时间戳（浮点秒）。
pub fn now_secs_f64() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Howard Hinnant 算法：Unix epoch 天数 → `(年, 月, 日)`。
pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `2026-11-23`（追更缓存按这个记"哪天的"）。
pub fn today() -> String {
    let (y, m, d, _, _, _) = local_now();
    format!("{y:04}-{m:02}-{d:02}")
}

/// `00:59`
pub fn hhmm() -> String {
    let (_, _, _, h, mi, _) = local_now();
    format!("{h:02}:{mi:02}")
}

/// `11-23 00:59`（现版季度表/榜单的 `at` 就是这个格式）。
pub fn md_hm() -> String {
    let (_, m, d, h, mi, _) = local_now();
    format!("{m:02}-{d:02} {h:02}:{mi:02}")
}

/// `2026-11-23 00:59:31`（本地墙钟，仅供本地展示/体检页；禁止写入同步快照与元数据）。
pub fn local_ymd_hms() -> String {
    let (y, m, d, h, mi, s) = local_now();
    format!("{y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{s:02}")
}

/// 兼容旧调用点（本地展示口径）；同步数据一律改走 `iso_now_utc_ms()`。
pub fn ymd_hms() -> String {
    local_ymd_hms()
}

/// epoch 毫秒 → UTC ISO 8601 `YYYY-MM-DDTHH:MM:SS.mmmZ`（跨端可比较）。
pub fn iso_utc_ms(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let h = rem / 3600;
    let mi = (rem % 3600) / 60;
    let s = rem % 60;
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{millis:03}Z")
}

/// 当前 UTC 时间（ISO 8601 毫秒 + Z），本地墙钟不得进入同步字段。
pub fn iso_now_utc_ms() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    iso_utc_ms(ms)
}

/// 今年（"经典老番"按 `今年 - 5` 划线，写死年份过两年就变成"十几年前"）。
pub fn year() -> i64 {
    local_now().0
}

/// 今天周几，周一 = 0（季度表的下标口径）。
pub fn weekday_mon0() -> usize {
    #[cfg(windows)]
    {
        use windows::Win32::System::SystemInformation::GetLocalTime;
        let st = unsafe { GetLocalTime() };
        // wDayOfWeek: Sun=0, Mon=1..Sat=6 -> Mon=0..Sun=6
        (st.wDayOfWeek as usize + 6) % 7
    }
    #[cfg(not(windows))]
    {
        // 1970-01-01 是周四：epoch 天数 % 7 → 周四=3
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let days = secs.div_euclid(86_400);
        ((days + 3).rem_euclid(7)) as usize
    }
}


/// 把进度/同步里的时间统一换算成 epoch 毫秒（f64）：兼容 epoch 秒、epoch 毫秒、
/// 纯数字字符串与 ISO-8601（含时区偏移或缺省 UTC）。解析不出返回 0.0，绝不 panic。
pub fn parse_time_ms(v: &serde_json::Value) -> f64 {
    if let Some(n) = v.as_f64() {
        return normalize_epoch_ms(n);
    }
    let Some(txt) = v.as_str() else { return 0.0 };
    let t = txt.trim();
    if t.is_empty() { return 0.0; }
    let pure_num = t.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    if pure_num {
        if let Ok(n) = t.parse::<f64>() {
            return normalize_epoch_ms(n);
        }
        return 0.0;
    }
    parse_iso_epoch_ms(t).unwrap_or(0.0)
}

fn normalize_epoch_ms(n: f64) -> f64 {
    if !n.is_finite() || n <= 0.0 { return 0.0; }
    if n < 1e11 { n * 1000.0 } else { n }
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_iso_epoch_ms(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' { return None; }
    let y: i64 = s.get(0..4)?.parse().ok()?;
    let m: i64 = s.get(5..7)?.parse().ok()?;
    let d: i64 = s.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) { return None; }
    let days_ms = days_from_civil(y, m, d) as f64 * 86_400_000.0;
    let mut sec_ms: f64 = 0.0;
    let mut tz_ms = 0.0;
    let rest = &s[10..];
    if rest.starts_with('T') || rest.starts_with(' ') {
        let rest = &rest[1..];
        if rest.len() < 8 { return None; }
        let r = rest.as_bytes();
        if r[2] != b':' || r[5] != b':' { return None; }
        let hh: f64 = rest.get(0..2)?.parse().ok()?;
        let mm: f64 = rest.get(3..5)?.parse().ok()?;
        let ss: f64 = rest.get(6..8)?.parse().ok()?;
        let mut pos = 8usize;
        if r.get(pos) == Some(&b'.') {
            let mut end = pos + 1;
            while end < r.len() && r[end].is_ascii_digit() { end += 1; }
            let frac: f64 = format!("0.{}", &rest[pos + 1..end]).parse().ok()?;
            sec_ms = (frac * 1000.0).round();
            pos = end;
        }
        sec_ms += hh * 3_600_000.0 + mm * 60_000.0 + ss * 1000.0;
        let tail = rest[pos..].trim();
        if tail.starts_with('+') || tail.starts_with('-') {
            let tb = tail.as_bytes();
            if tb.len() >= 5 {
                let th: f64 = tail.get(1..3)?.parse().ok()?;
                let tm_start = if tb.get(3) == Some(&b':') { 4 } else { 3 };
                let tmm: f64 = tail.get(tm_start..tm_start + 2).unwrap_or("0").parse().ok()?;
                let off = th * 3_600_000.0 + tmm * 60_000.0;
                tz_ms = if tail.starts_with('-') { off } else { -off };
            }
        }
    }
    Some(days_ms + sec_ms + tz_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_are_zero_padded_and_plausible() {
        let t = today();
        assert_eq!(t.len(), 10, "{t}");
        assert_eq!(&t[4..5], "-");
        let h = hhmm();
        assert_eq!(h.len(), 5, "{h}");
        assert!(year() >= 2024);
        assert!(weekday_mon0() < 7);
    }

    #[test]
    fn parse_time_ms_handles_iso_epoch_and_offsets() {
        use serde_json::json;
        assert_eq!(parse_time_ms(&json!("2026-11-20T00:00:00.000Z")), 1_795_132_800_000.0);
        assert_eq!(parse_time_ms(&json!("2026-11-20T08:00:00+08:00")), 1_795_132_800_000.0);
        assert_eq!(parse_time_ms(&json!(1_795_132_800_000i64)), 1_795_132_800_000.0);
        assert_eq!(parse_time_ms(&json!("1795132800")), 1_795_132_800_000.0);
        assert_eq!(parse_time_ms(&json!("1795132800000")), 1_795_132_800_000.0);
        assert_eq!(parse_time_ms(&json!("garbage")), 0.0);
    }

    #[test]
    fn parse_time_ms_iso_z_vs_rust_iso_now() {
        use serde_json::json;
        let z = parse_time_ms(&json!("2026-12-30T01:00:00.123Z"));
        let bare = parse_time_ms(&json!("2026-12-30T01:00:00"));
        assert!((z - bare - 123.0).abs() < 1e-6, "z={z} bare={bare}");
        let legacy = parse_time_ms(&json!("2026-12-30 01:00:00"));
        assert_eq!(legacy, bare, "旧空格格式仅读兼容且按 UTC 解析");
    }

    #[test]
    fn iso_now_utc_ms_is_comparable_utc_with_z() {
        let txt = iso_now_utc_ms();
        assert!(txt.ends_with('Z'), "{txt}");
        assert_eq!(txt.len(), 24, "{txt}");
        let parsed = parse_time_ms(&serde_json::json!(&txt));
        let now_ms = now_secs() as f64 * 1000.0;
        assert!((parsed - now_ms).abs() < 2000.0, "parsed={parsed} now={now_ms}");
        assert_eq!(iso_utc_ms(0), "1970-01-01T00:00:00.000Z");
    }
}
