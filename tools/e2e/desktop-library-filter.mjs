import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchEdge } from './cdp-helper.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WEB_DIR = process.env.MANGANEST_WEB_DIR ? path.resolve(process.env.MANGANEST_WEB_DIR) : path.join(ROOT, 'desktop', 'web');
const ARTIFACT_DIR = path.join(ROOT, 'artifacts', 'e2e');
const TINY_JPG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64'
);

function findMhServer() {
  const candidates = [
    process.env.MANGANEST_SERVER_BIN,
    path.join(ROOT, 'desktop', 'target', 'x86_64-pc-windows-gnu', 'release', 'mh-server.exe'),
    path.join(ROOT, 'desktop', 'target', 'x86_64-pc-windows-gnu', 'debug', 'mh-server.exe'),
    path.join(ROOT, 'desktop', 'target', 'release', 'mh-server.exe'),
    path.join(ROOT, 'desktop', 'target', 'debug', 'mh-server.exe'),
  ].filter(Boolean);
  const existing = candidates.filter((p) => fs.existsSync(p));
  if (!existing.length) return null;
  return existing.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

async function evalJs(cdp, expression) {
  const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
    throw new Error(desc || JSON.stringify(res.exceptionDetails));
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw lastErr || new Error('waitFor timeout');
}

function makeFixture(tmpDir) {
  const mangaRoot = path.join(tmpDir, 'manga');
  const dataDir = path.join(tmpDir, 'data');
  const outDir = path.join(tmpDir, 'out');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const writeBookDir = (dir, n) => {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= n; i++) fs.writeFileSync(path.join(dir, `${String(i).padStart(3, '0')}.jpg`), TINY_JPG);
  };
  // 纯爱/书A：已上传到云端（带 pageFiles + 阅读页链接）；纯爱/书B：未上传；根目录散书：根下直属图片文件夹（category 应为 ''）
  writeBookDir(path.join(mangaRoot, '纯爱', '书A'), 3);
  writeBookDir(path.join(mangaRoot, '纯爱', '书B'), 2);
  writeBookDir(path.join(mangaRoot, '根目录散书'), 2);

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    mangaRoot, downloadRoot: outDir, scanOnStart: false,
  }));
  const normKey = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const pathA = path.join(mangaRoot, '纯爱', '书A');
  const recA = {
    path: pathA, title: '书A', store: 'main', kind: 'photo', mode: 'pages',
    uploadedCount: 3, totalCount: 3, partial: false,
    pageFiles: { '1': 'pf1', '2': 'pf2', '3': 'pf3' },
    pages: [{ num: 1, url: 'https://telegra.ph/book-a-12-24', path: 'book-a-12-24', images: 3, title: '书A' }],
  };
  fs.writeFileSync(path.join(dataDir, 'index.json'), JSON.stringify({ books: { [normKey(pathA)]: recA } }));
  return { mangaRoot, dataDir };
}

async function main() {
  const bin = findMhServer();
  if (!bin) throw new Error('mh-server.exe not found');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-e2e-libfilter-'));
  const { dataDir } = makeFixture(tmpDir);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const srv = spawn(bin, ['--web', WEB_DIR, '--data', dataDir, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  srv.stdout.on('data', (d) => { logs += d.toString(); });
  srv.stderr.on('data', (d) => { logs += d.toString(); });

  let edge = null;
  try {
    await waitFor(async () => { try { return (await fetch(`${baseUrl}/api/version`)).ok; } catch { return false; } }, 15000, 150);
    await fetch(`${baseUrl}/api/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await waitFor(async () => !(await (await fetch(`${baseUrl}/api/status`)).json()).running, 10000);

    const lib0 = await (await fetch(`${baseUrl}/api/library?swr=1`)).json();
    assert.equal((lib0.books || []).length, 3, `fixture should have 3 books, got ${(lib0.books || []).length}`);

    edge = await launchEdge({ headless: true });
    const { cdp, on } = edge;
    const consoleErrors = [];
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    on('Runtime.exceptionThrown', (p) => consoleErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception'));
    on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push((p.args || []).map((a) => a.value ?? a.description ?? '').join(' ')); });

    await cdp('Page.navigate', { url: baseUrl });
    await waitFor(() => evalJs(cdp, 'typeof LIB !== "undefined" && Array.isArray(LIB.books) && LIB.books.length === 3 && typeof renderLibrary === "function"'));
    await new Promise((r) => setTimeout(r, 400));

    const res = await evalJs(cdp, `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const errors = [];
      const step = (name, ok, detail) => { if (!ok) errors.push(name + (detail ? ': ' + detail : '')); };
      const qAll = (s) => Array.from(document.querySelectorAll(s));

      // 0. 初始状态：全部范围 3 本；未点亮离线
      step('初始 libOnly.offline 应为 false', !(PREF.libOnly && PREF.libOnly.offline), JSON.stringify(PREF.libOnly));

      // 1. 离线筛选 = 没上传云端（已上传书A不许混进来，悬浮提示也必须是未上传）
      const offBtn = document.querySelector('#rtOnly [data-only="offline"]');
      step('离线按钮存在', !!offBtn);
      step('离线按钮提示口径正确', !!offBtn && /还没上传|未上传/.test(offBtn.getAttribute('data-tipsub') || ''), offBtn && offBtn.getAttribute('data-tipsub'));
      offBtn.click();
      await sleep(120);
      const offVis = LIB.visible();
      step('点亮离线后 PREF.libOnly.offline 为 true 且按钮 .on', PREF.libOnly.offline === true && offBtn.classList.contains('on'));
      step('离线筛选只显示未上传的 2 本（书B、根目录散书），排除已上传的书A', offVis.length === 2 && offVis.every((b) => b.diskOnly === true) && !offVis.some((b) => b.title === '书A'), offVis.map((b) => b.title + ':' + b.diskOnly).join(','));

      // 2. 伪分类不混入：根目录直属书目录「根目录散书」不应成为独立 0 本分类 chip
      const fakeChip = qAll('#rtList .rtchip').find((b) => b.getAttribute('data-uncat') !== '1' && decodeURIComponent(b.dataset.cat || '') === '根目录散书');
      step('根目录直属书目录不产生伪分类 chip', !fakeChip, fakeChip ? fakeChip.outerHTML.slice(0, 120) : '');

      // 3. 在离线筛选仍开着时，每个分类 chip 徽章数字 == 点击后书架实际可见数（含「全部」）
      const snap = qAll('#rtList .rtchip').map((b) => ({ cat: b.dataset.cat || '', uncat: b.getAttribute('data-uncat') === '1' }));
      for (const item of snap) {
        const sel = item.uncat ? '#rtList .rtchip[data-uncat="1"]' : '#rtList .rtchip[data-cat="' + item.cat + '"]';
        const el = document.querySelector(sel);
        if (!el) { errors.push('分类 chip 消失: ' + sel); continue; }
        const n = parseInt((el.querySelector('.rtn') || {}).textContent || '-1', 10);
        el.click();
        await sleep(30);
        if (LIB.visible().length !== n) errors.push('徽章不一致 ' + sel + ' 徽章=' + n + ' 实际=' + LIB.visible().length);
      }

      // 先点「全部」把第 3 步留下的分类状态复位，再关掉离线
      document.querySelector('#rtList .rtchip.all').click();
      await sleep(50);
      offBtn.click();
      await sleep(120);
      step('关闭离线且复位全部后恢复全部 3 本', LIB.category === '' && LIB.visible().length === 3, 'cat=' + LIB.category + ' 实际 ' + LIB.visible().length);
      const uChip = document.querySelector('#rtList .rtchip[data-uncat="1"]');
      step('存在独立未分类 chip', !!uChip);
      if (uChip) {
        uChip.click();
        await sleep(30);
        const onChips = qAll('#rtList .rtchip.on');
        step('未分类筛选 LIB.category 为 ~uncat~ 且只显示无分类书', LIB.category === '~uncat~' && LIB.visible().length === 1 && LIB.visible().every((b) => !(b.category || '')), LIB.category + ' vis=' + LIB.visible().length);
        step('未分类点亮时只有 1 个 .on 且全部按钮不亮', onChips.length === 1 && onChips[0].getAttribute('data-uncat') === '1' && !document.querySelector('#rtList .rtchip.all').classList.contains('on'), 'on 数量=' + onChips.length);
      }
      document.querySelector('#rtList .rtchip.all').click();
      await sleep(30);
      const freshAll = document.querySelector('#rtList .rtchip.all');
      step('点全部后恢复 LIB.category 为空且只亮全部', LIB.category === '' && LIB.visible().length === 3 && freshAll && freshAll.classList.contains('on') && !document.querySelector('#rtList .rtchip[data-uncat="1"]').classList.contains('on'));

      // 5. 已上传书A有阅读页，其余两本未传完，不应出现「补齐阅读页链接」按钮
      const genBtn = document.getElementById('libGenMissing');
      step('补齐阅读页按钮当前应隐藏', !genBtn || genBtn.hidden === true);

      return { errors, libVis: LIB.visible().map((b) => b.title + ':' + b.diskOnly) };
    })()`);

    assert.ok(res && Array.isArray(res.errors), 'eval returned invalid result');
    assert.equal(res.errors.length, 0, `Library filter panel assertions failed:\n  - ${res.errors.join('\n  - ')}`);
    assert.equal(consoleErrors.length, 0, `Unexpected browser errors: ${consoleErrors.join('; ')}`);
    console.log('[e2e-library] PASS 离线=未上传口径 / 分类徽章=点入部数 / 无根书目录伪分类 / 未分类独立于全部');
  } catch (err) {
    if (edge) {
      try { fs.mkdirSync(ARTIFACT_DIR, { recursive: true }); await edge.screenshot(path.join(ARTIFACT_DIR, 'library-filter-fail.png')); } catch { }
    }
    console.error('[e2e-library] server logs tail:\n', logs.slice(-1500));
    throw err;
  } finally {
    if (edge) await edge.close();
    const exitP = new Promise((r) => srv.once('exit', r));
    try { srv.kill(); } catch { }
    await Promise.race([exitP, new Promise((r) => setTimeout(r, 3000))]);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  }
}

main().catch((err) => {
  console.error('[e2e-library] FAIL:', err.message || err);
  process.exit(1);
});
