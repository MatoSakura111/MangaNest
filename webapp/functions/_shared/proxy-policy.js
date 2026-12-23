/**
 * /api/proxy 目标域与缓存策略唯一真源。
 * 允许目标 = 静态种子/在线看/Bangumi 域名 + KV 受信同步白名单（tools/sync_proxy_allowlist.mjs
 * 定期同步 JM 动态线路/图片域与导航页域名写入）+ 站长环境变量 PROXY_EXTRA_HOSTS。
 * 非白名单域名：仅放行 HLS 媒体能力（m3u8/ts/m4s/mp4/aac 与 .key），且响应必须是媒体/二进制。
 */

export const PROXY_ALLOW_KV_KEY = 'proxy:allowed-hosts';

export const PUBLIC_BGM_HOSTS = new Set([
  'lain.bgm.tv',
  'bgm.tv',
  'chii.in',
  'api.bgm.tv',
  'bgmapi.anibt.net',
  'bgmimg.anibt.net',
  'cdn.jsdelivr.net',
  'api.gamer.com.tw',
]);

export const PUBLIC_IMG_HOSTS = new Set([
  ...PUBLIC_BGM_HOSTS,
  'girigirilove.com', 'akianime.cc', 'rrcdnbf5.com', 'anime7.top',
  'dcc3.com', 'yzzyimg.online', 'yzzy33-play.vip',
]);

export const SOURCE_HOST_SUFFIXES = [
  // Bangumi
  'bgm.tv', 'chii.in', 'anibt.net', 'api.gamer.com.tw', 'cdn.jsdelivr.net',
  // 在线看 5 站（onsrc_sites.json 的 base/api/cover_hosts）
  'girigirilove.com', 'akianime.cc', 'rrcdnbf5.com', 'anime7.top',
  'dcc3.com', 'yzzyimg.online', 'yzzy33-play.vip', 'agedm.io',
  // 漫画源种子固定域名（desktop/online_seed/*.js）
  'zaimanhua.com', 'copy-manga.com', 'copy2000.online', 'copy20.com', 'komiic.com', 'baozimh.com',
  'picacomic.com', 'manhuabika.com', 'biccam.com', 'nhentai.net', 'e-hentai.org', 'exhentai.org',
  'mangadex.org', 'creative-comic.tw', 'jmapinodeudzn.net', 'comicknew.pictures', 'comick.art',
  'manhuagui.com', 'mhgui.com', 'wszwhg.net', 'h-comic.com', 'h-comic.link', 'hitomi.la',
  'tvc-16.science', 'happymh.com', 'ykmh.net', 'mwuu.cc', 'mycomic.com', 'mhttu.cc',
  'shonenjumpplus.com', 'wn01.link', 'ikanwzd.cc', 'ikmmh.com', 'jjmh.cc', 'jjmh.top',
  'jjmhw1.top', 'manga2026.com', 'manhuaren.com', 'mxshm.top', 'wzd1.cc', 'wzdhm1.cc',
  'amh1234.com', '18mh.org', 'godamh.com', 'bzmgcn.com', 'wnacg.com', 'wnacg.org',
  'rup4a04-c02.tos-cn-hongkong.bytepluses.com',
  // JM 官方线路表拉取前的内置兜底与最近已知线路快照（动态轮换由 KV 同步覆盖）
  'cdnsha.org', 'cdnntr.cc', 'cdntwice.org', 'cdnaspa.cc',
  'cdnbtd.net', 'cdnutc.cc', 'cdngwc.net', 'cdngwc.club', 'cdnbtd.me',
  'jmdanjonproxy.xyz',
];

export function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export function hostMatchesSuffix(hostname, suffix) {
  const h = normalizeHost(hostname);
  const s = normalizeHost(suffix);
  return !!h && !!s && (h === s || h.endsWith('.' + s));
}

export function isPublicImgHost(hostname) {
  const h = normalizeHost(hostname);
  return PUBLIC_IMG_HOSTS.has(h)
    || hostMatchesSuffix(h, 'b-cdn.net') || hostMatchesSuffix(h, 'baidu.com');
}

function cleanSuffixList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeHost).filter((s) => s.includes('.') && !/\s/.test(s)).slice(0, 5000);
}

export function buildProxyAllowlist(env, kvDoc) {
  const fromEnv = String((env && env.PROXY_EXTRA_HOSTS) || '')
    .split(/[\s,;]+/).map(normalizeHost).filter((s) => s.includes('.'));
  const fromKv = cleanSuffixList(kvDoc && Array.isArray(kvDoc.hosts) ? kvDoc.hosts : []);
  return { suffixes: SOURCE_HOST_SUFFIXES.concat(fromEnv, fromKv) };
}

let memoKvDoc = null;
let memoAt = 0;

export async function loadProxyAllowlist(env) {
  const now = Date.now();
  if (memoKvDoc === null || now - memoAt >= 120 * 1000) {
    let doc = null;
    const kv = env && env.SITE_DEFAULTS;
    if (kv && typeof kv.get === 'function') {
      try {
        doc = await kv.get(PROXY_ALLOW_KV_KEY, { type: 'json', cacheTtl: 300 });
      } catch { doc = null; }
    }
    memoKvDoc = doc || { hosts: [] };
    memoAt = now;
  }
  return buildProxyAllowlist(env, memoKvDoc);
}

export function isKnownSourceHost(hostname, allow) {
  const h = normalizeHost(hostname);
  if (!h) return false;
  const suffixes = (allow && allow.suffixes) || SOURCE_HOST_SUFFIXES;
  for (const s of suffixes) {
    if (hostMatchesSuffix(h, s)) return true;
  }
  return false;
}

export function isPlaylistPath(pathname) {
  return /\.m3u8$/i.test(String(pathname || ''));
}

export function isMediaSegmentPath(pathname) {
  // 不含 .key：密钥走独立的短键路径与零缓存策略。
  return /\.(?:ts|m4s|mp4|aac)$/i.test(String(pathname || ''));
}

export function isKeyPath(pathname) {
  return /\.key$/i.test(String(pathname || ''));
}

export function checkProxyTarget(parsed, method, allow) {
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return { ok: false, mediaOnly: false };
  }
  if (isKnownSourceHost(parsed.hostname, allow)) return { ok: true, mediaOnly: false };
  if (method === 'GET' && isPublicImgHost(parsed.hostname)) return { ok: true, mediaOnly: false };
  if (method === 'GET' && (isPlaylistPath(parsed.pathname) || isMediaSegmentPath(parsed.pathname) || isKeyPath(parsed.pathname))) {
    return { ok: true, mediaOnly: true };
  }
  return { ok: false, mediaOnly: false };
}

export function isAllowedMediaResponse(pathname, contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!ct) return true;
  if (isKeyPath(pathname)) {
    return ct === 'application/octet-stream' || ct === 'binary/octet-stream';
  }
  if (/^(?:video|audio)\//.test(ct)) return true;
  return ct === 'application/octet-stream'
    || ct === 'binary/octet-stream'
    || ct === 'application/vnd.apple.mpegurl'
    || ct === 'application/x-mpegurl'
    || ct === 'audio/mpegurl';
}
