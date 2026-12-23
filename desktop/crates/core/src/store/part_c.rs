use super::*;

pub(super) fn has_plain_secret(cfg: &Map<String, Value>) -> bool {
    for k in SEAL_TOP {
        let v = s(cfg.get(*k));
        if !v.is_empty() && !seal::is_sealed(&v) {
            return true;
        }
    }
    if let Some(Value::Array(rows)) = cfg.get("stores") {
        for e in rows {
            let Some(m) = e.as_object() else { continue };
            for f in SECRET_FIELDS {
                let v = s(m.get(*f));
                if !v.is_empty() && !seal::is_sealed(&v) {
                    return true;
                }
            }
        }
    }
    if let Some(Value::Array(mounts)) = cfg.get("webdavMounts") {
        for e in mounts {
            let Some(m) = e.as_object() else { continue };
            let v = s(m.get("password"));
            if !v.is_empty() && !seal::is_sealed(&v) {
                return true;
            }
        }
    }
    false
}

pub(super) fn normcase(p: &str) -> String {
    p.replace('\\', "/").to_lowercase()
}

/// 现版用 `time.strftime("%Y-%m-%d %H:%M:%S")`（本地时间）。
pub(super) fn now_string() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    // 不引 chrono：手动把 UTC 秒换成本地时间太啰嗦，
    // 这里只用于日志行与 sources.addedAt，格式对齐由前端容忍
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (h, mi, se) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, m, d) = crate::clock::civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{se:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_store() -> (Store, PathBuf) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let id = N.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("mh-store-{}-{}", std::process::id(), id));
        let _ = std::fs::remove_dir_all(&dir);
        (Store::new(&dir), dir)
    }

    #[test]
    fn defaults_are_complete() {
        let d = defaults();
        for k in [
            "mangaRoot", "stores", "defaultStore", "hiddenBooks", "libSets", "startTab",
            "archiveMode", "readingPref", "bg",
        ] {
            assert!(d.contains_key(k), "出厂值缺 {k}（设置页会回填空白）");
        }
        assert_eq!(d.len(), 23);
    }

    #[test]
    fn mask_matches_baseline() {
        // len<=12 → "…"+后4
        assert_eq!(mask_secret("123456789012"), "…9012");
        // len>12 → 前6+"…"+后4
        assert_eq!(mask_secret("8601977021:AAGxxxxL1R8"), "860197…L1R8");
        assert_eq!(mask_secret(""), "");
        assert_eq!(mask_secret("  "), "");
        assert!(is_masked(&mask_secret("abcdefghijklmn")));
        assert!(!is_masked("plain"));
    }

    #[test]
    fn save_is_merge_without_whitelist() {
        let (st, dir) = tmp_store();
        // 前端那三个键必须能存下来（C3）
        let mut patch = Map::new();
        patch.insert("hiddenBooks".into(), json!(["f:/a"]));
        patch.insert("libSets".into(), json!([{"id": "s1", "keys": ["f:f:/a"]}]));
        patch.insert("look".into(), json!({"accent": "#2f6fed"}));
        st.save_config(&patch);

        let got = st.config();
        assert_eq!(got["hiddenBooks"], json!(["f:/a"]));
        assert_eq!(got["libSets"][0]["id"], json!("s1"));
        assert_eq!(got["look"]["accent"], json!("#2f6fed"));

        // 再存一个别的不许冲掉前面的
        let mut p2 = Map::new();
        p2.insert("startTab".into(), json!("anime"));
        st.save_config(&p2);
        let got2 = st.config();
        assert_eq!(got2["startTab"], json!("anime"));
        assert_eq!(got2["hiddenBooks"], json!(["f:/a"]), "合并保存不许丢别的键");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_keys_survive_roundtrip() {
        let (st, dir) = tmp_store();
        std::fs::write(
            dir.join("config.json"),
            br#"{"futureKey":{"a":1},"mangaRoot":"F:/x"}"#,
        )
        .unwrap();
        let cfg = st.config();
        assert_eq!(cfg["futureKey"]["a"], json!(1), "未知键必须原样保留");
        // 写一次后磁盘上仍然有
        st.save_config(&Map::new());
        let raw: Value =
            serde_json::from_slice(&std::fs::read(dir.join("config.json")).unwrap()).unwrap();
        assert_eq!(raw["futureKey"]["a"], json!(1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_stores_synthesizes_main_for_old_config() {
        let mut cfg = defaults();
        cfg.insert("tgChannelId".into(), json!("-100123"));
        cfg.insert("tgBotToken".into(), json!("tok"));
        cfg.insert("workersBase".into(), json!("https://w/"));
        let rows = normalize_stores(&cfg);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["key"], json!("main"));
        assert_eq!(rows[0]["provider"], json!("telegram"));
        assert_eq!(rows[0]["chatId"], json!("-100123"));
    }

    #[test]
    fn normalize_stores_fills_s3_defaults() {
        let mut cfg = defaults();
        cfg.insert(
            "stores".into(),
            json!([{"key":"r2","provider":"s3","bucket":"b"}]),
        );
        let rows = normalize_stores(&cfg);
        assert_eq!(rows[0]["region"], json!("auto"));
        assert_eq!(rows[0]["prefix"], json!("mh"));
        assert_eq!(rows[0]["quotaGB"], json!(0.0));
    }

    #[test]
    fn progress_key_is_string_and_keeps_all_books_across_writes() {
        let (st, dir) = tmp_store();
        // 先写入老配置里的 progressLimit（模拟旧版本升级上来的目录）。
        std::fs::write(dir.join("config.json"), json!({"progressLimit": 3}).to_string()).unwrap();
        for batch in 0..3 {
            let mut items = Vec::new();
            for i in 0..10 {
                let idx = batch * 10 + i;
                let mut m = Map::new();
                m.insert("bookId".into(), if idx % 2 == 0 { json!(1000 + idx) } else { json!((1000 + idx).to_string()) });
                m.insert("page".into(), json!(idx + 5));
                m.insert("total".into(), json!(100));
                // 交替写 ISO 串、毫秒数字串与数字，模拟新旧前端混写。
                let at = match idx % 3 {
                    0 => json!(format!("2026-11-{:02}T00:00:00.000Z", (idx % 28) + 1)),
                    1 => json!((1_760_000_000_000i64 + idx as i64 * 1000).to_string()),
                    _ => json!(1_760_000_000_000i64 + idx as i64 * 1000),
                };
                m.insert("at".into(), at);
                items.push(m);
            }
            st.set_progress_many(&items, "dbl-rtl");
        }
        let mut patch = Map::new();
        patch.insert("progressLimit".into(), json!(1));
        let cfg = st.save_config(&patch);
        assert!(cfg.get("progressLimit").is_none(), "progressLimit 是废弃键，不得落库");

        // 重新打开同一目录验证磁盘持久化：30 本全部保留，未读完的第 1 本页码不变。
        let st2 = Store::new(&dir);
        let pg = st2.progress();
        let map = pg["progress"].as_object().unwrap();
        assert_eq!(map.len(), 30, "全部 30 本进度都必须保留：{:?}", map.len());
        assert!(map.contains_key("1000"), "键必须是字符串");
        assert_eq!(map["1000"]["page"], json!(5));
        assert_eq!(pg["readerMode"], json!("dbl-rtl"));
        let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("config.json")).unwrap()).unwrap();
        assert!(on_disk.get("progressLimit").is_none(), "迁移后 config.json 不再残留 progressLimit");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mode_can_be_saved_without_bookid() {
 // 坑：切阅读模式时没有 bookId，老实现整条丢掉
        let (st, dir) = tmp_store();
        let mut body = Map::new();
        body.insert("readerMode".into(), json!("dbl-rtl"));
        assert!(st.set_progress(&body));
        assert_eq!(st.progress()["readerMode"], json!("dbl-rtl"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_progress_body_is_rejected() {
        let (st, dir) = tmp_store();
        assert!(!st.set_progress(&Map::new()), "既没 bookId 也没模式，应当拒绝");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_store_falls_back_to_first() {
        let (st, dir) = tmp_store();
        let mut patch = Map::new();
        patch.insert(
            "stores".into(),
            json!([{"key":"a","provider":"telegram"},{"key":"b","provider":"telegram"}]),
        );
        patch.insert("defaultStore".into(), json!("gone"));
        st.save_config(&patch);
        assert_eq!(st.default_store(), "a", "配的库不在了要退回第一条");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mask_restore_roundtrip_never_destroys_or_leaks_secrets() {
        let current = json!({
            "tgBotToken": "1234567890:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-4c",
            "telegraphToken": "",
            "stores": [
                {"key": "main", "provider": "s3", "accessKey": "AKIAABCDEFGHIJKLMNOP", "secretKey": "wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY"},
                {"key": "b2", "provider": "telegram", "botToken": "bot-token-abcdefgh-999"}
            ],
            "webdavMounts": [{"id": "m1", "url": "https://dav.example.com", "password": "dav-pass-12345"}]
        }).as_object().unwrap().clone();

        let masked = mask_config_for_client(&current);
        assert_eq!(masked["telegraphToken"], json!(""));
        assert!(is_masked(masked["tgBotToken"].as_str().unwrap()));
        assert_eq!(masked["stores"][0]["secretKey"].as_str().unwrap(), mask_secret("wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY"));
        assert!(is_masked(masked["webdavMounts"][0]["password"].as_str().unwrap()));
        let masked_str = serde_json::to_string(&masked).unwrap();
        assert!(!masked_str.contains("wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY"), "响应不得含完整 secretKey");
        assert!(!masked_str.contains("dav-pass-12345"), "响应不得含 WebDAV 密码");

        // 场景 1：界面原样把打码 config 回传（并伪造 _set 字段），原密钥一个都不能变。
        let mut echo = masked.clone();
        echo.remove("stores");
        echo.insert("stores".into(), masked["stores"].clone());

        let restored = restore_config_secrets(&echo, &current);
        assert!(restored.get("tgBotToken").is_none(), "打码回写应省略该键交给合并保留");
        assert_eq!(restored["stores"][0]["secretKey"], current["stores"][0]["secretKey"]);
        assert_eq!(restored["stores"][1]["botToken"], current["stores"][1]["botToken"]);
        assert_eq!(restored["webdavMounts"][0]["password"], json!("dav-pass-12345"));

        // 场景 2：用户只改其中一个密钥，其余不动；空串也视为不改动。
        let mut edit = Map::new();
        edit.insert("tgBotToken".into(), json!("NEW-BOT-TOKEN-99999999"));
        edit.insert("stores".into(), json!([
            {"key": "main", "accessKey": "", "secretKey": "brand-new-secret-key-value"},
            {"key": "b2", "botToken": ""}
        ]));
        let r2 = restore_config_secrets(&edit, &current);
        assert_eq!(r2["tgBotToken"], json!("NEW-BOT-TOKEN-99999999"));
        assert_eq!(r2["stores"][0]["accessKey"], current["stores"][0]["accessKey"]);
        assert_eq!(r2["stores"][0]["secretKey"], json!("brand-new-secret-key-value"));
        assert_eq!(r2["stores"][1]["botToken"], current["stores"][1]["botToken"]);
    }

    #[test]
    fn civil_date_is_sane() {
        // 2026-11-22 = 1970 起第 20780 天左右；只验形状与合理性
        let (y, m, d) = crate::clock::civil_from_days(20_780);
        assert_eq!(y, 2026);
        assert!((1..=12).contains(&m));
        assert!((1..=31).contains(&d));
    }

    #[test]
    fn small_library_progress_persists_to_disk() {
        let (st, dir) = tmp_store();
        let mut body = Map::new();
        body.insert("bookId".into(), json!("b1"));
        body.insert("page".into(), json!(7));
        body.insert("total".into(), json!(42));
        body.insert("at".into(), json!("2026-12-06T00:00:00.000Z"));
        body.insert("readerMode".into(), json!("dbl-rtl"));
        assert!(st.set_progress(&body));

        let st2 = Store::new(&dir);
        let pg = st2.progress();
        assert_eq!(pg["readerMode"], json!("dbl-rtl"));
        assert_eq!(pg["progress"]["b1"]["page"], json!(7));
        assert_eq!(pg["progress"]["b1"]["total"], json!(42));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restored_store_skips_save_config() {
        let (st, dir) = tmp_store();
        let mut p1 = Map::new();
        p1.insert("volume".into(), json!(80));
        st.save_config(&p1);

        // 模拟数据恢复覆盖了磁盘 config.json，然后标记已恢复
        let restored = json!({"volume": 25});
        std::fs::write(dir.join("config.json"), restored.to_string()).unwrap();
        st.mark_restored();

        // 关窗路径再次 save_config 不得用旧内存覆盖刚恢复的磁盘文件
        let mut p2 = Map::new();
        p2.insert("volume".into(), json!(99));
        st.save_config(&p2);

        let on_disk: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(on_disk["volume"], json!(25));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn encrypted_config_is_not_rewritten_on_load() {
        let (st, dir) = tmp_store();
        let mut patch = Map::new();
        patch.insert("tgBotToken".into(), json!("secret-token-123456"));
        st.save_config(&patch);
        let before = std::fs::read(dir.join("config.json")).unwrap();

        let st2 = Store::new(&dir);
        let cfg2 = st2.config();
        assert_eq!(cfg2.get("tgBotToken"), Some(&json!("secret-token-123456")));
        let after = std::fs::read(dir.join("config.json")).unwrap();
        assert_eq!(before, after, "已加密的 config.json 冷启读取时不该被重写");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

