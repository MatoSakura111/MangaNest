/* web-mobile-screenshots.mjs — MangaNest 网页版手机端「真深色 + 真浅色」截图脚本。
 * 用法：node tools/e2e/web-mobile-screenshots.mjs [distDir] [outDir]
 * 默认：distDir=webapp/dist，outDir=artifacts/e2e/mobile-shots（与 web-mobile-layout.mjs
 * 写在 artifacts/e2e/ 根层的 PNG 文件名零重叠）。
 * 只截屏，不改仓库任何文件。真深/浅色通过真实 UI 按钮切换：
 * #presetGrid button.preset 选深/浅预设 + #inkMode [data-tone] 选墨色倾向，
 * 避免直接访问 esbuild IIFE 里的 window.look，也避免只加 body.dark 导致
 * 行内 --glass-tint 仍是浅色值的旧坑。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchEdge, startStaticServer } from './cdp-helper.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_DIR = process.argv[2] ? path.resolve(process.argv[2]) : path.join(REPO_ROOT, 'webapp', 'dist');
const OUT_DIR = process.argv[3] ? path.resolve(process.argv[3]) : path.join(REPO_ROOT, 'artifacts', 'e2e', 'mobile-shots');
fs.mkdirSync(OUT_DIR, { recursive: true });

const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function evalJs(cdp, expression) {
  const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed');
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(stepMs);
  }
  throw lastErr || new Error('waitFor timeout');
}

/* 内联渐变 SVG 封面（data URI，不依赖外网）。 */
function coverSvg(hue1, hue2) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue1},70%,55%)"/><stop offset="1" stop-color="hsl(${hue2},70%,35%)"/></linearGradient></defs><rect width="300" height="420" fill="url(#g)"/></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing ${path.join(DIST_DIR, 'index.html')} — dist 尚未构建，请先跑 build_web.ps1`);
  }
  const results = [];
  const srv = await startStaticServer(DIST_DIR);
  const edge = await launchEdge({ headless: true });
  const { cdp, screenshot, close } = edge;
  try {
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
      screenWidth: 390, screenHeight: 844,
    });
    await cdp('Emulation.setUserAgentOverride', { userAgent: PHONE_UA });
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp('Page.navigate', { url: `${srv.url}?mhE2E=${Date.now()}-390x844` });

    // 等 app 起来 + 手机版 body class
    await waitFor(() => evalJs(cdp, `location.href.indexOf('mhE2E=') >= 0 && !!(window.MHWEB && window.MHWEB.virtualApi)`));
    await sleep(600);
    // 关闭向导 / 开屏弹窗（沿用 web-mobile-layout 的做法）
    for (let i = 0; i < 4; i += 1) {
      const open = await evalJs(cdp, `(() => {
        const m = document.querySelector('#wizard') || [...document.querySelectorAll('.modal')].find((x) => x.textContent.includes('你想先看什么') && x.getBoundingClientRect().width > 100);
        if (!m) return false;
        const r = m.getBoundingClientRect();
        return r.width > 100 && getComputedStyle(m).display !== 'none' && getComputedStyle(m).visibility !== 'hidden';
      })()`);
      if (!open) break;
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
    await waitFor(() => evalJs(cdp, `document.body.classList.contains('mh-web') && document.body.classList.contains('mh-mobile')`));
    await sleep(350);

    // ── 真深/浅色切换：点真实 UI 按钮（预设 + 墨色倾向），并复核 CSS 变量确实变了 ──
    async function setTheme(isDark) {
      const ev = await evalJs(cdp, `(() => {
        const isDark = ${isDark ? 'true' : 'false'};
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
        if (!toneBtn) return { ok: false, why: 'tone button missing in #inkMode' };
        toneBtn.click();
        const cs = getComputedStyle(document.body);
        return {
          ok: true,
          bg: cs.backgroundColor,
          ink: cs.getPropertyValue('--ink').trim(),
          tint: cs.getPropertyValue('--glass-tint').trim(),
          bodyDark: document.body.classList.contains('dark'),
          tone: isDark ? 'dark' : 'light',
        };
      })()`);
      if (!ev || !ev.ok) throw new Error('setTheme failed: ' + (ev && ev.why));
      await sleep(300);
      // 复核（切换 300ms 后再读一次）
      const check = await evalJs(cdp, `(() => {
        const cs = getComputedStyle(document.body);
        return { bg: cs.backgroundColor, ink: cs.getPropertyValue('--ink').trim(), tint: cs.getPropertyValue('--glass-tint').trim(), dark: document.body.classList.contains('dark') };
      })()`);
      console.log(`[theme] ${isDark ? 'DARK' : 'LIGHT'} bodyBg=${check.bg} --ink=${check.ink} --glass-tint=${check.tint} body.dark=${check.dark}`);
      return check;
    }

    async function shot(name) {
      await evalJs(cdp, `(() => { const t = document.getElementById('toast'); if (t) { t.classList.remove('show'); } })()`);
      await sleep(180);
      const file = path.join(OUT_DIR, name + '.png');
      await screenshot(file);
      results.push({ file, ok: true, note: 'ok' });
      console.log('[shot]', file);
    }

    function wrap(name, fn) {
      return async () => {
        try { await fn(); }
        catch (err) {
          results.push({ file: name, ok: false, note: String(err && err.message || err).slice(0, 300) });
          console.error('[FAIL]', name, err && err.message || err);
          const dom = await evalJs(cdp, `(() => {
            const ms = [...document.querySelectorAll('.modal')].map((m) => m.className).slice(0, 6);
            return JSON.stringify({ modals: ms, body: document.body.className });
          })()`).catch(() => '');
          console.error('[DOM]', dom);
        }
      };
    }

    // 回到干净起点：关掉所有 fixture modal / dock
    async function cleanSlate() {
      await evalJs(cdp, `(() => {
        document.querySelectorAll('.modal.pd-fixture, .modal.detail-fixture, .modal.mh-cap-fix').forEach((el) => el.remove());
        const pd = document.getElementById('pdock');
        if (pd && !pd.closest('.pd-fixture')) { /* 保留真 dock */ }
        document.body.classList.remove('pd-open');
        const m = document.querySelector('.modal.anifinder');
        if (m) { const c = m.querySelector('[data-a="close"]'); if (c) c.click(); }
        return true;
      })()`);
      await sleep(250);
    }

    // 注入页面端封面生成器（内联渐变 SVG data URI，不依赖外网）
    await evalJs(cdp, `window.__mhCoverSvg = ${coverSvg.toString()}; true`);

    // 构造「继续观看」rail fixture（真实结构 .rrtitle + .rrscroll + 6 .rrcard）
    async function buildResume(count = 6) {
      return evalJs(cdp, `(() => {
        const box = document.getElementById('railResume');
        if (!box) return { ok: false, why: 'no #railResume' };
        box.innerHTML = '';
        const title = document.createElement('div');
        title.className = 'railgroup rrtitle';
        title.textContent = '继续观看';
        const scroll = document.createElement('div');
        scroll.className = 'rrscroll';
        const covers = [window.__mhCoverSvg(210, 260), window.__mhCoverSvg(330, 20), window.__mhCoverSvg(150, 200), window.__mhCoverSvg(280, 320), window.__mhCoverSvg(40, 90), window.__mhCoverSvg(120, 170)];
        for (let i = 0; i < ${count}; i += 1) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'rrcard anircard';
          btn.dataset.ridx = String(i);
          btn.dataset.path = 'local:/anime/' + i + '.mp4';
          btn.innerHTML = '<img class="rrcov" src="' + covers[i % covers.length] + '" alt="">'
            + '<span class="rrbody"><b>葬送的芙莉莲 第 ' + (i + 1) + ' 集</b>'
            + '<i><span class="rr-ep">看到第 ' + (i + 1) + ' 集</span><span class="rr-tot">共 28 集</span></i>'
            + '<span class="rrbar"><span style="width:' + (20 + i * 12) + '%"></span></span></span>';
          scroll.appendChild(btn);
        }
        box.appendChild(title);
        box.appendChild(scroll);
        box.hidden = false;
        const m = window.MHWEB && (window.MHWEB._m || window.MHWEB.mobile);
        if (m) {
          if (typeof m.syncResumePlacement === 'function') m.syncResumePlacement();
          if (typeof m.syncResumeView === 'function') m.syncResumeView();
        }
        if (typeof window.MHWEB !== 'undefined' && window.MHWEB.mobile && typeof window.MHWEB.mobile.syncResumeView === 'function') {
          window.MHWEB.mobile.syncResumeView();
        }
        window.scrollTo(0, 0);
        return { ok: true, cards: box.querySelectorAll('.rrcard').length };
      })()`);
    }

    // 构造完整详情 fixture（D1 标准结构）
    async function buildDetail() {
      return evalJs(cdp, `(() => {
        document.querySelectorAll('.modal.pd-fixture, .modal.detail-fixture, .modal.mh-cap-fix').forEach((el) => el.remove());
        const cover = window.__mhCoverSvg(260, 310);
        const tags = ['奇幻', '冒险', '治愈', '魔法', '公路片', '轻改'];
        const facts = [['集数', '28 集'], ['类型', '奇幻 / 冒险 / 治愈'], ['来源', '在线源'], ['首播', '2026-01-10']];
        const eps = Array.from({ length: 12 }, (_, i) => {
          const st = i === 2 ? ' last' : i > 2 ? '' : '';
          return '<button type="button" class="eprow' + st + (i < 3 ? ' seen' : '') + '" data-path="local:/a/' + i + '">'
            + '<span class="eplab">' + (i + 1) + '</span>'
            + '<span class="epname">第 ' + (i + 1) + ' 话 ' + ['启程','村落的日常','危险的魔物','新的旅伴','断崖之下','雨夜的宿营地','北方的要塞','古龙的回响','祭典之夜','长路漫漫','决意','再出发'][i] + '</span>'
            + '<span class="epst">' + (i < 2 ? '已看' : i === 2 ? '上次' : '待看') + '</span>'
            + '<span class="epplay">▶</span></button>';
        }).join('');
        const modal = document.createElement('div');
        modal.className = 'modal anidetail dl-c page mh-cap-fix';
        modal.style.display = 'flex';
        modal.innerHTML = '<div class="modalbox">'
          + '<div class="mhead">'
          + '<button class="ghost small" type="button" data-a="close">✕</button>'
          + '<b>葬送的芙莉莲 第二季</b>'
          + '</div>'
          + '<div class="mbody">'
          + '<div class="dlleft">'
          + '<div class="andet">'
          + '<div class="andetcov"><img class="cvimg" src="' + cover + '" alt=""></div>'
          + '<div class="cardside">'
          + '<b class="pd-hero-title">葬送的芙莉莲 第二季</b>'
          + '<button class="pd-facts-tog" type="button" data-pd-facts-tog><span>在线源 · 28 集 · 已看 3 集</span><i>▾</i></button>'
          + '<dl class="infolist">' + facts.map((r) => '<dt>' + r[0] + '</dt><dd>' + r[1] + '</dd>').join('') + '</dl>'
          + '<div class="cardostags"><b class="cardostags-h">标签</b><div class="cardostags-list">'
          + tags.map((t) => '<span class="ostag">' + t + '</span>').join('')
          + '</div></div>'
          + '</div></div></div>'
          + '<div class="dlright">'
          + '<div class="cardmain">'
          + '<div class="osnamerow"><b class="osname" data-card-name>葬送的芙莉莲 第二季</b><button class="ghost small oskeep" type="button" data-card-keep>追番</button></div>'
          + '<div class="carddesc" data-slot-desc><div class="osdesc">魔法使芙莉莲与伙伴们踏上新的旅程，这是一段用于测试手机端详情页简介排版、换行与截断效果的说明文字，写满四行好让设计看得清楚。</div></div>'
          + '</div>'
          + '<div class="dlrightnav"><div class="dlrnav-l"><b class="dlrnav-count" data-dlrn-count>共 28 集</b></div>'
          + '<div class="dlrnav-r"><button class="ghost small" type="button" data-a="epmode">选集</button></div></div>'
          + '<div class="dlrightbody"><div class="eplist">' + eps + '</div></div>'
          + '</div></div>'
          + '<div class="mfoot">'
          + '<span class="andfootacts">'
          + '<button class="ghost small" type="button" data-a="finished"><span>标为已看完</span></button>'
          + '<button class="ghost small" type="button" data-a="dir">打开目录</button>'
          + '<button class="primary" type="button" data-a="play">继续播放</button>'
          + '</span></div></div>';
        document.body.appendChild(modal);
        const m = window.MHWEB && (window.MHWEB.mobile || window.MHWEB._m);
        if (m && typeof m.normalizeDetailDom === 'function') m.normalizeDetailDom(document);
        return { ok: true };
      })()`);
    }

    const themes = [['dark', true], ['light', false]];

    for (const [prefix, isDark] of themes) {
      await setTheme(isDark);

      // ── 01-resume ──
      await wrap(prefix + '-01-resume', async () => {
        await evalJs(cdp, `(() => { if (typeof gotoTab === 'function') gotoTab('anime'); window.scrollTo(0, 0); })()`);
        await sleep(400);
        const r = await buildResume(6);
        if (!r || !r.ok) throw new Error('buildResume: ' + (r && r.why));
        await evalJs(cdp, `window.scrollTo(0, 0)`);
        await sleep(300);
        await shot(prefix + '-01-resume');
      })();

      // ── 02-search（anifinder 默认 + 输入建议） ──
      await wrap(prefix + '-02-search', async () => {
        await evalJs(cdp, `(() => { const b = document.getElementById('aniFind'); if (b) b.click(); else if (typeof gotoTab === 'function') gotoTab('anime'); })()`);
        await waitFor(() => evalJs(cdp, `!!document.querySelector('.modal.anifinder')`));
        await sleep(400);
        // 确保 .srowstrip 有卡片；无数据就往 3 个 .shelfblock 里塞渐变封面
        const st = await evalJs(cdp, `(() => {
          const f = document.querySelector('.modal.anifinder');
          if (!f) return { ok: false, why: 'no anifinder' };
          let strips = [...f.querySelectorAll('.shelfblock .srowstrip')];
          if (strips.length === 0) {
            const mbody = f.querySelector('.mbody') || f;
            for (let s = 0; s < 3; s += 1) {
              const block = document.createElement('div');
              block.className = 'shelfblock';
              block.innerHTML = '<div class="shelfcap"><b>' + ['季度新番','人气推荐','最近更新'][s] + '</b></div><div class="srowstrip"></div>';
              mbody.appendChild(block);
              const strip = block.querySelector('.srowstrip');
              for (let i = 0; i < 6; i += 1) {
                const c = document.createElement('div');
                c.className = 'stripcell';
                c.innerHTML = '<img class="cvimg" src="' + window.__mhCoverSvg((s * 60 + i * 17) % 360, (s * 60 + i * 17 + 60) % 360) + '" alt="">';
                strip.appendChild(c);
              }
            }
            strips = [...f.querySelectorAll('.shelfblock .srowstrip')];
          }
          return { ok: true, strips: strips.length, cells: f.querySelectorAll('.stripcell').length };
        })()`);
        if (!st || !st.ok) throw new Error('anifinder strips: ' + (st && st.why));
        await sleep(300);
        await shot(prefix + '-02-search');
        // 2b：点搜索框输入触发建议
        await evalJs(cdp, `(() => {
          const f = document.querySelector('.modal.anifinder');
          const qin = f && (f.querySelector('.afqin') || f.querySelector('input[type="search"], input'));
          if (!qin) return false;
          qin.focus();
          const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          proto.call(qin, '葬送的芙莉莲');
          qin.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`);
        await sleep(600);
        await shot(prefix + '-02b-search-suggest');
        await cleanSlate();
      })();

      // ── 03-detail ──
      await wrap(prefix + '-03-detail', async () => {
        const r = await buildDetail();
        if (!r || !r.ok) throw new Error('buildDetail failed');
        await sleep(300);
        await shot(prefix + '-03-detail');
        // 资料展开（若存在 .pd-facts-tog）
        const tog = await evalJs(cdp, `(() => {
          const t = document.querySelector('.modal.mh-cap-fix .pd-facts-tog');
          if (!t) return { ok: false };
          t.click();
          return { ok: true };
        })()`);
        if (tog && tog.ok) await sleep(350);
        await shot(prefix + '-03b-detail-facts');
        // 资料收起回默认
        await evalJs(cdp, `(() => { const t = document.querySelector('.modal.mh-cap-fix .pd-facts-tog.on'); if (t) t.click(); })()`);
        await sleep(250);
      })();

      // ── 04-pd-split：详情宿主加 pd-split + 挂播放器 dock ──
      await wrap(prefix + '-04-pd-split', async () => {
        // 先确保详情 fixture 在（03 场景可能失败）
        let has = await evalJs(cdp, `!!document.querySelector('.modal.mh-cap-fix')`);
        if (!has) await buildDetail();
        // 优先用页面自带的 __buildPlayerDockFixture；否则自建标准 dock
        const used = await evalJs(cdp, `(() => {
          if (typeof window.__buildPlayerDockFixture === 'function') { window.__buildPlayerDockFixture('detail'); return 'builtin'; }
          return null;
        })()`);
        if (!used) {
          await evalJs(cdp, `(() => {
            const modal = document.querySelector('.modal.mh-cap-fix');
            if (!modal) return;
            modal.classList.add('pd-split'); modal.classList.remove('pd-peek');
            document.querySelectorAll('#pdock').forEach((el) => el.remove());
            const dock = document.createElement('div');
            dock.className = 'pdock'; dock.id = 'pdock';
            dock.innerHTML = '<div class="pdtop"><div class="pdtop-in"><div class="pdtop-lead"><span class="pddot"></span><b id="pdTitle">葬送的芙莉莲 第二季</b><span id="pdSub">第 3 集</span></div>'
              + '<div class="pdtop-actions"><button class="pdchip" id="pdQueue" type="button" aria-label="选集"><span id="pdQueueLabel">选集</span></button>'
              + '<button class="pdchip pdsrcbtn" id="pdSrc" type="button" aria-label="源"><span id="pdSrcLabel">源</span></button></div></div></div>'
              + '<div class="pdbody"><div class="pdstage" id="pdStage"></div></div>'
              + '<div class="pdbottom"><div class="pdbottom-in"><div class="pdprog" id="pdProg"><input class="pdrange pdseek" id="pdSeek" type="range" min="0" max="100" value="30"></div>'
              + '<div class="pdrow"><div class="pdrow-l"><button class="pdbtn" id="pdPrev" type="button" aria-label="上一集">⏮</button>'
              + '<button class="pdbtn" id="pdPlay" type="button" aria-label="播放/暂停">▶</button>'
              + '<button class="pdbtn" id="pdNext" type="button" aria-label="下一集">⏭</button>'
              + '<span class="pdtime" id="pdTime">12:30 / 24:00</span></div></div></div></div>';
            modal.appendChild(dock);
            document.body.classList.add('pd-open');
          })()`);
        }
        await evalJs(cdp, `(() => {
          const m = window.MHWEB && (window.MHWEB.mobile || window.MHWEB._m);
          if (m && typeof m.normalizeDetailDom === 'function') m.normalizeDetailDom(document);
          if (window.MHWEB && window.MHWEB._m) {
            if (window.MHWEB._m.sanitizeMobilePlayerHost) window.MHWEB._m.sanitizeMobilePlayerHost();
            if (window.MHWEB._m.bindPlayerDockMobile) window.MHWEB._m.bindPlayerDockMobile(document.querySelector('#pdock'));
          }
          window.scrollTo(0, 0);
          document.querySelectorAll('.modal.mh-cap-fix .mbody').forEach((mb) => { mb.scrollTop = 0; });
        })()`);
        await sleep(400);
        await shot(prefix + '-04-pd-split');
        await cleanSlate();
      })();
    }
  } finally {
    await close();
    await srv.close();
  }

  console.log(JSON.stringify({ outDir: OUT_DIR, results }, null, 2));
  if (results.some((r) => !r.ok)) {
    console.error(`[FAIL] 截图存在失败项：${results.filter((r) => !r.ok).length}/${results.length}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exitCode = 1;
});
