'use strict';

/* ------------------------------------------------------------------
   宽度一变就重新摆（第 25 轮真机 bug：分类条**量早了**）
   ------------------------------------------------------------------
   用户截图抓到的现象：「更多」左边留一条大空档，明明塞得下却没有胶囊。
   根因不是算法（贪心那段在探针里是对的），而是**量的时机**：renderCats 末尾
   量宽度时，工具条/"共 N 本"这些兄弟元素还在定型中，量到的可用宽度偏小 →
   于是少摆一个胶囊，等布局踏实了右边就留下那条空档。
   旧的钩子只有 window resize + fonts.ready —— 都抓不到"**元素自己变宽**"这种
   内部重排。所以这里直接盯 `.catchips` 自己的盒子：它一变宽，立刻重摆。
   （fitCats 只改 display/文案、不改 .catchips 的宽度，所以不会自激循环；
     再加"宽度没变就不重摆"和 rAF 去抖两道保险。） */
let _catRO = null, _catROBusy = false;

function watchCatBox(box) {
  if (typeof ResizeObserver === 'undefined') return;      // 老 WebView 忽略，退回原行为
  const wrap = box.querySelector('.catchips');
  if (!wrap) return;
  if (!_catRO) {
    _catRO = new ResizeObserver(function (entries) {
      if (_catROBusy) return;
      _catROBusy = true;
      try {
        // **同步**重摆：ResizeObserver 回调本来就在"布局之后、绘制之前"跑，
        // 不需要（也不能）再等 requestAnimationFrame —— 实测无头/WebView 里
        // rAF 不一定会跑，defer 出去就再也不补了（探针报 restored=0）。
        entries.forEach(function (e) {
          const b = e.target.__catBox;
          const w = Math.round(e.target.clientWidth);
          if (!b || w === e.target.__catW) return;       // 宽度没变就别白摆一次
          e.target.__catW = w;
          fitCats(b);
        });
      } finally { _catROBusy = false; }
    });
  }
  if (box.__catWrap && box.__catWrap !== wrap) _catRO.unobserve(box.__catWrap);
  if (box.__catWrap === wrap) return;                     // 同一个盒子别重复 observe
  box.__catWrap = wrap;
  wrap.__catBox = box;
  wrap.__catW = Math.round(wrap.clientWidth);
  _catRO.observe(wrap);
}

/** 渲染完再补摆几帧：这几帧里工具条/计数字样已经定型，量出来才是真宽度。
 *  故意多补几次（60/250/800ms）—— WebView 里自定义字体晚到、工具栏图标晚到都会
 *  让"真正稳定的宽度"比首帧晚出现；每次都是幂等的（宽度没变 fitCats 也不会乱藏）。 */
function refitCatNextFrame(box) {
  requestAnimationFrame(function () { fitCats(box); });
  [60, 250, 800].forEach(function (ms) { setTimeout(function () { fitCats(box); }, ms); });
}


/* ------------------------------------------------------------------
   分类条"装得下几个"（第 22 轮，"强制那个标签少了一半"）
   ------------------------------------------------------------------
   病根：.catchips 是横滑容器，而「更多 ▾」原来只在 `分类数 > CAT_LIMIT(8)` 时才渲染 ——
   与**可用宽度**无关。用户库里只有 5 个分类 → 没有「更多」→ 挤不下的那个胶囊
   被容器边缘切成一半，既难看又没入口。
   现在：摆得下的才摆，摆不下的**整个**移进「更多 ▾」名单；藏起来几个就写几个。
   ⚠️ 别退回"让胶囊自己缩小/让容器切"那条路（第 21 轮已经为"被压扁切掉本数"改过一次）。
   ------------------------------------------------------------------ */

/** 量一次：available 宽度里能放下**哪些**胶囊，返回下标数组（保持原顺序）。
 *
 *  **贪心**，不是"取前 N 个就停" —— 第二次报的就是这个：
 *  名字长的分类（`半纯不纯的`）先碰上、放不下就 break，后面**更窄**的（`强制`）
 *  永远没机会，于是「更多」左边留一条明明塞得下窄胶囊的缝（实测 910px 宽：
 *  缝 133px，而被藏起来最窄的只有 56px）。
 *  所以：放不下的跳过、继续试后面的；因为剩余宽度只会越来越小，
 *  被跳过的那些到最后也一定放不下 → 收尾时"缝里塞不下任何一个被藏的"天然成立。
 *  （代价：被藏起来的分类里可能有本数比显示出来的还多的 —— 宽度优先，
 *    它们都在「更多」名单里，窗口一宽就自动回来。） */
function catFitSet(chips, available, gap) {
  let w = 0;
  const out = [];
  chips.forEach((c, i) => {
    const cw = c.getBoundingClientRect().width;
    const add = out.length ? (gap + cw) : cw;
    if (w + add > available + 0.5) return;      // 这个放不下 → 跳过它，试下一个更窄的
    w += add;
    out.push(i);
  });
  return out;
}

/** 按宽度把胶囊分到"摆得下"与"进名单"两边，并同步「更多 +N ▾」的文案。
 *  · 只改 display 与按钮文字，**不重绘**（不丢滚动位置/不打断浮层）
 *  · 量不到宽度（页签没激活 → clientWidth=0）就什么都不藏，切回漫画库时重绘会自愈 */
function fitCats(box) {
  if (!box) return;
  const wrap = box.querySelector('.catchips');
  const tool = box.querySelector('.cattool');
  if (!wrap) return;
  const chips = Array.prototype.slice.call(wrap.children);
  if (!chips.length) return;
  if (!wrap.clientWidth) return;                 // 隐藏页签里量不准，别乱藏
  const cs = getComputedStyle(wrap);
  const gap = parseFloat(cs.columnGap || cs.gap || '0') || 0;
  const total = Number(box.dataset.cats || chips.length);

  chips.forEach(c => { c.style.display = ''; });        // 先全摊开再量
  let vis = catFitSet(chips, wrap.clientWidth, gap);
  let compact = false;                                  // 「更多 ▾」是否收短了文案
  if (vis.length < total && tool) {
    // 还有藏起来的 → 「更多」必须露面。
    // ⚠️ 这里**不要再减「更多」的宽度**（第 24 轮踩到）：.catchips 是 flex:1 1 auto，
    // 亮出「更多」之后它的 clientWidth **已经**只剩扣掉「更多」的那段；再减一次 tw
    // 就少算约一个胶囊 → 右边留一条空档（用户 4 张截图报的就是这个，
    // 还表现为"只有把窗口拉到某个宽度才突然多冒出一个胶囊"）。
    tool.style.display = '';
    const btn = tool.querySelector('.catmore');
    vis = catFitSet(chips, wrap.clientWidth, gap);
    // 极窄时「更多 +N ▾」自己就把位置吃光了（实测 730px 宽 → 一个胶囊都摆不下，
    // 只剩光秃秃一个「更多」，等于什么都看不见）→ 文案收短成「更多 ▾」（计数进 title），
    // 把宽度让给胶囊，至少留一个能看见的分类。
    if (!vis.length && btn) {
      compact = true;
      btn.innerHTML = '更多 ' + (window.ICON ? ICON.svg('chevron-down', 14) : '');
      vis = catFitSet(chips, wrap.clientWidth, gap);
    }
  }
  const shownSet = new Set(vis);
  const hidden = Math.max(0, total - vis.length);
  chips.forEach((c, i) => { c.style.display = shownSet.has(i) ? '' : 'none'; });
  if (tool) {
    tool.style.display = hidden ? '' : 'none';
    const btn = tool.querySelector('.catmore');
    if (btn && hidden) {
      const open = btn.getAttribute('aria-expanded') === 'true';
      btn.dataset.more = String(hidden);
      btn.title = '还有 ' + hidden + ' 个分类';
      // 收短过就保持收短（除非面板开着 —— 开着时写「收起 ⌃」不占额外宽度）
      btn.innerHTML = (compact && !open) ? ('更多 ' + (window.ICON ? ICON.svg('chevron-down', 14) : '')) : catMoreText(String(hidden), open);
    }
  }
  const panel = box.querySelector('.catpanel');
  if (panel && !hidden) closeCatPanel(panel, box, true);
  markCatOverflow(box);
}

/** 所有分类条（漫画库 #libCats + 上传页 #scanCats 共用）重新 fit 一遍。
 *  挂在 lib-controller 已有的 resize / fonts.ready 钩子上，不另装监听。 */
function fitCatsAll() {
  document.querySelectorAll('.libcats').forEach(box => {
    if (box.querySelector('.catchips')) fitCats(box);
    fitCatPanel(box);          // 窗口一变，开着的名单浮层也要重新夹进可视区
  });
}

/** 名单浮层不许跑出可视区。
 *  实测：浮层 `right:0` 锚在分类条右端，而 min-width 有 320px —— 分类条靠近窗口
 *  右边缘时，浮层整个被顶到窗口**左边**外面去（截图里最左那列是断的）。
 *  所以打开后（以及窗口变化时）量一次：横向夹进 [8, innerWidth-8]，
 *  纵向按「工具条下方还剩多少」收 max-height，保证浮层整体看得见。
 *  只改这两条 inline 值，不改结构；关掉时由 renderCats 重绘复位。 */
function fitCatPanel(box) {
  if (!box) return;
  const p = box.querySelector('.catpanel');
  if (!p || !p.classList.contains('open')) return;
  const pad = 8;
  p.style.right = '';            // 先复位到 CSS 的 right:0 再量
  const r = p.getBoundingClientRect();
  let dx = 0;                    // >0 = 要往右挪
  if (r.left < pad) dx = pad - r.left;
  else if (r.right > window.innerWidth - pad) dx = (window.innerWidth - pad) - r.right;
  if (dx) p.style.right = Math.round(-dx) + 'px';   // right 为负 = 整体右移
  const bar = box.getBoundingClientRect();
  const avail = Math.round(window.innerHeight - bar.bottom - 14);
  if (avail > 0) p.style.maxHeight = Math.max(120, Math.min(360, avail)) + 'px';
}

/** 分类名单浮层的 Esc 栈：与 rail-compact.js 的 rtFly 同构。
 *  打开时 MHESC.push(关闭回调, { modal:false })，关闭时先弹栈再收尾；
 *  Esc 一次只退栈顶一层（互换态取消优先于关浮层）。 */
function catEscPush(panel, box) {
  if (!panel || panel.__catEscPop) return;
  function onEsc() {
    const swapping = document.querySelector('.libcats[data-swap]');
    if (swapping) {
      delete swapping.dataset.swap;
      swapping.querySelectorAll('.swapbtn.on').forEach(x => x.classList.remove('on'));
      swapping.querySelectorAll('.swaptarget').forEach(x => x.classList.remove('swaptarget'));
      return;
    }
    closeCatPanel(panel, box);
  }
  try {
    if (window.MHESC && typeof window.MHESC.push === 'function') {
      panel.__catEscPop = window.MHESC.push(onEsc, { modal: false });
    }
  } catch (e) { panel.__catEscPop = null; }
}
function catEscPop(panel) {
  if (!panel || !panel.__catEscPop) return;
  const p = panel.__catEscPop;
  panel.__catEscPop = null;
  try { p(); } catch (e) { }
}
function closeCatPanel(panel, box, noRefit) {
  if (!panel) return;
  panel.classList.remove('open');
  const owner = box || panel.parentNode;
  const b = owner && owner.querySelector('.catmore');
  if (b) b.setAttribute('aria-expanded', 'false');
  catEscPop(panel);
  if (!noRefit && owner) fitCats(owner);
}

/** 浮层名单的外部关闭：**只装一次**（钩在 window 上）。
 *  每条分类都要重绘一遍 renderCats，若每次重绘都 addEventListener，
 *  分类点几次就挂上一堆监听（本项目在别处也踩过这种漏）。
 *  关闭时机：点面板外面；Esc 统一走 MHESC 栈。点面板里不关 —— 那一击会触发 onPick →
 *  上层重绘，面板自然消失（重绘不会保留 .open）。 */
let _catPanelsBound = false;
function bindCatPanels() {
  if (_catPanelsBound) return;
  _catPanelsBound = true;
 /* ★ 点名单外面**只关名单，不许穿透**。
     以前挂在冒泡阶段 —— 关掉的同时书卡已经进了阅读器、勾选也已经打上勾。
     现在挂 window 捕获阶段：关完把这一击吃掉，下面的东西收不到。
     `offsetParent` 判一下：页签切走之后名单还在 DOM 里但不可见，
     拿它去吞点击 = 整页点不动。 */
  window.addEventListener('click', ev => {
    let hit = false;
    document.querySelectorAll('.catpanel.open').forEach(p => {
      if (!p.offsetParent) return;                     // 不可见，别掺和
      const owner = p.parentNode;
      if (owner && owner.contains(ev.target)) return;   // 点在面板/「更多」上，交给它们自己
      // 关掉后重新量一次：收短过的「更多 ▾」要按新文案重新决定摆几个胶囊
      closeCatPanel(p, owner);
      hit = true;
    });
    if (hit) {
      ev.stopPropagation();
      ev.preventDefault();
    }
  }, true);
}

/* 弹层焦点不跑到底下的页面：Tab / Shift+Tab 在可见 .modal 内循环。 */
(function trapModalFocus() {
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Tab') return;
    var mods = document.querySelectorAll('.modal');
    var top = null;
    for (var i = mods.length - 1; i >= 0; i--) {
      if (!mods[i].hidden && mods[i].isConnected && mods[i].getClientRects().length) {
        top = mods[i];
        break;
      }
    }
    if (!top) return;
    var nodes = top.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),sl-switch:not([disabled]),[tabindex]:not([tabindex="-1"])');
    var list = [];
    for (var j = 0; j < nodes.length; j++) {
      if (nodes[j].getClientRects().length && !nodes[j].closest('[hidden]')) list.push(nodes[j]);
    }
    if (!list.length) { ev.preventDefault(); return; }
    var first = list[0], last = list[list.length - 1], act = document.activeElement;
    if (!top.contains(act)) { ev.preventDefault(); first.focus(); return; }
    if (ev.shiftKey && act === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && act === last) { ev.preventDefault(); first.focus(); }
  }, true);
})();

function renderCats(boxId, list, cur, onPick, opts) {
  const box = $(boxId);
  if (!box) return;
  const cats = catList(list);
  if (cats.length < 2) {
    box.querySelectorAll('.catpanel').forEach(catEscPop);
    box.innerHTML = ''; box.style.display = 'none'; return;
  }
  box.style.display = '';
  opts = opts || {};
  const label = c => (c.name || '未分类');
  const pins = (opts.pins || []).slice();       // 用户点「互换」定下来的分类条内容（空 = 自动排）
  const onPins = opts.onPins || null;

  // text = 按钮上显示的字 = **标签名**（= catShortName：括号及其中内容一律不显示）。
  // 名字的**显示宽度**由 CSS 的 6 字窗口管（一行高、最多 6 个字，超出的悬停向上滚）；
  // title 只给完整分类名（本数已有右侧 .n 显示）—— 这样一来"看到的短"和"查得到的全"两不耽误。
  const chip = (val, text, n, full) =>
    '<button data-cat="' + encodeURIComponent(val) + '"'
    + (val === cur ? ' class="on"' : '')
    + ' title="' + esc(full || text) + '">'
    + '<span class="catname">' + esc(text) + '</span>'
    + '<span class="n">' + n + '</span></button>';

  // 行内内容：用户换过的按他的顺序**打头**，其余分类接着按本数排；没换过就整条按本数排。
  //
  // ⚠ 常驻（pins 非空）只固定「顺序与置顶」，**不封闭名单**：老实现 head 只有 pins，
  //   库里其它分类（尤其是新加进来的）全被挤进「更多 ▾」——界面看到的就是
  //   「换成常驻后多余的标签不会自动补上去，只有自动模式才会」。
  //   补上之后：pins 顺序照旧，其余按本数往后接，装不下的仍由 fitCats() 收进「更多」。
  let head;
  if (pins.length) {
    const byName = new Map(cats.map(c => [c.name, c]));
    head = pins.map(n => byName.get(n)).filter(Boolean);   // 数据里没有的（改名/删掉）自动跳过
    const pinned = new Set(head.map(c => c.name));
    head = head.concat(cats.filter(c => !pinned.has(c.name)));
  } else {
    head = cats.slice(0, CAT_LIMIT);
    // 选中的分类如果在折叠外面，强制插到最前面（否则看着像没选中）
    if (cur) {
      const sel = cats.find(c => c.name === cur);
      if (sel && head.indexOf(sel) < 0) head = [sel].concat(head.slice(0, CAT_LIMIT - 1));
    }
  }
  // 名字显示窗：**一行装不下时，悬停把下面的字向上滚出来**（上传页书名同一套）。
  // 判据用 scrollHeight/clientHeight（纵向）—— 用户否过横向那版：
  // 「悬停向上滚是要保留的，但是是向上滚而不是向右滚」。
  const bindCatNames = () => {
    box.querySelectorAll('button[data-cat]').forEach(btn => {
      btn.onmouseenter = () => {
        const nm = btn.querySelector('.catname');
        if (!nm) return;
        if (nm.scrollHeight > nm.clientHeight + 1) {
          btn.classList.add('cat-open');
          nm.scrollTop = nm.scrollHeight;      // 向上滚，露出下面被藏住的行
        }
      };
      btn.onmouseleave = () => {
        const nm = btn.querySelector('.catname');
        if (nm) nm.scrollTop = 0;
        btn.classList.remove('cat-open');
      };
    });
  };
  const bindChips = () => {
    // 胶囊与浮层名单里的按钮都由这一次绑定覆盖（选择器按 data-cat）。
    // 互换态下点**胶囊**不是筛选，而是完成互换（名单那个顶上、原来那个回到名单）；
    // 其余情况下点一下 = 筛选（用户强调：「点击什么标签就出现对应漫画类型」）——
    // 走筛选时必须**退出互换态**，否则用户会以为点标签坏了。
    box.querySelectorAll('button[data-cat]').forEach(b => {
      b.onclick = () => {
        const name = decodeURIComponent(b.dataset.cat || '');
        const from = box.dataset.swap;
        if (from && b.closest('.catchips')) return doSwap(box, from, name);
        clearSwap(box);
        onPick(name);
      };
    });
  };
  // 名单每一行的「⇅」：点它 → 进入互换态，再点上面某个胶囊完成互换（口径：
  // 「我只需要名单的标签能和上面的标签互换就好」，不做拖拽）。
  const bindSwap = () => {
    box.querySelectorAll('.swapbtn').forEach(btn => {
      btn.onclick = ev => {
        ev.stopPropagation();                      // 别触发筛选、别关浮层
        const name = decodeURIComponent(btn.dataset.swap || '');
        if (box.dataset.swap === name) return clearSwap(box);   // 再点一次 = 取消
        box.dataset.swap = name;
        box.querySelectorAll('.swapbtn').forEach(b => {
          b.classList.toggle('on', b.dataset.swap === btn.dataset.swap);
        });
        box.querySelectorAll('.catchips button').forEach(b => b.classList.add('swaptarget'));
        toast('点上面要和它互换的标签（再点一次「⇅」或按 Esc 取消）', 4000);
      };
    });
  };
  const reset = () => {
    clearSwap(box);
    if (onPins) onPins([]);
  };
  function clearSwap(b) {
    delete b.dataset.swap;
    b.querySelectorAll('.swapbtn.on').forEach(x => x.classList.remove('on'));
    b.querySelectorAll('.swaptarget').forEach(x => x.classList.remove('swaptarget'));
  }
  // 互换：`out` 那个胶囊的位置换成 `from`（名单里的那个）。
  // 行内以 pins 为准；pins 空（用户还没换过）时，基准取**当前看得见的**那几个胶囊
  // —— 别取整个 DOM 里的胶囊：宽度不够时 fitCats 会把多余的隐藏掉，
  // 拿隐藏项当基准会把用户根本看不见的分类也写进 pins（探针实测踩到过）。
  function doSwap(b, from, out) {
    if (from === out) { toast('「' + catShortName(from) + '」已经在分类条上了'); clearSwap(b); return; }
    const visNames = Array.prototype.filter.call(
      b.querySelectorAll('.catchips button[data-cat]'),
      x => getComputedStyle(x).display !== 'none'
    ).map(x => decodeURIComponent(x.dataset.cat || ''));
    const base = pins.length ? pins.slice() : visNames.slice();
    let next = base.map(n => (n === out ? from : n));
    if (next.indexOf(from) < 0) next.push(from);     // out 不在基准里（宽度藏了）→ 直接加进去
    next = next.filter((n, i) => next.indexOf(n) === i);
    clearSwap(b);
    if (onPins) onPins(next);
  }

  // 「更多 ▾」+ 名单**无条件渲染**（两个按钮的开销可以忽略）：显示与否由 fitCats()
  // 按"有没有藏起来"决定 —— 宽窗口 + 少量分类时它会被隐藏，外观与以前一模一样。
  const rest0 = Math.max(0, cats.length - Math.min(head.length, cats.length));
  const tool = '<span class="cattool" style="display:none">'
    + '<button class="catmore" type="button" aria-expanded="false"'
    + ' data-more="' + rest0 + '" title="还有 ' + rest0 + ' 个分类">'
    + catMoreText(String(rest0), false) + '</button></span>';
  // 名单 = 池子：数据里所有分类；换过之后行内那几个也在里面（带 ⇅ 可以再换回去）
  const panel = '<div class="catpanel">' + cats.map(c => {
    const nm = label(c);
    return '<button data-cat="' + encodeURIComponent(c.name) + '"'
      + ' title="' + esc(nm) + '（' + c.n + ' 本）"' + (c.name === cur ? ' class="on"' : '') + '>'
      + (onPins ? '<span class="swapbtn" data-swap="' + encodeURIComponent(c.name) + '"'
        + ' title="和分类条上的标签互换">⇅</span>' : '')
      + '<span class="catname">' + esc(catShortName(c.name) || nm) + '</span>'
      + '<span class="n">' + c.n + '</span></button>';
  }).join('') + (onPins && pins.length
    ? '<button class="catreset" type="button" title="恢复按本数自动排">' + (window.ICON ? ICON.svg('rotate-ccw', 14) : '') + ' 恢复自动</button>' : '')
    + '</div>';
  const prevPanel = box.querySelector('.catpanel');
  const prevPanelOpen = !!(prevPanel && prevPanel.classList.contains('open'));
  box.innerHTML = chip('', '全部', (list || []).length)
    + '<span class="catchips">'
    + head.map(c => chip(c.name, catShortName(c.name) || label(c), c.n, label(c))).join('')
    + '</span>' + tool + panel;
  box.dataset.cats = String(cats.length);
  if (prevPanelOpen && prevPanel) {
    const nextPanel = box.querySelector('.catpanel');
    if (nextPanel) {
      /* 已开着的浮层：复用原节点与内容并挂免动画标记，innerHTML 重绘绝不重播入场 */
      prevPanel.classList.add('catpanel-still');
      prevPanel.innerHTML = nextPanel.innerHTML;
      nextPanel.replaceWith(prevPanel);
    }
  }
  bindChips();
  bindSwap();
  bindCatNames();
  bindCatPanels();
  fitCats(box);      // 摆得下几个，摆不下的进名单
  markCatOverflow(box);   // 胶囊一直可见 → 这里就能标出谁需要渐隐（名单那部分等打开时再标）
  // 关键：这一刻量到的宽度可能还是"没定型"的（工具条/计数字样随后才排版好）
  // → 盯住 .catchips 的盒子，它一变宽就重摆；再补两帧兜底（第 25 轮真机空档 bug）。
  watchCatBox(box);
  refitCatNextFrame(box);

  const resetBtn = box.querySelector('.catreset');
  if (resetBtn) resetBtn.onclick = ev => { ev.stopPropagation(); reset(); };

  // 「更多 +N ▾」= 开合浮层名单。只切 class、**不重绘**（重绘会把滚动位置和
  // 用户刚点的东西一起丢掉），所以浮层开着的时候状态是稳的。
  const more = box.querySelector('.catmore');
  if (more) {
    more.onclick = () => {
      const p = box.querySelector('.catpanel');
      if (!p) return;
      const on = !p.classList.contains('open');
      if (on) {
        p.classList.add('open');
        p.classList.remove('catpanel-still');
        more.setAttribute('aria-expanded', 'true');
        more.innerHTML = catMoreText(more.dataset.more, true);
        fitCatPanel(box); markCatOverflow(box);  // 夹进可视区 + 名单这时才量得到
        catEscPush(p, box);
      } else {
        clearSwap(box);
        closeCatPanel(p, box);   // 关掉时文案变回「更多 +N ▾」，宽度变了要重新摆
      }
    };
  }
}

/** 名字窗口"一行装不下"的行加 `.over`（底部渐隐，见 style.css）。
 *  只有真超出的才加 —— 全都加会把每个名字的最后一笔都淡掉。
 *  名单 `display:none` 时量不到高度（clientHeight=0），所以打开浮层时要再调一次。 */
function markCatOverflow(box) {
  if (!box) return;
  box.querySelectorAll('button[data-cat]').forEach(btn => {
    const nm = btn.querySelector('.catname');
    if (!nm) return;
    const over = nm.clientHeight > 0 && nm.scrollHeight > nm.clientHeight + 1;
    btn.classList.toggle('over', over);
    if (!over) { nm.scrollTop = 0; btn.classList.remove('cat-open'); }
  });
}

/** 记住"上次选的漫画文件夹"，下次打开自动填回。
 *  只写 lastFolder 一个字段（专用接口），不会碰到其它配置。
 *  用户手动清空输入框 = 删除记忆。 */
async function rememberFolder(path) {
  try { await post('/api/ui_pref', { folder: (path || '').trim() }); }
  catch (e) { /* 记忆失败不影响主流程 */ }
}

/* ---------------- 缩略图大小（滑条，5 档） ----------------
   用户从三个方案里选了**滑条**：拖一下直接换格子大小，不用点进二级菜单。
   第 4 档是"自动" —— **默认档**，跟随窗口宽度与窄屏默认值，
   与加这个功能之前完全一致（桌面零回归）。

   为什么第 4 档不写死 150px：写死的话手机上会覆盖窄屏的 118px，
   放进 272px 宽的容器就只剩一列（真机实测）。交给 CSS 决定才对。

   **为什么必须是纯函数**：档位 → 像素这条映射是这个功能唯一的逻辑，
   放进 DOM 就没法在 node 沙盒里断言（test_lib_interact.js 为此而写）。
   var 才能被 vm 沙盒读到（见 ui-library.js 里 LIB_TAP_MS 的说明）。 */
/* 书架网格列数契约：列数 N 写入根变量 --thumb-cols，CSS 用 repeat(N, minmax(0,1fr)) 铺满整行。
   「每行列数」功能已整体删除：列数永远走自动响应式，不再接受任何手动固定值。 */
var THUMB_COL_IDEAL_W = 198;
var _autoCols = 0;

/** 自动列数：width → 5..10 列，每列理想 ~198px。带 0.5*step ± 24px 滞回死区：
 *  prev 落在死区内时保持旧列数（卡片只随 1fr 轨道平滑微调），跨过真实档位边界才换 N。 */
function _thumbColsFor(width, prev) {
  const w = Number(width) || 0;
  if (w <= 0) return 6;
  const step = THUMB_COL_IDEAL_W;
  const p = Number(prev);
  if (isFinite(p) && p >= 5 && p <= 10) {
    const lo = (p - 0.5) * step - 24;
    const hi = (p + 0.5) * step + 24;
    if (w >= lo && w <= hi) return Math.round(p);
  }
  return Math.max(5, Math.min(10, Math.round(w / step)));
}

/** 按每个网格自己的宽度写入行内变量 --thumb-cols，并把第一个有效网格的结果写到根变量兜底；
 *  1fr 网格轨道负责铺满整行，不再设卡片 max-width 或像素列宽。列数永远是自动响应式。 */
function applyThumbSize() {
  try {
    const d = document.documentElement;
    d.style.removeProperty('--thumb-min');
    d.style.removeProperty('--thumb-max');
    let refW = 0, refCols = 0;
    const grids = document.querySelectorAll('.thumbgrid');
    for (let i = 0; i < grids.length; i++) {
      const g = grids[i];
      if (!(g.clientWidth > 0)) {
        /* 隐藏页签里的网格量不到宽度：清掉窄窗时留下的过期行内值，回落到根变量，
           等它可见（mh:tabchange / resize / 重渲染）时再按真实宽度重算。 */
        g.style.removeProperty('--thumb-cols');
        delete g._mhPrevCols;
        continue;
      }
      const cols = _thumbColsFor(g.clientWidth, g._mhPrevCols);
      g.style.setProperty('--thumb-cols', String(cols));
      g._mhPrevCols = cols;
      if (!refW) { refW = g.clientWidth; refCols = cols; }
    }
    if (!refW) {
      const mainEl = document.querySelector('main');
      if (mainEl) refW = mainEl.clientWidth || 0;
    }
    if (!refW) refW = (window.innerWidth || 1163) - 56;
    const cols = refCols || _thumbColsFor(refW, _autoCols);
    _autoCols = cols;
    d.style.setProperty('--thumb-cols', String(cols));
    /* 书卡封面的请求宽度：一列实际 CSS 宽（扣 16px 间距）× dpr，夹 160..720。
       lib-cover.js 读它拼到 /api/thumb|thumbfile|thumbdir 的 ?w= 上；上限 720 让 125%/150%
       系统缩放或大屏下的书卡也够清晰，不再把 420px 图放大显示而发糊。 */
    const dpr = Number(window.devicePixelRatio) || 1;
    const colW = Math.max(0, (refW - (cols - 1) * 16) / cols);
    window.MH_THUMB_W = Math.max(160, Math.min(720, Math.round(colW * dpr || 300)));
  } catch (e) { }
}

(function initThumbCols() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  let raf = 0;
  function onResize() {
    if (raf) return;
    if (window.requestAnimationFrame) {
      raf = window.requestAnimationFrame(function () { raf = 0; applyThumbSize(); });
    } else {
      raf = setTimeout(function () { raf = 0; applyThumbSize(); }, 60);
    }
  }
  window.addEventListener('resize', onResize);
  window.addEventListener('mh:tabchange', onResize);
  window.addEventListener('mh:librender', onResize);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyThumbSize, { once: true });
  } else {
    applyThumbSize();
  }
})();

/* ============================================================================
 封面骨架的收尾
   ----------------------------------------------------------------------------
   带 `.skel` 的封面把「灰底 + 一道扫光」画在 <img> 自己身上（见 07-flows.css），
   图一到就被盖住。这里只负责**把动画停掉** —— 一屏几十上百张图各跑一条
   background-position 动画，一直在跑是白烧 CPU。
   `load` / `error` 都不冒泡，所以必须用捕获（capture）挂在 document 上；
   一个监听器管全站，不给每个生成点各写一遍 onload。 */
(function () {
  function settle(ev) {
    var t = ev.target;
    if (t && t.tagName === 'IMG' && t.classList && t.classList.contains('skel')) {
      t.classList.add('skeldone');
    }
  }
  document.addEventListener('load', settle, true);
  document.addEventListener('error', settle, true);
})();

