import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');

function loadGuard(overrides = {}) {
  const noop = () => {};
  const ctx = {
    URL,
    AbortSignal,
    Uint8Array,
    TextDecoder,
    btoa,
    console,
    fetch: async () => { throw new Error('not used'); },
    ...overrides,
    chrome: {
      runtime: {
        onInstalled: { addListener: noop },
        onStartup: { addListener: noop },
        onMessage: { addListener: noop },
      },
      storage: { local: { get: async () => ({ allowedOrigins: [], allowedTargetHosts: [] }), set: async () => {} } },
      scripting: {},
      declarativeNetRequest: {},
      ...(overrides.chrome || {}),
    },
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  ctx.importScripts = (f) => {
    const code = fs.readFileSync(path.join(ROOT, 'extension', f), 'utf8');
    vm.runInContext(code, ctx, { filename: f });
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\n;Object.assign(globalThis, { __isPublicHttpUrl: isPublicHttpUrl, __isOriginAllowedSync: isOriginAllowedSync, __checkTargetAllowedSync: checkTargetAllowedSync, __readBodyWithLimit: readBodyWithLimit, __isOriginAllowed: isOriginAllowed });', ctx);
  return ctx;
}

function loadOnlyGuard() {
  return loadGuard(). __isPublicHttpUrl;
}

test('extension SSRF guard rejects loopback/private/reserved destinations', () => {
  const ok = loadOnlyGuard();
  const rejected = [
    'http://localhost/',
    'http://localhost./',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0.0.0.0/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://192.168.1.1/',
    'http://169.254.169.254/',
    'http://100.64.0.1/',
    'http://100.127.255.254/',
    'http://[::]/',
    'http://[::1]/',
    'http://[0:0:0:0:0:0:0:1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[fe80::1]/',
    'http://[febf::1]/',
    'http://printer.local/',
    'http://service.internal/',
    'file:///C:/Windows/win.ini',
    'ftp://example.com/',
  ];
  for (const u of rejected) {
    assert.equal(ok(u), false, `expected rejected: ${u}`);
  }
});

test('extension SSRF guard allows public http(s) destinations', () => {
  const ok = loadOnlyGuard();
  for (const u of [
    'https://api.bgm.tv/v0/subjects/1',
    'https://lain.bgm.tv/pic/cover/l/a/b/c.jpg',
    'https://cdn.jsdelivr.net/npm/bangumi-data@0.3/dist/data.json',
    'http://8.8.8.8/',
    'https://100.63.255.255/',
    'https://[2001:4860:4860::8888]/',
  ]) {
    assert.equal(ok(u), true, `expected allowed: ${u}`);
  }
});

test('extension origin allowlist only allows pages.dev, loopback :8790 and explicit user origins', async () => {
  const g = loadGuard();
  assert.equal(g.__isOriginAllowedSync('https://manganest-web.pages.dev', []), true);
  assert.equal(g.__isOriginAllowedSync('http://127.0.0.1:8790', []), true);
  assert.equal(g.__isOriginAllowedSync('http://localhost:8790', []), true);
  assert.equal(g.__isOriginAllowedSync('http://127.0.0.1:9999', []), false, 'arbitrary local ports must not be trusted');
  assert.equal(g.__isOriginAllowedSync('http://localhost:5173', []), false);
  assert.equal(g.__isOriginAllowedSync('http://127.0.0.1:5173', ['http://127.0.0.1:5173']), true, 'user-added origin with port is allowed');
  const customOnly = loadGuard({
    chrome: { storage: { local: { get: async () => ({ allowedOrigins: ['http://127.0.0.1:4321'] }), set: async () => {} } } },
  });
  assert.equal(await customOnly.__isOriginAllowed('http://127.0.0.1:4321'), true);
  assert.equal(await customOnly.__isOriginAllowed('http://127.0.0.1:4322'), false);
});

test('manifest.json does not inject content script into wildcard localhost ports', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'));
  const staticMatches = m.content_scripts.flatMap((c) => c.matches || []);
  assert.deepEqual(staticMatches, ['https://manganest-web.pages.dev/*']);
});

test('extension target allowlist covers seeds, blocks arbitrary targets & rebinding suffixes, caps response bytes', async () => {
  const g = loadGuard();
  assert.equal(g.__checkTargetAllowedSync('https://api.copy-manga.com/comics', 'GET', []).ok, true);
  assert.equal(g.__checkTargetAllowedSync('https://lain.bgm.tv/pic/a.jpg', 'GET', []).ok, true);
  assert.equal(g.__checkTargetAllowedSync('https://my-cdn-other.example/vid/1.m3u8', 'GET', []).ok, true, 'HLS playlist media capability allowed');
  const mediaHtml = g.__checkTargetAllowedSync('https://my-cdn-other.example/vid/1.ts', 'POST', []);
  assert.equal(mediaHtml.ok, false, 'media capability is GET-only');
  assert.equal(g.__checkTargetAllowedSync('https://untrusted.example.com/page', 'GET', []).ok, false);
  assert.equal(g.__checkTargetAllowedSync('https://untrusted.example.com/page', 'GET', ['untrusted.example.com']).ok, true);
  assert.equal(g.__checkTargetAllowedSync('http://foo.127.0.0.1.nip.io/', 'GET', []).ok, false);
  assert.equal(g.__checkTargetAllowedSync('http://something.sslip.io/', 'GET', []).ok, false);

  // target-allowlist.js must stay in parity with proxy-policy SOURCE_HOST_SUFFIXES
  const { SOURCE_HOST_SUFFIXES } = await import('../functions/_shared/proxy-policy.js');
  const extList = fs.readFileSync(path.join(ROOT, 'extension/target-allowlist.js'), 'utf8');
  for (const s of SOURCE_HOST_SUFFIXES) {
    assert.ok(extList.includes('"' + s + '"'), `extension target-allowlist missing ${s}`);
  }

  const big = new Response(new Uint8Array(1024 * 1024), { status: 200 });
  await assert.rejects(() => g.__readBodyWithLimit(big, 512 * 1024), /体量上限/);
  const small = new Response(new Uint8Array(1024), { status: 200 });
  assert.equal((await g.__readBodyWithLimit(small, 2048)).byteLength, 1024);
});
