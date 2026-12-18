use super::*;

/// 默认发布源：`animeEnhanceBase` 与 `MH_ENHANCE_BASE` 都为空时用它，
/// 用户点「下载插帧包」即可开始，不必先填地址。
/// 源列表用 `;` 分隔，按顺序尝试；需要镜像时在后面追加备用源即可。
/// 资源由官方网页版同域提供（Pages Function 读 R2，支持 Range 分片下载）。
pub(super) const DEFAULT_BASE: &str = "https://manganest-web.pages.dev/enhance/current";

/// 插帧包下载专用客户端：站点给的是稳定地址（307 → 版本化资源），
/// 而通用的 `state.http` 关掉了重定向 —— 用它只会拿到空响应体，
/// 被当成 JSON 解析就是 `EOF while parsing a value at line 1 column 0`。
pub(super) fn follow_http() -> reqwest::Client {
    static C: Lazy<reqwest::Client> = Lazy::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(5))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(180))
            .pool_max_idle_per_host(8)
            .build()
            .unwrap_or_default()
    });
    C.clone()
}

#[derive(Clone, Debug)]
pub(super) struct Job {
    pub(super) running: bool,
    pub(super) phase: String,
    pub(super) done: u64,
    pub(super) total: u64,
    pub(super) error: String,
    pub(super) version: String,
    pub(super) backend: String,
}

pub(super) static JOB: Lazy<Mutex<Job>> = Lazy::new(|| {
    Mutex::new(Job {
        running: false,
        phase: "idle".into(),
        done: 0,
        total: 0,
        error: String::new(),
        version: String::new(),
        backend: String::new(),
    })
});

pub(super) fn job() -> Job {
    JOB.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(super) fn set_job(f: impl FnOnce(&mut Job)) {
    f(&mut JOB.lock().unwrap_or_else(|e| e.into_inner()));
}

pub(super) fn models_in(dir: &Path) -> Vec<String> {
    let Ok(rd) = std::fs::read_dir(dir.join("models")) else {
        return Vec::new();
    };
    let mut out: Vec<String> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    out.sort();
    out
}

pub(super) fn status_doc() -> Value {
    let root = enhance::root_dir();
    let cur = enhance::current_dir(&root);
    let inst = enhance::installed(&root);
    let j = job();
    json!({
        "ok": true,
        "root": root.to_string_lossy(),
        "dir": cur.to_string_lossy(),
        "installed": inst.is_some(),
        "version": inst.as_ref().map(|(v, _)| v.clone()).unwrap_or_default(),
        "bytes": inst.as_ref().map(|(_, b)| *b).unwrap_or(0),
        "engine": enhance::engine_present(&cur),
        "backends": enhance::backends_in(&cur),
        "recommendedBackend": enhance::recommended_backend(),
        "gpu": enhance::probe_gpu(),
        "models": models_in(&cur),
        "base": base_from_config_only(),
        "job": {
            "running": j.running,
            "phase": j.phase,
            "done": j.done,
            "total": j.total,
            "error": j.error,
            "version": j.version,
            "backend": j.backend,
        },
    })
}

pub(super) fn base_from_config_only() -> String {
    std::env::var("MH_ENHANCE_BASE").unwrap_or_default()
}

/// `GET /api/anime/enhance`
pub async fn get_enhance(State(state): State<Arc<AppState>>) -> Response {
    let mut doc = status_doc();
    if let Some(o) = doc.as_object_mut() {
        o.insert("base".into(), json!(base_of(&state, None)));
    }
    axum::Json(doc).into_response()
}

pub(super) fn base_of(state: &AppState, from_body: Option<&str>) -> String {
    if let Some(b) = from_body {
        if !b.trim().is_empty() {
            return b.trim().to_string();
        }
    }
    if let Ok(b) = std::env::var("MH_ENHANCE_BASE") {
        if !b.trim().is_empty() {
            return b.trim().to_string();
        }
    }
    state
        .config()
        .get("animeEnhanceBase")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

/// `;` 分隔的源列表，按顺序尝试；空值走 `DEFAULT_BASE`。
pub(super) fn sources_of(raw: &str) -> Vec<String> {
    let mut list: Vec<String> = raw
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/').to_string())
        .collect();
    if list.is_empty() {
        list.push(DEFAULT_BASE.to_string());
    }
    list
}

/// `auto` → 按 DXGI 厂商推荐；`ncnn` / `ov` / `rs` → 用户显式指定。
pub(super) fn resolve_backend(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "ncnn" => "ncnn".into(),
        "ov" => "ov".into(),
        "rs" => "rs".into(),
        _ => enhance::recommended_backend().to_string(),
    }
}

/// 已装版本里是否已经包含目标后端（用于拦截重复下载）。
/// 返回 `Some((版本, 已装后端列表))` 表示「目标后端已在位，无需再下」。
pub(super) fn already_installed(root: &Path, backend: &str) -> Option<(String, Vec<&'static str>)> {
    let (ver, _) = enhance::installed(root)?;
    let have = enhance::backends_in(&enhance::current_dir(root));
    if have.iter().any(|x| *x == backend) {
        Some((ver, have))
    } else {
        None
    }
}

/// `POST /api/anime/enhance/install {"base":"...","offline":"D:\\dir","backend":"auto"}`
pub async fn post_install(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    if job().running {
        return axum::Json(json!({"ok": false, "error": "已经在下载了"})).into_response();
    }
    let base = base_of(&state, b.get("base").and_then(Value::as_str));
    let offline = b
        .get("offline")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let backend = resolve_backend(b.get("backend").and_then(Value::as_str).unwrap_or("auto"));

    /* 目标后端已经装好：直接拒绝，避免手滑点「下载插帧包」白下一遍整包。
       增量后端（i 卡缺 ov / 缺 rs）不在已装列表里，仍可继续安装。 */
    if let Some((ver, have)) = already_installed(&enhance::root_dir(), &backend) {
        return axum::Json(json!({
            "ok": false,
            "alreadyInstalled": true,
            "installed": true,
            "version": ver,
            "backend": backend,
            "error": format!(
                "插帧引擎 v{ver} 已安装（{}），无需重复下载",
                have.join(" / ")
            ),
        }))
        .into_response();
    }

    /* 离线目录：base 本身就是本地目录，或显式给了 offline。 */
    let local = if !offline.is_empty() {
        Some(PathBuf::from(offline))
    } else if !base.is_empty() && Path::new(&base).is_dir() {
        Some(PathBuf::from(&base))
    } else {
        None
    };

    if let Some(dir) = local {
        set_job(|j| {
            *j = Job {
                running: true,
                phase: "offline".into(),
                done: 0,
                total: 0,
                error: String::new(),
                version: String::new(),
                backend: backend.clone(),
            }
        });
        let r = tokio::task::spawn_blocking(move || install_from_dir(&dir, &backend)).await;
        return finish(r);
    }

    let sources = sources_of(&base);

    set_job(|j| {
        *j = Job {
            running: true,
            phase: "manifest".into(),
            done: 0,
            total: 0,
            error: String::new(),
            version: String::new(),
            backend: backend.clone(),
        }
    });
    let http = follow_http();
    let backend_task = backend.clone();
    tokio::spawn(async move {
        let mut last_error = String::new();
        for source in sources {
            match download_and_install(http.clone(), &source, &backend_task).await {
                Ok(v) => {
                    set_job(|j| {
                        j.running = false;
                        j.phase = "done".into();
                        j.version = v;
                        j.error.clear();
                    });
                    return;
                }
                Err(e) => last_error = format!("{source}：{e}"),
            }
        }
        set_job(|j| {
            j.running = false;
            j.phase = "error".into();
            j.error = last_error;
        });
    });
    axum::Json(json!({"ok": true, "started": true, "backend": backend})).into_response()
}

pub(super) fn finish(r: Result<Result<String, String>, tokio::task::JoinError>) -> Response {
    match r {
        Ok(Ok(v)) => {
            set_job(|j| {
                j.running = false;
                j.phase = "done".into();
                j.version = v;
                j.error.clear();
            });
            axum::Json(status_doc()).into_response()
        }
        Ok(Err(e)) => {
            set_job(|j| {
                j.running = false;
                j.phase = "error".into();
                j.error = e.clone();
            });
            axum::Json(json!({"ok": false, "error": e})).into_response()
        }
        Err(e) => {
            set_job(|j| {
                j.running = false;
                j.phase = "error".into();
                j.error = e.to_string();
            });
            axum::Json(json!({"ok": false, "error": format!("安装任务崩了：{e}")}))
                .into_response()
        }
    }
}

pub(super) fn part_name(zip: &str) -> String {
    zip.replace(['/', '\\'], "_")
}

pub(super) async fn download_and_install(
    http: reqwest::Client,
    base: &str,
    backend: &str,
) -> Result<String, String> {
    let base = base.trim_end_matches('/');
    let murl = format!("{base}/enhance.json");
    let bytes = http
        .get(&murl)
        .send()
        .await
        .map_err(|e| format!("拉清单失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("清单返回错误：{e}"))?
        .bytes()
        .await
        .map_err(|e| format!("读清单失败：{e}"))?;
    let m = enhance::parse_manifest(&bytes)?;
    let target = resolve_backend(backend);
    let zips = m.zips_for(&target)?;
    /* 先把所有分卷的实际字节数探出来再加总：总量固定，进度才不会下 100% 之后
       掉回 50%（换成清单里的解压体积更糟，会卡在 20% 附近）。 */
    let mut total = 0u64;
    let mut known = true;
    for z in &zips {
        match probe_len(&http, &format!("{base}/{z}")).await {
            Ok(Some(n)) => total += n,
            _ => { known = false; break; }
        }
    }
    set_job(|j| {
        j.phase = "download".into();
        j.version = m.version.clone();
        j.total = if known { total } else { 0 };
        j.done = 0;
        j.backend = target.clone();
    });

    let root = enhance::root_dir();
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("建不了目录 {}：{e}", root.display()))?;
    let mut parts: Vec<(String, PathBuf)> = Vec::new();
    let mut base_done = 0u64;
    for z in &zips {
        let part = root.join(format!(
            ".download-{}-{}.part",
            m.version,
            part_name(z)
        ));
        let zurl = format!("{base}/{z}");
        download_zip(&http, &zurl, &part, base_done).await?;
        base_done += std::fs::metadata(&part).map(|x| x.len()).unwrap_or(0);
        parts.push((z.clone(), part));
    }

    set_job(|j| j.phase = "unzip".into());
    let ver = m.version.clone();
    let target2 = target.clone();
    let root2 = root.clone();
    let out = tokio::task::spawn_blocking(move || {
        let tmp = root2.join(format!(".tmp-{ver}"));
        if tmp.exists() {
            std::fs::remove_dir_all(&tmp).map_err(|e| format!("清不掉临时目录：{e}"))?;
        }
        std::fs::create_dir_all(&tmp).map_err(|e| format!("建临时目录失败：{e}"))?;
        /* 增量包只带自己那一套文件；先把 current 里已装的后端叠进临时目录，
           否则装 rs 会把已装的 ov 顶掉。 */
        copy_dir_into(&enhance::current_dir(&root2), &tmp)?;
        for (_, part) in &parts {
            unzip_to(part, &tmp)?;
        }
        enhance::verify_selected(&tmp, &m, &target2)?;
        std::fs::write(tmp.join("version.txt"), format!("{}\n", m.version))
            .map_err(|e| format!("写 version.txt 失败：{e}"))?;
        swap_in(&root2, &tmp, &m.version)?;
        for (_, part) in &parts {
            let _ = std::fs::remove_file(part);
        }
        Ok::<String, String>(m.version)
    })
    .await
    .map_err(|e| format!("解压任务崩了：{e}"))?;
    out
}

/// 站点单连接实测只有 ~0.55 MB/s，但并行能线性叠加；分段下载是这里唯一的提速手段。
pub(super) const PARALLEL: u64 = 8;

pub(super) const MIN_CHUNK: u64 = 2 * 1024 * 1024;

/// 用 `Range: bytes=0-0` 探总长度（跟随重定向后的 206 会带 Content-Range）。
pub(super) async fn probe_len(http: &reqwest::Client, url: &str) -> Result<Option<u64>, String> {
    let resp = http
        .get(url)
        .header("Range", "bytes=0-0")
        .send()
        .await
        .map_err(|e| format!("探测大小失败：{e}"))?;
    if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Ok(None);
    }
    Ok(resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.rsplit('/').next())
        .and_then(|s| s.trim().parse::<u64>().ok()))
}

/// 分段并行下载：先全部收进内存（最大 30 MB），再按顺序落盘。
/// 中途失败不留半成品，重试从头开始；已有 `.part` 时仍走原来的续传。
pub(super) async fn download_zip(
    http: &reqwest::Client,
    url: &str,
    part: &Path,
    base_done: u64,
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    if std::fs::metadata(part).map(|m| m.len()).is_ok_and(|n| n > 0) {
        return download_zip_seq(http, url, part, base_done).await;
    }
    let Some(total) = probe_len(http, url).await? else {
        return download_zip_seq(http, url, part, base_done).await;
    };
    if total < MIN_CHUNK {
        return download_zip_seq(http, url, part, base_done).await;
    }
    let n = PARALLEL.min(total / MIN_CHUNK).max(1);
    let chunk = total.div_ceil(n);
    set_job(|j| {
        if j.total == 0 {
            j.total = base_done + total;
        }
    });

    let done = Arc::new(AtomicU64::new(0));
    let mut tasks = Vec::new();
    for i in 0..n {
        let a = i * chunk;
        let b = ((i + 1) * chunk).min(total) - 1;
        let http = http.clone();
        let url = url.to_string();
        let done = done.clone();
        tasks.push(tokio::spawn(async move {
            let want = b - a + 1;
            let mut body: Vec<u8> = Vec::with_capacity(want as usize);
            let mut tries = 0u32;
            loop {
                let from = a + body.len() as u64;
                let resp = http
                    .get(&url)
                    .header("Range", format!("bytes={from}-{b}"))
                    .send()
                    .await;
                let mut resp = match resp {
                    Ok(r) if r.status() == reqwest::StatusCode::PARTIAL_CONTENT => r,
                    Ok(r) => {
                        if tries >= 2 {
                            return Err(format!("分段 {i} 返回 HTTP {}", r.status()));
                        }
                        tries += 1;
                        continue;
                    }
                    Err(e) => {
                        if tries >= 2 {
                            return Err(format!("分段 {i} 请求失败：{e}"));
                        }
                        tries += 1;
                        continue;
                    }
                };
                let mut stalled = false;
                loop {
                    /* 25 秒收不到任何字节就判定这条连接被吊住了：
                       重连并从已有字节处继续，不让整包卡在一个分片上。 */
                    match tokio::time::timeout(Duration::from_secs(25), resp.chunk()).await {
                        Err(_) => { stalled = true; break; }
                        Ok(Ok(None)) => break,
                        Ok(Ok(Some(c))) => {
                            done.fetch_add(c.len() as u64, Ordering::Relaxed);
                            set_job(|j| j.done = base_done + done.load(Ordering::Relaxed));
                            body.extend_from_slice(&c);
                        }
                        Ok(Err(_)) => { stalled = true; break; }
                    }
                }
                if !stalled && body.len() as u64 == want {
                    return Ok((a, body));
                }
                if tries >= 2 {
                    return Err(format!("分段 {i} 多次中断（已收 {} / {} 字节）", body.len(), want));
                }
                tries += 1;
            }
        }));
    }
    let mut all: Vec<(u64, Vec<u8>)> = Vec::with_capacity(tasks.len());
    for t in tasks {
        match t.await {
            Ok(Ok(v)) => all.push(v),
            Ok(Err(e)) => return Err(e),
            Err(e) => return Err(format!("分段任务崩了：{e}")),
        }
    }
    all.sort_by_key(|(a, _)| *a);
    let mut f = tokio::fs::File::create(part)
        .await
        .map_err(|e| format!("建下载文件失败：{e}"))?;
    for (_, buf) in all {
        f.write_all(&buf)
            .await
            .map_err(|e| format!("写盘失败：{e}"))?;
    }
    f.flush().await.map_err(|e| format!("落盘失败：{e}"))?;
    Ok(())
}

