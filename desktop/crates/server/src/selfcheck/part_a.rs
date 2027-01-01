use super::*;

pub(super) const TG_ITEMS: &[(&str, &str)] = &[
    ("net", "网络连接"),
    ("bot", "机器人"),
    ("chan", "频道"),
    ("worker", "图片访问"),
    ("link", "阅读页链接"),
];

pub(super) const S3_ITEMS: &[(&str, &str)] = &[
    ("net", "网络连接"),
    ("s3conn", "图床连接"),
    ("s3io", "上传与读取"),
    ("worker", "图片访问"),
    ("link", "阅读页链接"),
];

pub(super) struct Chk {
    pub(super) key: &'static str,
    pub(super) name: &'static str,
    pub(super) state: &'static str, // run / ok / bad / skip
    pub(super) detail: String,
    pub(super) fix: String,
}

pub(super) struct Snap {
    pub(super) running: bool,
    pub(super) ms: u64,
    pub(super) store: String,
    pub(super) label: String,
    pub(super) provider: String,
    pub(super) checks: Vec<Chk>,
}

pub(super) static SNAP: Lazy<Mutex<Snap>> = Lazy::new(|| {
    Mutex::new(Snap {
        running: false,
        ms: 0,
        store: String::new(),
        label: String::new(),
        provider: String::new(),
        checks: Vec::new(),
    })
});

pub(super) fn n(v: Option<&Value>) -> u64 {
    v.and_then(Value::as_u64).unwrap_or(0)
}

/// 当前快照（前端 700ms 轮询这条）。
pub fn snapshot() -> Value {
    let g = SNAP.lock().unwrap_or_else(|e| e.into_inner());
    let ok = !g.checks.is_empty()
        && !g.running
        && g.checks
            .iter()
            .all(|c| c.state == "ok" || c.state == "skip");
    json!({
        "running": g.running,
        "ms": g.ms,
        "store": g.store,
        "storeLabel": g.label,
        "provider": g.provider,
        // 不能叫 ok：前端 api() 把顶层 ok:false 当失败信封，检查进行中/有异常会被直接抛掉。
        "allOk": ok,
        "checks": g.checks.iter().map(|c| json!({
            "key": c.key, "name": c.name, "state": c.state,
            "detail": c.detail, "fix": c.fix,
        })).collect::<Vec<_>>(),
    })
}

pub(super) fn set(key: &str, state: &'static str, detail: impl Into<String>, fix: impl Into<String>) {
    let mut g = SNAP.lock().unwrap_or_else(|e| e.into_inner());
    for c in g.checks.iter_mut() {
        if c.key == key {
            c.state = state;
            c.detail = detail.into();
            c.fix = fix.into();
            break;
        }
    }
}

/// 这次该跑哪几项。
///
/// `only` 是向导用的：它每步只验一项，别让人等五项。
/// **要 chan 就顺手把 bot 一起跑** —— 判"是不是管理员"要先拿到机器人 id。
pub(super) fn select_keys(
    items: &[(&'static str, &'static str)],
    only: Option<Vec<String>>,
) -> Vec<&'static str> {
    let all: Vec<&'static str> = items.iter().map(|(k, _)| *k).collect();
    let Some(want) = only else { return all };
    let want: Vec<String> = want.into_iter().map(|x| x.trim().to_string()).collect();
    let mut keys: Vec<&'static str> = all.iter().copied().filter(|k| want.iter().any(|w| w == k)).collect();
    if keys.contains(&"chan") && !keys.contains(&"bot") {
        keys.insert(0, "bot");
    }
    if keys.is_empty() {
        return all;
    }
    keys
}

/// 测试用：把全局快照清干净（上一个测试的 run 可能还没收尾）。
#[cfg(test)]
pub(super) fn reset_for_tests() {
    let mut g = SNAP.lock().unwrap_or_else(|e| e.into_inner());
    g.running = false;
    g.ms = 0;
    g.checks.clear();
}

/// 起一次自检。返回 false = 已经有一次在跑（前端据此不改按钮状态）。
pub fn start(state: Arc<AppState>, only: Option<Vec<String>>, store: String) -> bool {
    let rows = state.store.stores();
    let key = if store.trim().is_empty() {
        state.store.default_store()
    } else {
        store.trim().to_string()
    };
    let row = rows
        .iter()
        .find(|r| s(r.get("key")) == key)
        .cloned()
        .unwrap_or_default();
    let provider = {
        let p = s(row.get("provider"));
        if p.is_empty() {
            "telegram".to_string()
        } else {
            p
        }
    };
    let label = {
        let l = s(row.get("label"));
        if l.is_empty() {
            if key.is_empty() {
                "默认库".to_string()
            } else {
                key.clone()
            }
        } else {
            l
        }
    };
    let items: &[(&str, &str)] = if provider == "s3" { S3_ITEMS } else { TG_ITEMS };
    let keys = select_keys(items, only);

    {
        let mut g = SNAP.lock().unwrap_or_else(|e| e.into_inner());
        if g.running {
            return false;
        }
        g.running = true;
        g.ms = 0;
        g.store = key.clone();
        g.label = label.clone();
        g.provider = provider.clone();
        g.checks = items
            .iter()
            .filter(|(k, _)| keys.contains(k))
            .map(|(k, name)| Chk {
                key: k,
                name,
                state: "wait",
                detail: "排队中".into(),
                fix: String::new(),
            })
            .collect();
    }

    tokio::spawn(async move {
        let t0 = std::time::Instant::now();
        let mut bot_id: i64 = 0;
        for k in keys {
            set(k, "run", "检查中…", "");
            let (st, detail, fix, id) = match k {
                "net" => {
                    let (a, b, c) = check_net(&state).await;
                    (a, b, c, 0)
                }
                "bot" => check_bot(&state, &key).await,
                "chan" => {
                    let (a, b, c) = check_chan(&state, &key, bot_id).await;
                    (a, b, c, 0)
                }
                "s3conn" => {
                    let (a, b, c) = check_s3conn(&state, &key, &label).await;
                    (a, b, c, 0)
                }
                "s3io" => {
                    let (a, b, c) = check_s3io(&state, &key).await;
                    (a, b, c, 0)
                }
                "worker" => {
                    let (a, b, c) = check_worker(&state, &key, &provider).await;
                    (a, b, c, 0)
                }
                "link" => {
                    let (a, b, c) = check_link(&state).await;
                    (a, b, c, 0)
                }
                _ => ("skip", "这项本版没实现".to_string(), String::new(), 0),
            };
            if id != 0 {
                bot_id = id;
            }
            set(k, st, detail, fix);
        }
        let mut g = SNAP.lock().unwrap_or_else(|e| e.into_inner());
        g.ms = t0.elapsed().as_millis() as u64;
        g.running = false;
    });
    true
}

/// 网络连接：真去探一遍（有缓存就秒回）。
pub(super) async fn check_net(state: &Arc<AppState>) -> (&'static str, String, String) {
    let cfg = state.config();
    let configured = s(cfg.get("httpProxy"));
    let r = crate::cloud::proxy::resolve(&configured).await;
    if r.source.starts_with("都没通") {
        return (
            "bad",
            "无法连接外网".into(),
            "请打开 VPN，或在设置「代理」中填写代理端口后重试".into(),
        );
    }
    if r.proxy.is_empty() {
        ("ok", "直连正常".into(), String::new())
    } else {
        ("ok", format!("已通过代理连接（{}）", r.proxy), String::new())
    }
}

pub(super) async fn driver_of(
    state: &Arc<AppState>,
    key: &str,
) -> Result<Arc<dyn Driver>, String> {
    let cfg = state.config();
    state.cloud.driver(&cfg, key).await
}

pub(super) async fn check_bot(
    state: &Arc<AppState>,
    key: &str,
) -> (&'static str, String, String, i64) {
    let drv = match driver_of(state, key).await {
        Ok(d) => d,
        Err(_) => {
            return (
                "skip",
                "未配置机器人".into(),
                "请在设置中填写 Bot Token".into(),
                0,
            )
        }
    };
    if drv.provider() != "telegram" {
        return ("skip", "当前图床不是 Telegram，跳过".into(), String::new(), 0);
    }
    let (ok, info) = drv.probe().await;
    if ok {
        let name = s(info.get("bot"));
        let first = s(info.get("name"));
        let id = info.get("id").and_then(Value::as_i64).unwrap_or(0);
        let detail = if first.is_empty() {
            name
        } else {
            format!("{name}（{first}）")
        };
        ("ok", detail, String::new(), id)
    } else {
        (
            "bad",
            "机器人密钥无效或已失效".into(),
            "请在 @BotFather 重新获取 Token 并填写到设置中".into(),
            0,
        )
    }
}

pub(super) async fn check_chan(
    state: &Arc<AppState>,
    key: &str,
    bot_id: i64,
) -> (&'static str, String, String) {
    let cfg = state.config();
    let drv = match driver_of(state, key).await {
        Ok(d) => d,
        Err(_) => return ("skip", "未完成配置".into(), String::new()),
    };
    if drv.provider() != "telegram" {
        return ("skip", "当前图床不是 Telegram，跳过".into(), String::new());
    }
    let cid = {
        let a = drv.channel().to_string();
        if a.trim().is_empty() {
            s(cfg.get("tgChannelId"))
        } else {
            a
        }
    };
    if cid.is_empty() {
        return (
            "skip",
            "未填写频道".into(),
            "请在设置中填写频道 ID（-100… 或 @频道名）".into(),
        );
    }
    let Some(cli) = drv.tg_client() else {
        return ("skip", "频道客户端未就绪".into(), String::new());
    };
    let chat = match cli.get_chat(&cid).await {
        Ok(v) => v,
        Err(_) => {
            return (
                "bad",
                "找不到该频道".into(),
                "请确认频道 ID 正确，且已将机器人设为频道管理员".into(),
            )
        }
    };
    let title = {
        let t = s(chat.get("title"));
        if t.is_empty() {
            s(chat.get("username"))
        } else {
            t
        }
    };
    let title = if title.is_empty() { cid.clone() } else { title };
    if bot_id <= 0 {
        return ("ok", title, String::new());
    }
    match cli.get_chat_member(&cid, bot_id).await {
        Ok(mem) => {
            let st = s(mem.get("status"));
            if st == "administrator" || st == "creator" {
                ("ok", format!("{title}（权限正常）"), String::new())
            } else {
                (
                    "bad",
                    format!("{title}（机器人权限不足）"),
                    "请在频道设置中将机器人设为管理员，并开启「发送消息」权限".into(),
                )
            }
        }
        // 查不到成员就只报"频道存在"，不编结论
        Err(_) => ("ok", title, String::new()),
    }
}

pub(super) async fn check_s3conn(
    state: &Arc<AppState>,
    key: &str,
    label: &str,
) -> (&'static str, String, String) {
    let drv = match driver_of(state, key).await {
        Ok(d) => d,
        Err(_) => {
            return (
                "skip",
                "未完成配置".into(),
                "请在设置中补全服务器地址、存储桶名称和密钥".into(),
            )
        }
    };
    let (ok, info) = drv.probe().await;
    if !ok {
        return (
            "bad",
            "连接失败".into(),
            "请检查设置中的服务器地址、存储桶名称和密钥是否正确".into(),
        );
    }
    let objects = n(info.get("objects"));
    let detail = format!("{label} 连接正常（已有 {objects} 个文件）");
    if drv.public_base().is_empty() {
        return (
            "ok",
            detail,
            "未填写公开访问地址，上传后网页可能看不了图（可在设置中补充）".into(),
        );
    }
    ("ok", detail, String::new())
}

/// 写一个**唯一小对象**再读回来、然后删掉 —— 验证"真能写、真能读"。
///
/// 安全边界：
/// 1. 只写 `<前缀>/_selfcheck-<纳秒>.txt`——**名字唯一**，绝不覆盖用户已有对象；
/// 2. 内容 15 字节，大小写死在代码里，不接受任何外部输入；
/// 3. 写完**无论读成功与否都尝试删除**；删不掉就把键名原样报出来让人手动清，
///    **绝不静默留下垃圾**；
/// 4. 删除前再确认一次键名里带 `_selfcheck-`（防御性：绝不误删别的对象）。
pub(super) async fn check_s3io(
    state: &Arc<AppState>,
    key: &str,
) -> (&'static str, String, String) {
    let drv = match driver_of(state, key).await {
        Ok(d) => d,
        Err(_) => {
            return (
                "skip",
                "未完成配置".into(),
                "请先在设置中配置好图床".into(),
            )
        }
    };
    if drv.provider() != "s3" {
        return (
            "skip",
            "当前图床不支持此项".into(),
            String::new(),
        );
    }

    let test_key = probe_key(&drv.prefix());
    let payload = b"manganest-probe".to_vec();
    if drv.put_raw(&test_key, payload.clone()).await.is_err() {
        return (
            "bad",
            "无法写入文件".into(),
            "请检查密钥是否有写入权限".into(),
        );
    }

    // 从这里开始：**已经写进去了**，后面无论走哪条分支都必须尝试删
    let read = drv.get_bytes(&test_key).await;
    let deleted = if test_key.contains("_selfcheck-") {
        drv.delete(&test_key).await
    } else {
        Err("键名不像测试对象，拒绝删除".to_string())
    };
    let still_there = drv.get_bytes(&test_key).await.is_ok();

    match (read, deleted, still_there) {
        (Ok(back), Ok(()), false) if back == payload => (
            "ok",
            "读写正常（测试文件已删除）".into(),
            String::new(),
        ),
        (Ok(back), _, _) if back != payload => (
            "bad",
            format!(
                "读取内容不一致（{} B），测试文件{}",
                back.len(),
                if still_there { format!("仍在：{test_key}") } else { "已删除".into() }
            ),
            "存储桶可能开启了自动压缩或地址配置有误".into(),
        ),
        (Err(_), _, _) if still_there => (
            "bad",
            "可写入但无法读取".into(),
            format!("请检查读取权限，并手动清理测试文件：{test_key}"),
        ),
        (Err(_), _, _) => (
            "bad",
            "可写入但无法读取（测试文件已删除）".into(),
            "请检查密钥的读取权限".into(),
        ),
        (Ok(_), Err(_), _) => (
            "bad",
            "读写正常，但测试文件删除失败".into(),
            format!("请手动清理测试文件：{test_key}"),
        ),
        (Ok(_), Ok(()), true) => (
            "bad",
            "测试文件未能彻底删除".into(),
            format!("存储桶可能开启了版本保留，请手动清理：{test_key}"),
        ),
        // 兜底：真到这儿说明上面的组合判断有漏洞，如实报错别装成功
        _ => (
            "bad",
            "读写测试未通过".into(),
            "请检查图床权限配置或查看日志".into(),
        ),
    }
}

/// 自检用的唯一键：`<前缀>/_selfcheck-<纳秒>.txt`。
///
/// **唯一**是安全前提：不覆盖用户已有对象；万一删除失败，下次也不会撞上同一个名字。
pub(super) fn probe_key(prefix: &str) -> String {
    let mut p = prefix.trim().trim_matches('/').to_string();
    if !p.is_empty() {
        p.push('/');
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{p}_selfcheck-{nanos}.txt")
}

