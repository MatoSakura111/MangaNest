/* ============================================================================
   外观引擎：配色预设、玻璃预设、自定义颜色、背景图、滤镜 / 圆角滑块。
只依赖 core.js（$ / post / toast / appConfirm / appPickColor / bgImage）。
   —— 由 app.js 拆分而来；B 版按「壁纸引擎插件」的思路扩写：
      配色（bg/accent/darkMode）管底色与强调色，
      玻璃质感（圆角 / 磨砂 / 玻璃底色 / 壁纸滤镜）另成一组参数，
      两边互不干扰 —— 换配色永远不动背景图，换玻璃预设也永远不动背景图。
   加载顺序见 index.html 末尾的 <script> 标签。
   ============================================================================ */

/* ============================ 外观引擎（常量与纯函数由 look-core.js 提供） ============================ */
let look = { ...FACTORY_LOOK };

/* ---------------------------------------------------------------------------
   ★ 落盘策略：localStorage + data\config.json 双写。
   为什么 localStorage 一个人扛不住：桌面壳的 WebView 默认
   private_mode=True —— 每次重启进程，WebView2 的 Local Storage 目录整个是新的，
   写进去的值重开就没了（core.js 里 thumbSize / libView 早就因为同一个坑
   改成存服务端了，外观这块也保持一致）。
   为什么不走 /api/ui_pref：后端那个接口的字段是**白名单**写死的
   （folder / thumbSize / libView / readingPref），塞 look 进去会被静默丢掉。
   能存任意键又不用重打包 exe 的只有 /api/config —— 它就是
   config.save(body) 合并写盘，读回来时 public_view(load()) 原样带出 look。
   于是：配置文件成了唯一真相，localStorage 退化成"同一进程内的快速缓存"
   （同一进程内的旧副本由 applyLook 覆盖，不存在第二份真源）。
   --------------------------------------------------------------------------- */
const LOOK_CFG_KEY = 'look';      // config.json 里的键名
let _lookPushTimer = 0;           // 合并写：拖滑块/连点预设时不要每次都打后端
let _lookSending = false;         // 单飞：当前有一笔 look 写请求在途
let _lookPending = false;         // 在途期间又改了：等它 settle 后只发最新一份
let _lookPendingKeepalive = false;

/** 单飞队列发送最新 look：前一笔未 settle 时不并发发第二笔（避免旧请求后到覆盖新值），
 *  等前一笔 settle 后再把最新快照发出去。keepalive=true 供关窗/切后台最后 flush 用。 */
function queueLookSend(keepalive) {
  if (_lookSending) {
    _lookPending = true;
    if (keepalive) _lookPendingKeepalive = true;
    return;
  }
  const snapshotJson = JSON.stringify(look);
  _lookSyncedJson = snapshotJson;
  try { localStorage.setItem('look', snapshotJson); } catch (e) { }
  const snapshot = JSON.parse(snapshotJson);
  _lookSending = true;
  const finish = function () {
    _lookSending = false;
    if (_lookPending) {
      const k = _lookPendingKeepalive;
      _lookPending = false;
      _lookPendingKeepalive = false;
      queueLookSend(k);
    }
  };
  let req;
  if (keepalive) {
    req = api('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [LOOK_CFG_KEY]: snapshot }),
      keepalive: true,
    });
  } else {
    req = post('/api/config', { [LOOK_CFG_KEY]: snapshot });
  }
  Promise.resolve(req).then(function () {
    showLookSaved();
  }).catch(function (e) {
    if (window.console && console.warn) console.warn('[appearance] look save failed:', e);
  }).then(finish);
}

/** 把当前 look 推到服务端（合并延迟 200ms）。失败不抛：外观是本地能力，
 *  后端不在（纯静态预览）时也不该让按钮点不动。 */
function pushLookSoon() {
  clearTimeout(_lookPushTimer);
  _lookPushTimer = setTimeout(() => {
    _lookPushTimer = 0;
    queueLookSend(false);
  }, 200);
}

let _lookSyncedJson = '';      // 最后一次和服务端对齐时的 JSON（判断"是不是别人改过"）

/** 立即落盘（不走防抖）：关窗口 / 切页签前调用；仍走单飞队列，不与在途请求并发。 */
function flushLook() {
  clearTimeout(_lookPushTimer);
  _lookPushTimer = 0;
  queueLookSend(true);
}

function saveLook() {
  try { localStorage.setItem('look', JSON.stringify(look)); } catch (e) { }
  pushLookSoon();
}

/* 外观自动保存后，在顶栏 .ws-topacts 复用同款 savenote 短暂显示「已保存」。
   与 #tab-set 的 #saveNote 同一套 .savenote 皮肤，仅存在于 #tab-look 顶栏。 */
let _lookNoteTimer = 0;
function showLookSaved() {
  if (typeof document === 'undefined' || !document.getElementById) return;
  var el = document.getElementById('lookSaveNote');
  if (!el) return;
  el.className = 'savenote show ok';
  el.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.8"/></svg><span>已保存</span>';
  el.hidden = false;
  if (typeof setTimeout !== 'function') return;
  clearTimeout(_lookNoteTimer);
  _lookNoteTimer = setTimeout(function () {
    el.hidden = true;
    el.className = 'savenote';
  }, 1400);
}

function syncLookOnFocus() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  if (JSON.stringify(look) === _lookSyncedJson) return;   // 没有未落盘的改动
  flushLook();
}

/** 启动时把服务端存的 look 对齐回来（配置里的比 localStorage 可信：
 *  后者每次重启都被 private_mode 清空）。
 *  · 服务端有 look → 用它（老版本写进去的脏值靠 migrate/normalize 兜）
 *  · 服务端没有（第一次跑新版）→ 把当前这份推上去，完成一次性迁移 */
async function syncLookFromServer() {
  if (_lookSending || _lookPending) return;    // 本地刚改过/正在发，别用旧值盖掉
  let cfg = null;
  try { cfg = await (window.MHCFG ? MHCFG.get() : api('/api/config')); } catch (e) { return; }
  if (_lookSending || _lookPending) return;    // await 期间本地又改了，别用旧值盖掉
  const saved = cfg && cfg.config ? cfg.config[LOOK_CFG_KEY] : null;
  const hasSaved = !!(saved && typeof saved === 'object' && safeHex(saved.bg, ''));
  if (hasSaved) {
    // 迁移结果要落盘一次，否则 config.json 永远停在旧 lv 上、每次启动都得重算一遍
    // （而且老数据里的"白玻璃 + 亮字"会在迁移前的那一帧闪一下）。
    const needUpgrade = Number(saved.lv || 0) < LOOK_DEF.lv;
    adoptSyncedLook(normalizeLook(migrateLook(saved)), needUpgrade);
  } else {
    /* 配置里没有有效 look = 新数据目录 / 首次启动：**以出厂预设（深海蓝）为准**。
       以前这里直接 saveLook()，把 loadLook 从旧 localStorage 捡来的暗色写进新配置，
       结果「新装第一次是暗的、重启还是暗的」。config 是唯一真相，缓存不能反过来定调。 */
    adoptSyncedLook(normalizeLook(FACTORY_LOOK), true);
  }
}

function adoptSyncedLook(next, persist) {
  look = next;
  _lookSyncedJson = JSON.stringify(look);
  syncLookControls();
  applyLook();
  if (persist) saveLook();
}

/* ============================ 字色引擎 ============================ */
/* 两档正文/次要色。深面板配近白、浅面板配近黑 —— 这就是的「自动适配
   对应预设字体」：不改字体族、不改字号，只让字色跟着面板的实际亮度走。
   --sub 从旧的 #9aa6b5 提到 #b7c3d1：那一档在深面板上只有 2.4:1，
   是"左边字几乎不可读"的另一半原因。 */
const INK = {
  dark: { text: '#f2f5f9', sub: '#b7c3d1', ink: '#f2f5f9', ink2: '#b7c3d1' },
  light: { text: '#101318', sub: '#333a45', ink: '#101318', ink2: '#333a45' },
};

/* —— 亮度 vs 对比度：两把不同的尺子，不能混用 ——
   CSS 的 rgba 叠色发生在 sRGB(gamma) 空间，所以"面板有多亮"要用简单 luma 混（lum）；
   而对比度必须按 WCAG 的相对亮度（线性化）算。
   混用会把结果算偏两倍以上，这里分开写清楚。 */
const relLinear = c => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
const relFromGray = g => relLinear(clamp(g, 0, 1));
/** 两档灰度（0-1，sRGB 亮度）之间的 WCAG 对比度。 */
const contrastGray = (a, b) => {
  const la = relFromGray(a), lb = relFromGray(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};
/** 两个颜色之间的对比度（各自先取 luma 灰度）。 */
const contrastRatio = (a, b) => contrastGray(lum(a), lum(b));

/* 深釉主色计算：把强调色与当前玻璃底色融合压深，并确保纯白字对比度 >= 4.8:1（覆盖全部 8 套预设与任意自定义色）。 */
function relRgb(rgb) {
  let y = 0;
  const w = [0.2126, 0.7152, 0.0722];
  for (let i = 0; i < 3; i++) y += w[i] * relLinear(clamp(rgb[i] / 255, 0, 1));
  return y;
}
function glazePrimary(acHex, gtHex, dark) {
  const ac = hexToRgb(acHex);
  const gt = hexToRgb(gtHex);
  const mix3 = (a, b, t) => [a[0] * (1 - t) + b[0] * t, a[1] * (1 - t) + b[1] * t, a[2] * (1 - t) + b[2] * t];
  let base = dark ? mix3(gt, ac, 0.48) : mix3([12, 18, 28], ac, 0.84);
  const floor = dark ? [gt[0] * 0.5, gt[1] * 0.5, gt[2] * 0.5] : [10, 14, 22];
  for (let i = 0; i < 16 && (1.05 / (relRgb(base) + 0.05)) < 4.8; i++) {
    base = mix3(base, floor, 0.12);
  }
  const hov = mix3(base, [255, 255, 255], dark ? 0.10 : 0.06);
  const fmt = (c, a) => 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + a + ')';
  return {
    bg: fmt(base, dark ? 0.84 : 0.90),
    bgH: fmt(hov, dark ? 0.92 : 0.96),
    edge: dark ? 'rgba(' + ac.join(',') + ',.32)' : 'rgba(15,23,42,.12)',
    edgeH: dark ? 'rgba(' + ac.join(',') + ',.44)' : 'rgba(15,23,42,.18)',
  };
}

/* —— 遮罩（scrim）双极映射 ——
   「以 20% 为原始模样，向左降低为变亮，向右均变暗」。
   旧版是单极的：0 = 不动，往上加色；亮色主题加白、深色主题加黑 ——
   于是同一根「遮罩暗度」在浅色预设里越拉越白，看起来像 bug。
   现在按**一条轴**算：0.2 = 壁纸原样，往左加白雾（提亮），往右加黑雾（压暗）。
   两端都到 100%：0 → 全白，1 → 全黑。 */
const SCRIM_NEUTRAL = 0.2;
function scrimSpec(m) {
  const v = clamp(numOr(m, LOOK_DEF.maskRatio), 0, 1);
  if (v >= SCRIM_NEUTRAL) {
    return {
      alpha: (v - SCRIM_NEUTRAL) / (1 - SCRIM_NEUTRAL),
      rgb: '8,10,14',
      lum: lum('#080a0e'),
    };
  }
  return { alpha: (SCRIM_NEUTRAL - v) / SCRIM_NEUTRAL, rgb: '255,255,255', lum: 1 };
}

/* —— 壁纸亮度分布 ——
   一张壁纸同时有极暗和极亮的地方（本机那张实测 p15 0.026 / p85 0.702，
   同一块面板在不同位置亮度差 10 倍）。所以取两个分位而不是平均值：
     · 深色面板最薄处，最亮的那 15% 才是它的天花板 → p85
     · 浅色面板最薄处，最暗的那 15% 才是它的地板   → p15 */
let _wall = { key: null, p15: 0.12, p85: 0.35, ready: true };

function wallFallback() {
  const l = lum(look.bg || LOOK_DEF.bg);
  return { p15: l, p85: l };
}

/** 当前壁纸的亮度分位（没壁纸就用底色）。首次调用异步解码，回来再重刷一次。 */
function wallStats() {
  const key = bgImage || '';
  if (key && _wall.key === key) return _wall;
  const fb = wallFallback();
  _wall = { key: key, p15: fb.p15, p85: fb.p85, ready: !key };
  if (key) decodeWall(key);
  return _wall;
}

function decodeWall(key) {
  try {
    if (typeof Image === 'undefined' || typeof document === 'undefined'
      || !document.createElement) return;
    const img = new Image();
    img.onload = () => {
      try {
        const N = 64;
        const cv = document.createElement('canvas');
        if (!cv || !cv.getContext) return;
        cv.width = N; cv.height = N;
        const cx = cv.getContext('2d');
        cx.drawImage(img, 0, 0, N, N);
        const d = cx.getImageData(0, 0, N, N).data;
        const ls = [];
        for (let i = 0; i < d.length; i += 4) {
          ls.push((0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255);
        }
        if (!ls.length) return;
        ls.sort((a, b) => a - b);
        const pick = q => ls[Math.round(q * (ls.length - 1))] || 0;
        if (bgImage !== key) return;            // 壁纸又换了，这次结果作废
        _wall = { key, p15: pick(0.15), p85: pick(0.85), ready: true };
        if (look.tone === 'auto') applyLook();  // 自动档要据此重判明暗
      } catch (e) { }
    };
    img.src = key;
  } catch (e) { }
}

/* —— 面板亮度（复刻 style.css 的合成链）——
   壁纸 →(遮罩 maskRatio)→ 独立玻璃层 @ alpha。主界面所有表面共用同一个浓度。 */
function panelLum(l, tone, st) {
  st = st || wallStats();
  const l2 = l || look;
  let base = tone === 'dark' ? st.p85 : st.p15;
  /* v8：壁纸先被 wash 染一道，遮罩再压上去。不加这一步，「预设加了色调之后
     对比度还剩多少」就只能靠眼睛猜 —— 而色调恰恰会改变 p15/p85 这两个最坏值。 */
  const wa = clamp(numOr(l2.washA, LOOK_DEF.washA), 0, 1);
  if (wa > 0) base = base * (1 - wa) + lum(safeHex(l2.wash, LOOK_DEF.wash)) * wa;
  // 遮罩按双极口径算（0.2 = 原图，左白右黑）；原来那套「暗主题黑、亮主题白」
  // 跟 UI 上的单根滑杆对不上，浅色预设里一拉反而更白。
  const sp = scrimSpec(l2.maskRatio);
  const scr = base * (1 - sp.alpha) + sp.lum * sp.alpha;
  const a = clamp(numOr(l2.cardAlpha, LOOK_DEF.cardAlpha), 0, 1);
  const tint = lum(l2.glassTint || LOOK_DEF.glassTint);
  return scr * (1 - a) + tint * a;
}

/** 给定 tone 与壁纸分位，算正文/次要两档对比度。 */
function toneContrast(l, tone, st) {
  const p = panelLum(l, tone, st);
  const ink = tone === 'dark' ? INK.dark : INK.light;
  return { body: contrastGray(lum(ink.text), p), sub: contrastGray(lum(ink.sub), p), panel: p };
}

/** 判定这份 look 该用深字还是浅字。
   手动档直接服从；'auto' 把两种取法各算一遍取对比度高的
   （深面板看最亮处 p85、浅面板看最暗处 p15，都是最坏情况）。 */
function resolveTone(l, st) {
  const l2 = l || look;
  if (l2.tone === 'dark' || l2.tone === 'light') return l2.tone;
  st = st || wallStats();
  const cd = toneContrast(l2, 'dark', st).body;
  const cl = toneContrast(l2, 'light', st).body;
  return cd >= cl ? 'dark' : 'light';
}

/* ============================ 应用外观 ============================ */

function applyLook() {
  const body = document.body;
  const htmlStyle = document.documentElement.style;
  const bodyStyle = body && body.style ? body.style : null;
  // ★ 字色由 tone 决定（'auto' 走壁纸亮度），darkMode 只是派生镜像：
  // style.css 有 70 条 body.dark 规则、手机端也读它，语义不能动。
  const tone = resolveTone(look);
  const dark = tone === 'dark';
  look.darkMode = dark;
  // 行内变量**必须同时写 html 和 body**：body.dark{--text/--ink/--face…}
  // 声明在 body 上，行内值只写在 html 时会被那条选择器整条盖掉 ——
  // 旧代码只写 html，所以"浅底深字"根本不可能生效。
  const r = {
    setProperty(k, v) {
      try { htmlStyle.setProperty(k, v); } catch (e) { }
      if (bodyStyle) { try { bodyStyle.setProperty(k, v); } catch (e) { } }
    },
  };

  // 深色 / 有图 两个 class 是老逻辑，其它文件（style.css）按它切配色，别改语义。
  // body 理论上一定在（脚本在 body 末尾），但防一手 —— 这个函数会被反复调用。
  if (body) {
    body.classList.toggle('dark', dark);
    body.classList.toggle('has-bg', !!bgImage);
  }

  // —— 配色 / 文字（无壁纸时防呆：若残留暗色壁纸均色撞上浅色字色或反之，回落干净中性底）——
  let effBg = look.bg;
  if (!bgImage) {
    const bgLum = lum(safeHex(look.bg, dark ? '#14161a' : '#f5f6f8'));
    if (!dark && bgLum < 0.45) effBg = '#f5f6f8';
    else if (dark && bgLum > 0.55) effBg = '#14161a';
  }
  r.setProperty('--bg', effBg);
 /* ★ （「进入的那个像是翻窗的动画咋没跟随预设主题？」）：
     启动遮罩 #bootVeil 以前是**写死**的深蓝/浅蓝渐变 —— 换成白玉这类预设时，
     第一屏和界面是两个主题，一闪很明显。现在它的三档底色从 look.bg 推出来。 */
  r.setProperty('--veil-1', look.bg);
  r.setProperty('--veil-2', shade(look.bg, dark ? 0.88 : 0.97));
  r.setProperty('--veil-3', shade(look.bg, dark ? 0.78 : 0.94));
  r.setProperty('--veil-glow', dark ? 'rgba(255,255,255,.06)' : 'rgba(255,255,255,.72)');
  r.setProperty('--accent', look.accent);
  r.setProperty('--accent-h', dark ? shade(look.accent, 0.85) : shade(look.accent, 0.78));
  r.setProperty('--card-alpha', String(look.cardAlpha));
  const scrimM = numOr(look.maskRatio, LOOK_DEF.maskRatio);
  // 浅色是深字：遮罩上限 .16（白雾 20%），把背景提亮托住深字；不允许再压暗。
  const scrim = scrimSpec(!look.darkMode && scrimM > 0.16 ? 0.16 : scrimM);
  r.setProperty('--mask-alpha', String(scrim.alpha));
  r.setProperty('--text', tone === 'dark' ? INK.dark.text : INK.light.text);
  r.setProperty('--sub', tone === 'dark' ? INK.dark.sub : INK.light.sub);
  // --ink / --ink-2 是玻璃皮肤专用的正文/次要色（style.css 第 4 节）。
  // 以前它们只写死在 CSS 的 :root / body.dark 里，现在由 JS 按 tone 直接给值，
  // "浅底深字"这才成立。
  r.setProperty('--ink', tone === 'dark' ? INK.dark.ink : INK.light.ink);
  r.setProperty('--ink-2', tone === 'dark' ? INK.dark.ink2 : INK.light.ink2);
  r.setProperty('--line', dark ? 'rgba(255,255,255,.075)' : 'rgba(15,23,42,.07)');
  r.setProperty('--input', dark ? 'rgba(255,255,255,.07)' : 'rgba(255,255,255,.72)');
  r.setProperty('--hover', dark ? 'rgba(255,255,255,.08)' : 'rgba(15,23,42,.05)');
  r.setProperty('--shadow', dark ? '0 8px 30px rgba(0,0,0,.45)' : '0 8px 30px rgba(15,23,42,.10)');
  /* 警告色（"这条线路不通"那种黄条）。以前各处 css 直接写死
     #a15c00 + rgba(241,180,60,.14)，深色主题下那串字几乎看不见，而且换外观
     也不跟着走。收成三个 token，以后只准引用它们。 */
  r.setProperty('--warn', dark ? '#f0b64b' : '#a15c00');
  r.setProperty('--warn-soft', dark ? 'rgba(241,180,60,.18)' : 'rgba(241,180,60,.14)');
  r.setProperty('--warn-line', dark ? 'rgba(241,180,60,.38)' : 'rgba(241,180,60,.30)');
  r.setProperty('--danger', dark ? '#ff6b5e' : '#c0392b');
  r.setProperty('--danger-soft', dark ? 'rgba(255,107,94,.16)' : 'rgba(192,57,43,.10)');
  r.setProperty('--danger-line', dark ? 'rgba(255,107,94,.42)' : 'rgba(192,57,43,.40)');

  // —— B 版新增：圆角 / 壁纸滤镜 / 玻璃底色 ——
  // radius-sm 是给按钮、输入框这类小控件用的：按 10/14 等比缩，
  // 这样把卡片圆角从 14 拖到 28 时，按钮不会跟着变成"药丸"。
  const rad = numOr(look.radius, LOOK_DEF.radius);
  r.setProperty('--radius', rad + 'px');
  r.setProperty('--radius-md', Math.round(rad * 12 / 14) + 'px');
  r.setProperty('--radius-sm', Math.round(rad * 10 / 14) + 'px');
  /* --radius-xs 也必须写：button.small / button.mini / 徽标与小缩略图共用它。 */
  r.setProperty('--radius-xs', Math.round(rad * 6 / 14) + 'px');
  /* 同步播放器外壳圆角 --pd-r，让播放器窗口/抽屉/气泡一并跟随圆角设置。 */
  r.setProperty('--pd-r', rad + 'px');
  r.setProperty('--bg-sat', numOr(look.bgSat, LOOK_DEF.bgSat) + '%');
  r.setProperty('--bg-bri', numOr(look.bgBri, LOOK_DEF.bgBri) + '%');
  r.setProperty('--bg-con', numOr(look.bgCont, LOOK_DEF.bgCont) + '%');
  // 玻璃底色给的是 "255,255,255" 这种裸三元组：CSS 侧要自己拼成
  // rgba(var(--glass-tint), var(--card-alpha))，所以这里**不能**带 rgba() 包装，
  // 否则 CSS 里再套一层就非法了。
  // --glass-tint 裸三元组 = glassTint 按 glassDim 调暗后的结果，浓度仍由 --glass-alpha 单独管。
  var gd = clamp(numOr(look.glassDim, LOOK_DEF.glassDim || 0), 0, 0.65);
  r.setProperty('--glass-tint', hexToRgb(look.glassTint).map(function(v){ return Math.round(v * (1 - gd)); }).join(','));
  // —— 玻璃三件套（style.css 第 4 节读这几个）——
  // 浓度与遮罩是**两件事**：浓度=玻璃自己多不透明，遮罩=把背后的画面压一档。
  // 只有两者分开，「很透的玻璃 + 很清楚的字」才能同时成立（要的就是这个）。
  // 浅色液态玻璃允许更高磨砂浓度（上限 .85），保证冷雾冰/白玉有真磨砂厚度。
  // 已保存的旧预设也走这条 clamp，不用改 config。
  var glassA = numOr(look.cardAlpha, LOOK_DEF.cardAlpha);
  if (!look.darkMode && glassA > 0.85) glassA = 0.85;
  r.setProperty('--glass-alpha', String(glassA));
  // 多选悬浮栏浓度：预设液态玻璃默认可在「外观 → 主题 → 悬浮栏浓度」调整；有效值经下限 clamp 保证可读。
  r.setProperty('--selbar-alpha', String(selbarAlphaEff(look.selbarAlpha)));
  // 全屏玻璃层 #glassLayer 只取低浓度衬托（--bg-glass-alpha），避免满强度叠加压死壁纸；
  // 卡片面板仍由 --glass-alpha 控制。
  r.setProperty('--bg-glass-alpha', String(glassA * (look.darkMode ? 1.05 : 0.54)));

  // --glass-blur / --scrim-blur 统一由「遮罩模糊」滑块 scrimBlur 驱动，有壁纸出厂默认 0 不强制锁死，用户可自行调大。
  // --card-blur / --img-blur 已彻底作废。
  const blurY = numOr(look.scrimBlur, LOOK_DEF.scrimBlur);
  r.setProperty('--glass-blur', blurY + 'px');
  var glassRoot = document.documentElement;
  if (glassRoot && glassRoot.setAttribute) {
    glassRoot.setAttribute('data-glass', blurY > 0 ? 'on' : 'off');
  }
  // 遮罩：一条双极轴，0.2 = 原图，左白右黑（见 scrimSpec）。
  // 两个色号变量都写成同一个值 —— 亮/暗两条 CSS 规则各读各的，不会再出现
  // "浅色主题永远是白雾"那种左右不对称。
  r.setProperty('--scrim', String(scrim.alpha));
  r.setProperty('--scrim-blur', blurY + 'px');
  // 壁纸色调（v8）：CSS 侧 #bgTint 把它铺成一层渐变，压在遮罩**下面**。
  r.setProperty('--wash-rgb', hexToRgb(safeHex(look.wash, LOOK_DEF.wash)).join(','));
  r.setProperty('--wash-alpha', String(clamp(numOr(look.washA, LOOK_DEF.washA), 0, 1)));
  r.setProperty('--scrim-rgb', scrim.rgb);
  r.setProperty('--scrim-rgb-dark', scrim.rgb);
  r.setProperty('--accent-rgb', hexToRgb(look.accent).join(','));
  // 半透明强调色（hover 底、focus 环）跟着走：CSS 里写死的 --accent-soft 是浅色
  // 时代的 #2f6fed 12%，换成暗夜釉色的亮蓝之后高亮会明显发闷。
  r.setProperty('--accent-soft', 'rgba(' + hexToRgb(look.accent).join(',') + ',' + (dark ? 0.15 : 0.11) + ')');
  const pri = glazePrimary(look.accent, safeHex(look.glassTint, look.bg), dark);
  r.setProperty('--pri-bg', pri.bg);
  r.setProperty('--pri-bg-h', pri.bgH);
  r.setProperty('--pri-edge', pri.edge);
  r.setProperty('--pri-edge-h', pri.edgeH);
  r.setProperty('--pri-ink', '#ffffff');
  r.setProperty('--pri-shadow', dark
    ? 'inset 0 1px 0 rgba(255,255,255,.22),0 1px 2px rgba(0,0,0,.26)'
    : 'inset 0 1px 0 rgba(255,255,255,.24),0 1px 2px rgba(15,23,42,.14)');
  r.setProperty('--pri-shadow-h', dark
    ? 'inset 0 1px 0 rgba(255,255,255,.28),0 4px 12px -3px rgba(0,0,0,.36)'
    : 'inset 0 1px 0 rgba(255,255,255,.28),0 4px 12px -3px rgba(15,23,42,.20)');

  /* ★ 播放器外壳配色
     `--p-*` 是 12-player-dock.css 唯一的一套变量。上一版由六套 `data-skin` 覆盖，
     用户嫌"丑得要死"且"得等视频加载完才生效"——根因是那套颜色是拍脑袋另配的，
     跟界面本身没关系。现在**从当前玻璃预设直接推导**：白玉→白瓷面板深字，
     黑客绿→墨绿面板。换预设只要 applyLook 重跑，播放器下一拍就跟着变，
     不需要 MHPLAYER.setSkin 那种广播，`ensure()` 建 dock 的第一帧就是对的。
     视频区恒黑（CSS 写死），这里只管上下栏 / 抽屉 / 按钮。 */
  const ppt = hexToRgb(safeHex(look.glassTint, look.bg));
  const pw = (a) => 'rgba(' + ppt.join(',') + ',' + a + ')';
  r.setProperty('--p-panel', pw(dark ? 0.88 : 0.92));
  r.setProperty('--p-bar', pw(dark ? 0.94 : 0.96));
  /* 上下栏的裸色：alpha 由播放器那颗滑块直接给（--pd-bar-fill，见
     player-dock.js 的 glassApply），这里只提供颜色本体。
     栏底调到 0 时的可读性由播放器自己的渐变遮罩负责（.pdstage::before/::after），
     不在这里写任何描边/晕。 */
  r.setProperty('--p-tint', ppt.join(','));
  r.setProperty('--p-bar2', pw(dark ? 0.84 : 0.88));
  r.setProperty('--p-menu', pw(dark ? 0.90 : 0.94));
  const inkText = tone === 'dark' ? INK.dark.text : INK.light.text;
  const inkSub = tone === 'dark' ? INK.dark.sub : INK.light.sub;
  r.setProperty('--p-ink', inkText);
  /* 播放器上下栏的字色要按「栏底 alpha」连续插值（见 12-player-dock.css 的
     .pdtop），所以另存一份 100% 端的原值 —— 直接 mix var(--p-ink) 会自引用。 */
  r.setProperty('--p-ink-base', inkText);
  r.setProperty('--p-edge', dark ? 'rgba(255,255,255,.10)' : 'rgba(15,23,42,.10)');
  r.setProperty('--p-edge2', dark ? 'rgba(255,255,255,.13)' : 'rgba(15,23,42,.13)');
  r.setProperty('--p-face', dark ? 'rgba(255,255,255,.05)' : 'rgba(255,255,255,.58)');
  r.setProperty('--p-track', dark ? 'rgba(255,255,255,.18)' : 'rgba(15,23,42,.15)');
  r.setProperty('--pd-dim', inkSub);
  r.setProperty('--pd-dim-base', inkSub);
  r.setProperty('--pd-line', dark ? 'rgba(255,255,255,.08)' : 'rgba(15,23,42,.08)');
  /* 强调色：薄雾那套 accent 是 #7fd4ff，直接压在浅色面板上当"选中底"会白字糊掉，
     浅色一律压深；深色原样用。选中态上的字色另给一支 --pd-ac-ink。 */
  const pac = dark ? look.accent : shade(look.accent, 0.62);
  r.setProperty('--pd-ac', pac);
  /* 强制深/浅栏底色时（个性化 → 底色），CSS 要拿"预设原本的强调色"再往上/
     往下推一档 —— 直接在同一元素上重写 --pd-ac 会构成自定义属性自引用环。
     所以另存一份底值，12-player-dock.css 的 data-bar-tone 规则只读它。 */
  r.setProperty('--pd-ac-base', pac);
  /* 预设**原色**（不压深不提亮）：播放器上下栏在栏底变淡或强制深色档时用它。
     强调色不跟着 --pd-bar-fill 插值 —— 「为什么低于 50% 就从
     红色还是橙色变成绿色了」。以前 CSS 用 color-mix(原色 42%, #fff) 提亮，
     橙被冲成米黄、绿被冲成灰青，等于换了个颜色。 */
  r.setProperty('--pd-ac-raw', look.accent);
  r.setProperty('--pd-ac-soft', 'rgba(' + hexToRgb(pac).join(',') + ',' + (dark ? 0.18 : 0.14) + ')');
  r.setProperty('--pd-ac-ink', dark ? '#08111f' : '#ffffff');

  // —— 背景图层 ——
  const layer = $('bgLayer');
  if (layer) {
    // 始终用 cover 保证宽与高均 >= 视口，任意拉伸窗口都不漏边；
    // bgZoom > 100 在 cover 基础上围绕取景焦点缩放，模糊时叠加少量外扩防止黑边渗入。
    const _z = numOr(look.bgZoom, 0);
    const posX = clamp(numOr(look.bgPosX, 50), 0, 100);
    const posY = clamp(numOr(look.bgPosY, 50), 0, 100);
    const zoomScale = _z > 100 ? Math.min(2, _z / 100) : 1;
    const blurBleed = blurY > 0 ? (1 + Math.min(0.14, blurY * 0.004)) : 1;
    const totalScale = zoomScale * blurBleed;
    if (bgImage) {
      /* 用户壁纸：cover + 取景焦点 + 缩放（保持原逻辑不变）。 */
      layer.style.backgroundSize = 'cover';
      layer.style.backgroundPosition = posX + '% ' + posY + '%';
      layer.style.transformOrigin = posX + '% ' + posY + '%';
      layer.style.transform = totalScale > 1.0001 ? ('scale(' + totalScale.toFixed(4) + ')') : 'none';
      layer.style.backgroundImage = 'url("' + bgImage + '")';
      layer.style.backgroundColor = 'transparent';
    } else {
      /* 无壁纸：行内只保留 backgroundImage:none（与旧测试/约定一致），清空尺寸与
         位移；真正的「内置氛围底」由 css/05f-nobg-scene.css 画在 #bgLayer 的
         伪元素上（主题感知的渐变 + 细颗粒 + 淡网格，随强调色 / 底色实时变化）。 */
      layer.style.backgroundImage = 'none';
      layer.style.backgroundColor = '';
      layer.style.backgroundSize = '';
      layer.style.backgroundPosition = '';
      layer.style.transformOrigin = '';
      layer.style.transform = '';
    }
  }

  // 色块跟着走（元素可能还没进 HTML，静默跳过）
  window.DedupD3.paintSwatch($('accentSwatch'), look.accent, '选择强调色');
  window.DedupD3.paintSwatch($('glassSwatch'), look.glassTint, '选择玻璃底色');

  // 明暗变了 → 让宿主的 DWM 深色边框跟着走。shell.js 在启动时自己也会同步一次
  // （applyLook 第一次跑时 SHELL 还没 init），这里只管外观页里的即时改动。
  try { if (window.SHELL && typeof SHELL.theme === 'function') SHELL.theme(); } catch (e) { }
}

