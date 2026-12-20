#[cfg(test)]
mod tests {
    //! 在线源 11 条路由的契约测试：走真路由，只打本机，不出网。
    //!
    //! 真机（打源站）验证在交接文档第 2.5 节。这里锁的是**字段名和状态码** ——
    //! 前端 `online-src.js` / `online-fav.js` 已经按这个形状写死了，改一个字段
    //! 界面上就是"源列表空白"。

    use std::sync::Arc;

    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::state::AppState;

    fn tmp(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("mh-onlineapi-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_dir() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("online_seed")
    }

    /// `web_root` 指到真仓库的 `web/`，这样 `state` 算出的种子目录能对上 `online_seed/`
    /// （`seed_dir` 的推导是 `web_root.parent()/online_seed`）。
    fn state(data: &std::path::Path) -> Arc<AppState> {
        let web = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("web");
        assert!(web.is_dir(), "测试要能从仓库里找到 web/");
        let _ = seed_dir();
        let home = data.join("_home");
        std::fs::create_dir_all(&home).unwrap();
        AppState::with_home(
            web,
            data.to_path_buf(),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            home,
        )
    }

    /// 这个用例的用户级备份目录（和 `state()` 里算的一致）。
    fn home(data: &std::path::Path) -> std::path::PathBuf {
        data.join("_home")
    }

    /// 返回 `(状态码, 响应头 content-type, 原始字节)`。
    async fn call(
        st: Arc<AppState>,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (u16, String, Vec<u8>) {
        let payload = body.map(|b| b.to_string()).unwrap_or_default();
        let mut req = axum::http::Request::builder().method(method).uri(uri);
        if !payload.is_empty() {
            req = req.header("content-type", "application/json");
        }
        let resp = crate::app(st)
            .oneshot(req.body(axum::body::Body::from(payload)).unwrap())
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let ctype = resp
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 22)
            .await
            .unwrap()
            .to_vec();
        (status, ctype, bytes)
    }

    async fn json_call(
        st: Arc<AppState>,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let (status, _, bytes) = call(st, method, uri, body).await;
        let v = serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            panic!(
                "{method} {uri} 回的不是 JSON（{e}）：{}",
                String::from_utf8_lossy(&bytes[..bytes.len().min(200)])
            )
        });
        (status, v)
    }

    /// 11 条路由全要在册 —— 少一条前端就是一片功能不可用。
    #[tokio::test]
    async fn all_eleven_routes_are_registered() {
        let dir = tmp("routes");
        let st = state(&dir);

        let (st1, v) = json_call(st.clone(), "GET", "/api/online/sources", None).await;
        assert_eq!(st1, 200);
        assert_eq!(v["ok"], true);
        assert!(v["sources"].as_array().unwrap().len() >= 30);
        assert!(v["repos"].is_array());
        assert!(
            v["dir"].as_str().unwrap_or("").len() > 0,
            "dir 要回数据目录"
        );

        // src 有 → 200 带 js；没有 → 404
        let (st2, v) = json_call(st.clone(), "GET", "/api/online/src?key=copy_manga", None).await;
        assert_eq!(st2, 200);
        assert_eq!(v["ok"], true);
        assert_eq!(v["key"], "copy_manga");
        assert!(v["js"]
            .as_str()
            .unwrap_or("")
            .contains("extends ComicSource"));

        let (st3, v) = json_call(st.clone(), "GET", "/api/online/src?key=nope", None).await;
        assert_eq!(st3, 404, "没有脚本必须 404，不能回空 js 假装成功");
        assert_eq!(v["ok"], false);
        assert!(v["error"].is_string());

        // data 读写
        let (st4, v) = json_call(st.clone(), "GET", "/api/online/data?key=s1", None).await;
        assert_eq!(st4, 200);
        assert_eq!(v["data"], json!({}), "没有的键回空对象");

        let (st5, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/data",
            Some(json!({"key": "s1", "data": {"token": "t0"}})),
        )
        .await;
        assert_eq!(st5, 200);
        assert_eq!(v["ok"], true);
        let (_, v) = json_call(st.clone(), "GET", "/api/online/data?key=s1", None).await;
        assert_eq!(v["data"]["token"], "t0");

        // 收藏封面：没有 → 404 JSON
        let (st6, v) = json_call(st.clone(), "GET", "/api/online/favcover?key=nope", None).await;
        assert_eq!(st6, 404);
        assert_eq!(v["ok"], false);

        // 代取图片：参数不合法 → 404 JSON（不是 500）
        let (st7, v) = json_call(st.clone(), "GET", "/api/online_img?u=not-a-url", None).await;
        assert_eq!(st7, 404);
        assert_eq!(v["ok"], false);

        // 代发 HTTP：非 http 地址 → 200 带 ok:false（前端靠 ok 判，不靠状态码）
        let (st8, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/fetch",
            Some(json!({"url": "file:///etc/passwd"})),
        )
        .await;
        assert_eq!(st8, 200);
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap_or("").contains("http"));

        // 删一个 → 再删 → 第二次 ok:false 而不是崩
        let (st9, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(st9, 200);
        assert_eq!(v["ok"], true);
        let (_, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(v["ok"], false, "重复删要如实说没有，不能假装成功");

        // remove_many
        let (st10, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove_many",
            Some(json!({"keys": ["baozi", "Komiic"]})),
        )
        .await;
        assert_eq!(st10, 200);
        assert_eq!(v["ok"], true);
        assert_eq!(v["removed"], 2, "应删掉两个：{v}");

        // install：纯文本装源（不出网）
        let js = "class Demo2 extends ComicSource {\n  name = \"演示源\"\n  key = \"demo_2\"\n  version = \"1.0.0\"\n}";
        let (st11, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/install",
            Some(json!({"text": js})),
        )
        .await;
        assert_eq!(st11, 200);
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["item"]["key"], "demo_2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn seed_routes_list_and_reinstall() {
        let dir = tmp("seed_routes");
        let st = state(&dir);
        let (st_rm, _) = json_call(
            st.clone(),
            "POST",
            "/api/online/remove",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(st_rm, 200);

        let (st12, v) = json_call(st.clone(), "GET", "/api/online/seed", None).await;
        assert_eq!(st12, 200);
        assert_eq!(v["ok"], true);
        let seed_items = v["items"].as_array().unwrap();
        assert!(seed_items.len() >= 30);
        let cm = seed_items
            .iter()
            .find(|r| r["key"] == "copy_manga")
            .unwrap();
        assert_eq!(cm["installed"], false, "前面已删除 copy_manga");

        let (st13, v) = json_call(
            st.clone(),
            "POST",
            "/api/online/install_seed",
            Some(json!({"keys": ["copy_manga", "baozi"]})),
        )
        .await;
        assert_eq!(st13, 200);
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["installed"], 2);
        let (_, v) = json_call(st.clone(), "GET", "/api/online/src?key=copy_manga", None).await;
        assert_eq!(v["ok"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 坏请求体要回一句人话，不许静默当 `{}` 继续跑。
    #[tokio::test]
    async fn bad_json_body_is_rejected() {
        let dir = tmp("badjson");
        let st = state(&dir);
        let resp = crate::app(st)
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/online/fetch")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from("{not json"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), 400);
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["ok"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 空请求体当 `{}`（`api_online.py` 的 `body or {}`）—— 回 ok:false 而不是 400。
    #[tokio::test]
    async fn empty_body_is_treated_as_object() {
        let dir = tmp("emptybody");
        let st = state(&dir);
        let (status, v) = json_call(st.clone(), "POST", "/api/online/fetch", None).await;
        assert_eq!(status, 200);
        assert_eq!(v["ok"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 收藏封面：存下来之后能当**裸图片**读回（前端直接塞 `<img src>`）。
    #[tokio::test]
    async fn favcover_roundtrip_serves_raw_image() {
        let dir = tmp("favcover");
        let st = state(&dir);

        // 直接往 favcover 目录塞一张 JPEG（不走网络：fav_cover_save 要出网）
        let jpg: Vec<u8> = {
            let mut v = vec![0xff, 0xd8, 0xff, 0xe0];
            v.extend_from_slice(&[0u8; 64]);
            v
        };
        for d in [
            dir.join("online").join("favcover"),
            home(&dir).join("favcover"),
        ] {
            let _ = std::fs::create_dir_all(&d);
            let name = format!("{}.img", {
                // 与 online::fav_cover_get 同一套键：sha1(key)
                use sha1::{Digest, Sha1};
                let mut h = Sha1::new();
                h.update(b"fav:1");
                format!("{:x}", h.finalize())
            });
            let _ = std::fs::write(d.join(name), &jpg);
        }

        let (status, ctype, bytes) =
            call(st.clone(), "GET", "/api/online/favcover?key=fav%3A1", None).await;
        assert_eq!(status, 200);
        assert!(
            ctype.starts_with("image/"),
            "成功时必须是裸图片，实际 {ctype}"
        );
        assert_eq!(bytes, jpg, "字节要原样交回");

        // 清掉，免得污染用户级目录
        for d in [
            dir.join("online").join("favcover"),
            home(&dir).join("favcover"),
        ] {
            let _ = std::fs::remove_dir_all(&d);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn probe_and_clear_cookies_routes_respond() {
        let dir = tmp("probeclear");
        let st = state(&dir);
        let (s1, v1) = json_call(
            st.clone(),
            "POST",
            "/api/online/cookies/clear",
            Some(json!({"key": "copy_manga"})),
        )
        .await;
        assert_eq!(s1, 200);
        assert_eq!(v1["ok"], true);

        let (s2, v2) = json_call(
            st.clone(),
            "POST",
            "/api/online/probe",
            Some(json!({"items": []})),
        )
        .await;
        assert_eq!(s2, 200);
        assert_eq!(v2["ok"], true);
        assert!(v2["results"].is_object());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn request_helpers_validate_and_fallback() {
        use axum::body::Bytes;
        use axum::http::{header, StatusCode};
        use std::collections::HashMap;
        use super::super::part_a::{image_out, parse_object, q1, s};

        assert!(parse_object(&Bytes::new()).unwrap().is_empty());
        assert_eq!(parse_object(&Bytes::from_static(b"[1]")).unwrap_err().status(), StatusCode::BAD_REQUEST);
        assert_eq!(parse_object(&Bytes::from_static(b"{")).unwrap_err().status(), StatusCode::BAD_REQUEST);
        assert_eq!(s(Some(&json!("  hi  "))), "hi");
        assert_eq!(s(Some(&Value::Null)), "");
        assert_eq!(s(Some(&json!(42))), "42");
        let q = HashMap::from([("k".into(), "v".into())]);
        assert_eq!(q1(&q, "k"), "v");
        assert_eq!(q1(&q, "missing"), "");
        let resp = image_out("bad\nmime", vec![1, 2]);
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "image/jpeg");
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "public, max-age=600");
    }
}
