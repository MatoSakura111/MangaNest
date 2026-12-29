use super::*;

/// Bangumi 图片域名放行（**精确**，不是通用图片代理）。
///
/// ⚠ 在线源的封面由**源自己声明**（`onsrc_sites::Site::cover_hosts`）：
/// 接了 Anime7 之后它的封面在 `ani7.b-cdn.net`，白名单里没有就**全部 400**，
/// 而前端的 onerror 又把 img 隐藏掉 —— 界面看到的是"在线看这边封面全白"。
/// 所以这里不能再写死一张表，要跟着注册表走。
pub(super) fn allowed_host(url: &str) -> bool {
    let u = url.trim();
    // 只代理 http(s)：file:// / ftp:// / 无 scheme 一律拒绝。
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return false;
    }
    let Some(host) = host_of(u) else {
        return false;
    };
    if is_known_cover_host(&host) {
        return true;
    }
    /* 通用公网图床兜底：新源经常换图床域名（mdzypic.com 等），硬白名单永远追不上。
       只要 host 是合法**公网域名**（严格拒绝内网/本机/IP 字面量，防 SSRF）就走现有
       `/api/anime/pic` 代理 + 缓存；绝不变成任意内网代理。 */
    is_public_image_host(&host) && has_image_path(u)
}

/// 原有精确白名单（Bangumi / 镜像 / 已注册源的 cover_hosts）：快速通过。
fn is_known_cover_host(host: &str) -> bool {
    if host == "bgm.tv"
        || host.ends_with(".bgm.tv")
        || host == "anibt.net"
        || host.ends_with(".anibt.net")
        || host == "anilist.co"
        || host.ends_with(".anilist.co")
        || (host.starts_with("gimg") && host.ends_with(".baidu.com"))
    {
        return true;
    }
    crate::onsrc_sites::SITES.iter().any(|s| {
        s.cover_hosts.iter().any(|suf| {
            let suf = suf.trim_start_matches('.');
            host == suf || host.ends_with(&format!(".{suf}"))
        })
    })
}

/// 需要走云传输（VPN/代理）才能访问的海外图床；其余公网图床可直连拉取。
pub(super) fn is_cloud_image_host(url: &str) -> bool {
    match host_of(url) {
        Some(h) => {
            h == "bgm.tv"
                || h.ends_with(".bgm.tv")
                || h == "anibt.net"
                || h.ends_with(".anibt.net")
                || h == "anilist.co"
                || h.ends_with(".anilist.co")
        }
        None => false,
    }
}

/// 未注册的通用图床拉取用的同源 Referer（`https://<host>/`）。
pub(super) fn generic_referer(url: &str) -> Option<String> {
    host_of(url).map(|h| format!("https://{h}/"))
}

/// 合法公网域名（严格拒绝内网 / 本机 / IP 字面量，防 SSRF）。
fn is_public_image_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    // 纯 IP 字面量（127.0.0.1 / 192.168.x / 10.x / 169.254.x / ::1 …）一律拒绝。
    if host.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    // 本地 / 内网专用后缀（localhost / *.local / *.internal）。
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return false;
    }
    // 必须带点的公网域名，且 TLD 不能是纯数字（防非点分 IP 变体）。
    if !host.contains('.') {
        return false;
    }
    if host
        .rsplit('.')
        .next()
        .map(|t| t.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(true)
    {
        return false;
    }
    // 私有网段前缀兜底（解析失败的非标准写法也拦下）。
    const PRIVATE: [&str; 5] = ["127.", "10.", "192.168.", "169.254.", "0."];
    if PRIVATE.iter().any(|p| host.starts_with(p)) {
        return false;
    }
    if let Some(rest) = host.strip_prefix("172.") {
        if let Some(second) = rest.split('.').next() {
            if let Ok(n) = second.parse::<u8>() {
                if (16..=31).contains(&n) {
                    return false;
                }
            }
        }
    }
    true
}

/// URL 是否带图片路径（非空 path，且不是裸主机 / 只到根 `/`）。
fn has_image_path(url: &str) -> bool {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or("");
    let path = rest.split_once('/').map(|(_, p)| p).unwrap_or("");
    let path = path.trim();
    !path.is_empty() && path != "/"
}

/// 源站图床的 Referer：按 `cover_hosts` 反查是哪一家，用它的站点根。
/// Bangumi / 镜像不需要（也不需要就别乱发）。
pub(super) fn referer_of(url: &str) -> Option<String> {
    let host = host_of(url)?;
    crate::onsrc_sites::SITES.iter().find_map(|s| {
        let hit = s.cover_hosts.iter().any(|h| {
            let h = h.trim_start_matches('.');
            host == h || host.ends_with(&format!(".{h}"))
        });
        if hit {
            // 浏览器发的是 `https://anime7.top/`（带尾斜杠）；不少图床按字符串比
            Some(format!("{}/", s.base_default.trim_end_matches('/')))
        } else {
            None
        }
    })
}

pub(super) fn host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let host = rest.split(['/', '?', '#']).next()?;
    let host = host.rsplit('@').next()?;
    Some(host.split(':').next()?.to_lowercase())
}

/// 镜像地址：≤200 走 `/r/200`，>200 走 `/r/400`（原图路径 403）。
///
/// 2026-11-26 实测：`/r/480` 一律 400（68B），`/r/200` 200 OK（约 0.7s），
/// `/r/400` 实测 200 OK（原图路径 403）。绝不能再拼 `/r/480`。
/// 规范化待拉取地址：百度 gimg 代理域名 `https://gimgN.baidu.com` 实测 TLS 握手失败，
/// 其原生 `http://gimgN.baidu.com` 稳定 200；对其余非 Bangumi http(s) 原样返回。
pub(super) fn fetchable_url(url: &str) -> String {
    let u = url.trim();
    let lower = u.to_ascii_lowercase();
    /* 只把 scheme 的 `https://` 换成 `http://`，**主机名一个字符都不能少**：
       `https://gimg2.baidu.com/...` → `http://gimg2.baidu.com/...`。
       早期按 `https://gimg` 前缀切片会把 `gimg` 一起切掉，得到 `http://2.baidu.com`
       （主机名残缺，必 404），故这里只切 scheme 长度 8。 */
    if let Some(rest) = lower.strip_prefix("https://") {
        if rest.starts_with("gimg") && rest.contains(".baidu.com") {
            return format!("http://{}", &u["https://".len()..]);
        }
    }
    u.to_string()
}

pub(super) fn mirror_url(url: &str, width: u32) -> Option<String> {
    let host = host_of(url)?;
    if !(host.ends_with("bgm.tv") || host.ends_with("anibt.net")) {
        return None;
    }
    let path = cover_path(url);
    /* 镜像只发 `/r/<n>` 压缩档：`/r/200`、`/r/400` 实测 200；
    原图 `/pic/cover/l/...` 直接 403（逐条 HEAD 验过）。
    以前 >200 走原图，发现页/排行榜就一片灰 —— 现在统一走 /r/400，
    本地 `fit_width_jpeg` 只缩不放，400 给 480 的坑位也够。 */
    if width <= 200 {
        Some(format!("https://bgmimg.anibt.net/r/200{path}"))
    } else {
        Some(format!("https://bgmimg.anibt.net/r/400{path}"))
    }
}

/// 任意封面地址 → 归一化路径（去 `/r/<n>`，档位统一成 `l`）。
pub(super) fn cover_path(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let rest = rest.split(['?', '#']).next().unwrap_or(rest);
    let path = rest
        .split_once('/')
        .map(|(_, p)| format!("/{p}"))
        .unwrap_or_else(|| "/".into());
    // 去掉已有的 /r/<n>，再把档位统一成 l（镜像自己的 m/c/g 档实测是坏的）
    let path = match path.strip_prefix("/r/") {
        Some(tail) => {
            let mut it = tail.splitn(2, '/');
            let _w = it.next();
            format!("/{}", it.next().unwrap_or(""))
        }
        None => path,
    };
    normalize_cover_level(&path)
}

pub(super) fn normalize_cover_level(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("/pic/cover/") {
        let mut it = rest.splitn(2, '/');
        let _level = it.next();
        return format!("/pic/cover/l/{}", it.next().unwrap_or(""));
    }
    path.to_string()
}

pub(super) fn url_encode(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}


/// 封面缓存规范化 URL：镜像域/档位/`/r/<n>`/tracking query 归一到同一 cache key。
pub(super) fn canonical_cover_url(url: &str) -> String {
    let u = url.trim();
    let Some(host) = host_of(u) else { return u.to_string(); };
    let path = cover_path(u);
    if host == "bgm.tv" || host.ends_with(".bgm.tv") || host == "anibt.net"
        || host.ends_with(".anibt.net") || host.starts_with("bgmimg.") || host.starts_with("gimg")
    {
        return format!("bgm:{path}");
    }
    let rest = u.split_once("://").map(|(_, r)| r).unwrap_or(u);
    let query = rest.split_once('?').map(|(_, q)| q.split('#').next().unwrap_or(q)).unwrap_or("");
    let kept: Vec<&str> = query.split('&').filter(|kv| {
        let k = kv.split('=').next().unwrap_or("").to_lowercase();
        !kv.is_empty() && !k.starts_with("utm_")
            && !matches!(k.as_str(), "spm" | "from" | "ref" | "source" | "x-oss-process")
    }).collect();
    if kept.is_empty() { format!("{host}{path}") } else { format!("{host}{path}?{}", kept.join("&")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fetchable_url_keeps_gimg_host_and_only_switches_scheme() {
        let cases = [
            (
                "https://gimg2.baidu.com/img/a.jpg?x=1",
                "http://gimg2.baidu.com/img/a.jpg?x=1",
            ),
            (
                "http://gimg2.baidu.com/img/a.jpg?x=1",
                "http://gimg2.baidu.com/img/a.jpg?x=1",
            ),
            (
                "https://www.akianime.cc/upload/a.webp",
                "https://www.akianime.cc/upload/a.webp",
            ),
            (
                "https://lain.bgm.tv/r/400/pic/cover/l/2a/f7/248175_2w4zT.jpg",
                "https://lain.bgm.tv/r/400/pic/cover/l/2a/f7/248175_2w4zT.jpg",
            ),
        ];
        for (input, want) in cases {
            assert_eq!(fetchable_url(input), want, "input={input}");
        }
    }

    #[test]
    fn canonical_cover_url_merges_mirror_level_r_and_tracking() {
        let a = canonical_cover_url("https://bgmimg.anibt.net/r/400/pic/cover/l/ab/c.jpg");
        let b = canonical_cover_url("https://lain.bgm.tv/pic/cover/m/ab/c.jpg?utm_source=x");
        let c = canonical_cover_url("https://lain.bgm.tv/r/200/pic/cover/c/ab/c.jpg");
        assert_eq!(a, b);
        assert_eq!(b, c);
        assert_ne!(
            canonical_cover_url("https://img.example.com/a.jpg?utm_source=1"),
            canonical_cover_url("https://img.example.com/b.jpg")
        );
        assert!(!allowed_host("https://127.0.0.1/a.jpg"));
        assert!(!allowed_host("https://192.168.1.2/a.jpg"));
    }
}
