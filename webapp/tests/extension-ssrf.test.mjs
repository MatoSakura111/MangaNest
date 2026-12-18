import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');

function loadGuard() {
  const noop = () => {};
  const ctx = {
    URL,
    AbortSignal,
    Uint8Array,
    btoa,
    console,
    fetch: async () => { throw new Error('not used'); },
    chrome: {
      runtime: {
        onInstalled: { addListener: noop },
        onStartup: { addListener: noop },
        onMessage: { addListener: noop },
      },
      storage: { local: { get: async () => ({ allowedOrigins: [] }) } },
      scripting: {},
      declarativeNetRequest: {},
    },
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\n;globalThis.__isPublicHttpUrl = isPublicHttpUrl;', ctx);
  return ctx.__isPublicHttpUrl;
}

test('extension SSRF guard rejects loopback/private/reserved destinations', () => {
  const ok = loadGuard();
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
  const ok = loadGuard();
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
