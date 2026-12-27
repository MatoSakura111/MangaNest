use super::*;

/// Bangumi 图片域名放行（**精确**，不是通用图片代理）。
///
/// ⚠ 在线源的封面由**源自己声明**（`onsrc_sites::Site::cover_hosts`）：
/// 接了 Anime7 之后它的封面在 `ani7.b-cdn.net`，白名单里没有就**全部 400**，
/// 而前端的 onerror 又把 img 隐藏掉 —— 界面看到的是"在线看这边封面全白"。
/// 所以这里不能再写死一张表，要跟着注册表走。
pub(super) fn allowed_host(url: &str) -> bool {
    let Some(host) = host_of(url) else {
        return false;
    };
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
