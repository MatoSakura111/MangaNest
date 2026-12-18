//! K2：书 id。
//!
//! 算法：`blake2b(norm_path(path), digest_size=6)` 后按大端转无符号整数，
//! 即 **BLAKE2b-48（6 字节摘要）+ 大端转整数**。
//!
//! 为什么不能换算法：这个 id 是 `progress.json` 的键、也是前端缓存的身份。
//! 变了 → 用户的阅读进度、合集归属、隐藏名单全部错位。

use blake2::digest::{consts::U6, Digest};
use blake2::Blake2b;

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
}
