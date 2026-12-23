#!/usr/bin/env node
/**
 * 把动态漫画源的受信域名同步进 Cloudflare KV（PROXY_ALLOW_KV_KEY = proxy:allowed-hosts）。
 * 只由站长侧执行（本地 wrangler 登录态，或 GitHub Actions 配好 CLOUDFLARE_API_TOKEN）；
 * /api/proxy 只读该键，不开放任何公网写入白名单的接口。
 *
 * 用法：
 *   node tools/sync_proxy_allowlist.mjs --print   # 只采集并打印，不写远端
 *   node tools/sync_proxy_allowlist.mjs --kv      # 采集并写入 wrangler.toml 的 SITE_DEFAULTS KV
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PROXY_ALLOW_KV_KEY = 'proxy:allowed-hosts';
const JM_FALLBACK_SERVERS = ['www.cdnsha.org', 'www.cdnntr.cc', 'www.cdntwice.org', 'www.cdnaspa.cc'];
const JM_NEWSVR_URL = 'https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt';
const JM_DOMAIN_SECRET = 'diosfjckwpqpdfjkvnqQjsik';
const JM_API_SECRET = '185Hcomic3PAPP7R';
const JM_VERSION = '2.0.16';

function aesEcbDecrypt(b64, secret) {
  const md5Hex = crypto.createHash('md5').update(String(secret), 'utf8').digest('hex');
  const decipher = crypto.createDecipheriv('aes-256-ecb', Buffer.from(md5Hex, 'utf8'), null);
  const buf = Buffer.concat([decipher.update(Buffer.from(b64, 'base64')), decipher.final()]);
  const text = buf.toString('utf8');
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('解密结果不是 JSON');
  return JSON.parse(text.slice(s, e + 1));
}

function jmHeaders() {
  const time = Math.floor(Date.now() / 1000);
  return {
    token: crypto.createHash('md5').update(`${time}18comicAPPContent`, 'utf8').digest('hex'),
    tokenparam: `${time},${JM_VERSION}`,
    'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    Origin: 'https://localhost',
    Referer: 'https://localhost/',
    'X-Requested-With': 'com.example.app',
  };
}

async function fetchText(fetchImpl, url, headers = {}, timeoutMs = 12000) {
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  return res.text();
}

export async function collectDynamicProxyHosts(fetchImpl = globalThis.fetch) {
  const hosts = new Set();
  const notes = [];

  let servers = JM_FALLBACK_SERVERS.slice();
  try {
    const raw = await fetchText(fetchImpl, JM_NEWSVR_URL);
    const doc = aesEcbDecrypt(raw.trim(), JM_DOMAIN_SECRET);
    if (Array.isArray(doc.Server) && doc.Server.length) {
      servers = Array.from(new Set(doc.Server.concat(doc.Setting || []).map((s) => String(s).trim()))).filter(Boolean);
    }
  } catch (e) {
    notes.push(`JM 线路包拉取失败，使用内置兜底：${e.message}`);
  }
  for (const h of servers) hosts.add(String(h).toLowerCase());

  // JM 图片分流域名由可达线路的 /setting 下发。
  let imgHost = '';
  for (const srv of servers.slice(0, 5)) {
    try {
      const time = Math.floor(Date.now() / 1000);
      const res = await fetchImpl(`https://${srv}/setting?app_img_shunt=1&express=`, {
        headers: jmHeaders(), signal: AbortSignal.timeout(10000),
      });
      const json = JSON.parse(await res.text());
      if (typeof json.data !== 'string') continue;
      const doc = aesEcbDecrypt(json.data, `${time}${JM_API_SECRET}`);
      if (doc && doc.img_host) {
        imgHost = new URL(doc.img_host).hostname.toLowerCase();
        break;
      }
    } catch { /* 换下一条线路 */ }
  }
  if (imgHost) hosts.add(imgHost);
  else notes.push('未取到 JM 当前 img_host（已保留种子默认 jmapinodeudzn.net）');

  try {
    const html = await fetchText(fetchImpl, 'https://wn01.link/', {}, 10000);
    for (const m of html.matchAll(/href=["']https?:\/\/([^/"']+)/gi)) {
      const h = String(m[1] || '').toLowerCase().replace(/:\d+$/, '');
      if (h && h.includes('.') && !h.includes('wn01.link') && !h.includes('google.cn') && !h.includes('cdn-cgi')) {
        hosts.add(h);
      }
    }
  } catch (e) {
    notes.push(`WNACG 导航页暂不可达（保留 wn01.link 与自定义域白名单）：${e.message}`);
  }

  return { hosts: Array.from(hosts).sort(), notes, servers: servers.slice(0, 4), imgHost };
}

function readKvNamespaceId() {
  const toml = fs.readFileSync(path.join(ROOT, 'webapp', 'wrangler.toml'), 'utf8');
  const m = toml.match(/\[\[kv_namespaces\]\][\s\S]*?id\s*=\s*"([^"]+)"/);
  if (!m) throw new Error('webapp/wrangler.toml 未配置 SITE_DEFAULTS KV namespace id');
  return m[1];
}

function writeToKv(doc) {
  const nsId = readKvNamespaceId();
  const tmp = path.join(os.tmpdir(), `mh-proxy-allow-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify(doc), 'utf8');
  try {
    const env = { ...process.env };
    execFileSync('npx', ['--yes', 'wrangler', 'kv', 'key', 'put', PROXY_ALLOW_KV_KEY,
      '--namespace-id', nsId, '--remote', '--path', tmp], {
      stdio: 'inherit', shell: process.platform === 'win32', cwd: path.join(ROOT, 'webapp'), env,
    });
  } finally {
    try { fs.unlinkSync(tmp); } catch { }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  collectDynamicProxyHosts().then((r) => {
    for (const n of r.notes) console.warn('[sync-proxy] ' + n);
    const doc = { updatedAt: new Date().toISOString(), hosts: r.hosts };
    console.log(`[sync-proxy] 采集到 ${r.hosts.length} 个动态域名：${r.hosts.join(', ')}`);
    if (args.includes('--kv')) {
      writeToKv(doc);
      console.log(`[sync-proxy] 已写入 KV 键 ${PROXY_ALLOW_KV_KEY}`);
    }
  }).catch((e) => { console.error(e); process.exit(1); });
}
