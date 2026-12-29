//! K2：书 id。
//!
//! 算法：`blake2b(norm_path(path), digest_size=6)` 后按大端转无符号整数，
//! 即 **BLAKE2b-48（6 字节摘要）+ 大端转整数**。
//!
//! 为什么不能换算法：这个 id 是 `progress.json` 的键、也是前端缓存的身份。
//! 变了 → 用户的阅读进度、合集归属、隐藏名单全部错位。

use blake2::digest::{consts::U6, Digest};
use blake2::Blake2b;
use serde_json::{Map, Value};

use crate::paths::norm_path;

/// 6 字节摘要的 BLAKE2b。
type B2b48 = Blake2b<U6>;

/// 路径 → 书 id（48 位，十进制最多 15 位）。
pub fn book_id(path: &str) -> u64 {
    let mut h = B2b48::new();
    h.update(norm_path(path).as_bytes());
    let d = h.finalize();
    // 大端转整数
    u64::from_be_bytes([0, 0, d[0], d[1], d[2], d[3], d[4], d[5]])
}

/// `progress.json` 的键形态（十进制字符串，**不是数字**——JSON 对象键必须是字符串）。
pub fn book_id_str(path: &str) -> String {
    book_id(path).to_string()
}

// ---------------------------------------------------------------------------
// LIB-01（加法式，不动上面的主键/golden）：
// 路径哈希主键在搬家/改名后会变，因此新增「与路径无关的稳定副键」+ relocate
// 关联迁移 + 孤儿进度键 TTL 归档。主键算法保持逐字节不变。
// ---------------------------------------------------------------------------

/// 稳定副键：首图摘要 + 总字节 + 页数 + 卷数 → 与路径/文件名无关的 48 位键。
/// 只用于对账/关联迁移与前端失配兜底，**不替换** `book_id` 主键。
pub fn stable_secondary_key(
    first_page_hash: &str,
    total_bytes: u64,
    page_count: u64,
    volume_count: u64,
) -> String {
    let mut h = B2b48::new();
    h.update(first_page_hash.trim().to_ascii_lowercase().as_bytes());
    for n in [total_bytes, page_count, volume_count] {
        h.update(b"\x1f");
        h.update(n.to_string().as_bytes());
    }
    let d = h.finalize();
    let v = u64::from_be_bytes([0, 0, d[0], d[1], d[2], d[3], d[4], d[5]]);
    format!("s{v:012x}")
}

/// 记录「归一化旧路径 → 归一化新路径」别名（config.json `bookPathAliases`）。
pub fn record_path_alias(aliases: &mut Map<String, Value>, old_path: &str, new_path: &str) -> bool {
    let old = norm_path(old_path);
    let new = norm_path(new_path);
    if old.is_empty() || new.is_empty() || old == new {
        return false;
    }
    if aliases.get(&old).and_then(Value::as_str) == Some(new.as_str()) {
        return false;
    }
    aliases.insert(old, Value::String(new));
    true
}

/// 记录「稳定副键 → 当前归一化路径」映射（config.json `bookSecondaryKeys`）。
pub fn record_secondary_alias(map: &mut Map<String, Value>, secondary: &str, new_path: &str) -> bool {
    let key = secondary.trim();
    let new = norm_path(new_path);
    if key.is_empty() || new.is_empty() {
        return false;
    }
    if map.get(key).and_then(Value::as_str) == Some(new.as_str()) {
        return false;
    }
    map.insert(key.to_string(), Value::String(new));
    true
}

/// 进度键迁移：`old_id → new_id`。新键已有记录时保留新键字段，旧键只补缺，
/// 绝不覆盖新进度；任何一边不是对象则不冒险，保持原样返回 false。
pub fn migrate_progress_key(progress: &mut Map<String, Value>, old_id: &str, new_id: &str) -> bool {
    if old_id.is_empty() || new_id.is_empty() || old_id == new_id {
        return false;
    }
    let Some(old_rec) = progress.remove(old_id) else {
        return false;
    };
    let new_is_object = progress.get(new_id).map(Value::is_object).unwrap_or(false);
    if new_is_object {
        if let (Some(existing), Some(src)) = (progress.get_mut(new_id), old_rec.as_object()) {
            if let Some(dst) = existing.as_object_mut() {
                for (k, v) in src {
                    dst.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
        }
        return true;
    }
    if progress.get(new_id).is_none() || progress.get(new_id).map(Value::is_null).unwrap_or(false) {
        progress.insert(new_id.to_string(), old_rec);
        return true;
    }
    // 新键已有非对象记录：不覆盖，旧记录放回原键避免丢数据
    progress.insert(old_id.to_string(), old_rec);
    false
}

/// 迁移 `hiddenBooks`：精确命中旧目录或落在旧目录前缀（`old/` 边界）下的项改成新路径；
/// 兄弟前缀（`/cat2`）不误伤，去重并保持未命中项的原始写法。
pub fn migrate_hidden_paths(paths: &mut Vec<Value>, old_norm: &str, new_norm: &str) -> bool {
    let old = old_norm.trim_end_matches('/');
    let new = new_norm.trim_end_matches('/');
    if old.is_empty() || new.is_empty() || old == new {
        return false;
    }
    let old_prefix = format!("{old}/");
    let mut changed = false;
    let mut out: Vec<Value> = Vec::with_capacity(paths.len());
    let mut seen: Vec<String> = Vec::with_capacity(paths.len());
    for v in paths.iter() {
        let Some(raw) = v.as_str() else {
            out.push(v.clone());
            continue;
        };
        let n = norm_path(raw);
        let next = if n == old {
            new.to_string()
        } else if let Some(rest) = n.strip_prefix(&old_prefix) {
            format!("{new}/{rest}")
        } else {
            raw.to_string()
        };
        if next != raw {
            changed = true;
        }
        let key = norm_path(&next);
        if seen.iter().any(|x| x == &key) {
            changed = true;
            continue;
        }
        seen.push(key);
        out.push(Value::String(next));
    }
    if changed {
        *paths = out;
    }
    changed
}

/// 迁移 `libSets[].keys`（`f:`/`p:` 前缀的合集书键）：精确命中或旧目录前缀下的键
/// 改写为新路径，保持原 `f:`/`p:` 类型与双前缀格式；返回改写条数。
pub fn migrate_lib_set_keys(sets: &mut Value, old_norm: &str, new_norm: &str) -> usize {
    let old = old_norm.trim_end_matches('/');
    let new = new_norm.trim_end_matches('/');
    if old.is_empty() || new.is_empty() || old == new {
        return 0;
    }
    let old_prefix = format!("{old}/");
    let Some(arr) = sets.as_array_mut() else {
        return 0;
    };
    let mut changed = 0usize;
    for set in arr.iter_mut() {
        let Some(keys) = set
            .as_object_mut()
            .and_then(|o| o.get_mut("keys"))
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for k in keys.iter_mut() {
            let Some(raw) = k.as_str() else {
                continue;
            };
            let (prefix, rest) = if let Some(r) = raw.strip_prefix("p:") {
                ("p:", r)
            } else if let Some(r) = raw.strip_prefix("f:") {
                ("f:", r)
            } else {
                continue;
            };
            let kn = norm_path(rest);
            let next = if kn == old {
                format!("{prefix}{new}")
            } else if let Some(tail) = kn.strip_prefix(&old_prefix) {
                format!("{prefix}{new}/{tail}")
            } else {
                continue;
            };
            if next != raw {
                *k = Value::String(next);
                changed += 1;
            }
        }
    }
    changed
}

/// 时间戳（毫秒）解析：数字毫秒、数字字符串、ISO-8601 UTC（`...Z`）均可。
pub fn progress_time_ms(rec: &Value) -> Option<i64> {
    let at = rec.as_object()?.get("at")?;
    match at {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => {
            let t = s.trim();
            if let Ok(n) = t.parse::<i64>() {
                return Some(n);
            }
            parse_iso_utc_ms(t)
        }
        _ => None,
    }
}

fn parse_iso_utc_ms(s: &str) -> Option<i64> {
    let t = s.trim();
    if t.len() < 20 {
        return None;
    }
    let b = t.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i64 = t.get(0..4)?.parse().ok()?;
    let month: i64 = t.get(5..7)?.parse().ok()?;
    let day: i64 = t.get(8..10)?.parse().ok()?;
    let hour: i64 = t.get(11..13)?.parse().ok()?;
    let minute: i64 = t.get(14..16)?.parse().ok()?;
    let second: i64 = t.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let tail = t.get(19..)?;
    let ms = if let Some(rest) = tail.strip_prefix('.') {
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() || !rest[digits.len()..].eq("Z") {
            return None;
        }
        let frac = if digits.len() >= 3 {
            digits[..3].to_string()
        } else {
            format!("{digits:0<3}")
        };
        frac.parse::<i64>().ok()?
    } else if tail == "Z" {
        0
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day);
    Some(((days * 86_400 + hour * 3600 + minute * 60 + second) * 1000) + ms)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// 孤儿 GC：只返回「不在存活 id 集合、也不在别名 id 集合」且带时间戳、
/// 距 `now_ms` 已超过 `ttl_ms` 的进度键。仍存活的 id、别名旧 id、无时间戳记录绝不返回。
pub fn orphan_progress_keys(
    progress: &Map<String, Value>,
    alive_ids: &[String],
    alias_ids: &[String],
    now_ms: i64,
    ttl_ms: i64,
) -> Vec<String> {
    let mut protected: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for id in alive_ids.iter().chain(alias_ids.iter()) {
        protected.insert(id.as_str());
    }
    let mut out = Vec::new();
    for (key, rec) in progress {
        if protected.contains(key.as_str()) {
            continue;
        }
        let Some(at) = progress_time_ms(rec) else {
            continue;
        };
        if now_ms.saturating_sub(at) >= ttl_ms {
            out.push(key.clone());
        }
    }
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 固定期望值。这几个数字是「用户进度不丢」的锚点，**不要改**。
    #[test]
    fn matches_golden_vector() {
        let cases: &[(&str, u64)] = &[
            ("F:\\Library\\Series A", 89855544947333),
            ("C:/Users/x/books/vol1.zip", 202510191562256),
            ("D:\\漫画\\科幻\\某作品", 219401711305702),
            ("\\\\server\\share\\b\\c", 40201485459692),
            ("F:/A//B///C/", 140976680464991),
            ("d:\\case\\MiXeD.ZIP", 53252737078325),
            ("", 243927366461433),
        ];
        for (input, want) in cases {
            assert_eq!(book_id(input), *want, "book_id({input:?})");
        }
    }

    #[test]
    fn equivalent_spellings_share_one_id() {
        let a = book_id("F:\\Library\\Series A");
        let b = book_id("f:/library/series a/");
        let c = book_id("F://Library//Series A");
        assert_eq!(a, b);
        assert_eq!(a, c);
    }

    #[test]
    fn id_fits_in_48_bits() {
        // 15 位十进制上限；越界说明摘要长度用错了
        let v = book_id("F:/x");
        assert!(v < (1u64 << 48), "id 超过 48 位: {v}");
    }

    #[test]
    fn id_str_is_decimal() {
        let s = book_id_str("F:/x");
        assert!(s.chars().all(|c| c.is_ascii_digit()));
        assert!(!s.starts_with('0') || s == "0");
    }

    #[test]
    fn lib01_secondary_key_is_path_independent_and_sensitive() {
        let a = stable_secondary_key("AABB", 100, 12, 2);
        let b = stable_secondary_key(" aabb ", 100, 12, 2);
        assert_eq!(a, b, "首图摘要大小写/空白不影响稳定副键");
        assert_ne!(a, stable_secondary_key("aabb", 101, 12, 2));
        assert_ne!(a, stable_secondary_key("aabb", 100, 13, 2));
        assert_ne!(a, stable_secondary_key("aabb", 100, 12, 3));
        assert!(a.starts_with('s'), "副键前缀 s: {a}");
        // 副键绝不动主键 golden
        assert_eq!(book_id("F:\\Library\\Series A"), 89855544947333);
    }

    #[test]
    fn lib01_migrate_progress_key_moves_and_merges_without_overwriting() {
        let mut p = Map::new();
        p.insert("old".into(), serde_json::json!({"page": 7, "total": 20, "at": "100"}));
        assert!(migrate_progress_key(&mut p, "old", "new"));
        assert!(p.get("old").is_none());
        assert_eq!(p["new"]["page"], serde_json::json!(7));

        let mut p2 = Map::new();
        p2.insert("old".into(), serde_json::json!({"page": 3, "extra": "kept"}));
        p2.insert("new".into(), serde_json::json!({"page": 9, "at": "200"}));
        assert!(migrate_progress_key(&mut p2, "old", "new"));
        assert_eq!(p2["new"]["page"], serde_json::json!(9), "新键已有进度优先");
        assert_eq!(p2["new"]["extra"], serde_json::json!("kept"), "旧键只补缺");
        assert!(p2.get("old").is_none());
    }

    #[test]
    fn lib01_migrate_hidden_paths_rewrites_only_matching_tree() {
        use serde_json::json;
        let old = norm_path(r"F:\Lib\Cat");
        let new = norm_path(r"F:\Lib\NewCat");
        let mut paths = vec![
            json!(r"F:\Lib\Cat"),
            json!(r"F:\Lib\Cat\A"),
            json!(r"F:\Lib\Cat2"),
            json!(r"F:\Lib\Keep"),
        ];
        assert!(migrate_hidden_paths(&mut paths, &old, &new));
        assert_eq!(paths[0], json!("f:/lib/newcat"));
        assert_eq!(paths[1], json!("f:/lib/newcat/a"));
        assert_eq!(paths[2], json!(r"F:\Lib\Cat2"), "兄弟前缀不误伤");
        assert_eq!(paths[3], json!(r"F:\Lib\Keep"));
        assert!(!migrate_hidden_paths(&mut paths, &old, &new), "二次迁移应幂等");
    }

    #[test]
    fn lib01_migrate_lib_set_keys_updates_dir_and_archive_keys() {
        use serde_json::json;
        let old_dir = norm_path(r"F:\Lib\A");
        let new_dir = norm_path(r"F:\Lib\B");
        let mut sets = json!([{
            "id": "s1",
            "keys": ["f:f:/lib/a", "f:f:/lib/a/sub", "f:f:/lib/other"]
        }]);
        assert_eq!(migrate_lib_set_keys(&mut sets, &old_dir, &new_dir), 2);
        assert_eq!(sets[0]["keys"][0], json!("f:f:/lib/b"));
        assert_eq!(sets[0]["keys"][1], json!("f:f:/lib/b/sub"));
        assert_eq!(sets[0]["keys"][2], json!("f:f:/lib/other"));
        assert_eq!(migrate_lib_set_keys(&mut sets, &old_dir, &new_dir), 0);

        let old_zip = norm_path(r"F:\Lib\Old.zip");
        let new_zip = norm_path(r"F:\Lib\New.zip");
        let mut packs = json!([{"id": "s2", "keys": ["p:f:/lib/old.zip"]}]);
        assert_eq!(migrate_lib_set_keys(&mut packs, &old_zip, &new_zip), 1);
        assert_eq!(packs[0]["keys"][0], json!("p:f:/lib/new.zip"));
    }

    #[test]
    fn lib01_path_and_secondary_aliases_normalize_and_record() {
        let mut aliases = Map::new();
        assert!(record_path_alias(&mut aliases, r"F:\Old\Book", "F:/New/Book/"));
        assert_eq!(aliases["f:/old/book"], serde_json::json!("f:/new/book"));
        assert!(!record_path_alias(&mut aliases, r"F:\Old\Book", "F:/New/Book"));
        let mut sec = Map::new();
        assert!(record_secondary_alias(&mut sec, "s:abcd", r"F:\New\Book"));
        assert_eq!(sec["s:abcd"], serde_json::json!("f:/new/book"));
        assert!(!record_secondary_alias(&mut sec, "  ", r"F:\New\Book"));
    }

    #[test]
    fn lib01_orphan_gc_skips_alive_alias_fresh_and_timestampless() {
        use serde_json::json;
        let mut p = Map::new();
        p.insert("alive".into(), json!({"page": 1, "at": "1000"}));
        p.insert("aliased".into(), json!({"page": 1, "at": "1000"}));
        p.insert("stale".into(), json!({"page": 2, "at": "1000"}));
        p.insert("iso_stale".into(), json!({"page": 2, "at": "1970-01-01T00:00:01.000Z"}));
        p.insert("fresh".into(), json!({"page": 3, "at": "10000"}));
        p.insert("no_at".into(), json!({"page": 4}));
        let alive = vec!["alive".to_string()];
        let alias = vec!["aliased".to_string()];
        let got = orphan_progress_keys(&p, &alive, &alias, 10_000, 5_000);
        assert_eq!(got, vec!["iso_stale".to_string(), "stale".to_string()]);
        assert_eq!(progress_time_ms(&p["stale"]), Some(1000));
        assert_eq!(progress_time_ms(&p["iso_stale"]), Some(1000));
        assert_eq!(progress_time_ms(&p["fresh"]), Some(10000));
        assert_eq!(progress_time_ms(&p["no_at"]), None);
    }
}
