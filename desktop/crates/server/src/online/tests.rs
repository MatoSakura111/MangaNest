use super::*;

#[cfg(test)]
mod tests {
    //! 在线源的纯函数与本地账本：不联网也能测完。
    //!
    //! 真机验证（打源站）在交接文档第 2.5 节，这里只锁**不依赖网络**的那些口径 ——
    //! 换实现时最容易悄悄改坏的恰好是它们。

    use super::*;

    /// 测试用临时数据目录（`target_dir` 下，避免落机械盘）。
    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mh-online-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 每个用例自己的"用户级备份"目录。**绝不能**用 `user_base()`
    /// —— 那会写进用户真实的 `%APPDATA%\MangaNest`。
    fn home(data: &Path) -> PathBuf {
        let h = data.join("_home");
        std::fs::create_dir_all(&h).unwrap();
        h
    }

    /// 指向仓库里真种子目录（`crates/server` 往上两级）。
    fn seed_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("online_seed")
    }

    // ---------------------------------------------------------------- meta_of

    /// 真种子脚本里那 4 个字面量都要能抽出来 —— 这是"不执行 JS"的底线。
    #[test]
    fn meta_of_reads_real_seed_script() {
        let js = r#"class CopyManga extends ComicSource {

    name = "拷贝漫画"

    key = "copy_manga"

    version = "1.4.3"

    minAppVersion = "1.6.0"
}"#;
        let m = meta_of(js);
        assert_eq!(m.cls, "CopyManga");
        assert_eq!(m.name, "拷贝漫画");
        assert_eq!(m.key, "copy_manga");
        assert_eq!(m.version, "1.4.3");
        // minAppVersion 不能被当成 name：pick 用的是完整词边界
        assert_ne!(m.name, "1.6.0");
    }

    /// 只认**类声明之后**那一段：前面的同名辅助函数不许被当成源字段。
    #[test]
    fn meta_of_anchors_after_class_declaration() {
        let mut js = String::from("// 一大串辅助函数，前面就有一个 name\n");
        js.push_str("var name = \"这不该被抽到\";\n");
        js.push_str("function helper() { return 1 }\n");
        js.push_str(&"// padding\n".repeat(400)); // 把 class 推到 4KB 之后
        js.push_str("class Late extends ComicSource {\n  name = \"真的名字\"\n  key = \"late\"\n  version = \"2.0.0\"\n}\n");
        let m = meta_of(&js);
        assert_eq!(m.cls, "Late", "class 在 4KB 之后也要找得到");
        assert_eq!(m.name, "真的名字");
        assert_eq!(m.key, "late");
        assert_eq!(m.version, "2.0.0");
    }

    /// 抽不出来时不 panic，回空串（调用方靠 `valid_key` / `cls.is_empty()` 判）。
    #[test]
    fn meta_of_missing_fields_is_empty() {
        let m = meta_of("console.log('not a source at all')");
        assert_eq!(m.cls, "");
        assert_eq!(m.key, "");
    }

    /// 真种子目录里 33 个脚本全都能抽出 key + cls。
    #[test]
    fn every_seed_script_has_key_and_cls() {
        let dir = seed_dir();
        let idx = std::fs::read(dir.join("index.json")).unwrap();
        let rows: Vec<Value> = serde_json::from_slice(&idx).unwrap();
        assert!(rows.len() >= 30, "内置源数量不对：{}", rows.len());
        for row in &rows {
            let file = s_of(row.get("fileName"));
            let js = std::fs::read_to_string(dir.join(&file))
                .unwrap_or_else(|e| panic!("{file} 读不出来：{e}"));
            let m = meta_of(&js);
            assert!(
                !m.cls.is_empty(),
                "{file} 抽不到 class … extends ComicSource"
            );
            assert!(valid_key(&m.key), "{file} 的 key 不合法：{:?}", m.key);
            assert_eq!(m.key, s_of(row.get("key")), "{file} 的 key 和 index 对不上");
        }
    }

    /// 这四个脚本的 class 落在 4KB 之后（历史坑，见 `meta_of` 的注释）。
    /// 它们在种子包里是**内置**源，抽不出来就等于内置源少四个。
    #[test]
    fn seed_scripts_with_late_class_declaration() {
        let dir = seed_dir();
        for (file, want_cls, want_key) in [
            ("hitomi.js", "Hitomi", "hitomi"),
            ("ikmmh.js", "Ikm", "ikmmh"),
            ("mycomic.js", "MyComic", "mycomic"),
            ("goda.js", "Goda", "goda"),
        ] {
            let js = std::fs::read_to_string(dir.join(file)).unwrap();
            let m = meta_of(&js);
            assert_eq!(m.cls, want_cls, "{file} 的 class 抽错了");
            assert_eq!(m.key, want_key, "{file} 的 key 抽错了");
            assert!(!m.name.is_empty(), "{file} 抽不到 name");
            assert!(!m.version.is_empty(), "{file} 抽不到 version");
        }
    }

    // ---------------------------------------------------------------- fix_url

    /// 中文与空格必须编码 —— 源脚本拼 URL 时**不编码关键词**。
    #[test]
    fn fix_url_encodes_chinese_and_space() {
        let got = fix_url("https://x.test/search?q=one piece 海贼");
        assert!(!got.contains(' '), "空格没编码：{got}");
        assert!(got.contains("one%20piece"), "{got}");
        assert!(got.contains("%E6%B5%B7%E8%B4%BC"), "中文没编码：{got}");
        // 保留字符不许动，否则查询串结构会坏
        assert!(got.contains("?q="), "{got}");
        assert!(got.contains("https://x.test/"), "{got}");
    }

    /// 从 `<script>` 里拼出来的地址常带 HTML 实体，必须还原。
    #[test]
    fn fix_url_restores_html_entity() {
        let got = fix_url("https://x.test/a?b=1&amp;c=2");
        assert_eq!(got, "https://x.test/a?b=1&c=2");
    }

    // ---------------------------------------------------------------- ver_tuple

    /// 版本号比大小：只升不降（`sync_seed` 靠它决定要不要覆盖）。
    #[test]
    fn ver_tuple_orders_correctly() {
        assert!(
            ver_tuple("1.0.10").gt(&ver_tuple("1.0.9")),
            "10 > 9 不能按字符串比"
        );
        assert!(!ver_tuple("1.0.9").gt(&ver_tuple("1.0.10")));
        assert!(!ver_tuple("1.4.3").gt(&ver_tuple("1.4.3")), "相等不该覆盖");
        assert!(ver_tuple("2").gt(&ver_tuple("1.9.9")));
        // 非数字当 0，不 panic
        assert_eq!(ver_tuple("abc"), vec![0]);
        assert_eq!(ver_tuple("1.x.3"), vec![1, 0, 3]);
    }

    // ---------------------------------------------------------------- img_key

    /// 缓存键必须稳定：同参数同键，换顺序不影响，少一个参数就换键。
    #[test]
    fn img_key_is_stable() {
        let a = img_key("https://i.test/1.jpg", "https://s.test", &[]);
        let b = img_key("https://i.test/1.jpg", "https://s.test", &[]);
        assert_eq!(a, b, "同参数必须同键，否则缓存永远不命中");
        assert_eq!(a.len(), 40, "sha1 十六进制应是 40 位");

        // 头的顺序不该影响键（HashMap 迭代顺序不稳定）
        let h1 = vec![
            ("User-Agent".to_string(), "ua".to_string()),
            ("Accept".to_string(), "*/*".to_string()),
        ];
        let h2 = vec![
            ("Accept".to_string(), "*/*".to_string()),
            ("User-Agent".to_string(), "ua".to_string()),
        ];
        assert_eq!(
            img_key("u", "r", &h1),
            img_key("u", "r", &h2),
            "头顺序不同不该算出两个键"
        );

        // 换 Referer 必须换键 —— 同一张图不同 Referer 可能是不同内容
        assert_ne!(img_key("u", "r1", &[]), img_key("u", "r2", &[]));
        assert_ne!(img_key("u", "r", &h1), img_key("u", "r", &[]));
    }

    // ---------------------------------------------------------------- decode_body

    #[test]
    fn decode_body_handles_gzip_and_deflate() {
        use flate2::write::{DeflateEncoder, GzEncoder, ZlibEncoder};
        use flate2::Compression;
        use std::io::Write;

        let plain = b"hello manganest".to_vec();

        // gzip
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&plain).unwrap();
        let packed = gz.finish().unwrap();
        let h = vec![("Content-Encoding".to_string(), "gzip".to_string())];
        assert_eq!(decode_body(packed, &h), plain);

        // deflate = zlib 头
        let mut zl = ZlibEncoder::new(Vec::new(), Compression::default());
        zl.write_all(&plain).unwrap();
        let packed = zl.finish().unwrap();
        let h = vec![("content-encoding".to_string(), "deflate".to_string())];
        assert_eq!(decode_body(packed, &h), plain);

        // 裸 deflate（有些站不给 zlib 头）也要能解
        let mut df = DeflateEncoder::new(Vec::new(), Compression::default());
        df.write_all(&plain).unwrap();
        let packed = df.finish().unwrap();
        assert_eq!(decode_body(packed, &h), plain);
    }

    /// 没有 Content-Encoding 就原样返回；解不开也要原样返回（不许丢字节）。
    #[test]
    fn decode_body_passes_through_when_unknown() {
        let raw = b"not compressed".to_vec();
        assert_eq!(decode_body(raw.clone(), &[]), raw);
        // 声称 gzip 其实不是 → 原样交回，让上层自己报错，别 panic
        let h = vec![("Content-Encoding".to_string(), "gzip".to_string())];
        assert_eq!(decode_body(raw.clone(), &h), raw);
    }

    // ---------------------------------------------------------------- 杂项纯函数

    #[test]
    fn helpers_behave() {
        assert_eq!(host_of("https://a.b.c:8080/x?y=1"), "a.b.c");
        assert_eq!(
            host_of("https://user@a.test/x"),
            "a.test",
            "要剥掉 userinfo"
        );
        assert_eq!(host_of("no-scheme"), "");

        assert!(is_http("HTTP://x"), "大小写不敏感");
        assert!(!is_http("ftp://x"));
        assert!(!is_http(""));

        assert!(valid_key("copy_manga"));
        assert!(valid_key("Komiic"));
        assert!(!valid_key(""), "空 key 不合法");
        assert!(!valid_key("../etc/passwd"), "防穿越");
        assert!(!valid_key("a/b"), "路径分隔符不合法");

        assert_eq!(sniff_mime(b"\xff\xd8\xff\xe0xx"), "image/jpeg");
        assert_eq!(sniff_mime(b"\x89PNG\r\n\x1a\nxx"), "image/png");
        assert_eq!(sniff_mime(b"GIF89a"), "image/gif");
        assert_eq!(sniff_mime(b"xx"), "application/octet-stream");

        // why() 的分类是前端显示人话的依据
        assert_eq!(why(200, ""), "");
        assert_eq!(why(403, ""), "deny");
        assert_eq!(why(401, ""), "login");
        assert_eq!(why(429, ""), "limit");
        assert_eq!(why(503, ""), "server");
        assert_eq!(why(200, "<title>Just a moment...</title>"), "cf");
    }

    /// `join_url`：302 的 Location 三种形态都要能跟对。
    #[test]
    fn join_url_forms() {
        assert_eq!(
            join_url("https://a.test/x/y", "https://b.test/z"),
            "https://b.test/z"
        );
        assert_eq!(join_url("https://a.test/x/y", "/z"), "https://a.test/z");
        assert_eq!(join_url("https://a.test/x/y", "z"), "https://a.test/x/z");
        assert_eq!(
            join_url("https://a.test/x/y", "//cdn.test/z"),
            "https://cdn.test/z"
        );
    }

    // ---------------------------------------------------------------- 本地账本

    /// 内置源首次启动铺一次；用户删掉的**不许复活**（`seed_once` 只跑一次）。
    #[test]
    fn seed_once_then_respects_deletion() {
        let data = tmp("seed");
        let online = Online::with_home(&data, seed_dir(), home(&data));

        let list = online.list();
        let n = list["sources"].as_array().unwrap().len();
        assert!(n >= 30, "应铺出 33 个内置源，实际 {n}");
        assert_eq!(list["sources"][0]["builtin"], true);
        assert_eq!(list["sources"][0]["missing"], false);
        assert!(online.source_js("copy_manga").is_some());

        // 删掉一个，再启动一次（模拟重启）
        assert_eq!(online.remove("copy_manga")["ok"], true);
        drop(online);
        let again = Online::with_home(&data, seed_dir(), home(&data));
        assert!(
            again.list()["sources"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| s_of(r.get("key")) != "copy_manga"),
            "用户删掉的源不该被种子复活"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 种子目录不存在时必须**静默跳过**（测试 / 精简部署都靠这条）。
    #[test]
    fn missing_seed_dir_is_silent() {
        let data = tmp("noseed");
        let online = Online::with_home(&data, data.join("definitely-not-here"), home(&data));
        assert_eq!(online.list()["sources"].as_array().unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// `kv_get` 本地优先、备份补缺：**绝不拿备份覆盖本地**。
    #[test]
    fn kv_local_wins_backup_fills() {
        let data = tmp("kv");
        let online = Online::with_home(&data, PathBuf::from("definitely-not-here"), home(&data));

        // 写一条 → 本地和备份各一份
        assert_eq!(online.kv_set("s1", &json!({"token": "aaa"}))["ok"], true);
        assert_eq!(online.kv_get("s1"), json!({"token": "aaa"}));

        // 本地丢了 → 备份补上（登录态活过重启靠这条）
        let _ = std::fs::remove_file(data.join("online").join("data.json"));
        assert_eq!(
            online.kv_get("s1"),
            json!({"token": "aaa"}),
            "本地缺失时应从用户级备份补"
        );

        // 本地有 = 本地说了算，哪怕备份是旧的
        assert_eq!(online.kv_set("s1", &json!({"token": "bbb"}))["ok"], true);
        assert_eq!(online.kv_get("s1"), json!({"token": "bbb"}), "本地必须优先");

        // 没有的键回空对象，不是 null
        assert_eq!(online.kv_get("nope"), json!({}));

        // data 必须是对象
        assert_eq!(online.kv_set("s2", &json!([1, 2]))["ok"], false);
        assert_eq!(online.kv_set("", &json!({}))["ok"], false);

        let _ = std::fs::remove_dir_all(&data);
    }

    /// 装脚本：没有合法 key / 没有 ComicSource 的一律拒，且不落盘。
    #[test]
    fn install_rejects_non_source_text() {
        let data = tmp("install");
        let online = Online::with_home(&data, PathBuf::from("definitely-not-here"), home(&data));
        let cfg = Map::new();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
        let bad = online
            .install(&cfg, &Map::from_iter([("text".into(), json!("var x = 1;"))]))
            .await;
        assert_eq!(bad["ok"], false);
        assert!(s_of(bad.get("error")).contains("key"), "{bad}");

        let bad2 = online
            .install(
                &cfg,
                &Map::from_iter([(
                    "text".into(),
                    json!("class X {\n key = \"k\"\n}"),
                )]),
            )
            .await;
        assert_eq!(bad2["ok"], false);
        assert!(s_of(bad2.get("error")).contains("ComicSource"), "{bad2}");

        let empty = online.install(&cfg, &Map::new()).await;
        assert_eq!(empty["ok"], false);

        // 好脚本能装上，且能读回来
        let good = "class Demo extends ComicSource {\n key = \"demo_src\"\n name = \"演示\"\n version = \"1.0.0\"\n}";
        let ok = online
            .install(&cfg, &Map::from_iter([("text".into(), json!(good))]))
            .await;
        assert_eq!(ok["ok"], true, "{ok}");
        assert_eq!(ok["item"]["key"], "demo_src");
        assert_eq!(online.source_js("demo_src").as_deref(), Some(good));
    });
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 只有 key、脚本被手动删掉的书要在 `list()` 里标 `missing` —— 界面上点了必然报错。
    #[test]
    fn list_flags_missing_script() {
        let data = tmp("missing");
        let online = Online::with_home(&data, seed_dir(), home(&data));
        std::fs::remove_file(data.join("online").join("src").join("copy_manga.js")).unwrap();
        let list = online.list();
        let row = list["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| s_of(r.get("key")) == "copy_manga")
            .unwrap();
        assert_eq!(row["missing"], true);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn seed_once_fills_empty_unseeded_index_but_respects_seeded() {
        let data = tmp("seed-empty");
        let root = data.join("online");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("sources.json"), br#"{"repos":[],"items":{}}"#).unwrap();
        let online = Online::with_home(&data, seed_dir(), home(&data));
        let n = online.list()["sources"].as_array().unwrap().len();
        assert!(n >= 30, "无 seeded 且空 items 的旧文件应自动补铺，实际 {n}");
        drop(online);

        let data2 = tmp("seed-delall");
        let root2 = data2.join("online");
        std::fs::create_dir_all(&root2).unwrap();
        std::fs::write(
            root2.join("sources.json"),
            br#"{"repos":[],"items":{},"seeded":1}"#,
        )
        .unwrap();
        let online2 = Online::with_home(&data2, seed_dir(), home(&data2));
        assert_eq!(
            online2.list()["sources"].as_array().unwrap().len(),
            0,
            "带 seeded 标记说明用户删空过，不得复活"
        );
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&data2);
    }

    #[test]
    fn seed_catalog_and_install_seed_roundtrip() {
        let data = tmp("seed-cat");
        let online = Online::with_home(&data, seed_dir(), home(&data));
        assert_eq!(online.remove("copy_manga")["ok"], true);
        let cat = online.seed_catalog();
        assert_eq!(cat["ok"], true);
        let row = cat["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["key"] == "copy_manga")
            .unwrap();
        assert_eq!(row["installed"], false);

        // 人造旧版本以校验 updatable 判定
        let mut idx = online.read();
        if let Some(o) = idx["items"].get_mut("baozi").and_then(Value::as_object_mut) {
            o.insert("version".into(), json!("0.0.1"));
        }
        online.write(&idx);
        let cat2 = online.seed_catalog();
        let baozi = cat2["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["key"] == "baozi")
            .unwrap();
        assert_eq!(baozi["installed"], true);
        assert_eq!(baozi["updatable"], true);

        let res = online.install_seed(&["copy_manga".to_string(), "baozi".to_string()], false);
        assert_eq!(res["ok"], true);
        assert_eq!(res["installed"], 2);
        assert!(online.source_js("copy_manga").is_some());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn save_cookies_handles_multiple_domain_and_delete() {
        let data = tmp("cookies");
        let online = Online::with_home(&data, PathBuf::from("definitely-not-here"), home(&data));
        let headers = vec![
            (
                "Set-Cookie".to_string(),
                "a=1; Path=/; Domain=.example.com".to_string(),
            ),
            ("set-cookie".to_string(), "b=2; Path=/".to_string()),
        ];
        online.save_cookies("s1", "https://sub.example.com/login", &headers);
        let ck = online.cookie_header("s1", "https://other.example.com/api");
        assert!(ck.contains("a=1"), "Domain=.example.com 应对子域生效：{ck}");
        assert!(!ck.contains("b=2"), "未设 Domain 的 cookie 应仅限原主机：{ck}");

        let ck_sub = online.cookie_header("s1", "https://sub.example.com/api");
        assert!(ck_sub.contains("a=1") && ck_sub.contains("b=2"), "{ck_sub}");

        let del = vec![
            (
                "Set-Cookie".to_string(),
                "a=; Max-Age=0; Domain=.example.com".to_string(),
            ),
            ("Set-Cookie".to_string(), "b=gone; Max-Age=0".to_string()),
        ];
        online.save_cookies("s1", "https://sub.example.com/logout", &del);
        assert_eq!(
            online.cookie_header("s1", "https://sub.example.com/api"),
            ""
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn merge_cookies_and_clear_jar_work() {
        let merged = merge_cookie_header("sid=abc; theme=dark", "theme=light; token=9");
        assert_eq!(merged, "sid=abc; theme=light; token=9");

        let data = tmp("clearck");
        let online = Online::with_home(&data, PathBuf::from("definitely-not-here"), home(&data));
        online.save_cookies(
            "s1",
            "https://api.example.com/",
            &[("Set-Cookie".into(), "sid=xyz".into())],
        );
        assert_eq!(online.cookie_header("s1", "https://api.example.com/"), "sid=xyz");
        online.clear_cookies("s1");
        assert_eq!(online.cookie_header("s1", "https://api.example.com/"), "");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn why_and_image_guard_avoid_false_positives() {
        assert_eq!(why(200, r#"{"title":"Just a moment please"}"#), "");
        assert_eq!(why(403, "<html><title>Just a moment...</title></html>"), "cf");
        assert_eq!(why(200, "<html><title>Just a moment...</title></html>"), "cf");
        assert_eq!(why(401, "unauthorized"), "login");

        let avif = b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00";
        assert_eq!(sniff_mime(avif), "image/avif");
        assert!(is_image_bytes(avif));
        assert!(!is_image_bytes(b"<!DOCTYPE html><html>error</html>"));
        assert!(!is_image_bytes(b"{\"error\":\"not found\"}"));
    }

    #[test]
    fn sync_seed_repairs_empty_cls_and_placeholder_name() {
        let data = tmp("repaircls");
        let online = Online::with_home(&data, seed_dir(), home(&data));
        let mut idx = online.read();
        if let Some(o) = idx["items"].get_mut("mycomic").and_then(Value::as_object_mut) {
            o.insert("cls".into(), json!(""));
            o.insert("name".into(), json!("x"));
        }
        online.write(&idx);
        let repaired = online.sync_seed();
        assert!(repaired >= 1, "应修复 cls 为空或占位名条目");
        let after = online.read();
        assert!(!s_of(after["items"]["mycomic"].get("cls")).is_empty());
        assert_ne!(s_of(after["items"]["mycomic"].get("name")), "x");
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn url_allowed_respects_selfhost_and_proxy() {
        let data = tmp("urlallow");
        let online = Online::with_home(&data, PathBuf::from("definitely-not-here"), home(&data));

        // 未登记源：即使 kv 显式配了自托管 host:port，也拒绝私网；has_proxy 不得跳过校验
        assert_eq!(
            online.kv_set("komga", &json!({"__settings": {"base_url": "http://192.168.1.5:25600"}}))["ok"],
            true
        );
        assert!(!online.url_allowed("http://192.168.1.5:25600/api", "komga", false).await);
        assert!(
            !online.url_allowed("http://192.168.1.5:25600/api", "komga", true).await,
            "代理模式不得跳过 DNS/私网校验"
        );

        // 已登记 + __settings 精确 host:port：放行该自托管地址；同主机不同 port / 其它 src 拒绝
        online.write(&json!({"repos": [], "items": {"komga": {"builtin": true}}}));
        assert!(online.url_allowed("http://192.168.1.5:25600/api", "komga", false).await);
        assert!(online.url_allowed_resolved("http://192.168.1.5:25600/api", "komga").await);
        assert!(!online.url_allowed_resolved("http://192.168.1.5:9999/api", "komga").await);
        assert!(!online.url_allowed_resolved("http://192.168.1.5:25600/api", "copy_manga").await);
        assert!(!online.url_allowed("http://192.168.1.5:25600/api", "copy_manga", true).await);

        // 回环 / 链路本地 / 元数据 / 私网一律拦，公网放行（全部用 IP 字面量或 blocked_name，不触发真实 DNS）
        assert!(!online.url_allowed("http://127.0.0.1:25600/api", "komga", false).await);
        assert!(!online.url_allowed_resolved("http://127.0.0.1:25600/api", "komga").await);
        assert!(!online.url_allowed_resolved("http://169.254.169.254/latest/meta-data", "komga").await);
        assert!(!online.url_allowed_resolved("http://10.0.0.1/x", "copy_manga").await);
        assert!(!online.url_allowed_resolved("http://localhost:25600/api", "komga").await);
        assert!(!online.url_allowed_resolved("http://metadata.google.internal/latest", "komga").await);
        assert!(online.url_allowed("https://8.8.8.8/api", "copy_manga", true).await);
        assert!(online.url_allowed_resolved("https://8.8.8.8/api", "copy_manga").await);
        let _ = std::fs::remove_dir_all(&data);
    }
}

