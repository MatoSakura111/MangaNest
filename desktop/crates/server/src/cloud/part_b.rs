use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg(stores: Value, default: &str) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("stores".into(), stores);
        m.insert("defaultStore".into(), json!(default));
        m
    }

    #[test]
    fn store_for_path_follows_category_rules() {
        let mut c = cfg(
            json!([
                {"key": "main", "provider": "telegram", "chatId": "1", "botToken": "t"},
                {"key": "r2", "provider": "s3"}
            ]),
            "main",
        );
        c.insert("mangaRoot".into(), json!("F:/lib"));
        c.insert("channelRules".into(), json!({"科幻": "r2"}));
        assert_eq!(store_for_path(&c, "F:\\lib\\科幻\\某作品"), "r2");
        // 规则指向不存在的库 → 回默认，不许把书塞进一个不存在的库
        c.insert("channelRules".into(), json!({"科幻": "ghost"}));
        assert_eq!(store_for_path(&c, "F:\\lib\\科幻\\某作品"), "main");
        // 根目录下的散书（相对路径只有一层）没有分类
        assert_eq!(store_for_path(&c, "F:/lib/某作品"), "main");
        assert_eq!(store_for_path(&c, "F:/other/科幻/x"), "main");
    }

    #[test]
    fn unknown_key_is_an_error_not_default() {
        let c = cfg(
            json!([{"key": "main", "provider": "telegram", "chatId": "1", "botToken": "t"}]),
            "main",
        );
        let err = pick_row(&c, "nope").err().unwrap_or_default();
        assert!(err.contains("nope"), "错误里要带 key：{err}");
        assert!(pick_row(&c, "main").is_ok());
    }

    #[test]
    fn no_stores_says_so() {
        let c = cfg(json!([]), "main");
        assert!(pick_row(&c, "").is_err());
    }

    #[test]
    fn defaults_to_first_when_default_store_missing() {
        let c = cfg(
            json!([
                {"key": "a", "provider": "telegram", "chatId": "1", "botToken": "t"},
                {"key": "b", "provider": "telegram", "chatId": "2", "botToken": "t"}
            ]),
            "ghost",
        );
        assert_eq!(default_key(&c), "a");
    }

    #[test]
    fn url_joins_only_when_base_exists() {
        struct D;
        impl Driver for D {
            fn key(&self) -> &str {
                "k"
            }
            fn label(&self) -> &str {
                "k"
            }
            fn provider(&self) -> &'static str {
                "s3"
            }
            fn public_base(&self) -> String {
                String::new()
            }
            fn put_page<'a>(
                &'a self,
                _d: Vec<u8>,
                _b: &'a str,
                _n: usize,
                _c: &'a str,
            ) -> BoxFut<'a, DResult<String>> {
                Box::pin(async { Ok(String::new()) })
            }
            fn put_pack<'a>(
                &'a self,
                _p: &'a std::path::Path,
                _b: &'a str,
                _t: &'a str,
            ) -> BoxFut<'a, DResult<PackRef>> {
                Box::pin(async { Err("no".into()) })
            }
            fn get_to<'a>(
                &'a self,
                _r: &'a str,
                _d: &'a std::path::Path,
            ) -> BoxFut<'a, DResult<u64>> {
                Box::pin(async { Ok(0) })
            }
            fn probe<'a>(&'a self) -> BoxFut<'a, (bool, Value)> {
                Box::pin(async { (false, json!({})) })
            }
            fn usage<'a>(&'a self) -> BoxFut<'a, Usage> {
                Box::pin(async { Usage::unknown(0) })
            }
        }
        let d = D;
        assert_eq!(d.url("x.jpg"), "", "没配出图前缀就回空串，不许拼出 /x.jpg");
    }
}

/// 驱动工厂的**唯一注入点**。
///
/// 生产态 `transport = None`（每个库按自己的代理设置造真网络）；
/// 单测注入假传输，于是「队列跑完一本」这种全流程也能离线验证。
pub struct Hub {
    pub(super) transport: Option<Arc<dyn Transport>>,
}

impl Hub {
    pub fn real() -> Self {
        Self { transport: None }
    }

    pub fn with_transport(transport: Arc<dyn Transport>) -> Self {
        Self {
            transport: Some(transport),
        }
    }

    pub async fn driver(&self, cfg: &Map<String, Value>, key: &str) -> DResult<Arc<dyn Driver>> {
        driver_with(cfg, key, self.transport.clone()).await
    }
}

#[cfg(test)]
mod r2_tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    struct Fake {
        replies: Mutex<VecDeque<DResult<HttpResponse>>>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Transport for Fake {
        fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            self.seen
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(req);
            let mut g = self.replies.lock().unwrap_or_else(|e| e.into_inner());
            match g.pop_front() {
                Some(r) => Box::pin(async move { r }),
                None => Box::pin(async { Err("fake: 没有更多预设响应".to_string()) }),
            }
        }
    }

    /// 用户真实配置的形状：R2 库只填了 cfToken/cfAccount，accessKey 是脏值（64 位）。
    /// 驱动必须先换出 32 位 Access Key，再拿它去列桶。
    #[tokio::test]
    async fn r2_token_is_exchanged_before_talking_to_the_bucket() {
        let fake = std::sync::Arc::new(Fake {
            replies: Mutex::new(
                vec![
                    Ok(HttpResponse {
                        status: 200,
                        body: br#"{"success":true,"result":{"id":"ACCESSKEY32","expires_on":""}}"#
                            .to_vec(),
                    }),
                    Ok(HttpResponse {
                        status: 200,
                        body: br#"<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>"#.to_vec(),
                    }),
                ]
                .into(),
            ),
            seen: Mutex::new(Vec::new()),
        });
        let mut cfg = Map::new();
        cfg.insert(
            "stores".into(),
            json!([{
                "key": "cloud", "label": "R2", "provider": "s3",
                "endpoint": "https://acc.r2.cloudflarestorage.com",
                "region": "us-west-004", "bucket": "manga",
                "accessKey": "x".repeat(64), "secretKey": "y".repeat(64),
                "cfToken": "cfut_R2CASE_TOKEN", "cfAccount": "acc-r2case",
                "publicBase": "https://pub.example.com", "prefix": "mh"
            }]),
        );
        cfg.insert("defaultStore".into(), json!("cloud"));
        let drv = driver_with(&cfg, "cloud", Some(fake.clone()))
            .await
            .expect("应当能造出来");
        let (ok, info) = drv.probe().await;
        assert!(ok, "{info}");
        let seen = fake.seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 2, "先验 Token，再列桶");
        assert!(seen[0].url.ends_with("/user/tokens/verify"));
        let auth = seen[1]
            .headers
            .iter()
            .find(|(k, _)| k == "authorization")
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        assert!(
            auth.contains("Credential=ACCESSKEY32/"),
            "必须用换出来的 32 位 key 签名：{auth}"
        );
        // 区域写的是 B2 的 us-west-004，R2 endpoint 必须按 auto 签
        assert!(auth.contains("/auto/s3/aws4_request"), "{auth}");
    }
}

impl Hub {
    /// 造一个真网络传输（代理走自动探路，结论有缓存）。
    ///
    /// telegra.ph / Cloudflare 这些"不是云端库"的出网请求也走这里 ——
    /// 只留一个探路点，免得每个模块各写一份代理判断。
    pub async fn transport(&self, cfg: &Map<String, Value>, timeout_secs: u64) -> Arc<dyn Transport> {
        match &self.transport {
            Some(t) => t.clone(),
            None => {
                let route = proxy::resolve(&s(cfg.get("httpProxy"))).await;
                Arc::new(ReqwestTransport::new(&route.proxy, timeout_secs))
            }
        }
    }
}

