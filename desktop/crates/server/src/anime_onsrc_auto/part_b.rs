use super::*;

pub(super) async fn check_sub_url(url: &str, host: &str) -> Result<(), &'static str> {
    if url.is_empty() {
        return Err("url_empty");
    }
    if !url.starts_with("https://") {
        return Err("url_not_https");
    }
    let bare = host
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_string();
    if bare == "localhost" {
        return Err("host_blocked");
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err("host_blocked");
        }
    } else if !host_allowed(host).await {
        return Err("host_blocked");
    }
    Ok(())
}

pub(super) fn build_sub_patch(doc: &Value) -> (Map<String, Value>, usize) {
    let mut patch = Map::new();
    let mut enabled = Map::new();
    let mut seen: Vec<&'static str> = Vec::new();
    if let Some(list) = doc.get("sources").and_then(Value::as_array) {
        for it in list {
            let id = it.get("id").and_then(Value::as_str).unwrap_or("");
            let Some(site) = sites::site(id) else { continue };
            if !seen.contains(&site.id) {
                seen.push(site.id);
            }
            enabled.insert(
                id.to_string(),
                json!(it.get("enabled").and_then(Value::as_bool).unwrap_or(true)),
            );
            if let Some(base) = it.get("base").and_then(Value::as_str).map(str::trim) {
                if base.starts_with("https://") && base_allowed(site, &host_of(base)) {
                    patch.insert(site.base_cfg.to_string(), json!(base.trim_end_matches('/')));
                }
            }
        }
    } else if let Some(m) = doc.get("sources").and_then(Value::as_object) {
        for (id, v) in m {
            let Some(site) = sites::site(id) else {
                continue;
            };
            if !seen.contains(&site.id) {
                seen.push(site.id);
            }
            enabled.insert(id.clone(), json!(v.as_bool().unwrap_or(true)));
        }
    }
    if !enabled.is_empty() {
        patch.insert("animeOnsrcSources".into(), Value::Object(enabled));
    }
    (patch, seen.len())
}

/// 启动时与保存订阅后各拉一次；失败不改配置，只写状态。
pub(crate) async fn refresh_subscription(state: Arc<AppState>) {
    let cfg = state.store.config();
    let url = cfg
        .get("animeOnsrcSubscription")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let host = host_of(&url);
    let code = match check_sub_url(&url, &host).await {
        Ok(()) => "",
        Err(code) => code,
    };
    if code == "url_empty" {
        status(state.as_ref(), None, code, code_text(code), "", 0);
        return;
    }
    if !code.is_empty() {
        status(state.as_ref(), Some(false), code, code_text(code), &host, 0);
        return;
    }
    let text = match fetch_sub(&url).await {
        Ok(t) => t,
        Err(code) => {
            status(state.as_ref(), Some(false), code, code_text(code), &host, 0);
            return;
        }
    };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        status(
            state.as_ref(),
            Some(false),
            "bad_json",
            code_text("bad_json"),
            &host,
            0,
        );
        return;
    };
    let (patch, applied) = build_sub_patch(&doc);
    if applied == 0 {
        status(
            state.as_ref(),
            Some(false),
            "no_known_source",
            code_text("no_known_source"),
            &host,
            0,
        );
        return;
    }
    if !patch.is_empty() {
        // save_config 返回 Map<String, Value>，内部写盘失败已 tracing::error!。
        state.store.save_config(&patch);
    }
    status(state.as_ref(), Some(true), "ok", "", &host, applied);
}

pub(super) fn base_allowed(site: &Site, host: &str) -> bool {
    let h = host.split(':').next().unwrap_or("").trim_end_matches('.');
    match site.id {
        "girigiri" => h == "girigirilove.com" || h.ends_with(".girigirilove.com"),
        "akianime" => h == "akianime.cc" || h.ends_with(".akianime.cc"),
        "anime7" => h == "anime7.top" || h.ends_with(".anime7.top"),
        "mxdm" => h == "dcc3.com" || h.ends_with(".dcc3.com"),
        "age" => h == "agedm.io" || h.ends_with(".agedm.io"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_ip_table() {
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "192.168.1.1",
            "169.254.1.1",
            "172.16.0.1",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
        ] {
            assert!(!is_public_ip(ip.parse().expect("ip")), "{ip} 应拒绝");
        }
        for ip in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
            assert!(is_public_ip(ip.parse().expect("ip")), "{ip} 应允许");
        }
    }

    #[test]
    fn source_error_classifies() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("mh-onsrc-err-{}-{stamp}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let state = Arc::new(AppState::with_home(
            dir.clone(),
            dir.clone(),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            dir.clone(),));
        let unknown = source_error(state.as_ref(), "nope");
        assert_eq!(unknown["code"], "unknown_source");
        let mut patch = Map::new();
        patch.insert("animeOnsrcSources".into(), json!({"age": false}));
        state.store.save_config(&patch);
        let disabled = source_error(state.as_ref(), "age");
        assert_eq!(disabled["code"], "source_disabled");
        let mut all = Map::new();
        all.insert("animeOnsrcEnabled".into(), json!(false));
        state.store.save_config(&all);
        let closed = source_error(state.as_ref(), "age");
        assert_eq!(closed["code"], "onsrc_closed");
        assert!(closed["error"].as_str().unwrap_or("").contains("在线源已关闭"));
    }
}

