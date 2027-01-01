'use strict';

/* ---------------------------- 应用内弹窗 ----------------------------
   为什么不直接用 window.confirm / <input type=color>：
   它们是 WebView 自带的原生控件 —— 确认框顶上会印一行
   「网址为 "http://127.0.0.1" 的网页显示：」，取色器是白框英文排布，
   和界面完全不搭（真机截图确认）。这里统一成自己的弹窗。
   守卫：fix/check_frontend.py 里有一条**禁止前端再出现** window.confirm 与
   type=color 的断言 —— 否则下次随手一写又冒出一个原生弹窗。
   ------------------------------------------------------------------ */

/** 极简 HTML 转义（弹窗内容里会有书名、路径这类用户数据） */
function htmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 纯文本消息 → 弹窗 HTML：
 *  `**粗体**` 渲染成 <b>（以前这些星号是**原样显示**的，很刺眼）、换行 → <br>。
 *  为什么自己渲染而不是写 HTML：调用方几十处都写惯了带星号的纯文本，
 *  在这里统一处理一次，比去改每一条文案可靠。 */
function fmtMsg(msg) {
  return htmlEsc(msg)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\n/g, '<br>');
}

/* 弹窗焦点管理器：记录触发源、进入聚焦首个可交互元素、Tab 环形锁定（由 base.js 全局监听转发）、关闭恢复焦点。 */
window.MHFOCUS = (function () {
  var SEL = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  var stack = [];
  function focusSafe(el) {
    if (!el || typeof el.focus !== 'function') return;
    try { el.focus({ preventScroll: true }); }
    catch (e) { try { el.focus(); } catch (_) { } }
  }
  function focusables(root) {
    if (!root) return [];
    return Array.prototype.filter.call(root.querySelectorAll(SEL), function (el) {
      if (el.disabled || el.closest('[hidden]')) return false;
      if (!el.getClientRects().length) return false;
      try { return window.getComputedStyle(el).visibility !== 'hidden'; } catch (e) { return true; }
    });
  }
  function enter(container, preferred) {
    if (!container) return;
    var opener = document.activeElement;
    for (var i = stack.length - 1; i >= 0; i--) {
      if (stack[i].container === container) {
        opener = stack[i].opener;
        stack.splice(i, 1);
        break;
      }
    }
    stack.push({ container: container, opener: opener });
    var list = focusables(container);
    var target = (preferred && list.indexOf(preferred) >= 0) ? preferred : list[0];
    if (!target) {
      if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
      target = container;
    }
    focusSafe(target);
  }
  function leave(container) {
    var idx = -1;
    for (var i = stack.length - 1; i >= 0; i--) {
      if (stack[i].container === container) { idx = i; break; }
    }
    if (idx < 0) return;
    var isTop = idx === stack.length - 1;
    var entry = stack.splice(idx, 1)[0];
    if (isTop && entry.opener && entry.opener.isConnected) focusSafe(entry.opener);
  }
  function trapTab(ev) {
    while (stack.length) {
      var top = stack[stack.length - 1];
      if (!top.container || !top.container.isConnected || top.container.hidden || top.container.style.display === 'none') {
        stack.pop();
        continue;
      }
      var list = focusables(top.container);
      if (!list.length) { ev.preventDefault(); focusSafe(top.container); return true; }
      var first = list[0], last = list[list.length - 1], cur = document.activeElement;
      if (!top.container.contains(cur)) { ev.preventDefault(); focusSafe(ev.shiftKey ? last : first); return true; }
      if (ev.shiftKey && cur === first) { ev.preventDefault(); focusSafe(last); return true; }
      if (!ev.shiftKey && cur === last) { ev.preventDefault(); focusSafe(first); return true; }
      return false;
    }
    return false;
  }
  return { enter: enter, leave: leave, trapTab: trapTab };
})();

let _confirmResolve = null, _confirmEscPop = null, _colorResolve = null, _colorEscPop = null, _colorCur = '#ffffff';

function _closeConfirm(v) {
  if (_confirmEscPop) { _confirmEscPop(); _confirmEscPop = null; }
  const box = $('confirmBox');
  if (box) {
    MHMOTION.hide(box);
    if (window.MHFOCUS) window.MHFOCUS.leave(box);
  }
  const yes = $('confirmYes');
  if (yes) { yes.classList.remove('danger'); yes.classList.add('primary'); }
  const f = _confirmResolve;
  _confirmResolve = null;
  if (f) f(!!v);
}

/** 应用内确认框。用法：`if (!await appConfirm('…')) return;`
 *  与 window.confirm 的差别：**必须 await**（返回 Promise），且支持 **粗体** 与换行。
 *  可选 `opts.danger`：确定按钮切红色危险样式（关闭时自动复位为主色）。 */
function appConfirm(msg, opts) {
  const danger = !!(opts && opts.danger);
  return new Promise(resolve => {
    const box = $('confirmBox');
    if (!box) {                       // 理论上不会发生（静态节点）；不退回原生，
      console.warn('确认框节点不在，已按取消处理');   // 否则就违反了"禁止原生弹窗"
      resolve(false);
      return;
    }
    if (_confirmResolve || _confirmEscPop) {
      const prev = _confirmResolve;
      _confirmResolve = null;
      if (_confirmEscPop) { _confirmEscPop(); _confirmEscPop = null; }
      MHMOTION.hide(box);
      if (window.MHFOCUS) window.MHFOCUS.leave(box);
      if (prev) prev(false);
    }
    const yes = $('confirmYes');
    if (yes) {
      yes.classList.toggle('danger', danger);
      yes.classList.toggle('primary', !danger);
    }
    $('confirmMsg').innerHTML = fmtMsg(msg);
    MHMOTION.enter(box);
    if (window.MHFOCUS) window.MHFOCUS.enter(box);
    _confirmResolve = resolve;
    _confirmEscPop = window.MHESC.push(function () { _closeConfirm(false); }, { modal: true, history: true });
  });
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  h = Math.round(h * 60); if (h < 0) h += 360;
  const l = (mx + mn) / 2;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  return [h, Math.round(s * 100), Math.round(l * 100)];
}

function hslToHex(h, s, l) {
  s /= 100; l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const t = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return '#' + t.map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function hexToHsl(hex) {
  const [r, g, b] = hexToRgb(hex);
  return rgbToHsl(r, g, b);
}

function _syncColorPreview() {
  const h = +$('hue').value, s = +$('sat').value, l = +$('lig').value;
  _colorCur = hslToHex(h, s, l);
  $('colorHex').textContent = _colorCur;
  $('colorPrev').style.background = _colorCur;
  $('hueVal').textContent = h + '°';
  $('satVal').textContent = s + '%';
  $('ligVal').textContent = l + '%';
  ['hue', 'sat', 'lig'].forEach(function (id) {
    var el = $(id);
    if (!el) return;
    var min = Number(el.min || 0), max = Number(el.max || 100);
    var ratio = max > min ? Math.max(0, Math.min(1, (Number(el.value) - min) / (max - min))) : 0;
    el.style.setProperty('--p', (ratio * 100).toFixed(2) + '%');
    el.style.setProperty('--p-num', ratio.toFixed(4));
  });
}

function _closeColor(v) {
  if (_colorEscPop) { _colorEscPop(); _colorEscPop = null; }
  const box = $('colorBox');
  if (box) {
    MHMOTION.hide(box);
    if (window.MHFOCUS) window.MHFOCUS.leave(box);
  }
  const f = _colorResolve;
  _colorResolve = null;
  if (f) f(v || '');
}

/** 应用内取色器。返回 `#RRGGBB`；取消返回空串。 */
function appPickColor(initial) {
  return new Promise(resolve => {
    const box = $('colorBox');
    if (!box) { resolve(''); return; }
    if (_colorEscPop) { _colorEscPop(); _colorEscPop = null; }
    const [h, s, l] = hexToHsl((initial || '#ffffff').trim());
    $('hue').value = h; $('sat').value = s; $('lig').value = l;
    _syncColorPreview();
    MHMOTION.enter(box);
    if (window.MHFOCUS) window.MHFOCUS.enter(box);
    _colorResolve = resolve;
    _colorEscPop = window.MHESC.push(function () { _closeColor(''); }, { modal: true, history: true });
  });
}

// 绑定一次即可（脚本在 body 末尾，DOM 已就绪）
if ($('confirmYes')) {
  $('confirmYes').onclick = () => _closeConfirm(true);
  $('confirmNo').onclick = () => _closeConfirm(false);
}
if ($('colorYes')) {
  $('colorYes').onclick = () => _closeColor(_colorCur);
  $('colorNo').onclick = () => _closeColor('');
  ['hue', 'sat', 'lig'].forEach(id => { $(id).oninput = _syncColorPreview; });
}
/* 确认框 / 取色器统一退出：右上角 × 关闭（取消语义），取色器再补点遮罩关闭。 */
if ($('confirmClose')) $('confirmClose').onclick = () => _closeConfirm(false);
if ($('colorClose')) $('colorClose').onclick = () => _closeColor('');
(function () {
  const cbox = $('colorBox');
  if (cbox) cbox.addEventListener('click', function (ev) { if (ev.target === cbox) _closeColor(''); });
})();

let _dirResolve = null, _dirCur = '', _dirKey = null;

let _dirAllowFiles = false;

/* ---------------------------- 一行文本输入弹层 ----------------------------
   新建分类 / 重命名 / 新建文件夹 都要"问一个名字"。原来这份实现在
   rail-tags.js 里叫 rtAskText（私有），选择器要用就只能复制一份 —— 两个弹层
   迟早各长各的（宽度、Esc 行为、回车确认）。这里收成全局一份，rail-tags 转调它。
   和 window.prompt 的差别：**必须 await**，返回去掉首尾空格的名字或 null。
   ---------------------------------------------------------------------- */
window.MHUI = window.MHUI || {};
MHUI.askText = function (opts) {
  opts = opts || {};
  /* 统一走 modalShell：默认 ×、Esc、点遮罩都能退出；输入框内 Esc 由 MHESC 关弹层（见 base.js）。 */
  var shell = MHUI.modalShell({
    size: 'sm',
    escValue: null,
    closeValue: null,
    html: '<div class="mhead"><b>' + esc(opts.title || '输入') + '</b></div>'
      + '<div class="mbody"><div class="field"><label>' + esc(opts.label || '名字') + '</label>'
      + '<input id="mhAskText" type="text" autocomplete="off" spellcheck="false"'
      + ' placeholder="' + esc(opts.placeholder || '') + '"'
      + ' value="' + esc(opts.value || '') + '"></div>'
      + (opts.note ? '<p class="hint">' + opts.note + '</p>' : '') + '</div>'
      + '<div class="mfoot"><button class="ghost" type="button" data-v="no">取消</button>'
      + '<button class="primary" type="button" data-v="yes">'
      + esc(opts.ok || '确定') + '</button></div>'
  });
  var wrap = shell.wrap;
  var inp = wrap.querySelector('#mhAskText');
  if (inp) {
    inp.addEventListener('keydown', function (e) {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.stopPropagation();
        shell.close(((inp && inp.value) || '').trim() || null);
      }
    });
  }
  wrap.querySelectorAll('[data-v]').forEach(function (b) {
    b.onclick = function () {
      shell.close(b.dataset.v === 'yes' ? (((inp && inp.value) || '').trim() || null) : null);
    };
  });
  if (inp) { try { inp.focus(); inp.select(); } catch (e) { } }
  return shell.promise;
};

/* 通用模态壳：创建并挂载 `.modal` 壳，统一走 MHMOTION 入场/退场、MHFOCUS 焦点与
   MHESC 注册；`close(val)` 幂等，只清理一次（注销 Esc、释放焦点、退场摘节点）并 resolve。
   统一退出方式（默认）：右上角 × 关闭按钮 + Esc + 点遮罩关闭；三者关闭值默认同 `escValue`
   （`closeValue` 可单独指定 × 返回值）。`closeButton:false` 去掉 ×、`backdrop:false` 关掉
   点遮罩（防误触的确认类可这样配），Esc 始终保留。
   返回 `{ wrap, box, close, promise }`；
   opts: { className, size, boxClass, boxStyle, html, focus, escValue, closeValue, closeButton, backdrop }。
   `size` 走统一四档宽度（见 MHUI.MODAL_SIZE），`boxClass`/`boxStyle` 保留给一次性特例。 */
(function () {
  /* 统一弹层宽度四档，和 css/03-appearance.css 的 .modalbox 宽度块一一对应：
     sm=440 / md=520 / lg=680（默认，无需额外类）/ xl=760。 */
  MHUI.MODAL_SIZE = { sm: 'modalbox-sm', md: 'modalbox-narrow', lg: '', xl: 'modalbox-wide' };
})();
MHUI.modalShell = function (opts) {
  opts = opts || {};
  var wrap = document.createElement('div');
  wrap.className = 'modal' + (opts.className ? (' ' + opts.className) : '');
  var sizeCls = (opts.size && MHUI.MODAL_SIZE[opts.size]) || '';
  wrap.innerHTML = '<div class="modalbox' + (sizeCls ? (' ' + sizeCls) : '')
    + (opts.boxClass ? (' ' + opts.boxClass) : '') + '"'
    + (opts.boxStyle ? ' style="' + opts.boxStyle + '"' : '') + '>'
    + (opts.html || '') + '</div>';
  var box = wrap.querySelector('.modalbox');
  var closed = false;
  var escPop = null;
  var resolveFn = null;
  var promise = new Promise(function (resolve) { resolveFn = resolve; });
  var escVal = opts.escValue === undefined ? null : opts.escValue;
  var closeVal = opts.closeValue === undefined ? escVal : opts.closeValue;
  function close(v) {
    if (closed) return;
    closed = true;
    if (escPop) { escPop(); escPop = null; }
    if (window.MHFOCUS) window.MHFOCUS.leave(wrap);
    MHMOTION.leave(wrap);
    resolveFn(v);
  }
  /* 右上角 × 关闭按钮：默认注入到 `.mhead` 右侧，复用 .mhead .iconbtn 现有皮肤与 focus-visible。
     模板已自带同源关闭控件（.mclose / 关闭图标钮 / aria-label=关闭 等）时不再重复注入。 */
  if (opts.closeButton !== false) {
    var head = box.querySelector('.mhead');
    if (head) {
      var closeSel = '.mclose, [data-a="close"], [data-x="close"], [data-bt="close"], [data-rrep="close"], button[aria-label="关闭"], button[aria-label="关闭（Esc）"], button[title^="关闭"]';
      var existingClose = typeof head.querySelectorAll === 'function' ? head.querySelectorAll(closeSel) : [];
      if (!existingClose || !existingClose.length) {
        var xb = document.createElement('button');
        xb.type = 'button';
        xb.className = 'iconbtn mclose';
        xb.setAttribute('aria-label', '关闭');
        xb.setAttribute('title', '关闭（Esc）');
        xb.innerHTML = (window.ICON && typeof window.ICON.svg === 'function') ? window.ICON.svg('close', 16) : '';
        xb.onclick = function () { close(closeVal); };
        head.appendChild(xb);
      }
    }
  }
  document.body.appendChild(wrap);
  MHMOTION.enter(wrap);
  /* 点遮罩关闭默认开启（`backdrop:false` 可关）。 */
  if (opts.backdrop !== false) {
    wrap.onclick = function (ev) { if (ev.target === wrap) close(escVal); };
  }
  escPop = window.MHESC ? window.MHESC.push(function () { close(escVal); }, { modal: true }) : null;
  if (window.MHFOCUS) {
    var preferred = opts.focus || null;
    if (!preferred) {
      /* 默认聚焦第一个真实控件，避开刚注入的 × 按钮，保持各弹层原有初始焦点。 */
      preferred = box.querySelector('button:not([disabled]):not(.mclose), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href]');
    }
    window.MHFOCUS.enter(wrap, preferred);
  }
  return { wrap: wrap, box: box, close: close, promise: promise };
};

/* ---------------- 选择器：视图四档 + 新建文件夹----------------
   用户：「四颗视图键此处不要直接放，做个抽屉放新建文件夹功能键的左边」。
   所以工具行只剩「面包屑 · 视图 ▾ · 新建文件夹」，四档收进 #dirPickDrawer，
   点开才占一行。档位记在 localStorage，下次开还是这一档。

   注意：**详细信息 = 原来那套行**（一行一个文件夹 + 右边「选它」），一点没改；
   只有三档图标才是网格。这样老用户切到"详细信息"看到的就是他熟悉的样子。 */
const DIR_VIEWS = {
  xl: { ico: 'viewxl', name: '超大图标', grid: 'm-xl' },
  md: { ico: 'viewmd', name: '中图标', grid: 'm-md' },
  sm: { ico: 'viewsm', name: '小图标', grid: 'm-sm' },
  ds: { ico: 'viewds', name: '详细信息', grid: '' }
};
let _dirView = 'md';
let _dirLast = null;      // 上一次 list_dir 的原样返回：切视图时直接重画，不再请求一遍

function _dirViewLoad() {
  try {
    const v = localStorage.getItem('dirPickView');
    if (DIR_VIEWS[v]) _dirView = v;
  } catch (e) { /* 隐私模式禁 localStorage，退回默认档 */ }
}

function _dirViewSave(v) {
  if (!DIR_VIEWS[v]) return;
  _dirView = v;
  try { localStorage.setItem('dirPickView', v); } catch (e) { }
}

/* 关掉选择器并把结果回传。**必须模块级**：
   以前这个 closer 是 internalPickFolder 里的闭包 `done`，而「选它」的点击绑定
   写在 loadDir 里 —— 那里够不着 `done`，点下去直接 ReferenceError（控制台报错、
   界面一动不动）。现在两边都走这一个出口。 */
function _dirDone(v) {
  if (_dirKey) {
    _dirKey();
    _dirKey = null;
  }
  const box = $('dirPicker');
  if (box) {
    MHMOTION.hide(box);
    if (window.MHFOCUS) window.MHFOCUS.leave(box);
  }
  const f = _dirResolve;
  _dirResolve = null;
  if (f) f(v);
}

/** 抽屉开着吗？（Esc 要"一次只收一层"，先问这一句） */
function _dirDrawerOpen() {
  const d = $('dirPickDrawer');
  return !!d && !d.hidden;
}

/** 抽屉开关。on 省略 = 切换。 */
function _dirDrawer(on) {
  const d = $('dirPickDrawer'), b = $('dirPickView');
  if (!d) return;
  const next = (on === undefined) ? d.hidden : !!on;
  d.hidden = !next;
  if (b) {
    b.classList.toggle('on', next);
    b.setAttribute('aria-expanded', next ? 'true' : 'false');
  }
  if (next && typeof SEG !== 'undefined' && SEG.sync) SEG.sync(d);
  if (next && window.ANIM && ANIM.paneIn) ANIM.paneIn(d, { axis: 'y', dir: -1 });
}

/** 把四段抽屉按当前档位画一遍（内容只造一次，之后只改选中态）。 */
function _dirPaintTools() {
  const box = $('dirPickDrawer');
  if (box && !box.dataset.built) {
    box.innerHTML = '<span class="seg-thumb" aria-hidden="true"></span>'
      + Object.keys(DIR_VIEWS).map(k =>
        '<button class="dpseg" type="button" data-v="' + k + '">'
        + '<span class="dpvi"></span><span>' + esc(DIR_VIEWS[k].name) + '</span></button>').join('');
    box.dataset.built = '1';
    box.querySelectorAll('.dpseg').forEach(b => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        _dirViewSave(b.dataset.v);
        _dirMarkTools();
        _dirDrawer(false);
        var dl = $('dirPickList');
        if (_dirLast && dl && window.ANIM && ANIM.viewSwap) ANIM.viewSwap(dl, function () { dirPaint(_dirLast); });
        else if (_dirLast) dirPaint(_dirLast);
      };
    });
  }
  const pi = $('dirPickNewIco');
  if (pi && typeof ICON !== 'undefined') pi.innerHTML = ICON.svg('plus', 14);
  _dirMarkTools();
}

function _dirMarkTools() {
  const icon = k => (typeof ICON === 'undefined' ? '' : ICON.svg(DIR_VIEWS[k].ico, 15));
  document.querySelectorAll('#dirPickDrawer .dpseg').forEach(b => {
    b.classList.toggle('on', b.dataset.v === _dirView);
    const s = b.querySelector('.dpvi');
    if (s) s.innerHTML = icon(b.dataset.v);
  });
  const v = $('dirPickViewIco');
  if (v) v.innerHTML = icon(DIR_VIEWS[_dirView] ? _dirView : 'md');
  const box = $('dirPickDrawer');
  if (box && typeof SEG !== 'undefined' && SEG.sync) SEG.sync(box);
}

/** 在当前这一层新建一个空文件夹（工具行那颗「新建文件夹」）。 */
async function _dirNewFolder() {
  _dirDrawer(false);
  const name = await MHUI.askText({
    title: '新建文件夹',
    label: '文件夹名',
    placeholder: '例如 番名',
    ok: '建好',
    note: '建在当前这一层：<b>' + esc(_dirCur || '') + '</b>'
  });
  if (!name) return;
  let r;
  try {
    r = await post('/api/mkdir', { path: _dirCur, name: name });
  } catch (e) {
    return toast('新建文件夹失败：' + ((e && e.message) || e), 6000);
  }
  if (!r || r.ok === false) return toast((r && r.error) || '建不出来', 7000);
  toast('已建好「' + (r.name || name) + '」', 3500);
  /* 刷**当前这一层**，不是刷新建的那个 —— 建完就跳进去等于把人挪走了，
     他要的是"在这一层多出一个空文件夹"，接着挑它 / 接着建第二个。 */
  await loadDir(_dirCur);
}

async function internalPickFolder(initial, allowFiles) {
  _dirAllowFiles = !!allowFiles;
  const box = $('dirPicker');
  if (!box) { toast('内置目录浏览器没就绪', 4000); return ''; }
  MHMOTION.enter(box);
  if (window.MHFOCUS) window.MHFOCUS.enter(box);
  if (_dirKey) { _dirKey(); _dirKey = null; }
  _dirKey = window.MHESC.push(function () {
    if (_dirDrawerOpen()) { _dirDrawer(false); return; }
    _dirDone('');
  }, { modal: true, history: true });
  /* 工具行：视图抽屉 + 新建文件夹。抽屉默认收起，点空白处也收（box 上的 onclick
     每开一次重新赋值，不会叠加）。 */
  _dirViewLoad();
  _dirPaintTools();
  _dirDrawer(false);
  box.onclick = () => _dirDrawer(false);
  $('dirPickView').onclick = (ev) => { ev.stopPropagation(); _dirDrawer(); };
  $('dirPickNew').onclick = (ev) => { ev.stopPropagation(); _dirNewFolder(); };
  $('dirPickClose').onclick = () => _dirDone('');
  $('dirPickUse').onclick = () => _dirDone(_dirCur);
  return await new Promise(res => { _dirResolve = res; loadDir(initial || ''); });
}

/* 盘符条：「此电脑 + C:/D:/…」常驻在选择器第一行。
   以前是右侧一颗「此电脑 ▾」抽屉，盘符藏在下面一行 —— 位置对不上，还得先点开。 */
async function loadDir(path) {
  let d;
  try {
    d = await api('/api/list_dir?path=' + encodeURIComponent(path || '')
      + (_dirAllowFiles ? '&files=1' : ''));
  } catch (e) {
    toast('读目录失败：' + ((e && e.message) || e), 4000);
    return;
  }
  _dirCur = d.path || '';
  /* 面包屑：每一段都能点回去。
     以前这里只是一行不能点的纯文本，想回上一层只能按「上一级」。 */
  const segs = String(_dirCur).split(/[\\/]+/).filter(Boolean);
  let acc = '';
  const crumbBtns = segs.map(seg => {
    acc = acc ? (acc.replace(/[\\/]+$/, '') + '\\' + seg) : (seg + '\\');
    return '<button class="crumb" type="button" data-go="' + esc(acc) + '">'
      + esc(seg) + '</button>';
  });
  /* 2026-11-22：面包屑挪进工具行之后，它下面紧挨着就是盘符行的「🖥️ 此电脑」——
     再在前面写一遍根节点标签，读起来就是"此电脑此电脑"。所以根节点标签撤掉，
     面包屑直接从盘符开始（`C: › Users › …`），要回"此电脑"点下面那排盘符头。 */
  $('dirPickCrumbs').innerHTML =
    crumbBtns.map((b, i) => (i ? '<span class="csep">' + (window.ICON ? ICON.svg('chevron-right', 12) : '') + '</span>' : '') + b).join('')
    + (d.error ? '<span class="cerr">' + esc(d.error) + '</span>' : '');
  $('dirPickShort').innerHTML = (d.shortcuts || []).map(s =>
    '<button class="ghost small" type="button" data-go="' + esc(s.path) + '">'
    + esc(s.name) + '</button>').join(' ');
  /* 盘符**常驻**第一行，和「此电脑」贴在一起 —— 不再有右侧那颗抽屉按钮。 */
  const drives = d.drives || [];
  const drvBox = $('dirPickDrives');
  if (drvBox) {
    drvBox.innerHTML = drives.map(x =>
      '<button class="ghost small" type="button" data-go="' + esc(x.path) + '">'
      + esc(x.name) + '</button>').join(' ');
  }
  _dirLast = d;
  dirPaint(d);
  const dl0 = $('dirPickList');
  if (dl0 && window.ANIM && ANIM.paneIn) ANIM.paneIn(dl0, { axis: 'y', dir: 1 });
  const up = $('dirPickUp');
  up.disabled = !d.parent;
  up.onclick = () => { if (d.parent) loadDir(d.parent); };
}

/** 「这一层还剩几个」那行小字（行视图右端 / 图标格子第二行同一份口径）。 */
function _dirCntText(x) {
  if (x.images < 0) return '读不到';
  if (x.images) return x.images + ' 张图';
  if (x.archives) return x.archives + ' 个压缩包';
  return (x.count < 0 || !x.count) ? '' : (x.count + ' 项');
}

/** 画列表。**这个函数同时吃 loadDir 和「切视图」两条路** ——
    切档位不该再请求一次后端（同一个目录来回切会白读盘好几遍）。 */
function dirPaint(d) {
  const list = $('dirPickList');
  if (!list) return;
  const dirs = d.dirs || [], files = d.files || [];
 /*：原来这里还有一条橙色提示「📖 这一层就是一本：N 张图 · N 个压缩包
     直接点「用这个文件夹」就行」。「这个提示意义不明，没用删了」——
     删得对：右下角那颗「用这个文件夹」本来就一直亮着，这行字既没说清选什么，
     又在每一层都占一条高度。
     images/archives < 0 = 后端读不到这一层（不是空），只用来区分下面那句提示。 */
  const nImg = Number(d.images), nArc = Number(d.archives);
  const blind = nImg < 0 || nArc < 0;
  const empty = '<p class="hint">' + (blind
    ? '读不到这一层的内容（权限或路径问题）—— 换个目录试试。'
    : '这层没有子文件夹' + (_dirAllowFiles ? '，也没有 zip/pdf' : '') + '。') + '</p>';
  if (!dirs.length && !files.length) {
    list.className = 'dirlist';
    list.innerHTML = empty;
    return;
  }
  if (_dirView === 'ds') {
    /* 详细信息 = 原来那套行（一行一个 + 右边「选它」），行为一个字没改 */
    list.className = 'dirlist';
    const dirHtml = dirs.map(x => '<div class="dirline">'
      + '<button class="dirrow" type="button" data-go="' + esc(x.path) + '">'
      + '<span>' + (window.ICON ? ICON.svg('folder', 16) : '') + ' ' + esc(x.name) + '</span>'
      + '<span class="cnt">' + esc(_dirCntText(x)) + '</span></button>'
      + '<button class="ghost small dirpick" type="button" data-pick="' + esc(x.path) + '">选它</button>'
      + '</div>').join('');
    /* 归档文件（只有「添加本地漫画」这种要选文件的地方才列）：点一下就是选中它 */
    const fileHtml = files.map(x => '<div class="dirline">'
      + '<button class="dirrow" type="button" data-pick="' + esc(x.path) + '">'
      + '<span>' + (window.ICON ? ICON.svg('package', 16) : '') + ' ' + esc(x.name) + '</span>'
      + '<span class="cnt">' + esc(String(x.kind || '').toUpperCase()) + '</span></button>'
      + '<button class="ghost small dirpick" type="button" data-pick="' + esc(x.path) + '">选它</button>'
      + '</div>').join('');
    list.innerHTML = dirHtml + fileHtml;
  } else {
    /* 三档图标。点格子 = 进这一层（和行视图点行是同一个动作，别让人重学）；
       「选它」= 不进去、直接定这一层 —— 原来行右边那颗，缩成格子底下一行小字。
       图标走 icons.js 的文件夹线性图标 + accent-soft 底，深浅主题都跟着走，
       不用另画一套卡片色。 */
    const cfg = DIR_VIEWS[_dirView] || DIR_VIEWS.md;
    const ico = n => (typeof ICON === 'undefined' ? '' : ICON.svg(n, 24));
    list.className = 'dirlist v-grid';
    list.innerHTML = '<div class="dpgrid ' + cfg.grid + '">'
      + dirs.map(x => '<div class="dpcell">'
        + '<button class="dpgo" type="button" data-go="' + esc(x.path) + '" title="' + esc(x.path) + '">'
        + '<span class="dpthumb">' + ico('folder') + '</span>'
        + '<b class="dpname">' + esc(x.name) + '</b>'
        + '<i class="dpcnt">' + esc(_dirCntText(x)) + '</i></button>'
        + '<button class="dppick" type="button" data-pick="' + esc(x.path) + '">选它</button>'
        + '</div>').join('')
      + files.map(x => '<div class="dpcell">'
        + '<button class="dpgo" type="button" data-pick="' + esc(x.path) + '" title="选中这个压缩包">'
        + '<span class="dpthumb">' + ico('download') + '</span>'
        + '<b class="dpname">' + esc(x.name) + '</b>'
        + '<i class="dpcnt">' + esc(String(x.kind || '').toUpperCase()) + '</i></button>'
        + '</div>').join('')
      + '</div>';
  }
  document.querySelectorAll('#dirPickShort button[data-go], #dirPickList [data-go], '
    + '#dirPickCrumbs button[data-go], #dirPickDrives button[data-go]')
    .forEach(b => { b.onclick = () => { loadDir(b.dataset.go); }; });
  document.querySelectorAll('#dirPickList [data-pick]')
    .forEach(b => { b.onclick = (ev) => { ev.stopPropagation(); _dirDone(b.dataset.pick); }; });
}

/* popstate 与模态历史栈回收统一由 MHESC 处理。 */

/** 「更多 +N ▾」按钮的文字：开 = 收起，关 = 更多 +N ▾（N 存在 data-more 上）。 */
function catMoreText(n, on) {
  return on ? ('收起 ' + (window.ICON ? ICON.svg('chevron-up', 14) : ''))
    : ('更多 +' + n + ' ' + (window.ICON ? ICON.svg('chevron-down', 14) : ''));
}

