'use strict';
// MEM-05：静态壁纸层与毛玻璃层约束（依据 03 §C3.3 / 08 MEM-05）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CSS_DIR = path.join(__dirname, 'css');
const readCss = (name) => fs.readFileSync(path.join(CSS_DIR, name), 'utf8');
const tokens = readCss('05b-tokens.css');
const controls = readCss('05c-controls.css');
const shell = readCss('10-shell.css');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
function ruleBlocks(css) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  const src = stripComments(css);
  let m;
  while ((m = re.exec(src))) out.push({ sel: m[1].trim(), body: m[2] });
  return out;
}
const isExact = (sel, name) =>
  sel.split(',').some((s) => s.trim() === name);

test('MEM-05 静态壁纸层固定且独立合成，不随滚动重建', () => {
  const bg = ruleBlocks(controls).filter((b) => isExact(b.sel, '#bgLayer'));
  assert.ok(bg.length >= 1, '05c-controls.css 应有 #bgLayer 定位规则');
  const body = bg.map((b) => b.body).join(';');
  assert.match(body, /position\s*:\s*fixed/);
  assert.match(body, /pointer-events\s*:\s*none/);
  assert.doesNotMatch(body, /background-attachment\s*:\s*scroll/);

  const tokBg = ruleBlocks(tokens).filter((b) => isExact(b.sel, '#bgLayer'));
  assert.ok(
    tokBg.some((b) => /will-change\s*:\s*transform/.test(b.body)),
    '壁纸层应固定提升为独立合成层'
  );
});

test('MEM-05 data-glass="off" 时壁纸层不挂 blur 滤镜', () => {
  const base = ruleBlocks(tokens).find((b) => isExact(b.sel, '#bgLayer'));
  assert.ok(base, '05b-tokens.css 应有 #bgLayer 基础规则');
  assert.doesNotMatch(base.body, /blur\(/, '默认/关闭毛玻璃时壁纸层不应有全屏 blur');

  const on = ruleBlocks(tokens).find((b) =>
    /html\[data-glass="on"\]\s+#bgLayer/.test(b.sel)
  );
  assert.ok(on, '应有 data-glass="on" 才启用壁纸模糊的规则');
  assert.match(on.body, /blur\(var\(--scrim-blur/);
});

test('MEM-05 data-glass="off" 时毛玻璃面板彻底 backdrop-filter:none', () => {
  const off = ruleBlocks(tokens).filter((b) => /data-glass="off"/.test(b.sel));
  assert.ok(off.length >= 1, '05b-tokens.css 应有 data-glass="off" 降级规则');
  const sel = off.map((b) => b.sel).join(',');
  assert.match(sel, /\.modalbox/);
  assert.match(sel, /#ctxMenu/);
  assert.match(sel, /#aniCtx/);
  const body = off.map((b) => b.body).join(';');
  assert.match(body, /backdrop-filter\s*:\s*none/);
  assert.match(body, /-webkit-backdrop-filter\s*:\s*none/);

  assert.match(
    stripComments(shell),
    /html\[data-glass="off"\]\s+#shell\{[^}]*backdrop-filter\s*:\s*none/,
    '顶栏在 data-glass="off" 时也应关闭 backdrop-filter'
  );
});

test('MEM-05 全屏壁纸层栈不叠加 backdrop-filter 模糊层', () => {
  for (const css of [tokens, controls]) {
    for (const b of ruleBlocks(css)) {
      const hits = ['#bgLayer', '#bgTint', '#glassLayer'].filter((n) =>
        isExact(b.sel, n)
      );
      if (!hits.length) continue;
      assert.doesNotMatch(
        b.body,
        /(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:\s*blur/,
        `${hits.join('/')} 不应声明 backdrop-filter blur`
      );
    }
  }
});

// MEM-05 §C3.3：壁纸上传预缩到贴合窗口尺寸（上限 1920），不再固定 2560。
test('MEM-05 壁纸上传按窗口尺寸预缩 4K 图片，画布宽度不超过目标上限', async () => {
  const readWeb = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

  async function runUpload(winW, dpr, imgW, imgH) {
    let drawn = null;
    let dataUrlCanvasW = null;
    const fileEl = { onchange: null };
    const file = { name: 'bg.png' };
    const document = {
      createElement(tag) {
        if (tag === 'canvas') {
          const cv = {
            width: 0,
            height: 0,
            getContext() {
              return { drawImage(img, dx, dy, w, h) { drawn = { imgW: img.width, w, h }; } };
            },
            toDataURL(type) {
              dataUrlCanvasW = this.width;
              return 'data:' + type + ';base64,BBB';
            },
          };
          return cv;
        }
        return {};
      },
      createElementNS() { return {}; },
      getElementById() { return null; },
      querySelectorAll() { return []; },
      body: {},
    };
    class FileReaderStub {
      readAsDataURL() { this.result = 'data:image/png;base64,AAA'; if (this.onload) this.onload(); }
    }
    class ImageStub {
      constructor() { this.width = 0; this.height = 0; this.onload = null; }
      set src(v) {
        this.width = imgW;
        this.height = imgH;
        if (this.onload) this.onload();
      }
    }
    const sandbox = {
      console, Object, Array, String, Number, Math, JSON, Set, Map, Date, Promise,
      document, innerWidth: winW, devicePixelRatio: dpr,
      FileReader: FileReaderStub, Image: ImageStub,
      localStorage: { getItem() { return null; }, setItem() { } },
      $: (id) => (id === 'bgFile' ? fileEl : null),
      look: { autoAccent: false, bg: '#000000' },
      bgImage: '',
      toast() { },
      post(pathname, body) { return Promise.resolve({ ok: true, bytes: body.dataUrl.length }); },
      saveLook() { }, applyLook() { }, suggestAccent() { return '#38bdf8'; },
      SEG: { sync() { }, all() { } },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(readWeb('look-core.js') + '\n' + readWeb('appearance/look-ui.js'), sandbox);
    sandbox.bindLook();
    assert.equal(typeof fileEl.onchange, 'function', '#bgFile 应绑定上传处理');
    await fileEl.onchange({ target: { files: [file], value: '' } });
    return { drawn, dataUrlCanvasW };
  }

  const r1 = await runUpload(1280, 1, 3840, 2160);
  assert.equal(r1.dataUrlCanvasW, 1280, '1280 CSS 宽应预缩到 1280');
  assert.deepEqual(r1.drawn, { imgW: 3840, w: 1280, h: 720 });

  const r2 = await runUpload(3840, 1, 3840, 2160);
  assert.equal(r2.dataUrlCanvasW, 1920, '超大窗口也应封顶 1920');
  assert.deepEqual(r2.drawn, { imgW: 3840, w: 1920, h: 1080 });

  const r3 = await runUpload(2560, 2, 3840, 2160);
  assert.equal(r3.dataUrlCanvasW, 1920, 'CSS 宽×DPR 超过 1920 时封顶');

  const r4 = await runUpload(1280, 1, 800, 600);
  assert.equal(r4.dataUrlCanvasW, 800, '小于目标的图片不放大');
});
