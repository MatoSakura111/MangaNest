use super::*;

/// 取一张**真图**：证明"出图前缀 + 引用"这条链是通的。
///
/// 只支持 S3 库：Telegram 的 Worker 前缀规则这一版还没接，
/// 硬拼一个地址去 HEAD 只会得到假失败（比不检查更糟）。
pub(super) async fn check_worker(
    state: &Arc<AppState>,
    key: &str,
    provider: &str,
) -> (&'static str, String, String) {
    if provider != "s3" {
        return (
            "skip",
            "当前图床暂不支持此项".into(),
            String::new(),
        );
    }
    let drv = match driver_of(state, key).await {
        Ok(d) => d,
        Err(_) => return ("skip", "未完成配置".into(), String::new()),
    };
    let base = drv.public_base();
    if base.is_empty() {
        return (
            "bad",
            "未填写公开访问地址".into(),
            "请在设置中填写图床的公开访问地址".into(),
        );
    }
    // 从账本里挑一条真的分页引用
    let mut reference = String::new();
    for (_, rec) in state.index.pairs() {
        let store = s(rec.get("store"));
        if !store.is_empty() && store != key {
            continue;
        }
        if let Some(pf) = rec.get("pageFiles").and_then(Value::as_object) {
            if let Some(v) = pf.values().find_map(Value::as_str) {
                if !v.trim().is_empty() {
                    reference = v.trim().to_string();
                    break;
                }
            }
        }
    }
    if reference.is_empty() {
        return (
            "skip",
            "暂无已上传图片".into(),
            "上传一本书后再试".into(),
        );
    }
    let url = drv.url(&reference);
    match http_get(state, &url).await {
        Ok((200, body)) => {
            let ok_img = body.starts_with(&[0xff, 0xd8, 0xff]) || body.starts_with(b"\x89PNG");
            if ok_img {
                ("ok", "图片可正常加载".into(), String::new())
            } else {
                (
                    "bad",
                    "返回的不是图片".into(),
                    "公开访问地址可能填错了，请检查设置".into(),
                )
            }
        }
        Ok((code, _)) => (
            "bad",
            format!("图片加载失败（状态码 {code}）"),
            "请检查公开访问地址及存储桶的公开访问权限".into(),
        ),
        Err(_) => (
            "bad",
            "图片请求发送失败".into(),
            "网络或代理异常，请先检查网络设置".into(),
        ),
    }
}

/// 取一个已发布的阅读页链接，证明它还能打开。
pub(super) async fn check_link(state: &Arc<AppState>) -> (&'static str, String, String) {
    let mut url = String::new();
    for (_, rec) in state.index.pairs() {
        if let Some(pages) = rec.get("pages").and_then(Value::as_object) {
            if let Some(u) = pages.values().filter_map(|v| v.get("url")).find_map(Value::as_str) {
                if u.starts_with("http") {
                    url = u.to_string();
                    break;
                }
            }
        }
    }
    if url.is_empty() {
        return (
            "skip",
            "暂无已生成的阅读页".into(),
            "给任意漫画生成阅读页后再试".into(),
        );
    }
    match http_get(state, &url).await {
        Ok((200, _)) => ("ok", format!("{} 可正常打开", short(&url)), String::new()),
        Ok((code, _)) => (
            "bad",
            format!("{} 打不开（状态码 {code}）", short(&url)),
            "页面可能已失效，请重新生成链接".into(),
        ),
        Err(_) => (
            "bad",
            format!("{} 无法访问", short(&url)),
            "网络或代理异常，请先检查网络设置".into(),
        ),
    }
}

pub(super) fn short(u: &str) -> String {
    if u.chars().count() > 60 {
        format!("…{}", u.chars().skip(u.chars().count() - 56).collect::<String>())
    } else {
        u.to_string()
    }
}

pub(super) async fn http_get(state: &Arc<AppState>, url: &str) -> Result<(u16, Vec<u8>), String> {
    let cfg = state.config();
    let tr = state.cloud.transport(&cfg, 10).await;
    match tr
        .send(HttpRequest {
            method: "GET".into(),
            url: url.to_string(),
            headers: vec![("user-agent".into(), "MangaNest/0.1.0 selfcheck".into())],
            body: Vec::new(),
        })
        .await
    {
        // ⚠ 错误不许带完整 URL（链接里可能有 token/私有地址），只留一句人话
        Err(_) => Err("请求发不出去".into()),
        Ok(r) => Ok((r.status, r.body)),
    }
}

/// `GET /api/selfcheck` —— 当前快照。
pub async fn get_selfcheck(State(_state): State<Arc<AppState>>) -> Response {
    axum::Json(snapshot()).into_response()
}

/// `POST /api/selfcheck {store?, only?}` —— 起一次，回快照。
pub async fn post_selfcheck(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let only = body.get("only").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect::<Vec<_>>()
    });
    let store = s(body.get("store"));
    let started = start(state, only, store);
    let mut snap = snapshot();
    if let Some(o) = snap.as_object_mut() {
        o.insert("started".into(), json!(started));
    }
    axum::Json(snap).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Hub;
    use crate::host::NullHost;
    use serde_json::json;
    use std::path::PathBuf;

    /// 自检快照是**进程级全局**：两个测试并行跑会互相重置 checks。
    /// 碰全局的测试先拿这把锁（不是产品代码的问题，是测试隔离）。
    static GLOBAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-sc-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 一个 S3 库（假地址）：只跑 "s3io" 时不会碰网络（那项固定是"需要授权"的 skip）。
    fn state_at(data: &std::path::Path) -> Arc<AppState> {
        let cfg = json!({
            "stores": [{
                "key": "r2", "label": "测试桶", "provider": "s3",
                "endpoint": "https://x.example.com", "bucket": "b",
                "accessKey": "a".repeat(32), "secretKey": "s",
                "prefix": "mh", "publicBase": "https://pub.example.com/"
            }],
            "defaultStore": "r2"
        });
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        AppState::with_cloud(
            PathBuf::from("web"),
            data.to_path_buf(),
            Arc::new(NullHost),
            Hub::real(),)
    }

    #[test]
    fn only_selects_checks_and_pulls_bot_in_for_chan() {
        assert_eq!(
            select_keys(TG_ITEMS, Some(vec!["chan".into()])),
            vec!["bot", "chan"]
        );
        assert_eq!(
            select_keys(TG_ITEMS, Some(vec!["s3conn".into()])),
            TG_ITEMS.iter().map(|(k, _)| *k).collect::<Vec<_>>(),
            "不在这个库的项 → 回退成全部（不能什么都不跑）"
        );
        assert_eq!(
            select_keys(S3_ITEMS, Some(vec!["s3io".into()])),
            vec!["s3io"]
        );
        assert_eq!(
            select_keys(S3_ITEMS, None).len(),
            S3_ITEMS.len(),
            "不传 only = 全跑"
        );
    }

    /// 快照形状要对上前端（checks[].key/name/state/detail/fix）。
    #[tokio::test]
    async fn snapshot_has_frontend_shape() {
        let _g = GLOBAL.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_tests();
        let data = tmp("snap");
        let st = state_at(&data);
        // 用 link：没有已发布链接时它立刻回 skip，不碰网络
        let started = start(
            Arc::clone(&st),
            Some(vec!["link".to_string()]),
            "r2".to_string(),
        );
        assert!(started);

        // 这一项不碰网络，很快就出结果
        let mut snap = snapshot();
        for _ in 0..50 {
            if !snap["running"].as_bool().unwrap_or(true) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            snap = snapshot();
        }
        assert_eq!(snap["running"], false, "{snap}");
        assert_eq!(snap["provider"], "s3");
        assert_eq!(snap["store"], "r2");
        assert_eq!(snap["storeLabel"], "测试桶");
        assert_eq!(snap["allOk"], true, "skip 视为已测通过，汇总应为 true：{snap}");
        assert!(
            snap.get("ok").is_none(),
            "顶层不能有 ok 字段（前端 api() 会当成 ok:false 业务失败）：{snap}"
        );
        let checks = snap["checks"].as_array().unwrap();
        assert_eq!(checks.len(), 1, "{snap}");
        let c = &checks[0];
        assert_eq!(c["key"], "link");
        assert_eq!(c["state"], "skip");
        assert!(
            c["detail"].as_str().unwrap().contains("阅读页"),
            "没有已发布页面时要照实说：{c}"
        );
        assert!(c["fix"].is_string());
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 桶读写：**必须**只写唯一键、读完就删、删完确认不在。
    ///
    /// 用假传输把它走全：PUT → GET(内容对上) → DELETE → GET(404)。不联网。
    #[tokio::test]
    async fn s3io_writes_a_unique_key_and_deletes_it() {
        use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, Transport};
        use std::collections::VecDeque;

        struct Fake {
            replies: std::sync::Mutex<VecDeque<(u16, Vec<u8>)>>,
            seen: std::sync::Mutex<Vec<HttpRequest>>,
        }
        impl Transport for Fake {
            fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
                let mut seen = self.seen.lock().unwrap();
                seen.push(req);
                let (status, body) = self
                    .replies
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or((500, Vec::new()));
                Box::pin(async move { Ok(HttpResponse { status, body }) })
            }
        }

        let _g = GLOBAL.lock().unwrap_or_else(|e| e.into_inner());
        let data = tmp("s3io");
        let fake = Arc::new(Fake {
            replies: std::sync::Mutex::new(VecDeque::from(vec![
                (200u16, Vec::new()),                       // PUT
                (200, b"manganest-probe".to_vec()),         // GET 读回
                (204, Vec::new()),                          // DELETE
                (404, Vec::new()),                          // GET 确认已删
            ])),
            seen: std::sync::Mutex::new(Vec::new()),
        });
        let cfg = json!({
            "stores": [{
                "key": "r2", "label": "测试桶", "provider": "s3",
                "endpoint": "https://x.example.com", "bucket": "mybucket",
                "accessKey": "a".repeat(32), "secretKey": "s",
                "prefix": "mh", "publicBase": "https://pub.example.com/"
            }],
            "defaultStore": "r2"
        });
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            data.clone(),
            Arc::new(NullHost),
            Hub::with_transport(fake.clone()));

        let (state, detail, _fix) = check_s3io(&st, "r2").await;
        assert_eq!(state, "ok", "{detail}");
        assert!(detail.contains("已删除"), "{detail}");

        let seen = fake.seen.lock().unwrap();
        assert_eq!(seen.len(), 4, "只该有 PUT/GET/DELETE/GET 四次请求");
        assert_eq!(seen[0].method, "PUT");
        assert!(
            seen[0].url.contains("/mybucket/mh/_selfcheck-"),
            "测试对象必须在前缀下、且名字带 _selfcheck-：{}",
            seen[0].url
        );
        assert!(seen[0].url.ends_with(".txt"));
        assert_eq!(seen[2].method, "DELETE");
        // PUT 的键与 DELETE 的键必须是同一个（不能删错东西）
        let key_of = |u: &str| u.rsplit("/mybucket/").next().unwrap_or("").to_string();
        assert_eq!(key_of(&seen[0].url), key_of(&seen[2].url));
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 唯一键：两次生成不能一样（否则会覆盖用户已有对象 / 上次失败的残留）。
    #[test]
    fn probe_key_is_prefixed_unique_and_txt() {
        let a = probe_key("mh");
        let b = probe_key("mh");
        assert!(a.starts_with("mh/_selfcheck-"), "{a}");
        assert!(a.ends_with(".txt"), "{a}");
        assert_ne!(a, b);
        // 空前缀也不能拼出开头的斜杠
        let c = probe_key("");
        assert!(c.starts_with("_selfcheck-"), "{c}");
        assert!(!a.contains("..") && !c.contains(".."));
    }

    /// 路由级：GET 给快照，POST 起一次（前端 700ms 轮询这条）。
    #[tokio::test]
    async fn selfcheck_routes_are_wired() {
        use tower::ServiceExt;
        let _g = GLOBAL.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_tests();
        let data = tmp("routes");
        let st = state_at(&data);

        let get = |st: Arc<AppState>| async move {
            let resp = crate::app(st)
                .oneshot(
                    axum::http::Request::builder()
                        .uri("/api/selfcheck")
                        .body(axum::body::Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()
        };
        let snap = get(Arc::clone(&st)).await;
        assert!(snap["checks"].is_array(), "{snap}");
        assert!(snap.get("ok").is_none(), "GET 快照不能把 ok 当信封键：{snap}");
        assert!(snap["allOk"].is_boolean(), "{snap}");

        let resp = crate::app(Arc::clone(&st))
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/selfcheck")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(
                        json!({"only": ["link"], "store": "r2"}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["started"], true, "{v}");
        assert_eq!(v["checks"][0]["key"], "link", "{v}");
        assert!(v.get("ok").is_none(), "POST 启动中快照不能带 ok:false 被 api() 拒绝：{v}");
        assert_eq!(v["allOk"], false, "{v}");
        // 等它收尾，别把 running=true 留给下一个测试
        for _ in 0..50 {
            if !snapshot()["running"].as_bool().unwrap_or(false) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let _ = std::fs::remove_dir_all(&data);
    }
}

