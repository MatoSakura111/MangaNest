use super::*;

fn no_store(resp: Response) -> Response {
    let mut resp = resp;
    resp.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    resp
}

/// `GET /api/anime/cover?dir=&path=&w=` —— 整部封面（有 dir）或单集封面（只有 path）。
pub async fn get_cover(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let dir = q.get("dir").cloned().unwrap_or_default();
    let path = q.get("path").cloned().unwrap_or_default();
    /* 「继续观看的缩略图看着糊」。左栏那张卡只有 36×50 CSS，
    以前直接把 200~480px 的原图丢给浏览器缩 5 倍，高频细节全糊。
    带 `?w=` 就按这个长边出小图（108 = 3 倍屏），几乎不用再缩。 */
    let want = q
        .get("w")
        .and_then(|w| w.parse::<u32>().ok())
        .map(|w| w.clamp(48, 560));
    let cover = q
        .get("fit")
        .map(|v| v.trim().eq_ignore_ascii_case("cover"))
        .unwrap_or(false);
    let fresh = q.get("retry").map(|v| v == "1" || v == "true").unwrap_or(false);
    if fresh {
        state.covers.clear_cover_fail_for_dir(&dir, &path);
    }
    let got = if dir.trim().is_empty() {
        state.covers.video_cover(&state, &path).await
    } else {
        state.covers.series_cover(&state, &dir, &path).await
    };
    match got {
        // 封面内容会随映射/缓存修正而变（同一 URL）：不许让浏览器缓存一天，
        // 否则改了映射用户还看着旧图
        Some((blob, mime)) => {
            if let Some(w) = want {
                /* 缓存键必须带**内容指纹**：同一个 dir/path 的封面会被修正规则换掉，
                只按路径做键会永远回旧小图。 */
                let key = mh_core::thumbs::cache_key_with_fit(
                    &format!("animecover|{dir}|{path}"),
                    &sha1_hex(&blob),
                    w,
                    cover,
                );
                let quality = if w <= 160 { 88 } else { mh_core::thumbs::THUMB_QUALITY };
                let (out, _hit) = state.thumbs.serve_with_fit(&key, &blob, w, quality, cover);
                return image_response(out, "image/jpeg", "no-cache");
            }
            image_response(blob, &mime, "no-cache")
        }
        None => no_store(((
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(json!({"error": "没有封面"})),
        )
            ).into_response()),
    }
}

/// 内容指纹（小图缓存的 stamp）。一图一次 sha1，几十 KB，可忽略。
pub(super) fn sha1_hex(b: &[u8]) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(b);
    h.finalize().iter().map(|x| format!("{x:02x}")).collect()
}

/// `GET /api/anime/pic?u=&w=` —— 按域名白名单代理封面图（带缓存）。
pub async fn get_pic(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let u = q.get("u").cloned().unwrap_or_default();
    if u.trim().is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"error": "没给 u"})),
        )
            .into_response();
    }
    let width = q
        .get("w")
        .and_then(|w| w.parse::<u32>().ok())
        .unwrap_or(200);
    /* 本地预烤封面是相对 Web 路径（`/prebaked/covers/<name>`）：直接按预烤规则读盘，
       不能送进 allowed_host（host_of 必然 None → 400）。只认清洗后的 basename，
       拒绝目录穿越。 */
    if let Some(rest) = u.strip_prefix("/prebaked/covers/") {
        if prebaked_name(rest) == Some(rest) {
            if let Some((blob, mime)) = prebaked_by_name(&state.web_root, rest, width).await {
                return image_response(blob, &mime, "public, max-age=300, must-revalidate");
            }
            /* 本地没这张（安装包不带 255MB 预烤封面，见 tools/bundle_installer.ps1）：
               302 到网页版的同一张图。**不能直接 404** —— 前端拿到的 src 就是
               `/prebaked/covers/<name>`，404 会让整个榜单封面区域空着，
               用户看到的就是「装了和没装一样」。
               302 而不是服务端代拉：图在 CDN 上，代拉会让本机多一次外网往返，
               而浏览器/WebView2 自己缓存得更久（Cache-Control 见网页版）。 */
            let url = format!("{WEB_PREBAKED_ORIGIN}/prebaked/covers/{rest}");
            return axum::response::Redirect::temporary(&url).into_response();
        }
        return no_store(((
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(json!({"error": "没有这张预烤封面"})),
        )
            ).into_response());
    }
    if !allowed_host(&u) {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(
                json!({"error": "这个域名不给代理（只放行 bgm.tv / anibt.net / gimgN.baidu.com）"}),
            ),
        )
            .into_response();
    }
    /* 随包预烤封面（web/prebaked/covers/{,m/,s/}<原图文件名>）优先：本地读盘，不占远程并发闸门。 */
    if let Some((blob, mime)) = prebaked_pic(&state.web_root, &u, width).await {
        return image_response(blob, &mime, "public, max-age=300, must-revalidate");
    }
    /* 前端失败重试带 `retry=1`：只跳过“这张图刚才失败过”的 20 秒记忆，
    不跳链路熔断；用户主动重试一次不该干等负缓存。 */
    let fresh = q
        .get("retry")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);
    match state.covers.pic(&state, &u, width, fresh).await {
        // 代理的是源站图片，URL 变了内容才变：可以长缓存
        Some((blob, mime)) => image_response(blob, &mime, "public, max-age=300, must-revalidate"),
        None => {
            /* 本地预烤 + 远程都失败：只有确实预烤过（本地有该档文件）才回退网页版静态封面；
               任意合法 basename 不再 302 到 pages.dev。 */
            if let Some(name) = prebaked_name(&u) {
                if prebaked_exists(&state.web_root, name).await {
                    let url = format!("{WEB_PREBAKED_ORIGIN}/prebaked/covers/{name}");
                    return axum::response::Redirect::temporary(&url).into_response();
                }
            }
            no_store(((
                axum::http::StatusCode::NOT_FOUND,
                axum::Json(json!({"error": "取不到图"})),
            )
                ).into_response())
        }
    }
}

/// 从封面 URL 取安全文件名（只认 basename，防目录穿越）；不合格返回 None。
pub fn prebaked_name(url: &str) -> Option<&str> {
    let path_part = url.split(['?', '#']).next().unwrap_or(url);
    let name = path_part.rsplit('/').next().unwrap_or("");
    if name.is_empty()
        || name.len() > 96
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        || name.starts_with('.')
    {
        return None;
    }
    Some(name)
}

/// 网页版静态预烤封面域名（回退 302 用，集中一处）。
pub const WEB_PREBAKED_ORIGIN: &str = "https://manganest-web.pages.dev";

/// 随包预烤封面：`web/prebaked/covers/<原图文件名>`（与上游 URL basename 同名）。
/// 按请求宽度选档：s（<=200）/ m（<=450）/ l（主目录）；缺档退下一档；读不到返回 None 走远程。
pub(super) async fn prebaked_pic(
    web_root: &Path,
    url: &str,
    width: u32,
) -> Option<(Vec<u8>, String)> {
    let name = prebaked_name(url)?;
    prebaked_by_name(web_root, name, width).await
}

/// 按已清洗的 basename 读预烤档位（`prebaked_name` 校验过才可传入）。
pub(super) async fn prebaked_by_name(
    web_root: &Path,
    name: &str,
    width: u32,
) -> Option<(Vec<u8>, String)> {
    let base = web_root.join("prebaked").join("covers");
    /* 回退顺序按“尽量接近请求尺寸”：小图 s→m→l，中图 m→s→l，大图 l→m→s。 */
    let tiers: &[&str] = if width <= 200 {
        &["s", "m", ""]
    } else if width <= 450 {
        &["m", "s", ""]
    } else {
        &["", "m", "s"]
    };
    for tier in tiers {
        let p = if tier.is_empty() {
            base.join(name)
        } else {
            base.join(tier).join(name)
        };
        let Ok(blob) = tokio::fs::read(&p).await else { continue };
        if blob.len() < 128 {
            continue;
        }
        let mime = mime_of(&blob);
        return Some((blob, mime));
    }
    None
}

/// 本地是否真的有这张预烤封面（任意档）。
pub(super) async fn prebaked_exists(web_root: &Path, name: &str) -> bool {
    let base = web_root.join("prebaked").join("covers");
    for p in [base.join(name), base.join("m").join(name), base.join("s").join(name)] {
        if let Ok(md) = tokio::fs::metadata(&p).await {
            if md.is_file() && md.len() >= 128 {
                return true;
            }
        }
    }
    false
}

pub(super) fn image_response(blob: Vec<u8>, mime: &str, cache: &str) -> Response {
    (
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CACHE_CONTROL, cache.to_string()),
        ],
        blob,
    )
        .into_response()
}
