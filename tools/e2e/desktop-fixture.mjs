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

// Minimal valid 1x1 JPEG
const TINY_JPG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64'
);

function findMhServer() {
  const candidates = [
    process.env.MANGANEST_SERVER_BIN,
    path.join(ROOT, 'desktop', 'target', 'x86_64-pc-windows-gnu', 'debug', 'mh-server.exe'),
    path.join(ROOT, 'desktop', 'target', 'x86_64-pc-windows-gnu', 'release', 'mh-server.exe'),
    path.join(ROOT, 'desktop', 'target', 'debug', 'mh-server.exe'),
    path.join(ROOT, 'desktop', 'target', 'release', 'mh-server.exe'),
  ].filter(Boolean);
  const existing = candidates.filter((p) => fs.existsSync(p));
  if (!existing.length) return null;
  return existing.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function evalJs(cdp, expression) {
  const res = await cdp('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
    throw new Error(desc || JSON.stringify(res.exceptionDetails));
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw lastErr || new Error('waitFor timeout');
}

function makeFixture(tmpDir) {
  const mangaRoot = path.join(tmpDir, 'manga');
  const dataDir = path.join(tmpDir, 'data');
  const outDir = path.join(tmpDir, 'out');
  const dlRoot = path.join(tmpDir, 'dl');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(dlRoot, { recursive: true });

  const seriesDir = path.join(mangaRoot, '测试合集');
  for (const vol of ['第01卷', '第02卷', '第03卷']) {
    const vd = path.join(seriesDir, vol);
    fs.mkdirSync(vd, { recursive: true });
    fs.writeFileSync(path.join(vd, '001.jpg'), TINY_JPG);
    fs.writeFileSync(path.join(vd, '002.jpg'), TINY_JPG);
  }

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    mangaRoot,
    downloadRoot: dlRoot,
    scanOnStart: false,
  }));

  return { mangaRoot, dataDir, outDir };
}

async function main() {
  const bin = findMhServer();
  if (!bin) {
    const msg = '[e2e] SKIP desktop-fixture.mjs: mh-server.exe not built (run cargo build -p mh-server --bin mh-server)';
    if (process.argv.includes('--allow-skip')) {
      console.log(msg);
      return;
    }
    console.error(msg);
    process.exitCode = 2;
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-e2e-desk-'));
  const { dataDir, outDir } = makeFixture(tmpDir);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const srvProc = spawn(bin, ['--web', WEB_DIR, '--data', dataDir, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvLogs = '';
  srvProc.stdout.on('data', (d) => { srvLogs += d.toString(); });
  srvProc.stderr.on('data', (d) => { srvLogs += d.toString(); });

  let edge = null;
  try {
    await waitFor(async () => {
      try {
        const r = await fetch(`${baseUrl}/api/version`);
        return r.ok;
      } catch {
        return false;
      }
    }, 15000, 150);

    // Scan fixture mangaRoot (GET /api/library 非 swr 会同步刷新扫描)
    const scanRes = await fetch(`${baseUrl}/api/library`);
    assert.ok(scanRes.ok, 'GET /api/library failed');

    const lib = await (await fetch(`${baseUrl}/api/library`)).json();
    const books = (lib.books || []).filter((b) => String(b.title || '').includes('第0'));
    assert.equal(books.length, 3, `Expected 3 fixture volumes, got ${books.length}`);
    console.log('[e2e] 1. Isolated mh-server + 3-volume fixture scan ok');

    // Open in Edge CDP and test download modal geometry invariants
    edge = await launchEdge({ headless: true });
    const { cdp, on, screenshot } = edge;
    const consoleErrors = [];
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    on('Runtime.exceptionThrown', (p) => consoleErrors.push(p.exceptionDetails?.text || 'exception'));
    on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const msg = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(msg || 'console.error');
      }
    });

    await cdp('Page.navigate', { url: baseUrl });
    await waitFor(() => evalJs(cdp, 'typeof BATCH !== "undefined" && typeof BATCH.openDownload === "function" && typeof LIB !== "undefined" && Array.isArray(LIB.books) && LIB.books.length === 3'));

    // 1.5. 真跑页面 loadConfig()（boot.js 会 catch 后弹 toast，无 exception 无 console.error，必须显式抓出）
    console.log('[e2e] 1.5 boot loadConfig() / 启动无异常 toast / 阅读器菜单紧凑统一检查');
    const hasLoadConfig = await evalJs(cdp, 'typeof loadConfig === "function"');
    if (!hasLoadConfig) {
      throw new Error('boot loadConfig() 运行失败: typeof loadConfig !== "function"');
    }
    try {
      await evalJs(cdp, 'loadConfig().then(() => true)');
    } catch (e) {
      throw new Error('boot loadConfig() 运行失败: ' + (e && e.message || e));
    }
    const toastTxt = await evalJs(cdp, `Array.from(document.querySelectorAll('#toast, .toast, [id*="toast"]')).map(e => e.textContent || '').join(' | ')`);
    assert.ok(!/初始化失败|is not defined/.test(toastTxt), '启动出现异常 toast: ' + toastTxt);
    assert.equal(await evalJs(cdp, 'document.getElementById("libGenMissing") ? document.getElementById("libGenMissing").hidden : true'), true);
    const menuRes = await evalJs(cdp, `(() => {
      let m = document.getElementById('readerMenu');
      let temp = false;
      if (!m) { m = document.createElement('div'); m.id = 'readerMenu'; m.hidden = true; document.body.appendChild(m); temp = true; }
      readerBuildMenu();
      m.hidden = false;
      const prevW = m.style.width; m.style.width = '284px';
      const h = m.getBoundingClientRect().height || m.scrollHeight;
      const hasWide = !!m.querySelector('.rmode-wide');
      const ids = ['readerEnhToggle', 'readerMaxToggle', 'readerJumpBtn', 'readerShortcutsBtn'];
      const clsOk = ids.every((id) => { const b = document.getElementById(id); return !!b && b.classList.contains('rmode') && !b.classList.contains('rmenu-btn'); });
      const dotsInMenu = m.querySelectorAll('.rbgdot').length;
      m.style.width = prevW; m.hidden = true;
      if (temp) m.remove();
      return { h, hasWide, clsOk, dotsInMenu };
    })()`);
    assert.ok(menuRes.h > 0 && menuRes.h <= 420, '阅读器菜单高度异常: ' + menuRes.h); /* 含自动阅读开关+速度档共 5 组控件 */
    assert.equal(menuRes.hasWide, false, '阅读器菜单不应含 .rmode-wide');
    assert.equal(menuRes.clsOk, true, '阅读器菜单按钮 class 未统一为 .rmode');
    assert.equal(menuRes.dotsInMenu, 6, '阅读器菜单背景色点数量应为 6');
    console.log('[e2e] 1.5 boot loadConfig() / 启动无异常 toast / 阅读器菜单紧凑统一 ok');

    const geomRes = await evalJs(cdp, `(async () => {
      const books = LIB.books.slice().sort((a, b) => a.title.localeCompare(b.title));
      BATCH.openDownload(books, '测试合集');
      await new Promise((r) => setTimeout(r, 250));
      const box = document.querySelector('.modal.dlm .dlm-box');
      if (!box) return { error: 'Missing .dlm-box' };
      const rect0 = box.getBoundingClientRect();
      const vols = document.querySelectorAll('#dlmVols .dlm-vol').length;

      document.querySelector('.modal.dlm [data-a="none"]').click();
      await new Promise((r) => setTimeout(r, 50));
      const rectNone = box.getBoundingClientRect();

      document.querySelector('.modal.dlm [data-a="all"]').click();
      await new Promise((r) => setTimeout(r, 50));
      const cbs = document.querySelectorAll('#dlmVols input[type="checkbox"]');
      if (cbs[2]) cbs[2].click();
      await new Promise((r) => setTimeout(r, 50));

      const mergeBtn = document.querySelector('#dlModeSeg button[data-mode="merge"]');
      if (mergeBtn) mergeBtn.click();
      await new Promise((r) => setTimeout(r, 100));
      const rectMerge = box.getBoundingClientRect();

      const pdfDesc = document.querySelector('.modal.dlm [data-f="pdf"] .dlm-fmt-d')?.textContent || '';
      const folderDesc = document.querySelector('.modal.dlm [data-f="folder"] .dlm-fmt-d')?.textContent || '';
      document.querySelector('.modal.dlm [data-a="close"]').click();
      return {
        vols,
        pdfDesc,
        folderDesc,
        r0: { l: rect0.left, t: rect0.top, w: rect0.width, h: rect0.height },
        rNone: { l: rectNone.left, t: rectNone.top, w: rectNone.width, h: rectNone.height },
        rMerge: { l: rectMerge.left, t: rectMerge.top, w: rectMerge.width, h: rectMerge.height },
      };
    })()`);

    assert.equal(geomRes.error, undefined, geomRes.error || '');
    assert.equal(geomRes.vols, 3, 'Download modal should list 3 volumes');
    assert.equal(geomRes.pdfDesc, '合并成一个 PDF');
    assert.equal(geomRes.folderDesc, '合并成一个文件夹');
    for (const key of ['l', 't', 'w', 'h']) {
      assert.ok(Math.abs(geomRes.r0[key] - geomRes.rNone[key]) <= 1, `Geometry drift on none (${key}): ${geomRes.r0[key]} vs ${geomRes.rNone[key]}`);
      assert.ok(Math.abs(geomRes.r0[key] - geomRes.rMerge[key]) <= 1, `Geometry drift on merge (${key}): ${geomRes.r0[key]} vs ${geomRes.rMerge[key]}`);
    }
    console.log('[e2e] 2. Download modal geometry invariants ok (<=1px drift)');

    // 3. Merged PDF, ZIP, and Folder output verification
    const ids = books.slice(0, 2).map((b) => b.id);
    for (const [format, ext] of [['pdf', '.pdf'], ['zip', '.zip'], ['folder', '']]) {
      const dlRes = await fetch(`${baseUrl}/api/library/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids,
          format,
          dest: outDir,
          perBook: false,
          merge: true,
          name: '测试合集',
        }),
      });
      assert.ok(dlRes.ok, `POST /api/library/download (${format}) failed`);
      const dlJson = await dlRes.json();
      assert.equal(dlJson.ok, true, `download (${format}) returned error: ${dlJson.error || JSON.stringify(dlJson)}`);
      await new Promise((r) => setTimeout(r, 150));
      let lastSt = null;
      await waitFor(async () => {
        lastSt = await (await fetch(`${baseUrl}/api/status`)).json();
        return !lastSt.download?.running;
      }, 10000);
      console.log(`[e2e] download (${format}) done:`, lastSt?.download?.message || '', 'files:', fs.readdirSync(outDir));
    }

    const leftovers = fs.readdirSync(outDir).filter((n) => n.endsWith('.part'));
    assert.equal(leftovers.length, 0, `Unexpected .part residue: ${leftovers.join(', ')}`);

    const pdfPath = path.join(outDir, '测试合集.pdf');
    assert.ok(fs.existsSync(pdfPath), 'Merged PDF should exist');
    const pdfBuf = fs.readFileSync(pdfPath);
    assert.ok(pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-', 'Merged PDF must start with %PDF-');
    assert.ok(pdfBuf.toString('ascii').trimEnd().endsWith('%%EOF'), 'Merged PDF must end with %%EOF');

    const zipPath = path.join(outDir, '测试合集.zip');
    assert.ok(fs.existsSync(zipPath), 'Merged ZIP should exist');
    const zipBuf = fs.readFileSync(zipPath);
    assert.equal(zipBuf[0], 0x50);
    assert.equal(zipBuf[1], 0x4b);

    const folderPath = path.join(outDir, '测试合集');
    assert.ok(fs.existsSync(folderPath), 'Merged folder should exist');
    const folderFiles = fs.readdirSync(folderPath);
    assert.equal(folderFiles.length, 4, `Merged folder should have 4 pages (2 vols x 2 pages), got ${folderFiles.length}`);

    console.log('[e2e] 3. Merged PDF / ZIP / Folder output ok');

    // 4. Manga reader flow: open, turn page, reload, verify persisted progress
    const targetBook = books.slice().sort((a, b) => a.title.localeCompare(b.title))[0];
    await evalJs(cdp, `(() => {
      localStorage.setItem('readerMode', 'single');
      return readerOpen(${JSON.stringify(targetBook.id)});
    })()`);
    await waitFor(() => evalJs(cdp, `(() => {
      const layer = document.getElementById('readerLayer');
      const pos = document.getElementById('readerPos');
      return Boolean(layer && layer.style.display === 'flex' && readerState && readerState.open && !readerState.loading && pos && pos.textContent.trim() === '1 / 2');
    })()`));

    await evalJs(cdp, `(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    })()`);
    await waitFor(() => evalJs(cdp, `(() => {
      const pos = document.getElementById('readerPos');
      return Boolean(pos && pos.textContent.trim() === '2 / 2' && readerState.cur === 1);
    })()`));

    // Wait for debounced /api/progress write before reloading
    await waitFor(async () => {
      const prog = await (await fetch(`${baseUrl}/api/progress`)).json();
      return prog?.progress?.[targetBook.id]?.page === 1;
    }, 10000);

    await evalJs(cdp, 'document.getElementById("readerClose")?.click()');
    await waitFor(() => evalJs(cdp, '!(typeof readerState !== "undefined" && readerState && readerState.open)'));

    await evalJs(cdp, 'window.__preReloadSentinel = 1');
    await cdp('Page.reload', { ignoreCache: true });
    await waitFor(() => evalJs(cdp, '!window.__preReloadSentinel && typeof readerOpen === "function" && typeof LIB !== "undefined" && Array.isArray(LIB.books) && LIB.books.length === 3'));
    await evalJs(cdp, `readerOpen(${JSON.stringify(targetBook.id)})`);
    await waitFor(() => evalJs(cdp, `(() => {
      const layer = document.getElementById('readerLayer');
      const pos = document.getElementById('readerPos');
      return Boolean(layer && layer.style.display === 'flex' && readerState && readerState.open && !readerState.loading && pos && pos.textContent.trim() === '2 / 2');
    })()`));
    console.log('[e2e] 4. Manga reader open, turn page, reload & progress persistence ok');

    // 5. Reader Home/End, shortcut modal scope/focus trap, and offline lib health modal
    await evalJs(cdp, `(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    })()`);
    await waitFor(() => evalJs(cdp, 'document.getElementById("readerPos")?.textContent?.trim() === "1 / 2" && readerState.cur === 0'));

    await evalJs(cdp, `(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    })()`);
    await waitFor(() => evalJs(cdp, 'document.getElementById("readerPos")?.textContent?.trim() === "2 / 2" && readerState.cur === 1'));

    const scRes = await evalJs(cdp, `(async () => {
      const anchor = document.getElementById('readerMenuBtn');
      anchor.focus();
      anchor.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 80));
      const modal = document.getElementById('shortcutModal');
      if (!modal) return { error: 'Missing #shortcutModal' };
      const stateOpen = {
        hidden: modal.hidden,
        role: modal.getAttribute('role'),
        ariaModal: modal.getAttribute('aria-modal'),
        readerOn: Boolean(modal.querySelector('.sc-col[data-sc-scope="reader"]')?.classList.contains('on')),
        libOn: Boolean(modal.querySelector('.sc-col[data-sc-scope="lib"]')?.classList.contains('on')),
        playerOn: Boolean(modal.querySelector('.sc-col[data-sc-scope="player"]')?.classList.contains('on')),
        focusInsideModal: modal.contains(document.activeElement),
      };
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 250));
      const layer = document.getElementById('readerLayer');
      return {
        stateOpen,
        hiddenAfterEsc: modal.hidden,
        readerStillOpen: Boolean(layer && layer.style.display === 'flex' && readerState && readerState.open),
        focusRestored: document.activeElement === anchor,
      };
    })()`);
    assert.equal(scRes.error, undefined, scRes.error || '');
    assert.equal(scRes.stateOpen.hidden, false, '#shortcutModal should open on ?');
    assert.equal(scRes.stateOpen.role, 'dialog', '#shortcutModal must have role="dialog"');
    assert.equal(scRes.stateOpen.ariaModal, 'true', '#shortcutModal must have aria-modal="true"');
    assert.equal(scRes.stateOpen.readerOn, true, 'Reader shortcut column should be active inside reader');
    assert.equal(scRes.stateOpen.libOn, false, 'Library shortcut column should not be active inside reader');
    assert.equal(scRes.stateOpen.playerOn, false, 'Player shortcut column should not be active inside reader');
    assert.equal(scRes.stateOpen.focusInsideModal, true, 'Focus should move into #shortcutModal when opened');
    assert.equal(scRes.hiddenAfterEsc, true, 'Esc should close #shortcutModal');
    assert.equal(scRes.readerStillOpen, true, 'Esc should close #shortcutModal without closing reader');
    assert.equal(scRes.focusRestored, true, 'Esc should restore focus to the element active before opening #shortcutModal');

    await evalJs(cdp, 'document.getElementById("readerClose")?.click()');
    await waitFor(() => evalJs(cdp, '!(typeof readerState !== "undefined" && readerState && readerState.open)'));

    const lhRes = await evalJs(cdp, `(async () => {
      const btn = document.getElementById('libMoreBtn');
      if (!btn) return { error: 'Missing #libMoreBtn' };
      btn.click();
      await new Promise((r) => setTimeout(r, 180));
      const item = document.querySelector('[data-a="health"]');
      if (!item) return { error: 'Missing health entry in more menu' };
      item.click();
      await new Promise((r) => setTimeout(r, 180));
      const modal = document.querySelector('.modal.libhealth');
      if (!modal) return { error: 'Offline library health modal did not open' };
      const closeBtn = modal.querySelector('button[aria-label="关闭"]');
      if (!closeBtn) return { error: 'Missing close button in library health modal' };
      closeBtn.click();
      return { clicked: true };
    })()`);
    assert.equal(lhRes.error, undefined, lhRes.error || '');
    await waitFor(() => evalJs(cdp, '!document.querySelector(".modal.libhealth")'), 5000);
    console.log('[e2e] 5. Reader Home/End, shortcut scope/focus trap & libHealthBtn ok');

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`);
    console.log('[e2e] PASS desktop-fixture.mjs');
  } catch (err) {
    if (edge) {
      try { await edge.screenshot(path.join(ARTIFACT_DIR, 'desktop-fixture-fail.png')); } catch { }
    }
    console.error('[e2e] Server logs:\n', srvLogs);
    throw err;
  } finally {
    if (edge) await edge.close();
    const exitP = new Promise((r) => srvProc.once('exit', r));
    try { srvProc.kill(); } catch { }
    await Promise.race([exitP, new Promise((r) => setTimeout(r, 3000))]);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  }
}

main().catch((err) => {
  console.error('[e2e] FAIL desktop-fixture.mjs:', err);
  process.exit(1);
});
