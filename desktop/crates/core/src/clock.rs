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

/// `2026-11-23 00:59:31`（体检页的检查时间）。
pub fn ymd_hms() -> String {
    let (y, m, d, h, mi, s) = local_now();
    format!("{y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{s:02}")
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
}
