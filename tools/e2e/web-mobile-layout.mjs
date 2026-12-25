import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchEdge, startStaticServer } from './cdp-helper.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_DIR = path.join(ROOT, 'webapp', 'dist');
const ARTIFACT_DIR = path.join(ROOT, 'artifacts', 'e2e');

const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0';

async function evalJs(cdp, expression) {
  const res = await cdp('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed');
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
    } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw lastErr || new Error('waitFor timeout');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let srvUrl = '';

async function applyViewport(cdp, vp) {
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: vp.mobile ? 2 : 1,
    mobile: !!vp.mobile,
    screenWidth: vp.width,
    screenHeight: vp.height,
  });
  await cdp('Emulation.setUserAgentOverride', { userAgent: vp.mobile ? PHONE_UA : DESKTOP_UA });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: !!vp.mobile, maxTouchPoints: vp.mobile ? 5 : 1 });
  await cdp('Page.navigate', { url: `${srvUrl}?mhE2E=${Date.now()}-${vp.width}x${vp.height}` });
  await waitFor(() => evalJs(cdp, `location.href.indexOf('mhE2E=') >= 0 && !!(window.MHWEB && window.MHWEB.virtualApi)`));
  await sleep(500);
  for (let i = 0; i < 4; i += 1) {
    const wizOpen = await evalJs(cdp, `(() => {
      const m = document.querySelector('#wizard') || [...document.querySelectorAll('.modal')].find((x) => x.textContent.includes('你想先看什么') && x.getBoundingClientRect().width > 100);
      if (!m) return false;
      const r = m.getBoundingClientRect();
      return r.width > 100 && getComputedStyle(m).display !== 'none' && getComputedStyle(m).visibility !== 'hidden';
    })()`);
    if (!wizOpen) break;
    await evalJs(cdp, `(() => {
      const m = document.querySelector('#wizard') || [...document.querySelectorAll('.modal')].find((x) => x.textContent.includes('你想先看什么') && x.getBoundingClientRect().width > 100);
      if (!m) return false;
      const btn = [...m.querySelectorAll('button')].find((b) => { const t = (b.textContent || '').trim(); return t === '×' || t === '✕' || b.getAttribute('aria-label') === '关闭'; });
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    await sleep(200);
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(500);
  }
  if (vp.mobile) {
    await waitFor(() => evalJs(cdp, 'document.body.classList.contains("mh-web") && document.body.classList.contains("mh-mobile")'));
  } else {
    await waitFor(() => evalJs(cdp, '!document.body.classList.contains("mh-mobile")'));
  }
  await sleep(350);
}

// Switch the real appearance engine (global `look` + applyLook) instead of only toggling body.dark:
// style.css/body.dark rules change, but ui-appearance.js writes inline --ink/--text/--glass-tint/--bg
// and they must be refreshed too, otherwise dark screenshots show stale light inline variables.
async function applyLookTheme(cdp, theme) {
  const prevTone = await evalJs(cdp, `document.body.classList.contains('dark') ? 'dark' : 'light'`);
  await evalJs(cdp, `(() => { window.__mhE2ePrevTone = ${JSON.stringify(prevTone)}; return true; })()`);
  const res = await evalJs(cdp, `(() => {
    const isDark = ${JSON.stringify(theme === 'dark')};
    const presets = Array.from(document.querySelectorAll('#presetGrid button.preset'));
    const parse3 = (raw) => {
      const s = String(raw || '').trim();
      if (s.charAt(0) === '#') {
        let h = s.slice(1);
        if (h.length === 3) h = h.split('').map((c) => c + c).join('');
        if (h.length >= 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
      }
      return (s.match(/\\d+(\\.\\d+)?/g) || []).map(Number).slice(0, 3);
    };
    let presetBtn = null;
    for (const b of presets) {
      const rgb = parse3(b.style.background || '');
      if (rgb.length >= 3) {
        const avg = (rgb[0] + rgb[1] + rgb[2]) / 3;
        if (isDark && avg < 90) { presetBtn = b; break; }
        if (!isDark && avg > 200) { presetBtn = b; break; }
      }
    }
    if (presetBtn) presetBtn.click();
    const toneBtn = document.querySelector('#inkMode [data-tone="' + (isDark ? 'dark' : 'light') + '"]');
    if (!toneBtn) return { ok: false, reason: 'tone button missing in #inkMode' };
    toneBtn.click();
    const bs = getComputedStyle(document.body);
    return {
      ok: true,
      theme: ${JSON.stringify(theme)},
      bodyDark: document.body.classList.contains('dark'),
      ink: bs.getPropertyValue('--ink').trim(),
      inkRgb: parse3(bs.getPropertyValue('--ink')),
      glassTint: bs.getPropertyValue('--glass-tint').trim(),
      glassRgb: parse3(bs.getPropertyValue('--glass-tint')),
      bg: bs.getPropertyValue('--bg').trim(),
      textColor: bs.color,
    };
  })()`);
  assert.equal(res.ok, true, `Could not switch look theme via real UI buttons: ${JSON.stringify(res)}`);
  await sleep(250);
  if (theme === 'dark') {
    const inkAvg = res.inkRgb.length >= 3 ? (res.inkRgb[0] + res.inkRgb[1] + res.inkRgb[2]) / 3 : 0;
    assert.equal(res.bodyDark, true, 'Dark look should set body.dark via real UI');
    assert.ok(inkAvg > 170, `Dark look should refresh inline --ink to light, got ${res.ink} (${JSON.stringify(res.inkRgb)})`);
  } else {
    assert.equal(res.bodyDark, false, 'Light look should clear body.dark via real UI');
  }
  return res;
}

async function restoreLookTheme(cdp) {
  const res = await evalJs(cdp, `(() => {
    const prev = window.__mhE2ePrevTone || 'light';
    delete window.__mhE2ePrevTone;
    const btn = document.querySelector('#inkMode [data-tone="' + prev + '"]');
    if (!btn) return { restored: false };
    btn.click();
    return { restored: true, bodyDark: document.body.classList.contains('dark') };
  })()`);
  await sleep(200);
  return res;
}

async function assertNoOverflow(cdp, label) {
  const m = await evalJs(cdp, `(() => ({
    iw: window.innerWidth,
    docW: document.documentElement.scrollWidth,
    bodyW: document.body.scrollWidth,
  }))()`);
  assert.ok(m.docW <= m.iw + 1, `${label}: documentElement.scrollWidth ${m.docW} > innerWidth ${m.iw}`);
  assert.ok(m.bodyW <= m.iw + 1, `${label}: body.scrollWidth ${m.bodyW} > innerWidth ${m.iw}`);
}

async function assertButtons(cdp, selectors, minSize = 38) {
  const res = await evalJs(cdp, `(() => {
    const out = [];
    const sels = ${JSON.stringify(selectors)};
    for (const s of sels) {
      const el = document.querySelector(s);
      if (!el) { out.push({ s, missing: true }); continue; }
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (cs.display === 'none' || r.width === 0 || r.height === 0) { out.push({ s, hidden: true }); continue; }
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      out.push({
        s,
        left: Math.round(r.left * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        w: Math.round(r.width * 10) / 10,
        h: Math.round(r.height * 10) / 10,
        inX: r.left >= -1 && r.right <= window.innerWidth + 1,
        hitOk: !!(hit && (hit === el || el.contains(hit) || hit.contains(el))),
      });
    }
    return out;
  })()`);
  for (const b of res) {
    assert.ok(!b.missing, `Missing button ${b.s}`);
    assert.ok(!b.hidden, `Button unexpectedly hidden ${b.s}`);
    assert.ok(b.inX, `Button ${b.s} outside viewport X: left=${b.left} right=${b.right} w=${b.w}`);
    assert.ok(b.w >= minSize && b.h >= minSize, `Button ${b.s} too small: ${b.w}x${b.h}`);
    assert.ok(b.hitOk, `Button ${b.s} center is not clickable (covered by another layer)`);
  }
}

function fixtureHelpersInPage(coverUrls) {
  window.__mhCover = coverUrls[0] || '';
  window.__buildResumeFixture = function (count) {
    const box = document.getElementById('railResume');
    box.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'railgroup rrtitle';
    title.textContent = '继续观看';
    const scroll = document.createElement('div');
    scroll.className = 'rrscroll';
    for (let i = 0; i < count; i += 1) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rrcard anircard';
      btn.dataset.ridx = String(i);
      btn.dataset.path = 'local:/anime/' + i + '.mp4';
      btn.innerHTML = '<img class="rrcov" src="' + window.__mhCover + '" alt="">'
        + '<span class="rrbody"><b>孤独摇滚 剧场版与动画第 ' + (i + 1) + ' 集 超长标题测试不溢出</b>'
        + '<i><span class="rr-ep">第 ' + (i + 1) + ' 集 · 12:34</span><span class="rr-tot">共 12 集</span></i>'
        + '<span class="rrbar"><span style="width:' + (20 + i * 10) + '%"></span></span></span>';
      scroll.appendChild(btn);
    }
    box.appendChild(title);
    box.appendChild(scroll);
    box.hidden = false;
    if (window.MHWEB && window.MHWEB._m) {
      if (window.MHWEB._m.syncResumePlacement) window.MHWEB._m.syncResumePlacement();
      if (window.MHWEB._m.syncResumeView) window.MHWEB._m.syncResumeView();
    }
  };

  window.__buildPlayerDockFixture = function (hostKind) {
    document.querySelectorAll('.modal.pd-fixture').forEach((el) => el.remove());
    const modal = document.createElement('div');
    modal.className = 'modal page pd-fixture ' + (hostKind === 'finder' ? 'anifinder' : 'anidetail dl-c') + ' pd-split pd-peek';
    modal.style.display = 'flex';
    const box = document.createElement('div');
    box.className = 'modalbox';
    box.style.transform = 'translate3d(-310px, 0px, 0px)';
    const facts = [['集数', '12 集'], ['类型', '奇幻 / 冒险'], ['首播', '2026-01-10']];
    box.innerHTML = '<div class="mhead"><button class="ghost small" type="button" data-a="close" aria-label="关闭">✕</button></div>'
      + '<div class="mbody">'
      + '<div class="dlleft">'
      + '<div class="andetcov"><img class="cvimg" src="' + window.__mhCover + '" alt=""></div>'
      + '<dl class="infolist">' + facts.map((r) => '<dt>' + r[0] + '</dt><dd>' + r[1] + '</dd>').join('') + '</dl>'
      + '</div>'
      + '<div class="dlright">'
      + '<div class="cardmain">'
      + '<b class="osname" data-card-name>测试番剧</b>'
      + '<div class="carddesc" data-slot-desc><div class="osdesc">测试番剧简介文字，用于验证播放中详情精简布局的简介与选集排版。</div></div>'
      + '</div>'
      + '<div class="dlrightnav"><div class="dlrnav-l"><b class="dlrnav-count">共 12 集</b></div></div>'
      + '<div class="dlrightbody"><div class="eplist">'
      + Array.from({ length: 12 }, (_, i) => '<button type="button" class="eprow' + (i === 0 ? ' last' : '') + '" data-path="local:/a/' + i + '"><span class="epchk"></span><span class="eplab">' + (i + 1) + '</span><span class="epname">第 ' + (i + 1) + ' 集</span><span class="epplay">▶</span></button>').join('')
      + '</div></div>'
      + '</div>'
      + '</div>'
      + '<div class="mfoot">'
      + '<button type="button" data-a="play">播放第一集</button>'
      + '<button type="button" data-a="dir" aria-label="打开目录" title="打开目录">目录</button>'
      + '<button type="button" data-a="finished" aria-pressed="false">标为已看完</button>'
      + '</div>';
    modal.appendChild(box);
    const handle = document.createElement('div');
    handle.className = 'pd-peek-handle';
    box.appendChild(handle);

    const dock = document.createElement('div');
    dock.className = 'pdock';
    dock.id = 'pdock';
    dock.innerHTML = '<div class="pdtop"><div class="pdtop-in"><div class="pdtop-lead"><span class="pddot"></span><b id="pdTitle">测试番剧</b><span id="pdSub">第 1 集</span></div>'
      + '<div class="pdtop-actions"><button class="pdchip" id="pdQueue" type="button" aria-label="选集"><svg width="18" height="18"></svg><span id="pdQueueLabel">选集</span></button>'
      + '<button class="pdchip pdsrcbtn" id="pdSrc" type="button" aria-label="源"><span id="pdSrcLabel">源</span></button>'
      + '<button class="pdchip" id="pdEnh" type="button" aria-label="增强"><span id="pdEnhLabel">增强</span></button>'
      + '<span class="pdsep"></span><button class="pdbtn pdclose" id="pdClose" type="button" aria-label="关闭">✕</button></div></div></div>'
      + '<div class="pdbody"><div class="pdstage" id="pdStage"></div>'
      + '<div class="pdmenu" id="pdMenu" hidden><div class="pdmenu-resize" id="pdMenuResize"></div><div class="pdmwrap" id="pdMenuIn"></div></div></div>'
      + '<div class="pdbottom"><div class="pdbottom-in"><div class="pdprog" id="pdProg"><input class="pdrange pdseek" id="pdSeek" type="range" min="0" max="100" value="30"></div>'
      + '<div class="pdrow"><div class="pdrow-l"><button class="pdbtn" id="pdPrev" type="button" aria-label="上一集">⏮</button>'
      + '<button class="pdbtn" id="pdPlay" type="button" aria-label="播放/暂停">▶</button><button class="pdbtn" id="pdNext" type="button" aria-label="下一集">⏭</button>'
      + '<span class="pdtime" id="pdTime">12:30 / 24:00</span></div><div class="pdgrow"></div><div class="pdrow-r">'
      + '<div class="pdslot-tools"><button class="pdchip" id="pdDmBtn" type="button" aria-label="弹幕"><span>弹幕</span></button>'
      + '<button class="pdchip" id="pdSubs" type="button" aria-label="字幕"><span>字幕</span></button>'
      + '<button class="pdchip" id="pdAudio" type="button" aria-label="音轨"><span>音轨</span></button></div>'
      + '<span class="pdsep"></span><button class="pdbtn" id="pdFull" type="button" aria-label="全屏">⛶</button></div></div></div></div>';
    modal.appendChild(dock);
    document.body.appendChild(modal);
    document.body.classList.add('pd-open');
    if (window.MHWEB && window.MHWEB.mobile && typeof window.MHWEB.mobile.normalizeDetailDom === 'function') {
      window.MHWEB.mobile.normalizeDetailDom(document);
    }
    if (window.MHWEB && window.MHWEB._m) {
      if (window.MHWEB._m.bindPlayerDockMobile) window.MHWEB._m.bindPlayerDockMobile(dock);
      if (window.MHWEB._m.sanitizeMobilePlayerHost) window.MHWEB._m.sanitizeMobilePlayerHost();
    }
  };

  window.__buildFullDetailFixture = function () {
    document.querySelectorAll('.modal.pd-fixture, .modal.detail-fixture').forEach((el) => el.remove());
    const modal = document.createElement('div');
    modal.className = 'modal anidetail dl-c page detail-fixture';
    modal.style.display = 'flex';
    const tags = ['奇幻', '冒险', '治愈', '魔法', '公路片', '轻改'];
    const facts = [['集数', '28 集'], ['类型', '奇幻 / 冒险 / 治愈'], ['来源', '在线源'], ['首播', '2026-01-10']];
    modal.innerHTML = '<div class="modalbox">'
      + '<div class="mhead">'
      + '<button class="ghost small" type="button" data-a="close" aria-label="关闭">✕</button>'
      + '</div>'
      + '<div class="mbody">'
      + '<div class="dlleft">'
      + '<div class="andetcov"><img class="cvimg" src="' + window.__mhCover + '" alt=""></div>'
      + '<dl class="infolist">' + facts.map((r) => '<dt>' + r[0] + '</dt><dd>' + r[1] + '</dd>').join('') + '</dl>'
      + '</div>'
      + '<div class="dlright">'
      + '<div class="cardmain">'
      + '<b class="osname" data-card-name>葬送的芙莉莲 第二季</b>'
      + '<div class="carddesc" data-slot-desc><div class="osdesc">魔法使芙莉莲与伙伴们踏上新的旅程，这是一段用于测试手机端详情页简介排版、换行与三行截断效果的说明文字。</div></div>'
      + '<div class="cardostags" data-card-tags><div class="cardostags-list">' + tags.map((t) => '<span class="ostag">' + t + '</span>').join('') + '</div></div>'
      + '</div>'
      + '<div class="dlrightnav">'
      + '<div class="dlrnav-l">'
      + '<b class="dlrnav-count" data-dlrn-count data-local="共 28 集">共 28 集</b>'
      + '<span class="epjump-slot" data-epjump-slot hidden></span>'
      + '<span class="dlrnav-r"><button class="ghost small" type="button" data-a="epmode">选集</button></span>'
      + '</div>'
      + '</div>'
      + '<div class="dlrightbody">'
      + '<div class="fillbox" data-fillbox hidden></div>'
      + '<div class="eplist">'
      + Array.from({ length: 12 }, (_, i) => '<button type="button" class="eprow' + (i === 2 ? ' last' : '') + '" data-path="local:/a/' + i + '"><span class="eplab">' + (i + 1) + '</span><span class="epname">第 ' + (i + 1) + ' 集</span><span class="epplay">▶</span></button>').join('')
      + '</div>'
      + '</div>'
      + '</div>'
      + '</div>'
      + '<div class="mfoot">'
      + '<button type="button" data-a="play">播放第一集</button>'
      + '<button type="button" data-a="dir" aria-label="打开目录" title="打开目录">打开目录</button>'
      + '<button type="button" data-a="finished" aria-pressed="false">标为已看完</button>'
      + '</div>'
      + '</div>';
    document.body.appendChild(modal);
    if (window.MHWEB && window.MHWEB.mobile && typeof window.MHWEB.mobile.normalizeDetailDom === 'function') {
      window.MHWEB.mobile.normalizeDetailDom(document);
    }
    return modal;
  };
}

function buildOnlinePanelFixtureInPage() {
  const finder = document.querySelector('.modal.anifinder');
  finder.classList.add('osing');
  for (const sel of ['.aflist', '.afsub', '[data-filters]', '[data-works]', '.afsites-foot', '.afpagebar']) {
    const el = finder.querySelector(sel);
    if (el) el.hidden = true;
  }
  const old = finder.querySelector('[data-osh]');
  if (old) old.remove();
  const host = document.createElement('div');
  host.className = 'anosrchost';
  host.setAttribute('data-osh', '1');
  host.innerHTML = '<div class="anosrcp osslim"><div class="osbody">'
    + '<section class="ossec oshead">'
    + '<div class="oscov" data-oscov><img class="cvimg" src="' + window.__mhCover + '" alt=""></div>'
    + '<div class="osinfo">'
    + '<div class="osfacts" data-osfacts><div><dt>年份</dt><dd>2026</dd></div><div><dt>类型</dt><dd>奇幻 / 冒险</dd></div></div>'
    + '<div class="osmsgbar"><span class="osmsgtxt" data-osmsg>在线源已就绪</span></div>'
    + '</div></section>'
    + '<div class="osright">'
    + '<section class="ossec osmain">'
    + '<div class="osnamerow"><b class="osname" data-osmeta-title>葬送的芙莉莲 第二季</b><button class="ghost small oskeep" type="button" data-oskeep>存进动画库</button></div>'
    + '<div class="osdescbox" data-osdescbox><div class="osdesc" data-osdesc>魔法使芙莉莲与伙伴们踏上新的旅程，这是一段用于测试手机端简介排版换行与截断的说明文字。</div></div>'
    + '</section>'
    + '<section class="ossec osepssec">'
    + '<div class="shelfcap"><b>选集</b><em data-osep-n></em><span class="epjump-slot" data-epjump-slot hidden></span></div>'
    + '<div class="eplist oslist" data-oseps>'
    + Array.from({ length: 12 }, (_, i) => '<button type="button" class="eprow" data-ep="' + (i + 1) + '"><span class="eplab">' + (i + 1) + '</span><span class="epname">第 ' + (i + 1) + ' 话 启程</span><span class="epplay">▶</span></button>').join('')
    + '</div><div class="osempty" data-osempty hidden><b data-osempty-t></b><span class="hint" data-osempty-h></span></div>'
    + '</section></div></div></div>';
  const mbody = finder.querySelector('.mbody');
  const site = finder.querySelector('.afsites-foot');
  mbody.insertBefore(host, site || null);
  return host;
}

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing ${DIST_DIR}/index.html. Run tools/build_web.ps1 first.`);
  }
  const srv = await startStaticServer(DIST_DIR);
  srvUrl = srv.url;
  const edge = await launchEdge({ headless: true });
  const { cdp, on, screenshot, close } = edge;
  const consoleErrors = [];
  on('Runtime.exceptionThrown', (p) => {
    const desc = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception';
    if (!/Script error/i.test(desc)) consoleErrors.push(desc.slice(0, 300));
  });

  try {
    await cdp('Page.enable');
    await cdp('Runtime.enable');

    // ── 1. 390×844 phone: anime finder home + strips + online result panel ──
    await applyViewport(cdp, { width: 390, height: 844, mobile: true });

    // ── 8a. Long-press card -> ctxmenu opens, browser native contextmenu guarded (trusted touch via CDP) ──
    // Fake `.thumbcell.oncell` card is appended to #libContent so cards.js long-press + openOnlineCardMenu run without a LIB book record.
    await waitFor(() => evalJs(cdp, '!!document.getElementById("libContent")'), 8000);
    const lpPrep = await evalJs(cdp, `(() => {
      window.__mhE2eCtxPrevented = undefined;
      window.__mhE2eCtxSeen = false;
      window.__mhE2eCtxLog = [];
      if (!window.__mhE2eCtxProbeBound) {
        window.__mhE2eCtxProbeBound = true;
        // Bubble phase: observe whether the capture-phase guard already prevented the trusted native contextmenu.
        document.addEventListener('contextmenu', (e) => {
          window.__mhE2eCtxLog.push({ trusted: !!e.isTrusted, prevented: !!e.defaultPrevented });
          if (!e.isTrusted) return;
          window.__mhE2eCtxSeen = true;
          window.__mhE2eCtxPrevented = !!e.defaultPrevented;
        }, false);
      }
      const box = document.getElementById('libContent');
      if (!box) return { ok: false, err: '#libContent missing' };
      document.querySelectorAll('[data-mh-e2e-lp]').forEach((n) => n.remove());
      const cell = document.createElement('div');
      cell.className = 'thumbcell oncell';
      cell.setAttribute('data-id', 'mhE2eLpCard');
      cell.setAttribute('data-mh-e2e-lp', 'fake');
      cell.style.cssText = 'width:120px;height:160px;min-height:160px;display:block;position:relative;z-index:5;';
      cell.innerHTML = '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" alt="" style="width:120px;height:120px;display:block;"><span>长按测试</span>';
      box.insertBefore(cell, box.firstChild);
      try { cell.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); } catch (e) { try { cell.scrollIntoView(); } catch (e2) {} }
      const r = cell.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(x, y);
      return { ok: true, x, y, w: Math.round(r.width), h: Math.round(r.height), hitInCell: !!(hit && cell.contains(hit)), hit: hit ? (hit.tagName + '.' + String(hit.className || '')) : null };
    })()`);
    assert.equal(lpPrep.ok, true, `Long-press card probe failed: ${JSON.stringify(lpPrep)}`);
    assert.equal(lpPrep.hitInCell, true, `Long-press test card center is not hit-testable: ${JSON.stringify(lpPrep)}`);
    // Real CDP touch (isTrusted=true); synthetic TouchEvent fallback only when Input.dispatchTouchEvent is unavailable.
    let lpTouchMode = 'cdp';
    let lpTouchErr = null;
    try {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: lpPrep.x, y: lpPrep.y }] });
      await sleep(600);
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } catch (e) {
      lpTouchMode = 'synthetic';
      lpTouchErr = String((e && e.message) || e);
    }
    if (lpTouchMode === 'synthetic') {
      await evalJs(cdp, `(async () => {
        const cell = document.querySelector('[data-mh-e2e-lp]');
        if (!cell) return false;
        const r = cell.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
        const mkT = () => new Touch({ identifier: 1, target: cell, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y });
        cell.dispatchEvent(new TouchEvent('touchstart', { touches: [mkT()], targetTouches: [mkT()], changedTouches: [mkT()], bubbles: true, cancelable: true }));
        await new Promise((res) => setTimeout(res, 600));
        cell.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [mkT()], bubbles: true, cancelable: true }));
        return true;
      })()`);
    }
    await sleep(200);
    const lpMenuOpen = await waitFor(() => evalJs(cdp, `!!document.querySelector('.ctxmenu.show, #ctxMenu.show, #aniCtx.show')`), 3000, 100).catch(() => false);
    assert.equal(lpMenuOpen, true, `Long-press on card did not open a ctx menu (touch=${lpTouchMode}${lpTouchErr ? ' err=' + lpTouchErr : ''})`);
    await sleep(150);
    const lpMenu = await evalJs(cdp, `(() => {
      const m = document.querySelector('.ctxmenu.show, #ctxMenu.show, #aniCtx.show');
      if (!m) return { open: false, ctxSeen: !!window.__mhE2eCtxSeen, ctxPrevented: window.__mhE2eCtxPrevented, ctxLog: window.__mhE2eCtxLog };
      const mr = m.getBoundingClientRect();
      const btns = [...m.querySelectorAll('button')].map((b) => {
        const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
        return { w: Math.round(r.width), h: Math.round(r.height * 10) / 10, visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' };
      });
      const vis = btns.filter((b) => b.visible);
      return {
        open: true,
        menuId: m.id || '',
        menuW: Math.round(mr.width),
        menuH: Math.round(mr.height),
        btnCount: btns.length,
        visibleBtnCount: vis.length,
        visibleBtnMaxH: vis.reduce((a, b) => Math.max(a, b.h), 0),
        ctxSeen: !!window.__mhE2eCtxSeen,
        ctxPrevented: window.__mhE2eCtxPrevented,
        ctxLog: window.__mhE2eCtxLog,
      };
    })()`);
    assert.equal(lpMenu.open, true, `Long-press ctx menu disappeared before snapshot: ${JSON.stringify(lpMenu)}`);
    /* 长按弹出的 #aniCtx 是贴底 sheet，打开时全局遮罩 #mhSheetScrim 覆盖全屏（opacity 0 期间仍可命中），
       右键会落在遮罩上而不是卡片；先按产品路径点遮罩关层，等遮罩 display:none 后再验证卡片可命中。 */
    await evalJs(cdp, `(() => { const sc = document.getElementById('mhSheetScrim'); if (sc && !sc.hidden) sc.click(); return true; })()`);
    await sleep(320);
    const lpHit = await evalJs(cdp, `(() => {
      const cell = document.querySelector('[data-mh-e2e-lp]');
      if (!cell) return { ok: false, err: 'e2e card removed' };
      const hit = document.elementFromPoint(${lpPrep.x}, ${lpPrep.y});
      return { ok: true, inCell: !!(hit && cell.contains(hit)), hit: hit ? (hit.tagName + '.' + String(hit.className || '')) : null };
    })()`);
    assert.equal(lpHit.ok, true, `e2e card missing before right-click: ${JSON.stringify(lpHit)}`);
    assert.equal(lpHit.inCell, true, `Card must be hit-testable after closing the sheet: ${JSON.stringify(lpHit)}`);
    await evalJs(cdp, `(() => { window.__mhE2eCtxPrevented = undefined; window.__mhE2eCtxSeen = false; window.__mhE2eCtxLog = []; return true; })()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: lpPrep.x, y: lpPrep.y, button: 'right', buttons: 2, clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: lpPrep.x, y: lpPrep.y, button: 'right', buttons: 0, clickCount: 1 });
    await sleep(250);
    const lpCtx = await evalJs(cdp, `(() => ({ seen: !!window.__mhE2eCtxSeen, prevented: window.__mhE2eCtxPrevented, log: window.__mhE2eCtxLog }))()`);
    assert.equal(lpCtx.seen, true, `Right-click on card must emit a trusted contextmenu: ${JSON.stringify(lpCtx)}`);
    assert.equal(lpCtx.prevented, true, `Native (trusted) contextmenu on card must be defaultPrevented by guard: ${JSON.stringify(lpCtx)}`);
    assert.ok(lpMenu.visibleBtnCount >= 1 && lpMenu.visibleBtnMaxH >= 40, `Card ctx menu must show at least one visible button with height>=40px: ${JSON.stringify(lpMenu)}`);
    await evalJs(cdp, `(() => {
      document.querySelectorAll('.ctxmenu.show').forEach((m) => m.classList.remove('show'));
      document.querySelectorAll('#ctxMenu.show, #aniCtx.show').forEach((m) => m.classList.remove('show'));
      document.querySelectorAll('[data-mh-e2e-lp]').forEach((n) => n.remove());
      return true;
    })()`);
    console.log('[e2e] 8a. long-press card menu ok', JSON.stringify({ touch: lpTouchMode, touchErr: lpTouchErr, prep: lpPrep, menu: lpMenu }));

    await evalJs(cdp, `(() => { if (typeof gotoTab === 'function') gotoTab('anime'); const b = document.getElementById('aniFind'); if (b) b.click(); })()`);
    await waitFor(() => evalJs(cdp, `(() => {
      const m = document.querySelector('.modal.anifinder');
      return !!(m && m.getBoundingClientRect().width > 200);
    })()`));
    const coverUrls = await waitFor(() => evalJs(cdp, `(() => {
      const urls = [...document.querySelectorAll('.stripcell img.cvimg, .seascard img.cvimg')]
        .filter((i) => i.complete && i.naturalWidth > 0).map((i) => i.src);
      return urls.length >= 3 ? urls.slice(0, 6) : null;
    })()`), 20000);
    await evalJs(cdp, `(${fixtureHelpersInPage.toString()})(${JSON.stringify(coverUrls)})`);
    await sleep(300);

    const finderMetrics = await evalJs(cdp, `(() => {
      const f = document.querySelector('.modal.anifinder');
      const qbox = f.querySelector('.afqbox');
      const qin = f.querySelector('.afqin');
      const qgo = f.querySelector('.afqgo');
      const goR = qgo.getBoundingClientRect(), boxR = qbox.getBoundingClientRect(), inR = qin.getBoundingClientRect();
      const strips = f.querySelectorAll('.mh-strip-page').length;
      const ctrl = f.querySelector('.mh-strip-ctrl');
      const swipeStrips = [...f.querySelectorAll('.shelfblock .srowstrip')].slice(0, 4).map((st) => {
        const cells = [...st.children].filter((c) => c.classList.contains('stripcell'));
        const tops = cells.slice(0, 4).map((c) => c.getBoundingClientRect().top);
        const scs = getComputedStyle(st);
        const maskImg = scs.maskImage && scs.maskImage !== 'none' ? scs.maskImage : (scs.webkitMaskImage || 'none');
        return {
          n: cells.length,
          overflowX: scs.overflowX,
          flexWrap: scs.flexWrap,
          maskImage: maskImg,
          sw: st.scrollWidth,
          cw: st.clientWidth,
          sameRow: tops.length >= 4 && (Math.max(...tops) - Math.min(...tops) <= 2),
        };
      });
      const shelfAfter = [...f.querySelectorAll('.shelfblock')].slice(0, 4).map((sb) => {
        const acs = getComputedStyle(sb, '::after');
        return { content: acs.content, bg: acs.backgroundColor, w: acs.width, h: acs.height };
      });
      const mhead = f.querySelector('.mhead');
      const mheadR = mhead ? mhead.getBoundingClientRect() : null;
      const modesR = f.querySelector('.afmodes') ? f.querySelector('.afmodes').getBoundingClientRect() : null;
      const headBtns = [...f.querySelectorAll('.mhead button')].filter((b) => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
      }).map((b) => {
        const r = b.getBoundingClientRect();
        return {
          label: (b.textContent || '').trim() || b.getAttribute('data-a') || '',
          sw: b.scrollWidth,
          cw: b.clientWidth,
          right: Math.round(r.right * 10) / 10,
        };
      });
      return {
        inH: inR.height, inFont: getComputedStyle(qin).fontSize, inRight: inR.right,
        inW: Math.round(inR.width * 10) / 10,
        inLeft: Math.round(inR.left * 10) / 10,
        qboxFixed: getComputedStyle(qbox).position,
        qboxBottomGap: Math.round((window.innerHeight - boxR.bottom) * 10) / 10,
        headH: mheadR ? Math.round(mheadR.height * 10) / 10 : 0,
        modesW: modesR ? Math.round(modesR.width * 10) / 10 : 0,
        headOneLine: mheadR ? (mheadR.height <= 72) : false,
        goInsideBox: goR.left >= boxR.left - 1 && goR.right <= boxR.right + 1,
        strips,
        swipeStrips,
        shelfAfter,
        hasCtrl: !!ctrl, hasOldDots: !!f.querySelector('.mh-strip-dots, .mh-strip-pager'),
        stripCapDisplay: (() => { const c = f.querySelector('.stripcap'); return c ? getComputedStyle(c).display : 'none'; })(),
        iw: window.innerWidth,
        headBtns,
      };
    })()`);
    assert.ok(finderMetrics.inH >= 44, `afqin height too small: ${finderMetrics.inH}`);
    assert.equal(finderMetrics.inFont, '16px', 'afqin font-size should be 16px to avoid iOS zoom');
    assert.ok(finderMetrics.inRight <= 391, `afqin overflows X: ${finderMetrics.inRight}`);
    assert.ok(finderMetrics.inW >= 120, `afqin too narrow (crowded by mode buttons): ${finderMetrics.inW}`);
    const phFit = await evalJs(cdp, `(() => {
      const qin = document.querySelector('.anifinder .afqin');
      const cs = getComputedStyle(qin);
      const cv = document.createElement('canvas');
      const ctx = cv.getContext('2d');
      ctx.font = cs.fontSize + ' ' + cs.fontFamily;
      const tw = ctx.measureText(qin.placeholder || '').width;
      // Blink 对 input 元素的 clientWidth 返回的已是扣除左右 padding 后的文本区宽度，不可再减一次 padding
      return { tw: Math.round(tw * 10) / 10, avail: Math.round(qin.clientWidth * 10) / 10 };
    })()`);
    assert.ok(phFit.tw <= phFit.avail, `Finder placeholder clipped by trailing icon: text=${phFit.tw}px avail=${phFit.avail}px`);
    assert.ok(phFit.avail >= 120, `Finder placeholder area too narrow: avail=${phFit.avail}px`);
    assert.ok(finderMetrics.headOneLine, `Finder mhead wrapped / too tall: ${finderMetrics.headH}`);
    assert.ok(finderMetrics.goInsideBox, 'afqgo button escapes afqbox');
    assert.equal(finderMetrics.qboxFixed, 'fixed', 'Finder search box should float fixed at bottom');
    assert.ok(finderMetrics.qboxBottomGap >= 0 && finderMetrics.qboxBottomGap <= 40, 'Floating search bar not near viewport bottom when keyboard hidden: ' + finderMetrics.qboxBottomGap);
    assert.equal(finderMetrics.strips, 0, 'Legacy .mh-strip-page pager shells should be gone');
    assert.equal(finderMetrics.hasCtrl, false, 'Legacy .mh-strip-ctrl pager control should be gone');
    assert.equal(finderMetrics.hasOldDots, false, 'Old duplicate pager/dots should be removed');
    assert.ok(finderMetrics.swipeStrips.length > 0, 'Expected finder recommendation strips');
    for (const s of finderMetrics.swipeStrips) {
      if (s.n < 4) continue;
      assert.ok(s.overflowX === 'auto' || s.overflowX === 'scroll', `Strip must scroll horizontally: ${s.overflowX}`);
      assert.equal(s.flexWrap, 'nowrap', 'Strip cards must stay on one row');
      assert.equal(s.sameRow, true, 'Strip cards must share one row');
      assert.ok(s.maskImage && s.maskImage !== 'none', `Strip must carry a right-edge fade maskImage: ${s.maskImage}`);
      assert.ok(s.sw > s.cw, `Strip must overflow horizontally for swipe: sw=${s.sw} cw=${s.cw}`);
    }
    assert.ok(finderMetrics.shelfAfter.length > 0, 'Expected .shelfblock nodes in finder');
    for (const a of finderMetrics.shelfAfter) {
      const content = String(a.content || '').trim();
      assert.ok(content === 'none' || content === 'normal', `.shelfblock::after must not render a legacy chevron/white chip, got content=${content}`);
      const whiteChip = /rgba?\(\s*2[0-9]{2}\s*,\s*2[0-9]{2}\s*,\s*2[0-9]{2}/.test(String(a.bg || ''));
      assert.equal(whiteChip, false, `.shelfblock::after must not paint a white chip background: ${a.bg}`);
    }
    assert.ok(finderMetrics.headBtns.length > 0, 'Expected visible finder header buttons');
    for (const b of finderMetrics.headBtns) {
      assert.ok(b.sw <= b.cw + 1, `Finder header button text overflows: "${b.label}" scrollWidth=${b.sw} clientWidth=${b.cw}`);
      assert.ok(b.right <= finderMetrics.iw + 1, `Finder header button overflows right: "${b.label}" right=${b.right} innerWidth=${finderMetrics.iw}`);
    }
    await assertNoOverflow(cdp, '390 finder home');
    // Toast (e.g. "已跳过引导") must stay above the floating finder search box, never cover it.
    const toastClear = await evalJs(cdp, `(() => {
      const t = document.querySelector('#toast');
      const qbox = document.querySelector('.anifinder .afqbox');
      if (!t || !qbox) return { hasToast: !!t, hasQbox: !!qbox };
      const cs = getComputedStyle(t);
      const tr = t.getBoundingClientRect();
      const qr = qbox.getBoundingClientRect();
      const visible = t.classList.contains('show') && tr.width > 0 && tr.height > 0
        && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0;
      return {
        hasToast: true,
        hasQbox: true,
        visible,
        show: t.classList.contains('show'),
        text: (t.textContent || '').trim(),
        toastTop: Math.round(tr.top * 10) / 10,
        toastBottom: Math.round(tr.bottom * 10) / 10,
        qboxTop: Math.round(qr.top * 10) / 10,
        qboxBottom: Math.round(qr.bottom * 10) / 10,
        toastBottomCss: cs.bottom,
      };
    })()`);
    assert.equal(toastClear.hasToast, true, '#toast element missing');
    assert.equal(toastClear.hasQbox, true, 'Finder .afqbox missing');
    if (toastClear.visible) {
      assert.ok(toastClear.toastBottom <= toastClear.qboxTop + 1,
        `Toast overlaps floating finder search box: toastBottom=${toastClear.toastBottom} qboxTop=${toastClear.qboxTop} (toast="${toastClear.text}")`);
    }
    // Dismiss the toast so the clickable-area assertion and screenshot are clean.
    await evalJs(cdp, `(() => { const t = document.querySelector('#toast'); if (t) t.classList.remove('show'); })()`);
    await sleep(150);
    await assertButtons(cdp, ['.anifinder .afqin', '.anifinder .afqgo'].filter(Boolean), 38);
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-390-finder-home.png'));
    console.log('[e2e] 1. 390x844 finder home ok', JSON.stringify(finderMetrics), JSON.stringify(toastClear));

    // Online search result panel fixture
    await evalJs(cdp, `(${buildOnlinePanelFixtureInPage.toString()})()`);
    await sleep(250);
    const onlineM = await evalJs(cdp, `(() => {
      if (window.MHWEB && MHWEB.mobile && MHWEB.mobile.normalizeDetailDom) MHWEB.mobile.normalizeDetailDom(document);
      const host = document.querySelector('.anifinder .mbody > .anosrchost > .anosrcp') || document.querySelector('.anifinder .anosrchost .anosrcp') || document.querySelector('.anosrchost');
      if (!host) return { missing: 'host' };
      const grid = host.querySelector('.osbody');
      const cov = host.querySelector('.oscov');
      const title = host.querySelector('.osname');
      const oslist = host.querySelector('.oslist') || host.querySelector('.eplist');
      if (!grid || !cov || !title || !oslist) {
        return { missing: 'parts', hasGrid: !!grid, hasCov: !!cov, hasTitle: !!title, hasList: !!oslist, cls: host.className };
      }
      const hostR = host.getBoundingClientRect(), flowR = grid.getBoundingClientRect();
      const covR = cov.getBoundingClientRect(), titleR = title.getBoundingClientRect();
      const row = oslist.querySelector('.eprow');
      const rowR = row ? row.getBoundingClientRect() : { height: 0, width: 0 };
      const cols = getComputedStyle(oslist).gridTemplateColumns.split(/\\s+/).filter(Boolean).length;
      return {
        isPage: host.classList.contains('mh-dpage'),
        hasFlow: !!host.querySelector('.mh-d-flow'),
        flowRatio: Math.round((flowR.width / Math.max(1, hostR.width)) * 100) / 100,
        cols: cols,
        rowH: Math.round(rowR.height * 10) / 10,
        rowW: Math.round(rowR.width * 10) / 10,
        covW: Math.round(covR.width),
        covRight: Math.round(covR.right * 10) / 10,
        titleLeft: Math.round(titleR.left * 10) / 10,
        titleFont: getComputedStyle(title).fontSize,
        titleText: (title.textContent || '').trim().slice(0, 20),
        hostRight: Math.round(hostR.right),
      };
    })()`);
    assert.ok(!onlineM.missing, `Online flat detail missing parts: ${JSON.stringify(onlineM)}`);
    assert.equal(onlineM.isPage, true, 'Embedded .anosrcp should carry mh-dpage');
    assert.equal(onlineM.hasFlow, false, 'Unified detail must not create legacy .mh-d-flow');
    assert.ok(onlineM.flowRatio >= 0.9, `Detail grid must span full card width (not narrow grid col), ratio=${onlineM.flowRatio}`);
    assert.ok(onlineM.covW >= 95 && onlineM.covW <= 115, `Unified detail cover width expected ~104px, got ${onlineM.covW}`);
    assert.equal(onlineM.titleFont, '17px', `Unified detail title font expected 17px, got ${onlineM.titleFont}`);
    assert.ok(onlineM.titleLeft >= onlineM.covRight - 4, `Title should sit to the right of cover: titleLeft=${onlineM.titleLeft} covRight=${onlineM.covRight}`);
    assert.equal(onlineM.cols, 5, `Episode list should be 5-col grid, got ${onlineM.cols}`);
    assert.ok(onlineM.rowW >= 40 && onlineM.rowH >= 36 && onlineM.rowH <= 44, `Episode cell too narrow/short: ${onlineM.rowW}x${onlineM.rowH}`);
    assert.ok(onlineM.hostRight <= 391, `Online host overflows right: ${onlineM.hostRight}`);
    await assertNoOverflow(cdp, '390 online search panel');
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-390-finder-online.png'));
    console.log('[e2e] 2. 390x844 online result panel ok', JSON.stringify(onlineM));

    // Empty query + tap mode button: must only show bottom toast, never re-focus input (iOS keyboard)
    const emptyMode = await evalJs(cdp, `(() => {
      const f = document.querySelector('.modal.anifinder');
      const input = f.querySelector('.afqin');
      const btn = f.querySelector('.afmodes button[data-afmode="dl"]');
      input.focus();
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.blur();
      const beforeActive = document.activeElement === input;
      btn.click();
      return { beforeActive, hasInput: !!input, hasBtn: !!btn };
    })()`);
    assert.equal(emptyMode.hasInput, true, 'Finder input missing for empty-query toast test');
    assert.equal(emptyMode.hasBtn, true, 'Finder dl mode button missing for empty-query toast test');
    assert.equal(emptyMode.beforeActive, false, 'Input should be blurred before clicking mode button');
    await sleep(250);
    const emptyToast = await evalJs(cdp, `(() => {
      const f = document.querySelector('.modal.anifinder');
      const input = f.querySelector('.afqin');
      const t = document.querySelector('#toast');
      const tr = t ? t.getBoundingClientRect() : null;
      const cs = t ? getComputedStyle(t) : null;
      return {
        activeIsInput: document.activeElement === input,
        toastExists: !!t,
        toastShow: !!(t && t.classList.contains('show')),
        toastText: t ? (t.textContent || '').trim() : '',
        toastVisible: !!(t && tr.width > 0 && tr.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'),
        toastBottomGap: t ? Math.round(window.innerHeight - tr.bottom) : -1,
      };
    })()`);
    assert.equal(emptyToast.activeIsInput, false, 'Empty-query mode tap must NOT re-focus input on mobile (keyboard would pop)');
    assert.ok(emptyToast.toastExists && emptyToast.toastVisible && (emptyToast.toastShow || emptyToast.toastText.length > 0), `Expected visible bottom toast on empty query: ${JSON.stringify(emptyToast)}`);
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-390-finder-empty-toast.png'));
    console.log('[e2e] 2b. empty-query mode tap toast-only ok', JSON.stringify(emptyToast));

    // ── 1z. Topbar inline search open: no insertBefore crash, clear x on LEFT of input, click clear works ──
    await evalJs(cdp, "(() => { if (typeof gotoTab === 'function') gotoTab('lib'); return true; })()");
    await sleep(250);
    const topSearchOpen = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      if (!bar) return { ok: false, err: 'mhTopbar missing' };
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
      };
      let btn = bar.querySelector('button.mh-top-btn[aria-label="搜索书库"]')
        || bar.querySelector('button.mh-top-btn[aria-label="搜索在线漫画"]');
      if (!btn) btn = [...bar.querySelectorAll('button.mh-top-btn[aria-label*="搜索"]')].find(visible) || null;
      if (!btn) btn = [...bar.querySelectorAll('[aria-label*="搜索"]')].find(visible) || null;
      if (!btn) return { ok: false, err: 'topbar search button not found' };
      const label = btn.getAttribute('aria-label') || '';
      let err = null;
      try { btn.click(); } catch (e) { err = String((e && e.stack) || e); }
      return { ok: true, label, err };
    })()`);
    assert.equal(topSearchOpen.ok, true, `Topbar search trigger unavailable: ${JSON.stringify(topSearchOpen)}`);
    assert.equal(topSearchOpen.err, null, `Topbar inline search open threw synchronously (insertBefore NotFoundError regression): ${topSearchOpen.err}`);
    await sleep(200);
    const topSearchState = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      const inp = bar ? bar.querySelector('.mh-top-sin') : null;
      const clr = bar ? bar.querySelector('.mh-top-sclr') : null;
      if (!inp || !clr) return { hasInp: !!inp, hasClr: !!clr };
      const ir = inp.getBoundingClientRect();
      inp.value = '链锯人';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        hasInp: true,
        hasClr: true,
        inpW: ir.width,
        clrBeforeInp: !!(clr.compareDocumentPosition(inp) & Node.DOCUMENT_POSITION_FOLLOWING),
        barSearchMode: bar.classList.contains('search-mode'),
        clrHiddenAfterInput: clr.hidden,
      };
    })()`);
    assert.equal(topSearchState.hasInp, true, `Topbar inline search input .mh-top-sin missing after opening search: ${JSON.stringify(topSearchState)}`);
    assert.equal(topSearchState.hasClr, true, `Topbar inline search clear button .mh-top-sclr missing after opening search: ${JSON.stringify(topSearchState)}`);
    assert.ok(topSearchState.inpW > 50, `Topbar inline search input must be visibly wide (>50px), got ${topSearchState.inpW}`);
    assert.equal(topSearchState.barSearchMode, true, 'Topbar must carry search-mode class while inline search is open');
    assert.equal(topSearchState.clrBeforeInp, true, 'Clear button must precede input in DOM');
    await sleep(100);
    const topSearchClear = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      const inp = bar ? bar.querySelector('.mh-top-sin') : null;
      const clr = bar ? bar.querySelector('.mh-top-sclr') : null;
      if (!inp || !clr) return { hasInp: !!inp, hasClr: !!clr };
      const ir = inp.getBoundingClientRect();
      const cr = clr.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth;
      const hiddenBefore = clr.hidden;
      clr.click();
      return {
        hasInp: true,
        hasClr: true,
        hiddenBefore,
        clrW: cr.width,
        clrRight: cr.right,
        inpLeft: ir.left,
        vw,
      };
    })()`);
    assert.equal(topSearchClear.hasInp, true, 'Topbar inline search input disappeared before clear-click check');
    assert.equal(topSearchClear.hasClr, true, 'Topbar inline search clear button disappeared before clear-click check');
    assert.equal(topSearchClear.hiddenBefore, false, 'Clear button must be visible after typing into topbar search');
    assert.ok(topSearchClear.clrW > 0, `Clear button must have non-zero width when shown, got ${topSearchClear.clrW}`);
    assert.ok(topSearchClear.clrRight <= topSearchClear.inpLeft + 2, `Clear x must sit LEFT of input: clrRight=${topSearchClear.clrRight} inpLeft=${topSearchClear.inpLeft}`);
    assert.ok(topSearchClear.clrRight < topSearchClear.vw * 0.75, `Clear x must not sit near the right-edge enter zone: clrRight=${topSearchClear.clrRight} vw=${topSearchClear.vw}`);
    await sleep(50);
    const topSearchCleared = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      const inp = bar ? bar.querySelector('.mh-top-sin') : null;
      const clr = bar ? bar.querySelector('.mh-top-sclr') : null;
      return { hasInp: !!inp, hasClr: !!clr, val: inp ? inp.value : null, hidden: clr ? clr.hidden : null };
    })()`);
    assert.equal(topSearchCleared.hasInp, true, 'Topbar inline search input missing after clear click');
    assert.equal(topSearchCleared.val, '', `Clear click must empty input value, got ${JSON.stringify(topSearchCleared.val)}`);
    assert.equal(topSearchCleared.hidden, true, 'Clear click must hide the clear button');
    const topSearchExit = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      if (!bar) return { how: 'no-bar' };
      const inp = bar.querySelector('.mh-top-sin');
      if (inp) {
        try { inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
      }
      const stillOpen = () => {
        const b = document.getElementById('mhTopbar');
        return !!(b && (b.classList.contains('search-mode') || b.querySelector('.mh-top-sin')));
      };
      let how = 'escape';
      if (stillOpen()) {
        const cancel = [...bar.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '取消');
        if (cancel) { cancel.click(); how = 'cancel'; }
      }
      return { how };
    })()`);
    await sleep(150);
    const topSearchClosed = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      return !bar || !bar.classList.contains('search-mode') || !bar.querySelector('.mh-top-sin');
    })()`);
    assert.equal(topSearchClosed, true, `Topbar inline search failed to exit search-mode (how=${JSON.stringify(topSearchExit)}): ${JSON.stringify(topSearchExit)}`);
    console.log('[e2e] 1z. topbar inline search left-x ok');

    // ── 8b. Topbar inline search: DOM wiped with stale topbarKey cache -> syncTopBar must self-heal rebuild ──
    const topHealOpen = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      if (!bar) return { ok: false, err: 'mhTopbar missing' };
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
      };
      let btn = bar.querySelector('button.mh-top-btn[aria-label="搜索书库"]')
        || bar.querySelector('button.mh-top-btn[aria-label="搜索在线漫画"]');
      if (!btn) btn = [...bar.querySelectorAll('button.mh-top-btn[aria-label*="搜索"]')].find(visible) || null;
      if (!btn) btn = [...bar.querySelectorAll('[aria-label*="搜索"]')].find(visible) || null;
      if (!btn) return { ok: false, err: 'topbar search button not found' };
      let err = null;
      try { btn.click(); } catch (e) { err = String((e && e.stack) || e); }
      return { ok: true, err };
    })()`);
    assert.equal(topHealOpen.ok, true, `Topbar search trigger unavailable for self-heal check: ${JSON.stringify(topHealOpen)}`);
    assert.equal(topHealOpen.err, null, `Topbar inline search open threw before self-heal check: ${topHealOpen.err}`);
    await sleep(200);
    const topHealBefore = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      return { hasInp: !!(bar && bar.querySelector('.mh-top-sin')), searchMode: !!(bar && bar.classList.contains('search-mode')) };
    })()`);
    assert.equal(topHealBefore.hasInp, true, `Topbar .mh-top-sin missing before self-heal check: ${JSON.stringify(topHealBefore)}`);
    assert.equal(topHealBefore.searchMode, true, `Topbar search-mode missing before self-heal check: ${JSON.stringify(topHealBefore)}`);
    const topHealSync = await evalJs(cdp, `(() => {
      const m = window.MHWEB && window.MHWEB._m;
      const bar = document.getElementById('mhTopbar');
      const left = bar ? bar.querySelector('.mh-top-l') : null;
      if (!m || typeof m.syncTopBar !== 'function') return { called: false, hasSync: !!(m && typeof m.syncTopBar === 'function') };
      if (!left) return { called: false, err: '.mh-top-l missing' };
      const keyBefore = m.state ? m.state.topbarKey : null;
      left.textContent = '';
      const hadInpAfterWipe = !!bar.querySelector('.mh-top-sin');
      m.syncTopBar();
      const inp = bar.querySelector('.mh-top-sin');
      const ir = inp ? inp.getBoundingClientRect() : null;
      return {
        called: true,
        keyBefore,
        keyAfter: m.state ? m.state.topbarKey : null,
        hadInpAfterWipe,
        hasInp: !!inp,
        inpW: ir ? Math.round(ir.width) : 0,
        searchMode: bar.classList.contains('search-mode'),
      };
    })()`);
    assert.equal(topHealSync.called, true, `window.MHWEB._m.syncTopBar() unavailable for self-heal check: ${JSON.stringify(topHealSync)}`);
    assert.equal(topHealSync.hadInpAfterWipe, false, `Wiping .mh-top-l should remove .mh-top-sin before sync: ${JSON.stringify(topHealSync)}`);
    assert.equal(topHealSync.hasInp, true, `syncTopBar() must rebuild .mh-top-sin after DOM wipe with stale topbarKey: ${JSON.stringify(topHealSync)}`);
    assert.equal(topHealSync.searchMode, true, `#mhTopbar must keep search-mode after self-heal rebuild: ${JSON.stringify(topHealSync)}`);
    const topHealExit = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      if (!bar) return { how: 'no-bar' };
      const inp = bar.querySelector('.mh-top-sin');
      if (inp) {
        try { inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (e) {}
      }
      const stillOpen = () => {
        const b = document.getElementById('mhTopbar');
        return !!(b && (b.classList.contains('search-mode') || b.querySelector('.mh-top-sin')));
      };
      let how = 'escape';
      if (stillOpen()) {
        const cancel = [...bar.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '取消');
        if (cancel) { cancel.click(); how = 'cancel'; }
      }
      return { how };
    })()`);
    await sleep(150);
    const topHealClosed = await evalJs(cdp, `(() => {
      const bar = document.getElementById('mhTopbar');
      return !bar || (!bar.classList.contains('search-mode') && !bar.querySelector('.mh-top-sin'));
    })()`);
    assert.equal(topHealClosed, true, `Topbar inline search failed to exit after self-heal rebuild (how=${JSON.stringify(topHealExit)}): ${JSON.stringify(topHealExit)}`);
    console.log('[e2e] 8b. topbar search self-heal rebuild ok', JSON.stringify({ before: topHealBefore, sync: topHealSync, exit: topHealExit }));

    // ── 2. Continue watching: 3:4 poster rail, native horizontal scroll, no compact entry / sheet ──
    await applyViewport(cdp, { width: 390, height: 844, mobile: true });
    await evalJs(cdp, `(() => { if (typeof gotoTab === 'function') gotoTab('anime'); })()`);
    await sleep(300);
    await evalJs(cdp, `(${fixtureHelpersInPage.toString()})(${JSON.stringify(coverUrls)})`);
    await evalJs(cdp, 'window.__buildResumeFixture(6)');
    await sleep(350);
    const resRail = await evalJs(cdp, `(() => {
      const box = document.getElementById('railResume');
      const title = box ? box.querySelector('.rrtitle') : null;
      const scroll = box ? box.querySelector('.rrscroll') : null;
      const cards = box ? [...box.querySelectorAll('.rrcard')] : [];
      const cov = cards[0] ? cards[0].querySelector('.rrcov') : null;
      const br = box ? box.getBoundingClientRect() : null;
      const cr = cov ? cov.getBoundingClientRect() : null;
      const scs = scroll ? getComputedStyle(scroll) : null;
      let scrolled = null;
      if (scroll) {
        const base = scroll.scrollLeft;
        if (scroll.scrollWidth > scroll.clientWidth + 1) {
          scroll.style.scrollBehavior = 'auto';
          scroll.scrollTo({ left: Math.min(scroll.clientWidth, scroll.scrollWidth - scroll.clientWidth), behavior: 'instant' });
          scrolled = scroll.scrollLeft;
          scroll.scrollLeft = base;
        }
      }
      return {
        inMain: !!document.querySelector('main #railResume'),
        compact: !!(box && box.classList.contains('mh-rr-compact')),
        hasTitle: !!title,
        titleDisplay: title ? getComputedStyle(title).display : 'missing',
        titleText: title ? (title.textContent || '').trim() : '',
        hasScroll: !!scroll,
        scrollDisplay: scs ? scs.display : 'missing',
        scrollDir: scs ? scs.flexDirection : 'missing',
        overflowX: scs ? scs.overflowX : 'missing',
        sw: scroll ? scroll.scrollWidth : 0,
        cw: scroll ? scroll.clientWidth : 0,
        scrolled,
        cardCount: cards.length,
        visibleCards: cards.filter((c) => {
          const r = c.getBoundingClientRect(); const cs = getComputedStyle(c);
          return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
        }).length,
        covW: cr ? Math.round(cr.width * 10) / 10 : 0,
        covH: cr ? Math.round(cr.height * 10) / 10 : 0,
        covRatio: cr && cr.width > 0 ? Math.round((cr.height / cr.width) * 1000) / 1000 : 0,
        boxW: br ? Math.round(br.width * 10) / 10 : 0,
        entryCount: document.querySelectorAll('.mh-rr-entry').length,
        sheetScrimCount: document.querySelectorAll('.mh-rr-sheet-scrim').length,
        sheetCount: document.querySelectorAll('.mh-rr-sheet').length,
      };
    })()`);
    assert.equal(resRail.inMain, true, '#railResume should sit inside main on anime tab');
    assert.equal(resRail.compact, false, '#railResume must NOT use legacy mh-rr-compact on mobile');
    assert.equal(resRail.entryCount, 0, 'Legacy .mh-rr-entry compact bar must be gone');
    assert.equal(resRail.sheetScrimCount, 0, 'Legacy .mh-rr-sheet-scrim must not exist by default');
    assert.equal(resRail.sheetCount, 0, 'Legacy .mh-rr-sheet must not exist by default');
    assert.equal(resRail.hasTitle, true, '#railResume .rrtitle missing');
    assert.notEqual(resRail.titleDisplay, 'none', '.rrtitle should be visible');
    assert.ok(resRail.titleText.length > 0, '.rrtitle should carry a heading text');
    assert.equal(resRail.hasScroll, true, '#railResume .rrscroll missing');
    assert.notEqual(resRail.scrollDisplay, 'none', '.rrscroll should be visible');
    assert.equal(resRail.scrollDir, 'row', `.rrscroll should be a horizontal flex row, got ${resRail.scrollDir}`);
    assert.ok(resRail.overflowX === 'auto' || resRail.overflowX === 'scroll', `.rrscroll must scroll horizontally: ${resRail.overflowX}`);
    assert.ok(resRail.cardCount >= 2, `Expected >=2 .rrcard in #railResume, got ${resRail.cardCount}`);
    assert.ok(resRail.visibleCards >= 2, `Expected >=2 visible .rrcard, got ${resRail.visibleCards}`);
    assert.ok(resRail.boxW > 280, `Resume rail should span content width, got ${resRail.boxW}`);
    if (resRail.sw > resRail.cw) {
      assert.ok(resRail.scrolled !== null && resRail.scrolled > 0, `.rrscroll overflow reported but not scrollable: sw=${resRail.sw} cw=${resRail.cw} scrollLeft=${resRail.scrolled}`);
    }
    assert.ok(resRail.covW > 0 && resRail.covH > 0, `Resume cover has zero size: ${resRail.covW}x${resRail.covH}`);
    assert.ok(resRail.covRatio >= 1.28 && resRail.covRatio <= 1.38, `Resume cover should be 3:4 poster (h/w 1.28~1.38), got ${resRail.covRatio}`);
    await assertNoOverflow(cdp, '390 resume rail');
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-390-resume-rail.png'));

    await evalJs(cdp, `(() => {
      const box = document.getElementById('railResume');
      const card = box ? box.querySelector('.rrcard') : null;
      const target = card ? (card.querySelector('.rrcov') || card) : null;
      if (!target) return false;
      const prevOpen = window.open;
      const prevRidx = card.getAttribute('data-ridx');
      window.open = () => null;
      card.setAttribute('data-ridx', '999');
      try {
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      } finally {
        window.open = prevOpen;
        if (prevRidx === null) card.removeAttribute('data-ridx'); else card.setAttribute('data-ridx', prevRidx);
      }
      return true;
    })()`);
    await sleep(250);
    const resTap = await evalJs(cdp, `(() => {
      const box = document.getElementById('railResume');
      return {
        stillOnPage: location.href.indexOf('mhE2E=') >= 0,
        compact: !!(box && box.classList.contains('mh-rr-compact')),
        entryCount: document.querySelectorAll('.mh-rr-entry').length,
        sheetScrimCount: document.querySelectorAll('.mh-rr-sheet-scrim').length,
        sheetCount: document.querySelectorAll('.mh-rr-sheet').length,
        scrollDisplay: box && box.querySelector('.rrscroll') ? getComputedStyle(box.querySelector('.rrscroll')).display : 'missing',
      };
    })()`);
    assert.equal(resTap.stillOnPage, true, 'Tapping a resume card unexpectedly navigated the page away');
    assert.equal(resTap.compact, false, '#railResume must not switch to mh-rr-compact after tapping a card');
    assert.equal(resTap.entryCount, 0, 'Tapping a resume card must not create .mh-rr-entry');
    assert.equal(resTap.sheetScrimCount, 0, 'Tapping a resume card must not create .mh-rr-sheet-scrim');
    assert.equal(resTap.sheetCount, 0, 'Tapping a resume card must not create .mh-rr-sheet');
    assert.notEqual(resTap.scrollDisplay, 'none', '.rrscroll should remain visible after tapping a resume card');
    await assertNoOverflow(cdp, '390 resume rail after card tap');
    console.log('[e2e] 3. Continue watching poster rail ok', JSON.stringify(resRail), JSON.stringify(resTap));

    // ── 2c. Non-pd-split full detail page: unified native-DOM mobile detail (mh-dpage; no .mh-d-flow) ──
    await evalJs(cdp, 'window.__buildFullDetailFixture()');
    await sleep(150);
    await evalJs(cdp, `(() => {
      if (window.MHWEB && window.MHWEB.mobile && typeof window.MHWEB.mobile.normalizeDetailDom === 'function') {
        window.MHWEB.mobile.normalizeDetailDom(document);
        return true;
      }
      return false;
    })()`);
    await waitFor(() => evalJs(cdp, `(() => {
      const m = document.querySelector('.modal.detail-fixture');
      return !!(m && m.classList.contains('mh-dpage') && !m.querySelector('.mh-d-flow'));
    })()`), 8000);
    // Wait >1.2s so any delayed setTimeout auto-scroll (onsrcScrollToHost) would show up as scrollTop != 0.
    await sleep(1200);
    const detailM = await evalJs(cdp, `(() => {
      const modal = document.querySelector('.modal.detail-fixture');
      const box = modal.querySelector('.modalbox');
      const mbody = modal.querySelector('.mbody') || box;
      const modalR = modal.getBoundingClientRect();
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden'
          && parseFloat(cs.opacity || '1') > 0;
      };
      const parseRgb = (s) => {
        const m = String(s || '').match(/rgba?\\(([^)]+)\\)/);
        if (!m) return null;
        const p = m[1].split(',').map((x) => parseFloat(x));
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      };

      // 1. Root mh-dpage exactly once, no legacy artificial containers.
      const hasDpage = modal.classList.contains('mh-dpage');
      let dpageCount = hasDpage ? 1 : 0;
      dpageCount += modal.querySelectorAll('.mh-dpage').length;
      const legacyCount = modal.querySelectorAll('.mh-d-flow, .mh-d-hero, .mh-d-acts, .mh-d-eps, .mh-d-desc, .mh-d-meta').length;

      // 2. Top-left back button (.mhead .mh-d-mainback).
      const back = modal.querySelector('.mhead .mh-d-mainback');
      const backR = back ? back.getBoundingClientRect() : null;
      const backInfo = {
        found: !!back,
        visible: visible(back),
        w: backR ? Math.round(backR.width * 10) / 10 : 0,
        h: backR ? Math.round(backR.height * 10) / 10 : 0,
        leftGap: backR ? Math.round((backR.left - modalR.left) * 10) / 10 : 9999,
        hasSvg: !!(back && String(back.innerHTML || '').includes('<svg')),
        ariaLabel: back ? back.getAttribute('aria-label') : null,
        dataA: back ? back.getAttribute('data-a') : null,
      };

      // 3. Cover (unified 104px width) near top, still pinned after 1.2s.
      const cover = modal.querySelector('.andetcov') || modal.querySelector('.oscov');
      const coverR = cover ? cover.getBoundingClientRect() : null;
      const coverInfo = {
        found: !!cover,
        visible: visible(cover),
        w: coverR ? Math.round(coverR.width * 10) / 10 : 0,
        topGap: coverR ? Math.round((coverR.top - modalR.top) * 10) / 10 : -1,
      };
      const scrollTops = {
        mbody: Math.round((mbody.scrollTop || 0) * 10) / 10,
        modal: Math.round((modal.scrollTop || 0) * 10) / 10,
        box: Math.round(((box && box.scrollTop) || 0) * 10) / 10,
      };

      // 4. Title containing 芙莉莲 visible, fontSize 17px (same as search detail).
      const titleCands = [...modal.querySelectorAll('.osname, .pd-hero-title, [data-card-name], .cardmain b')]
        .filter((el) => (el.textContent || '').includes('芙莉莲'));
      const titleEl = titleCands.find((el) => visible(el)) || titleCands[0] || null;
      const titleCs = titleEl ? getComputedStyle(titleEl) : null;
      const titleInfo = {
        found: !!titleEl,
        visible: visible(titleEl),
        font: titleCs ? titleCs.fontSize : 'missing',
        text: titleEl ? (titleEl.textContent || '').trim().slice(0, 24) : '',
        textIncludes: !!(titleEl && (titleEl.textContent || '').includes('芙莉莲')),
      };

      // 5. Visible episode list: 5-col grid, >=5 visible rows, non-blue text color.
      const eplists = [...modal.querySelectorAll('.eplist')];
      const eplist = eplists.find((el) => !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0) || null;
      const eplistCs = eplist ? getComputedStyle(eplist) : null;
      const visRows = eplist ? [...eplist.querySelectorAll('.eprow')].filter((el) => {
        const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        return !el.hidden && r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
      }) : [];
      const epColorSamples = visRows.slice(0, Math.min(3, visRows.length)).map((row) => {
        const rowCs = getComputedStyle(row);
        const lab = row.querySelector('.eplab') || row;
        return { row: rowCs.color, lab: getComputedStyle(lab).color };
      });
      const epColors = epColorSamples.map((s) => {
        const a = parseRgb(s.row); const b = parseRgb(s.lab);
        return { row: s.row, lab: s.lab, rowRgb: a, labRgb: b };
      });
      const epNonBlue = epColors.every((c) => (!c.rowRgb || c.rowRgb.b <= c.rowRgb.r + 30) && (!c.labRgb || c.labRgb.b <= c.labRgb.r + 30));
      const eplistInfo = {
        found: !!eplist,
        visible: visible(eplist),
        cols: eplistCs ? eplistCs.gridTemplateColumns.split(/\\s+/).filter(Boolean).length : 0,
        visRowCount: visRows.length,
        epNonBlue,
        epColors,
        rowH: visRows[0] ? Math.round(visRows[0].getBoundingClientRect().height * 10) / 10 : 0,
      };

      // 6. Actions: main play button not saturated-blue filled; no visible download button.
      const play = modal.querySelector('.mfoot [data-a="play"], .ondacts [data-a="play"], .mh-d-page-sel [data-a="play"], button[data-a="play"]');
      const playCs = play ? getComputedStyle(play) : null;
      const playBg = playCs ? playCs.backgroundColor : '';
      const playBgRgb = parseRgb(playBg);
      const playBgNotBlue = playBg === 'transparent' || !playBgRgb || playBgRgb.a <= 0.2 || playBgRgb.b <= playBgRgb.r + 60;
      const playR = play ? play.getBoundingClientRect() : null;
      const dlBtns = [...modal.querySelectorAll('#onDLBtn, [data-dl], button')].filter((b) => {
        const isDl = b.id === 'onDLBtn' || b.hasAttribute('data-dl') || /下载/.test((b.textContent || '').trim());
        return isDl && visible(b);
      });
      const actsInfo = {
        playFound: !!play,
        playVisible: visible(play),
        playW: playR ? Math.round(playR.width * 10) / 10 : 0,
        playH: playR ? Math.round(playR.height * 10) / 10 : 0,
        playBg,
        playBgNotBlue,
        visibleDownloadCount: dlBtns.length,
      };

      const allBtns = [...modal.querySelectorAll('button')].filter((b) => visible(b)).map((b) => {
        const r = b.getBoundingClientRect();
        return {
          label: b.getAttribute('data-a') || b.getAttribute('aria-label') || (b.textContent || '').trim().slice(0, 12) || b.className,
          w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
          left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10,
        };
      });

      // 7. Unified spec with search detail (:1489): cover ~104px, title 17px, eplist 5 cols.
      const specUnified = coverInfo.w >= 95 && coverInfo.w <= 115
        && titleInfo.font === '17px' && eplistInfo.cols === 5;

      return {
        hasDpage, dpageCount, legacyCount,
        back: backInfo,
        cover: coverInfo,
        scrollTops,
        title: titleInfo,
        eplist: eplistInfo,
        acts: actsInfo,
        specUnified,
        boxClientW: box ? box.clientWidth : 0,
        allBtns,
        visibleBtnCount: allBtns.length,
        iw: window.innerWidth,
      };
    })()`);
    assert.equal(detailM.hasDpage, true, 'Normalized mobile detail root must carry .mh-dpage');
    assert.equal(detailM.dpageCount, 1, `Detail tree must contain exactly 1 .mh-dpage (root only): ${detailM.dpageCount}`);
    assert.equal(detailM.legacyCount, 0, 'Legacy artificial containers (.mh-d-flow/.mh-d-hero/.mh-d-acts/.mh-d-eps/.mh-d-desc/.mh-d-meta) must not exist');
    assert.equal(detailM.back.found, true, '.mhead .mh-d-mainback back button missing');
    assert.equal(detailM.back.visible, true, 'Back button must be visible');
    assert.ok(detailM.back.w >= 28 && detailM.back.h >= 28, `Back button too small: ${detailM.back.w}x${detailM.back.h}`);
    assert.ok(detailM.back.leftGap <= 24, `Back button too far from modal left edge: leftGap=${detailM.back.leftGap}`);
    assert.equal(detailM.back.hasSvg, true, 'Back button innerHTML must contain <svg> arrow');
    assert.equal(detailM.back.ariaLabel, '返回', `Back button aria-label must be 返回, got ${detailM.back.ariaLabel}`);
    assert.equal(detailM.back.dataA, 'close', 'Back button must keep data-a="close" for close delegation');
    assert.equal(detailM.cover.found, true, 'Cover (.andetcov/.oscov) missing');
    assert.equal(detailM.cover.visible, true, 'Cover must be visible in first screen');
    assert.ok(detailM.cover.topGap >= 0 && detailM.cover.topGap <= 160, `Cover top gap out of range: ${detailM.cover.topGap}`);
    assert.ok(detailM.cover.w >= 95 && detailM.cover.w <= 115, `Unified cover width must be ~104px (95~115), got ${detailM.cover.w}`);
    assert.ok(Math.abs(detailM.scrollTops.mbody) < 5 && Math.abs(detailM.scrollTops.modal) < 5 && Math.abs(detailM.scrollTops.box) < 5,
      `Detail must stay pinned at top after 1.2s (no auto-jump to episodes): ${JSON.stringify(detailM.scrollTops)}`);
    assert.equal(detailM.title.found, true, 'Title element containing 芙莉莲 missing');
    assert.equal(detailM.title.visible, true, 'Title containing 芙莉莲 must be visible');
    assert.equal(detailM.title.textIncludes, true, 'Title text must include 芙莉莲');
    assert.equal(detailM.title.font, '17px', `Unified detail title font-size must be 17px, got ${detailM.title.font}`);
    assert.equal(detailM.eplist.found, true, 'Visible .eplist missing');
    assert.equal(detailM.eplist.visible, true, 'Visible .eplist must be visible');
    assert.equal(detailM.eplist.cols, 5, `Episode list must be 5-col grid, got cols=${detailM.eplist.cols}`);
    assert.ok(detailM.eplist.visRowCount >= 5, `Expected >=5 visible .eprow, got ${detailM.eplist.visRowCount}`);
    assert.equal(detailM.eplist.epNonBlue, true, `Episode row text must not be saturated blue: ${JSON.stringify(detailM.eplist.epColors)}`);
    assert.equal(detailM.acts.playFound, true, 'Main play button [data-a="play"] missing');
    assert.equal(detailM.acts.playBgNotBlue, true, `Main play action must not have saturated blue fill: bg=${detailM.acts.playBg}`);
    assert.equal(detailM.acts.visibleDownloadCount, 0, 'No download button may be visible on mobile detail');
    assert.equal(detailM.specUnified, true, `Library detail must match search detail spec (cover ~104 / title 17px / 5 cols): ${JSON.stringify({ coverW: detailM.cover.w, titleFont: detailM.title.font, cols: detailM.eplist.cols })}`);
    assert.ok(detailM.visibleBtnCount > 0, 'Expected visible buttons on mobile detail');
    for (const b of detailM.allBtns) {
      assert.ok(b.h >= 31.5, `Detail button "${b.label}" touch height < 32px: ${b.w}x${b.h}`);
      assert.ok(b.left >= -1 && b.right <= detailM.iw + 1,
        `Detail button "${b.label}" overflows viewport X: left=${b.left} right=${b.right} iw=${detailM.iw}`);
    }
    await evalJs(cdp, `(() => { const t = document.getElementById('toast'); if (t) t.classList.remove('show'); })()`);
    await assertNoOverflow(cdp, '390 detail unified');
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-390-anime-detail.png'));
    console.log('[e2e] 3b. 390x844 full detail ok', JSON.stringify(detailM));
    await evalJs(cdp, `document.querySelectorAll('.modal.detail-fixture').forEach((el) => el.remove())`);
    await sleep(100);

    // ── 3. 390×844 docked player + left peek eradication + bottom menu sheet ──
    await applyViewport(cdp, { width: 390, height: 844, mobile: true });
    await evalJs(cdp, `(${fixtureHelpersInPage.toString()})(${JSON.stringify(coverUrls)})`);
    await evalJs(cdp, 'window.__buildPlayerDockFixture("detail")');
    await sleep(200);
    await evalJs(cdp, `(() => {
      if (window.MHWEB && window.MHWEB.mobile && typeof window.MHWEB.mobile.normalizeDetailDom === 'function') {
        window.MHWEB.mobile.normalizeDetailDom(document);
        return true;
      }
      return false;
    })()`);
    await waitFor(() => evalJs(cdp, `(() => {
      const m = document.querySelector('.modal.pd-fixture');
      return !!(m && m.classList.contains('mh-dpage'));
    })()`), 8000);
    await evalJs(cdp, 'window.MHWEB._m.sanitizeMobilePlayerHost && window.MHWEB._m.sanitizeMobilePlayerHost()');
    await sleep(200);

    const pdM = await evalJs(cdp, `(() => {
      const modal = document.querySelector('.modal.pd-fixture');
      const box = modal.querySelector('.modalbox');
      const dock = modal.querySelector('.pdock');
      const cs = getComputedStyle(box);
      const br = box.getBoundingClientRect(), dr = dock.getBoundingClientRect();
      const handle = modal.querySelector('.pd-peek-handle');
      const hero = modal.querySelector('.dlleft');
      const acts = modal.querySelector('.mfoot') || modal.querySelector('.ondacts');
      const eps = modal.querySelector('.eplist');
      const desc = modal.querySelector('.carddesc') || modal.querySelector('.osdescbox');
      const row = modal.querySelector('.eplist .eprow');
      const rowR = row ? row.getBoundingClientRect() : null;
      const descR = desc ? desc.getBoundingClientRect() : null;
      const hidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden' || el.offsetHeight === 0;
      return {
        hasPeekClass: modal.classList.contains('pd-peek'),
        hasDpage: modal.classList.contains('mh-dpage'),
        pos: cs.position, transform: cs.transform, opacity: cs.opacity,
        dockW: Math.round(dr.width * 10) / 10,
        dockH: Math.round(dr.height * 10) / 10,
        dockRatio: dr.height > 0 ? Math.round((dr.width / dr.height) * 1000) / 1000 : 0,
        boxBelowDock: br.top >= dr.bottom - 2,
        handleDisplay: handle ? getComputedStyle(handle).display : 'missing',
        heroFound: !!hero,
        heroHidden: hidden(hero),
        actsFound: !!acts,
        actsHidden: hidden(acts),
        epsVisible: !!(eps && !hidden(eps)),
        descFound: !!desc,
        descVisible: !!(desc && descR.width > 0 && descR.height > 0 && !hidden(desc)),
        rowTop: rowR ? Math.round(rowR.top * 10) / 10 : -1,
        rowH: rowR ? Math.round(rowR.height * 10) / 10 : 0,
        ih: window.innerHeight,
      };
    })()`);
    assert.equal(pdM.hasPeekClass, false, 'Mobile docked modal must not keep .pd-peek');
    assert.equal(pdM.hasDpage, true, 'Docked detail host should be normalized with .mh-dpage');
    assert.notEqual(pdM.pos, 'fixed', 'Mobile docked .modalbox must not stay position:fixed (left drawer)');
    assert.ok(pdM.transform === 'none' || pdM.transform === 'matrix(1, 0, 0, 1, 0, 0)', `modalbox transform not cleared: ${pdM.transform}`);
    assert.ok(pdM.dockW > 0 && pdM.dockH > 0, `Docked player has zero size: ${pdM.dockW}x${pdM.dockH}`);
    assert.ok(pdM.dockRatio >= 1.6 && pdM.dockRatio <= 1.85, `Docked .pdock should be ~16:9 (w/h 1.6~1.85), got ${pdM.dockRatio}`);
    assert.ok(pdM.boxBelowDock, 'Vertical docked layout broken: modalbox not below player');
    assert.ok(pdM.handleDisplay === 'none' || pdM.handleDisplay === 'missing', `.pd-peek-handle must be hidden/removed on mobile: ${pdM.handleDisplay}`);
    assert.equal(pdM.heroFound, true, '.dlleft cover info block missing in docked detail host');
    assert.equal(pdM.heroHidden, true, '.dlleft (big cover info block) must be hidden in .pd-split docked detail');
    assert.equal(pdM.actsFound, true, '.mfoot/.ondacts missing in docked detail host');
    assert.equal(pdM.actsHidden, true, '.mfoot/.ondacts main action row must be hidden in .pd-split docked detail');
    assert.equal(pdM.epsVisible, true, '.eplist episode section must stay visible in docked detail');
    assert.equal(pdM.descFound, true, '.carddesc description missing in docked detail');
    assert.equal(pdM.descVisible, true, '.carddesc description should stay visible in docked detail');
    assert.ok(pdM.rowH > 0 && pdM.rowTop < pdM.ih, `First episode row not visible below docked player: rowTop=${pdM.rowTop} rowH=${pdM.rowH} ih=${pdM.ih}`);
    await assertNoOverflow(cdp, '390 docked player');

    // Ensure bars visible (desktop BARS_MS contract controls hiding)
    await evalJs(cdp, `(() => { const d = document.getElementById('pdock'); d.classList.remove('bars-off'); if (window.MHPLAYER && window.MHPLAYER.showBars) window.MHPLAYER.showBars(); })()`);
    await sleep(100);
    await assertButtons(cdp, ['#pdQueue', '#pdSrc', '#pdClose', '#pdPrev', '#pdPlay', '#pdNext', '#pdFull'], 38);

    // 4b. Right-middle screen-lock button + thin seek thumb variable + lock toggle
    const lockM = await evalJs(cdp, `(() => {
      const d = document.getElementById('pdock');
      if (window.MHPLAYER && window.MHPLAYER.showBars) window.MHPLAYER.showBars();
      d.classList.remove('bars-off');
      const lockBtn = document.getElementById('mhScreenLock');
      const lr = lockBtn ? lockBtn.getBoundingClientRect() : null;
      const rangeEl = d.querySelector('.pdrange');
      const thumbVar = rangeEl ? getComputedStyle(rangeEl).getPropertyValue('--slider-thumb').trim() : '';
      return {
        hasLock: !!lockBtn,
        lockW: lr ? Math.round(lr.width) : 0,
        lockH: lr ? Math.round(lr.height) : 0,
        thumbVar,
        hasRange: !!rangeEl,
      };
    })()`);
    assert.equal(lockM.hasLock, true, 'Player screen lock button #mhScreenLock missing');
    assert.ok(lockM.lockW >= 34 && lockM.lockH >= 34, `#mhScreenLock button too small: ${lockM.lockW}x${lockM.lockH}`);
    assert.equal(lockM.hasRange, true, 'Player seek input .pdrange missing');
    assert.ok(lockM.thumbVar.length > 0, `Player .pdrange --slider-thumb variable not resolved: "${lockM.thumbVar}"`);
    await evalJs(cdp, `document.getElementById('mhScreenLock').click()`);
    await sleep(100);
    const lockOn = await evalJs(cdp, `({ locked: document.getElementById('pdock').classList.contains('mh-slocked') })`);
    assert.equal(lockOn.locked, true, 'Tapping #mhScreenLock should add mh-slocked to #pdock');
    await evalJs(cdp, `document.getElementById('mhScreenLock').click()`);
    await sleep(100);
    const lockOff = await evalJs(cdp, `({ locked: document.getElementById('pdock').classList.contains('mh-slocked') })`);
    assert.equal(lockOff.locked, false, 'Tapping #mhScreenLock again should unlock and remove mh-slocked');
    await evalJs(cdp, `(() => { const d = document.getElementById('pdock'); d.classList.remove('bars-off'); if (window.MHPLAYER && window.MHPLAYER.showBars) window.MHPLAYER.showBars(); })()`);
    await sleep(80);
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-390-player-docked.png'));
    console.log('[e2e] 4b. screen lock button & slider thumb ok', JSON.stringify(lockM), JSON.stringify(lockOn), JSON.stringify(lockOff));

    const darkLook = await applyLookTheme(cdp, 'dark');
    console.log('[e2e] dark look applied through look.tone+applyLook()', JSON.stringify(darkLook));
    await evalJs(cdp, `(() => {
      const d = document.getElementById('pdock'), m = document.getElementById('pdMenu'), inn = document.getElementById('pdMenuIn');
      inn.innerHTML = '<div class="pdmh"><b>选集</b></div><div class="pdmscroll">'
        + Array.from({ length: 16 }, (_, i) => '<button type="button" class="pdopt">' + (i + 1) + '  第 ' + (i + 1) + ' 集</button>').join('') + '</div>';
      m.hidden = false;
      d.classList.add('menu-on');
    })()`);
    await sleep(300);
    const menuRect = await evalJs(cdp, `(() => {
      const menuEl = document.getElementById('pdMenu');
      const r = menuEl.getBoundingClientRect();
      const bg = getComputedStyle(menuEl).backgroundColor;
      const nums = bg.match(/[0-9]+/g) || [];
      const bgDark = nums.length >= 3 && (Number(nums[0]) + Number(nums[1]) + Number(nums[2])) / 3 < 90;
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), ih: window.innerHeight, bg, bgDark };
    })()`);
    assert.ok(menuRect.bottom <= menuRect.ih + 2 && menuRect.bottom >= menuRect.ih - 40, `Player menu sheet not anchored to viewport bottom: ${JSON.stringify(menuRect)}`);
    assert.ok(menuRect.top >= 0, `Player menu sheet overflows top: ${JSON.stringify(menuRect)}`);
    assert.equal(menuRect.bgDark, true, `Player menu sheet should use a high-contrast dark background, got ${menuRect.bg}`);
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-390-player-menu.png'));
    const restoredLook = await restoreLookTheme(cdp);
    console.log('[e2e] 4. 390x844 docked player & menu sheet ok', JSON.stringify(pdM), JSON.stringify(menuRect), JSON.stringify(restoredLook));

    // ── 4. 844×390 landscape: player fills screen, menu still bottom sheet ──
    await applyViewport(cdp, { width: 844, height: 390, mobile: true });
    await evalJs(cdp, `(${fixtureHelpersInPage.toString()})(${JSON.stringify(coverUrls)})`);
    await evalJs(cdp, 'window.__buildPlayerDockFixture("detail")');
    await sleep(350);
    await evalJs(cdp, `(() => {
      const d = document.getElementById('pdock'), m = document.getElementById('pdMenu');
      d.classList.remove('bars-off', 'menu-on');
      m.hidden = true;
      if (window.MHPLAYER && window.MHPLAYER.showBars) window.MHPLAYER.showBars();
    })()`);
    await sleep(150);
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-844x390-landscape-player.png'));
    await evalJs(cdp, `(() => {
      const d = document.getElementById('pdock'), m = document.getElementById('pdMenu'), inn = document.getElementById('pdMenuIn');
      inn.innerHTML = '<div class="pdmh"><b>选集</b><button class="pdmx" type="button" aria-label="关闭菜单">✕</button></div><div class="pdmscroll">'
        + Array.from({ length: 20 }, (_, i) => '<button type="button" class="pdopt' + (i === 0 ? ' on' : '') + '">' + (i + 1) + '  第 ' + (i + 1) + ' 集</button>').join('') + '</div>';
      m.hidden = false;
      d.classList.add('menu-on');
    })()`);
    await sleep(250);
    const landM = await evalJs(cdp, `(() => {
      const dock = document.getElementById('pdock').getBoundingClientRect();
      const menuEl = document.getElementById('pdMenu');
      const menu = menuEl.getBoundingClientRect();
      const closeBtn = menuEl.querySelector('.pdmh button');
      const cr = closeBtn ? closeBtn.getBoundingClientRect() : null;
      return {
        isLand: document.body.classList.contains('mh-landscape'),
        dockH: Math.round(dock.height), ih: window.innerHeight,
        menuTop: Math.round(menu.top), menuBottom: Math.round(menu.bottom), menuW: Math.round(menu.width), menuH: Math.round(menu.height),
        closeBtnSize: cr ? Math.round(cr.width) + 'x' + Math.round(cr.height) : null,
      };
    })()`);
    assert.ok(landM.isLand, 'Expected mh-landscape class in 844x390');
    assert.ok(landM.dockH >= landM.ih - 4, `Landscape pdock should fill height: ${landM.dockH} vs ${landM.ih}`);
    assert.ok(landM.menuTop >= 0, `Landscape pdMenu overflows top: ${JSON.stringify(landM)}`);
    assert.ok(landM.menuH >= 180, `Landscape pdMenu too short: ${JSON.stringify(landM)}`);
    assert.ok(landM.menuBottom <= landM.ih + 2 && landM.menuBottom >= landM.ih - 40, `Landscape pdMenu must be bottom sheet, got ${JSON.stringify(landM)}`);
    await assertNoOverflow(cdp, '844x390 landscape player');
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-844x390-landscape.png'));
    console.log('[e2e] 5. 844x390 landscape ok', JSON.stringify(landM));

    // ── 5. 375×812 compact phone ──
    await applyViewport(cdp, { width: 375, height: 812, mobile: true });
    await evalJs(cdp, `(() => { if (typeof gotoTab === 'function') gotoTab('anime'); const b = document.getElementById('aniFind'); if (b) b.click(); })()`);
    await waitFor(() => evalJs(cdp, `!!document.querySelector('.modal.anifinder .afqin')`));
    await sleep(400);
    const finder375 = await evalJs(cdp, `(() => {
      const f = document.querySelector('.modal.anifinder');
      const inR = f.querySelector('.afqin').getBoundingClientRect();
      const headR = f.querySelector('.mhead').getBoundingClientRect();
      const modesR = f.querySelector('.afmodes').getBoundingClientRect();
      const exitR = f.querySelector('.af-exit').getBoundingClientRect();
      const fcs = getComputedStyle(f.querySelector('.afqin'));
      return {
        inW: Math.round(inR.width * 10) / 10, inH: Math.round(inR.height * 10) / 10,
        inFont: fcs.fontSize, inLeft: Math.round(inR.left * 10) / 10, inRight: Math.round(inR.right * 10) / 10,
        headH: Math.round(headR.height * 10) / 10,
        modesW: Math.round(modesR.width * 10) / 10,
        exitW: Math.round(exitR.width * 10) / 10,
        headOneLine: headR.height <= 72,
      };
    })()`);
    assert.ok(finder375.inW >= 120, `375px finder input too narrow: ${finder375.inW}`);
    assert.ok(finder375.inH >= 44, `375px finder input too short: ${finder375.inH}`);
    assert.equal(finder375.inFont, '16px', '375px finder input font-size should stay 16px');
    assert.ok(finder375.headOneLine, `375px finder mhead wrapped/too tall: ${finder375.headH}`);
    assert.ok(finder375.inRight <= 376, `375px finder input overflows right: ${finder375.inRight}`);
    await assertNoOverflow(cdp, '375 finder');
    const wsInline = await evalJs(cdp, `(() => {
      const row = document.createElement('div');
      row.className = 'ws-row mh-set-inline';
      row.id = 'mhE2eWsRow';
      row.innerHTML = '<div class="ws-row-info"><div class="ws-row-t">测试行</div></div><div class="ws-row-ctl"><button type="button" class="small">确定</button></div>';
      document.body.appendChild(row);
      try {
        const infoR = row.querySelector('.ws-row-info').getBoundingClientRect();
        const ctlR = row.querySelector('.ws-row-ctl').getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        return {
          flexDirection: getComputedStyle(row).flexDirection,
          rowH: Math.round(rr.height),
          sameLine: Math.abs((infoR.top + infoR.height / 2) - (ctlR.top + ctlR.height / 2)) <= 4 && ctlR.left >= infoR.right - 1,
        };
      } finally {
        row.remove();
      }
    })()`);
    assert.equal(wsInline.flexDirection, 'row', `375 ws-row.mh-set-inline should be horizontal row: ${JSON.stringify(wsInline)}`);
    assert.ok(wsInline.rowH > 0 && wsInline.rowH <= 90, `375 ws-row.mh-set-inline should stay single-line height: ${JSON.stringify(wsInline)}`);
    assert.equal(wsInline.sameLine, true, `375 ws-row.mh-set-inline should place label left and button right on one line: ${JSON.stringify(wsInline)}`);
    await screenshot(path.join(ARTIFACT_DIR, 'mobile-375-finder.png'));
    console.log('[e2e] 6. 375x812 compact phone ok', JSON.stringify(finder375));

    // ── 6. 1440×900 desktop regression: desktop left drawer & layout untouched ──
    await applyViewport(cdp, { width: 1440, height: 900, mobile: false });
    await evalJs(cdp, `(${fixtureHelpersInPage.toString()})(${JSON.stringify(coverUrls)})`);
    await evalJs(cdp, 'window.__buildPlayerDockFixture("detail")');
    await sleep(300);
    const deskM = await evalJs(cdp, `(() => {
      const modal = document.querySelector('.modal.pd-fixture');
      const box = modal.querySelector('.modalbox');
      const rail = document.querySelector('.rail');
      return {
        isMobileClass: document.body.classList.contains('mh-mobile'),
        boxPos: getComputedStyle(box).position,
        handleDisplay: getComputedStyle(modal.querySelector('.pd-peek-handle')).display,
        mhpeekAlive: !!(window.MHPEEK && typeof window.MHPEEK.attach === 'function'),
        railFound: !!rail,
        rrEntryCount: document.querySelectorAll('.mh-rr-entry').length,
        rrSheetCount: document.querySelectorAll('.mh-rr-sheet').length,
        rrSheetScrimCount: document.querySelectorAll('.mh-rr-sheet-scrim').length,
        rrCompact: !!document.querySelector('#railResume.mh-rr-compact'),
      };
    })()`);
    assert.equal(deskM.isMobileClass, false, 'Desktop should not have mh-mobile');
    assert.equal(deskM.boxPos, 'fixed', 'Desktop pd-split .modalbox must remain fixed left drawer');
    assert.equal(deskM.mhpeekAlive, true, 'Desktop MHPEEK must remain intact');
    assert.equal(deskM.rrEntryCount, 0, 'Desktop must not render mobile .mh-rr-entry compact bar');
    assert.equal(deskM.rrSheetCount, 0, 'Desktop must not render .mh-rr-sheet');
    assert.equal(deskM.rrSheetScrimCount, 0, 'Desktop must not render .mh-rr-sheet-scrim');
    assert.equal(deskM.rrCompact, false, 'Desktop #railResume must not carry mobile mh-rr-compact class');
    await screenshot(path.join(ARTIFACT_DIR, 'desktop-1440-docked-check.png'));
    console.log('[e2e] 7. Desktop 1440x900 regression contract ok', JSON.stringify(deskM));

    assert.equal(consoleErrors.length, 0, `Unexpected runtime exceptions: ${consoleErrors.join('; ')}`);
    console.log('[e2e] PASS web-mobile-layout.mjs');
  } catch (err) {
    try {
      await screenshot(path.join(ARTIFACT_DIR, 'web-mobile-layout-fail.png'));
      console.error(`[e2e] Failure screenshot: ${path.join(ARTIFACT_DIR, 'web-mobile-layout-fail.png')}`);
    } catch { }
    throw err;
  } finally {
    await close();
    await srv.close();
  }
}

main().catch((err) => {
  console.error('[e2e] FAIL web-mobile-layout.mjs:', err);
  process.exit(1);
});
