/** 在线源子模块：picker.js（从 online-src.js 拆分）：在线源选择面板 / 账号设置 / 登录 / 源重载。 */
window.MHONLINE_PICKER = function (O) {
  'use strict';
  /* 选源面板：用选库那套 .storepick / .storecard。
     勾选框的语义是**要删的**：东西已经装进软件里了，勾选 = 挑出来删掉，
     不勾 = 留着。 */
 /* ---- 在线源界面状态--------------------------------------------
      的四条要求里，三条要"记住"：
       ① 更新与重启保持上次进去的那个源；
       ④ 可以勾一个「默认」源（进在线源时优先用它）；
       ② 源可以拖动排序，顺序也要记住。
     存在后端小账本（key `__mh_ui`）—— 它和 token 一样会备份到用户目录，
     所以换包也不会丢。localStorage 在 private_mode 下每次启动都是空的，不能用。 */
  var UI_KEY = '__mh_ui';
  var uiRow = null;          // {cur, def, order:[key...]}
  var uiLoading = null;

  function uiLoad() {
    if (uiRow) return Promise.resolve(uiRow);
    if (uiLoading) return uiLoading;
    uiLoading = api('/api/online/data?key=' + encodeURIComponent(UI_KEY)).then(function (r) {
      var d = (r && r.data) || {};
      uiRow = { cur: d.cur || '', def: d.def || '',
                order: Array.isArray(d.order) ? d.order : [] };
      uiLoading = null;
      return uiRow;
    }).catch(function () {
      /* 读不到就按空的来：这一轮照常用，别把界面卡在"等状态"上 */
      uiRow = { cur: '', def: '', order: [] };
      uiLoading = null;
      return uiRow;
    });
    return uiLoading;
  }

  function uiSave(patch) {
    var base = uiRow || { cur: '', def: '', order: [] };
    uiRow = { cur: base.cur || '', def: base.def || '',
              order: base.order || [] };
    Object.keys(patch || {}).forEach(function (k) { uiRow[k] = patch[k]; });
    post('/api/online/data', { key: UI_KEY, data: uiRow }).catch(function () {
      /* 存不下就只留在内存：这一次照用，下次启动要重来 */
    });
    return uiRow;
  }

  /* 按记住的顺序排；没在顺序表里的（新装的源）接在后面 */
  function uiOrdered(list) {
    var order = (uiRow && uiRow.order) || [];
    if (!order.length) return list;
    var idx = {};
    order.forEach(function (k, i) { idx[k] = i; });
    return list.slice().sort(function (a, b) {
      var ia = idx[a.key], ib = idx[b.key];
      if (ia == null && ib == null) return 0;
      if (ia == null) return 1;
      if (ib == null) return -1;
      return ia - ib;
    });
  }

 /* 选源 / 删源（重做，换掉「默认」药丸）
     ---------------------------------------------------------------------------
     
       · 「这些选项放在最上面的空间，放下面费劲」→ 全选 / 全不选 / 添加源 /
         账号设置 / 删除，整条挪到列表**上面**；
       · 「源的排序顺序可自行拖动，别给我做垃圾的那种」→ 用包里自带的
         SortableJS（web/Sortable.min.js，MIT），不自己写一套假的拖拽；
       · 「可自行勾选进入在线源界面的默认使用源」→ 每张卡一颗星标。
     
       · 「默认选项设计太丑太简陋，我一直极力禁止大量的胶囊型设计 ui」→
         右下角那个「默认」药丸删掉，改成标题左侧 16px 星标（无底无边）；
         默认时星标实心 + 卡片左侧一道 accent 竖线，不再有任何胶囊形状；
       · 「拖到最上面无法自动向上滚动」→ 自己跑一条 rAF 边缘滚动（Sortable 的
         scroll 关掉，免得两套叠加）。指针停在**标题/操作条那块空白**上也算向上，
         因为那里已经出了 .mbody 的可视区，按"到边的距离"算出来会直接顶格；
       · 「完成位置更改会有 1 秒左右卡顿」→ onEnd 里原来会 renderHome() 重画整个
         在线源首页（书卡 + 封面），而那时用户还停在弹层里。顺序只影响这个面板，
         存下来就够了，不再重画。 */
  function pickSourceModal() {
    var del = {};
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    var dragEndAt = 0;         /* 刚拖完的那一下，不要当成"点卡片切源" */

    function nameOf(k) {
      var row = O.S.sources.filter(function (x) { return x.key === k; })[0];
      return row ? row.name : k;
    }

    function paint() {
      var n = Object.keys(del).filter(function (k) { return del[k]; }).length;
      var btn = wrap.querySelector('#onDelGo');
      if (btn) {
        btn.textContent = n ? '删除勾选的 ' + n + ' 个' : '删除勾选的';
        btn.disabled = n === 0;
      }
      var def = (uiRow && uiRow.def) || '';
      Array.prototype.forEach.call(wrap.querySelectorAll('.storecard.onpick'), function (card) {
        var on = card.getAttribute('data-k') === def;
        card.classList.toggle('def', on);
        var star = card.querySelector('.onstar');
        if (star) {
          star.classList.toggle('on', on);
          star.setAttribute('aria-pressed', on ? 'true' : 'false');
          star.title = on ? '当前默认源（点别的星的改）' : '进在线源时默认打开它';
        }
      });
    }

    wrap.innerHTML = '<div class="modalbox storebox" style="width:min(760px,94vw)">'
      + '<div class="mhead"><b>选源 / 删哪些</b>'
      + '<button class="ghost small" type="button" data-v="no">取消</button></div>'
      + '<div class="mbody">'
      + '<div class="onkeepbar">'
      + '<button class="ghost small" type="button" id="onSelAll">全选</button>'
      + '<button class="ghost small" type="button" id="onSelNone">全不选</button>'
      + '<button class="ghost small" type="button" data-v="add">＋ 添加源</button>'
      + '<button class="ghost small" type="button" data-v="menu">账号 / 设置</button>'
      + '<button class="primary small" type="button" id="onDelGo" disabled>删除勾选的</button>'
      + '</div>'
      + '<p class="on-tip">点卡片 = 切到这个源；<b>拖卡片 = 排顺序</b>；'
      + '勾选框 = 要删掉（不勾的留着，删的是脚本本身）；<b>☆ = 进在线源时默认打开哪个</b>。</p>'
      + '<div class="storepick onsrcpick">' + uiOrdered(O.S.sources).map(function (s) {
        return '<div class="storecard onpick' + (s.key === O.S.cur ? ' on' : '') + '"'
          + ' data-k="' + O.esc0(s.key) + '" title="点一下切过去，按住可以拖">'
          + '<div class="onhead">'
          + '<button class="onstar" type="button" data-def="' + O.esc0(s.key) + '"'
          + ' aria-pressed="false" aria-label="设为默认源" title="进在线源时默认打开它">'
          + '<svg viewBox="0 0 24 24" aria-hidden="true">'
          + '<path d="M12 4.4l2.36 4.8 5.29.77-3.83 3.73.9 5.27L12 16.48l-4.72 2.49.9-5.27L4.35 9.97l5.29-.77z"/>'
          + '</svg></button>'
          + '<b>' + O.esc0(s.name) + '</b>'
          + '<label class="onchk" title="勾上=删掉这个源">'
          + '<input type="checkbox" data-ck="' + O.esc0(s.key) + '"></label>'
          + '</div>'
          + '<span class="onmeta">' + (s.builtin ? '内置' : '自装')
          + (s.version ? ' · v' + O.esc0(s.version) : '') + '</span>'
          + '<em class="onkey">' + O.esc0(s.key) + '</em>'
          + '</div>';
      }).join('') + '</div>'
      + '</div></div>';
    document.body.appendChild(wrap);

    var escPop = null;
    function close() {
      if (escPop) { escPop(); escPop = null; }
      stopAutoScroll();
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;

    wrap.querySelectorAll('[data-ck]').forEach(function (cb) {
      cb.onclick = function (ev) {
        ev.stopPropagation();
        del[cb.getAttribute('data-ck')] = cb.checked;
        paint();
      };
    });
    wrap.querySelectorAll('.onstar').forEach(function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();      /* 别把"设默认"当成"切过去" */
        var k = b.getAttribute('data-def');
        uiSave({ def: k });
        paint();
        toast('默认源：' + nameOf(k), 2600);
      };
    });
    wrap.querySelectorAll('.onpick').forEach(function (el) {
      el.onclick = function () {
        if (Date.now() - dragEndAt < 250) return;    /* 刚拖完，不算点击 */
        var k = el.getAttribute('data-k');
        close();
        if (k !== O.S.cur) O.pickSource(k);
      };
    });

    /* 拖到边缘自动滚：Sortable 自己的 scroll 关掉，这里每帧按"指针离可视区上/下边多远"
       滚固定步长。指针停在弹层标题上方（已经出了 .mbody）时距离是负的，
       夹到 0 → 顶格速度，正好是要的"拖到最上面继续向上滚"。 */
    var mbody = wrap.querySelector('.mbody');
    var dragY = 0, rafScroll = 0;
 /*：区放大到 110px、步长提到 26px/帧。原来的 72/18
       「响应太慢、位置太反人类」—— 现在进到弹层下半部的边带就开始走，
       指针到列表外面（标题、遮罩上方）直接顶格。 */
    var EDGE = 110, STEP = 22;
    function stopAutoScroll() {
      dragY = null;
      if (rafScroll) { cancelAnimationFrame(rafScroll); rafScroll = 0; }
    }
    function autoScrollTick() {
      rafScroll = 0;
      if (dragY == null || !mbody) return;
      var r = mbody.getBoundingClientRect();
      var dy = 0;
      if (dragY < r.top + EDGE) dy = -STEP * Math.min(1, (r.top + EDGE - dragY) / EDGE);
      else if (dragY > r.bottom - EDGE) dy = STEP * Math.min(1, (dragY - r.bottom + EDGE) / EDGE);
      if (dy) {
        var before = mbody.scrollTop;
        mbody.scrollTop = before + dy;
        if (mbody.scrollTop !== before) {
          rafScroll = requestAnimationFrame(autoScrollTick);
          return;                   /* 到底了就停：下一帧不再排队 */
        }
      }
      rafScroll = requestAnimationFrame(autoScrollTick);
    }
    function startAutoScroll() {
      if (rafScroll) return;
      rafScroll = requestAnimationFrame(autoScrollTick);
    }

    /* 拖动排序：用 SortableJS（跟着包走，离线可用）。落定后立刻存顺序。 */
    if (window.Sortable) {
      window.Sortable.create(wrap.querySelector('.onsrcpick'), {
        animation: 140,
        draggable: '.storecard',
        filter: '.onchk, .onstar',
        preventOnFilter: false,
        ghostClass: 'onpickghost',
 /*：走 Sortable 的 pointer 拖拽，不用浏览器的原生 HTML5 drag。
           原生 DnD 在 WebView2 里松手时要把系统拖影收回来，实测会顿一下；
           fallback 全程是我们的 pointermove，顺带让 rAF 滚动的坐标也是每帧刷新的
           （原生 dragover 只有几 Hz，滚起来一顿一顿）。 */
        forceFallback: true,
        fallbackClass: 'onpickdrag',
        fallbackOnBody: true,
        scroll: false,             /* 用上面那条 rAF 滚动；两套一起跑会快一倍 */
        onStart: function (evt) {
          var ghost = document.querySelector('body > .onpickdrag');
          if (ghost) ghost.style.position = 'fixed';
          dragEndAt = Date.now();
          dragY = evt && typeof evt.clientY === 'number' ? evt.clientY : dragY;
          startAutoScroll();
        },
        onMove: function (evt) {
          if (evt && typeof evt.clientY === 'number') dragY = evt.clientY;
        },
        onEnd: function () {
          dragEndAt = Date.now();
          stopAutoScroll();
          var order = Array.prototype.map.call(
            wrap.querySelectorAll('.onsrcpick .storecard'),
            function (el) { return el.getAttribute('data-k'); });
          uiSave({ order: order });
          /* 不 renderHome：顺序只对这个面板有意义，重画首页是本末倒置
             （「完成位置更改会有 1 秒左右的直接卡顿」）。 */
          O.S.sources = uiOrdered(O.S.sources);
        }
      });
    } else {
      /* 包里没带 Sortable 才会走到这里：说清楚，别让拖动"看起来能用其实没用" */
      console.warn('[online] 没有 Sortable，源列表暂时不能拖');
    }

    wrap.querySelector('#onSelAll').onclick = function () {
      O.S.sources.forEach(function (s) { del[s.key] = true; });
      wrap.querySelectorAll('[data-ck]').forEach(function (cb) { cb.checked = true; });
      paint();
    };
    wrap.querySelector('#onSelNone').onclick = function () {
      del = {};
      wrap.querySelectorAll('[data-ck]').forEach(function (cb) { cb.checked = false; });
      paint();
    };
    wrap.querySelector('#onDelGo').onclick = function () {
      var keys = Object.keys(del).filter(function (k) { return del[k]; });
      if (!keys.length) return;
      post('/api/online/remove_many', { keys: keys }).then(function (r) {
        close();
        if (!r || r.ok === false) { O.setErr((r && r.error) || '没删成'); return; }
        var gone = r.removed || 0;
        O.refresh().then(function () {
          if (O.S.cur && !O.S.sources.some(function (x) { return x.key === O.S.cur; })) {
            O.S.cur = O.S.sources[0] ? O.S.sources[0].key : null;
            O.S.inst = null; O.S.view = null; O.S.cache = {};
          }
          O.renderHome();
          toast('删掉 ' + gone + ' 个，还剩 ' + (r.left || 0) + ' 个', 3600);
          if (O.S.cur && !O.S.view) O.loadInst(O.S.cur).then(function () { O.loadExplore(true); });
        });
      }).catch(function (e) { O.setErr('没删成：' + e.message); });
    };
    wrap.querySelector('[data-v="no"]').onclick = close;
    wrap.querySelector('[data-v="add"]').onclick = function () { close(); O.showAdd(); };
    wrap.querySelector('[data-v="menu"]').onclick = function () { close(); sourceMenu(); };
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
    paint();
  }

  /* 账号 / 设置：源自己声明了什么就画什么。
     - `account.login(user, pwd)`：picacg 这类必须登录才给内容的；
     - `settings`：wnacg 的域名、拷贝漫画的分流，改完重载实例才生效。 */
  function sourceMenu() {
    if (!O.S.inst) { O.setErr('先等源加载完'); return; }
    var inst = O.S.inst;
    var acc = inst.account || null;
    var schema = {};
    try { schema = inst.settings || {}; } catch (e) { schema = {}; }
    var keys = Object.keys(schema);
    var wrap = document.createElement('div');
    wrap.className = 'modal';

    function fieldHtml(k) {
      var d = schema[k] || {};
      var v = inst.loadSetting(k);
      var label = '<label class="onfield"><b>' + O.esc0(d.title || k) + '</b>';
      if (d.type === 'switch') {
        return label + '<input type="checkbox" data-set="' + O.esc0(k) + '"'
          + (v ? ' checked' : '') + '></label>';
      }
      if (d.type === 'select') {
        return label + '<select data-set="' + O.esc0(k) + '">'
          + (d.options || []).map(function (o) {
            var val = (o && typeof o === 'object') ? o.value : o;
            var txt = (o && typeof o === 'object') ? (o.title || o.value) : o;
            return '<option value="' + O.esc0(val) + '"'
              + (String(val) === String(v) ? ' selected' : '') + '>' + O.esc0(txt) + '</option>';
          }).join('') + '</select></label>';
      }
      return label + '<input type="text" data-set="' + O.esc0(k) + '" value="'
        + O.esc0(v == null ? '' : v) + '"></label>';
    }

    wrap.innerHTML = '<div class="modalbox storebox" style="width:min(560px,94vw)">'
      + '<div class="mhead"><b>' + O.esc0(O.curSource() ? O.curSource().name : '源') + ' · 账号 / 设置</b>'
      + '<button class="ghost small" type="button" data-v="no">关闭</button></div>'
      + '<div class="mbody">'
      + (acc && typeof acc.login === 'function'
        ? '<div class="onacc"><b>账号</b>'
          + '<p class="on-tip">' + (inst.isLogged ? '已登录' : '未登录（这个源要先登录才有内容）') + '</p>'
          + '<div class="onaddacts">'
          + (inst.isLogged
            ? '<button class="ghost small" type="button" id="onLogout">退出登录</button>'
            : '<button class="primary small" type="button" id="onLogin">登录</button>')
          + (acc.registerWebsite
            ? '<button class="ghost small" type="button" id="onReg">去注册</button>' : '')
          + '</div></div>'
        : '')
      + (keys.length
        ? '<div class="onset"><b>设置</b>' + keys.map(fieldHtml).join('') + '</div>'
        : '<p class="on-tip">这个源没有可改的设置。</p>')
      + (keys.length ? '<div class="onaddacts"><button class="primary small" type="button"'
        + ' id="onSaveSet">保存并重载</button></div>' : '')
      + '</div></div>';
    document.body.appendChild(wrap);

    var escPop = null;
    function close() {
      if (escPop) { escPop(); escPop = null; }
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = close;
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };

    var reg = wrap.querySelector('#onReg');
    if (reg) reg.onclick = function () { openExternal(acc.registerWebsite); };

    var lo = wrap.querySelector('#onLogout');
    if (lo) lo.onclick = function () {
      try { acc.logout(); } catch (e) { /* 源自己没写 logout 就当清空 token */ }
      inst.deleteData('token');
      inst.deleteData('__loggedIn');     //：登录标记跟着一起清
      close();
      flushAndReload(inst).then(function () { toast('已退出登录', 2400); });
    };

    var li = wrap.querySelector('#onLogin');
    if (li) li.onclick = function () {
      close();
      loginDialog(acc);
    };

    var save = wrap.querySelector('#onSaveSet');
    if (save) save.onclick = function () {
      wrap.querySelectorAll('[data-set]').forEach(function (el) {
        var k = el.getAttribute('data-set');
        var v = el.type === 'checkbox' ? el.checked : el.value;
        inst.saveSetting(k, v);
      });
      close();
      flushAndReload(inst).then(function () {
        toast('设置已保存，源已重载', 2600);
        O.S.cache = {};
        O.loadExplore(true);
      });
    };
  }

  function loginDialog(acc) {
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = '<div class="modalbox" style="width:min(420px,92vw)">'
      + '<div class="mhead"><b>登录</b>'
      + '<button class="ghost small" type="button" data-v="no">取消</button></div>'
      + '<div class="mbody onlogin">'
      + '<label class="onfield"><b>账号 / 邮箱</b><input type="text" id="onUser" autocomplete="username"></label>'
      + '<label class="onfield"><b>密码</b><input type="password" id="onPwd" autocomplete="current-password"></label>'
      + '<p class="on-tip" id="onLoginTip">凭据只发给源站，本机只保存源返回的 token。</p>'
      + '<div class="onaddacts"><button class="primary small" type="button" id="onLoginGo">登录</button></div>'
      + '</div></div>';
    document.body.appendChild(wrap);
    function close() { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); }
    wrap.querySelector('[data-v="no"]').onclick = close;
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
    var tip = wrap.querySelector('#onLoginTip');
    wrap.querySelector('#onLoginGo').onclick = function () {
      var u = wrap.querySelector('#onUser').value.trim();
      var p = wrap.querySelector('#onPwd').value;
      if (!u) { tip.textContent = '先把账号填上'; return; }
      tip.textContent = '正在登录…';
 /*：登录请求必须自己带超时。源站被墙 / 代理没开时 fetch 会挂好几分钟，
         界面上就一直是「正在登录…」—— 用户以为账号错了，其实请求根本没回来
         （2026-11-02 picacg 实测：手机端能登，这里卡住）。 */
      Promise.race([
        Promise.resolve(acc.login(u, p)),
        new Promise(function (_, rej) {
          setTimeout(function () {
            rej(new Error('源站 12 秒没回话 —— 可能被墙 / 代理没开 / 域名换了，'
              + '先在浏览器打开一次源站确认'));
          }, 12000);
        })
      ]).then(function () {
 /*：先把 token 落盘，再重建实例。
           `saveData` 是**防抖异步**写的（scheduleSave），而 reloadInst 立刻
           `loadInst` 会重新读 data.json —— 读到的还是没有 token 的旧数据。
：再记一个 `__loggedIn`，给"只塞 cookie、不存 token"的源兜底
           （isLogged 由 ComicSource 的 getter 判，见上面那段注释）。 */
        var inst0 = O.S.inst;
        try {
          if (inst0) inst0.saveData('__loggedIn', true);
        } catch (e) { /* 写盘失败会在下次保存时重试 */ }
        close();
        /* ⚠ 顺序：先等 POST 真的写完，再重建实例。以前这里是「发出去就不管」，
           于是 reloadInst 的 GET 常常抢在 POST 前面，拿回没有 token 的旧数据 ——
           实例被建成了"未登录"，界面上就是"登录成功还让我登录"。 */
        flushAndReload(inst0).then(function () {
          toast('登录成功', 2600);
          O.S.cache = {};
          O.loadExplore(true);
        });
      }).catch(function (e) {
        tip.textContent = '登录失败：' + ((e && e.message) || e);
      });
    };
  }

  /* 先把源的小账本写进后端，**等写完**再重建实例。
     反过来的话 GET 会抢在 POST 前面：后端明明已经存了 token，新建出来的实例
     却是空的（实测：BACKEND tokenlen=335，INST tokenlen=0），界面就永远"未登录"。
     `inst.__flush()` 现在会返回那个 POST 的 Promise（见 flushStore）。 */
  function flushAndReload(inst) {
    var p = null;
    try { p = (inst && inst.__flush) ? inst.__flush() : null; } catch (e) { p = null; }
    return Promise.resolve(p).then(reloadInst, reloadInst);
  }

  function reloadInst() {
    O.S.inst = null;
    O.S.view = null;
    return O.loadInst(O.S.cur);
  }

  // ---------------- 加载 ----------------
  function sectionsFromArray(arr) {
    return (arr || []).map(function (x) {
      return { title: x && x.title, comics: (x && x.comics) || [] };
    }).filter(function (s) { return s.comics.length; });
  }

  function sectionsFromObject(obj) {
    // singlePageWithMultiPart：{分区名: Comic[]}
    return Object.keys(obj || {}).map(function (k) {
      return { title: k, comics: obj[k] || [] };
    }).filter(function (s) { return s.comics.length; });
  }

  return { UI_KEY: UI_KEY, flushAndReload: flushAndReload, loginDialog: loginDialog, pickSourceModal: pickSourceModal, reloadInst: reloadInst, sectionsFromArray: sectionsFromArray, sectionsFromObject: sectionsFromObject, sourceMenu: sourceMenu, uiLoad: uiLoad, uiOrdered: uiOrdered, uiRow: uiRow, uiSave: uiSave };
};
