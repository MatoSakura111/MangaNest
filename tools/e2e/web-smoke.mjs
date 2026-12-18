import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchEdge, startStaticServer } from './cdp-helper.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_DIR = path.join(ROOT, 'webapp', 'dist');
const ARTIFACT_DIR = path.join(ROOT, 'artifacts', 'e2e');

async function evalJs(cdp, expression) {
  const res = await cdp('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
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

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing ${DIST_DIR}/index.html. Run tools/build_web.ps1 first.`);
  }

  const srv = await startStaticServer(DIST_DIR);
  const edge = await launchEdge({ headless: true });
  const { cdp, on, screenshot, close } = edge;

  const consoleErrors = [];
  const proxyRequests = [];

  try {
    await cdp('Page.enable');
    await cdp('Network.enable');
    await cdp('Runtime.enable');

    on('Runtime.exceptionThrown', (p) => {
      consoleErrors.push(p.exceptionDetails?.text || 'Runtime exception');
    });
    on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const msg = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(msg || 'console.error');
      }
    });
    on('Network.requestWillBeSent', (p) => {
      if (p.request.url.includes('/api/proxy')) {
        proxyRequests.push(p.request.url);
      }
    });

    // 1. Web startup smoke
    await cdp('Page.navigate', { url: srv.url });
    await waitFor(() => evalJs(cdp, '!!(window.MHWEB && window.MHWEB.virtualApi && window.MHWEB.onlineAnime)'));
    console.log('[e2e] 1. Web startup ok');

    // 2. Discover covers from /prebaked/covers/ with 0 /api/proxy calls
    await evalJs(cdp, `(() => {
      if (typeof gotoTab === 'function') gotoTab('anime');
      const btn = document.getElementById('aniFind');
      if (btn) btn.click();
    })()`);

    const coverResult = await waitFor(async () => {
      return evalJs(cdp, `(() => {
        const imgs = [...document.querySelectorAll('.stripcell img.cvimg, .seascard img.cvimg')];
        if (!imgs.length) return null;
        const okImgs = imgs.filter((img) => img.complete && img.naturalWidth > 0);
        if (okImgs.length < Math.min(4, imgs.length)) return null;
        const allPrebaked = okImgs.every((img) => {
          try { return new URL(img.src).pathname.startsWith('/prebaked/covers/'); } catch { return false; }
        });
        return { total: imgs.length, ok: okImgs.length, allPrebaked };
      })()`);
    }, 15000);
    assert.ok(coverResult.ok >= 4, `Expected >=4 prebaked covers loaded, got ${coverResult.ok}`);
    assert.equal(coverResult.allPrebaked, true, 'All loaded discover covers must come from /prebaked/covers/');
    assert.equal(proxyRequests.length, 0, `Expected 0 /api/proxy requests, got ${proxyRequests.length}`);
    console.log(`[e2e] 2. Discover prebaked covers ok (${coverResult.ok}/${coverResult.total}, 0 proxy calls)`);

    // 3. Danmaku static-first & miss handling
    const dmHitRes = await evalJs(cdp, `(async () => {
      const idxR = await fetch('/prebaked/danmaku/index.json');
      const idx = await idxR.json();
      const firstTitle = Object.keys(idx.alias || {})[0] || '';
      const hitR = await fetch('/api/anime/danmaku?title=' + encodeURIComponent(firstTitle) + '&ep=1');
      const hit = await hitR.json();
      return { firstTitle, hit };
    })()`);
    assert.equal(dmHitRes.hit.ok, true, 'Static danmaku hit should return ok:true');
    assert.match(String(dmHitRes.hit.source || ''), /\(预置\)/, 'Static danmaku source should be (预置)');
    assert.ok(dmHitRes.hit.count > 0, 'Static danmaku hit should have count > 0');
    assert.equal(proxyRequests.length, 0, 'Danmaku static hit should make 0 /api/proxy requests');
    const dmMiss = await evalJs(cdp, `(async () => {
      const missR = await fetch('/api/anime/danmaku?title=' + encodeURIComponent('不存在的番剧xyz_e2e_999') + '&ep=1');
      return missR.json();
    })()`);
    assert.equal(dmMiss.ok, true, 'Missing danmaku title should not throw');
    assert.equal(dmMiss.count, 0, 'Missing danmaku title should return 0 items');
    console.log(`[e2e] 3. Danmaku static-first ok (source=${dmHitRes.hit.source}, count=${dmHitRes.hit.count})`);

    // 4. Settings & appearance persistence across reload
    await evalJs(cdp, `(async () => {
      await fetch('/api/ui_pref', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ libView: 'card' })
      });
      if (typeof look === 'object' && look) {
        look.bg = '#112233';
        look.accent = '#ff8800';
        if (typeof applyLook === 'function') applyLook();
        if (typeof flushLook === 'function') flushLook();
      }
    })()`);
    await evalJs(cdp, 'window.__MH_OLD_PAGE = 1');
    await cdp('Page.reload', { ignoreCache: false });
    await waitFor(() => evalJs(cdp, '!window.__MH_OLD_PAGE && !!(window.MHWEB && window.MHWEB.virtualApi)'));
    const cfgAfter = await evalJs(cdp, `(async () => {
      const [cfgR, prefR] = await Promise.all([fetch('/api/config'), fetch('/api/ui_pref')]);
      return { cfg: await cfgR.json(), pref: await prefR.json() };
    })()`);
    assert.equal(cfgAfter.pref.libView, 'card', 'libView setting should persist after reload');
    assert.equal(cfgAfter.cfg.config?.look?.bg, '#112233', 'look.bg should persist after reload');
    console.log('[e2e] 4. Settings & appearance persistence ok');

    // 5. Scan cancel preserves existing library without popping category modal
    const scanCancelRes = await evalJs(cdp, `(async () => {
      const before = await (await fetch('/api/library')).json();
      const vfs = window.MHWEB.vfs;
      await vfs.init();
      const fakeFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], '001.jpg', { type: 'image/jpeg' });
      const fakeDir = {
        kind: 'directory',
        name: 'TestManga',
        async *entries() {
          await new Promise((r) => setTimeout(r, 80));
          yield ['001.jpg', { kind: 'file', name: '001.jpg', getFile: async () => fakeFile }];
        },
        async queryPermission() { return 'granted'; },
      };
      const fakeRoot = {
        kind: 'directory',
        name: 'MockRoot',
        async *entries() {
          await new Promise((r) => setTimeout(r, 80));
          yield ['TestManga', fakeDir];
        },
        async queryPermission() { return 'granted'; },
      };
      vfs.localHandles.set('local:/MockRoot', fakeRoot);
      const p = vfs.scanMangaRoots(['local:/MockRoot']);
      await new Promise((r) => setTimeout(r, 20));
      vfs.scanCancel = true;
      const res = await p;
      const after = await (await fetch('/api/library')).json();
      const catModalOpen = !!document.querySelector('.modal.open[data-cat-pick], #catPickModal.open');
      return { cancelled: !!(res && res.cancelled) || !!(vfs.scanState && vfs.scanState.cancelled), beforeCount: (before.books || []).length, afterCount: (after.books || []).length, catModalOpen };
    })()`);
    assert.equal(scanCancelRes.cancelled, true, 'Scan should report cancelled:true');
    assert.equal(scanCancelRes.afterCount, scanCancelRes.beforeCount, 'Canceled scan must preserve existing library');
    assert.equal(scanCancelRes.catModalOpen, false, 'Canceled scan must not pop category modal');
    console.log('[e2e] 5. Scan cancel preserves library ok');

    // 6. Mobile viewport smoke (390x844)
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await evalJs(cdp, 'window.__MH_OLD_PAGE = 1');
    await cdp('Page.reload', { ignoreCache: false });
    await waitFor(() => evalJs(cdp, '!window.__MH_OLD_PAGE && !!(window.MHWEB && window.MHWEB.virtualApi)'));
    console.log('[e2e] 6. Mobile viewport (390x844) smoke ok');

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`);
    console.log('[e2e] PASS web-smoke.mjs');
  } catch (err) {
    try {
      await screenshot(path.join(ARTIFACT_DIR, 'web-smoke-fail.png'));
      console.error(`[e2e] Screenshot saved to ${path.join(ARTIFACT_DIR, 'web-smoke-fail.png')}`);
    } catch { }
    throw err;
  } finally {
    await close();
    await srv.close();
  }
}

main().catch((err) => {
  console.error('[e2e] FAIL web-smoke.mjs:', err);
  process.exit(1);
});
