/** 动画库子模块：ctx-purge.js（从 anime.js 拆分）。 */
window.MHANIME_CTX = function (C) {
  'use strict';

  /* ---------------------------------------------------------------- 右键菜单 */
  /* 2.9：菜单项改由 core.js 的 ANICTX_ITEMS 统一提供（设置页那张勾选表读同一份），
     并且按 config.aniCtxHidden 过滤 —— 以前菜单写死在这个文件里，
     设置页只能配漫画，动画这边「能点但没地方关」。
     存的是**隐藏名单**：以后新加动作默认出现，不会被老配置静默藏掉。 */
  var ANICTX = (function () {
    var hidden = [], loaded = false;

    function ids() {
      return (window.ANICTX_ITEMS || []).filter(function (x) { return !x.sep; })
        .map(function (x) { return x.id; });
    }
    function clean(list) {
      var all = ids(), out = [];
      (list || []).forEach(function (id) {
        id = String(id || '');
        if (id && all.indexOf(id) >= 0 && out.indexOf(id) < 0) out.push(id);
      });
      return out;
    }
    function set(list) { hidden = clean(list); return hidden; }
    function load() {
      if (loaded) return Promise.resolve(hidden);
      return (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (d) {
        loaded = true;
        return set(((d && d.config) || {}).aniCtxHidden);
      }).catch(function (e) {
        loaded = false;
        if (window.console && console.warn) console.warn('[ctx] hidden list load failed:', e);
        return hidden;
      });
    }
    function invalidate() { loaded = false; }
    function save(list) {
      var next = clean(list);
      return post('/api/config', { aniCtxHidden: next }).then(function () {
        hidden = next;
        return hidden;
      });
    }
    if (window.addEventListener) {
      window.addEventListener('mh:configchange', function () { invalidate(); load(); });
    }

    load();
    return { ids: ids, hiddenList: function () { return hidden; }, clean: clean,
             set: set, load: load, invalidate: invalidate, save: save };
  })();
  window.ANICTX = ANICTX;

  var ctx = null, ctxDir = '';

  function ensureCtx() {
    if (ctx) return ctx;
    ctx = document.createElement('div');
    /* 「右键的菜单和漫画库看着不一致」—— 别自己造 .anictx，
       直接复用漫画 #ctxMenu 的 .ctxmenu 口径：图标 + 32px + accent hover + 玻璃底。 */
    ctx.className = 'ctxmenu';
    ctx.id = 'aniCtx';
    document.body.appendChild(ctx);
    ctx.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('button[data-anictx]');
      if (!b) return;
      var act = b.getAttribute('data-anictx');
      var s = C.byDir(ctxDir);
      hideCtx();
      if (!s) return;
      if (act === 'open') C.openDetail(s);
      else if (act === 'play') C.playFirst(s);
      else if (act === 'finished') C.toggleSeriesFinished(s);
      else if (act === 'dir') reveal(s.dir, s.online);
      else if (act === 'copy') copyText(s.dir);
      else if (act === 'bgm') {
        /* 目录名带 [bgm-554779] 时直接直达条目页，比按番名模糊搜准得多 */
        api('/api/anime/aired?dir=' + encodeURIComponent(s.dir)
            + '&q=' + encodeURIComponent(s.name)).then(function (r) {
          if (r && r.ok && r.url) { C.openUrl(r.url); return; }
          C.openSite('bangumi', s.name, null, '');
        }).catch(function () { C.openSite('bangumi', s.name, null, ''); });
      }
      else if (act === 'block') blockSeries(s.dir, null);
      else if (act === 'purge') purgeSeries(s);
    });
    return ctx;
  }

  /** 每次打开都重画：设置页刚改完的开关要立刻生效，不能等重启。
      8 个按钮重画一次 ≈ 0.1ms，比缓存一份再操心失效便宜。 */
  function paintCtx(dir) {
    var m = ensureCtx();
    ANICTX.load();
    var hidden = ANICTX.hiddenList();
    var ser = dir ? C.byDir(dir) : null;
    var ci = ser ? C.completionInfo(ser) : null;
    m.innerHTML = (window.ANICTX_ITEMS || []).filter(function (it) {
      return it.sep || hidden.indexOf(it.id) < 0;
    }).map(function (it) {
      if (it.sep) return '<div class="sep"></div>';
      var lbl = it.label;
      var cls = it.danger ? 'danger' : '';
      var tip = '';
      if (it.id === 'finished' && ci) {
        lbl = ci.done ? '取消已看完' : '标记为已看完';
        if (ci.done) cls = 'on';
        tip = ci.reason ? (' title="' + escAttr(ci.reason) + '"') : '';
      }
      return '<button data-anictx="' + it.id + '" type="button"'
        + (cls ? (' class="' + cls + '"') : '') + tip + '>'
        + (window.ICON ? ICON.svg(it.icon, 15) : '')
        + '<span>' + lbl + '</span></button>';
    }).join('');
    return m;
  }

  var ctxEscPop = null;

  function showCtx(x, y, dir) {
    var m = ensureCtx();
    if (!dir) return;
    var openMenu = function () {
      paintCtx(dir);
      ctxDir = dir;
      m.style.left = '0px';
      m.style.top = '0px';
      if (window.MHMOTION) MHMOTION.showMenu(m);
      else m.classList.add('show');
      var w = m.offsetWidth, h = m.offsetHeight;
      var left = Math.min(x, window.innerWidth - w - 8);
      var top = Math.min(y, window.innerHeight - h - 8);
      m.style.left = Math.max(6, left) + 'px';
      m.style.top = Math.max(6, top) + 'px';
      m.__menuAnchor = { x: x, y: y };
      if (ctxEscPop) { ctxEscPop(); ctxEscPop = null; }
      ctxEscPop = C.escPush(hideCtx, { modal: true });
    };
    if (window.MHMOTION && window.MHMOTION.menuRequest) {
      window.MHMOTION.menuRequest(m, 'ani:' + dir, openMenu, function () { hideCtx(); });
    } else {
      openMenu();
    }
  }

  function hideCtx() {
    if (ctxEscPop) { ctxEscPop(); ctxEscPop = null; }
    if (ctx) {
      if (window.MHMOTION) MHMOTION.hideMenu(ctx);
      else ctx.classList.remove('show');
    }
    ctxDir = '';
  }

  /* 点外面 / Esc 关菜单。⚠ 捕获阶段 + 吞掉这一击 —— 否则关菜单的同时
 底下那张卡已经进了阅读器（那条教训，别退回去）。
     ★ 开关必须和 showCtx/hideCtx 用**同一套状态**（.show class）。
 换成 class 后这里还留着 hidden 属性判断，而节点再也不会设该属性，
       于是 gate 永远通过 → 全页所有鼠标点击被吞，只剩 Esc 能用
       （「漫画和分类甚至退出键都按不动」）。 */
  window.addEventListener('click', function (ev) {
    if (!ctx || !ctx.classList.contains('show')) return;
    if (ctx.contains(ev.target)) return;
    hideCtx();
    ev.stopPropagation();
    ev.preventDefault();
  }, true);

  function reveal(dir, ensure) {
    post('/api/reveal', { path: dir, ensure: !!ensure }).then(function (r) {
      if (!r || !r.ok) toast('打不开目录：' + ((r && r.error) || '未知原因'));
    }).catch(function (e) { toast('打不开目录：' + ((e && e.message) || e)); });
  }

  function copyText(t) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(t).then(function () { toast('路径已复制'); },
          function () { toast('复制失败'); });
        return;
      }
    } catch (e) { /* 落到下面 */ }
    toast('复制失败');
  }


  function blockSeries(dir, btn) {
    if (!dir) return;
    var shortName = dir.split(/[\\/]/).pop() || dir;
    var cell = (btn && btn.closest && btn.closest('[data-dir]'))
      || C.body.querySelector('[data-dir="' + C.cssEsc(dir) + '"]');
    if (cell) cell.remove();
    delete C.SELSET[dir];
    C.syncSelUI();
    if (C.data() && C.data().series) {
      C.data().series = C.data().series.filter(function (x) { return x.dir !== dir; });
      C.data().total = C.data().series.length;
      C.data().episodes = C.data().series.reduce(function (n, x) { return n + (x.count || 0); }, 0);
      C.data().bytes = C.data().series.reduce(function (n, x) { return n + (x.bytes || 0); }, 0);
      if (C.data().series.length) {
        C.setSum(C.data().series.length + ' 部 · ' + C.data().episodes + ' 集'
          + (C.data().bytes ? ' · ' + fmtBytes(C.data().bytes) : ''));
      }
    }
    function runBlock() {
      return post('/api/anime/block', { dir: dir, on: true }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '记录失败');
        C.load();
      }).catch(function (e) {
        toast('卡片没删掉：' + ((e && e.message) || e), 4500);
        C.load();
      });
    }
    if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
      window.MHUNDO.defer({
        msg: '已删除卡片《' + shortName + '》（文件保留）',
        run: runBlock,
        cancel: function () { C.load(); }
      });
      return;
    }
    runBlock().then(function () {
      toast('已删除卡片（文件和下载任务都保留，可在回收站放回）：' + shortName, 5200);
    });
  }

  /** 真删除：先摘掉这一部的下载任务，再把整个番目录丢回收站 + 清索引。
     「我在库里删除了浪客剑心，为什么不删除任务和对应已下载内容？」
     后端 `post_purge` 会先停任务（保留已下文件）再删目录；
     顺序反了任务会把目录重新下回来。 */
  function purgeSeries(s) {
    if (!s || !s.dir) return;
    var msg = '彻底删除《' + (s.name || '') + '》？\n'
      + '· 卡片连同目录一起删除，先停掉相关下载任务\n'
      + '· 整个目录移入 **Windows 回收站**（可在系统回收站还原）\n'
      + '· 只想删掉卡片、保留文件？请改用「删除卡片（保留文件）」';
    appConfirm(msg, { danger: true }).then(function (yes) {
      if (!yes) return;
      post('/api/anime/purge', { dir: s.dir }).then(function (r) {
        if (!r || !r.ok) {
          toast('没删干净：' + ((r && r.error) || '未知原因'), 5600);
          C.load();
          return;
        }
        var extra = Number(r.tasks) > 0 ? ('，停了 ' + r.tasks + ' 个任务') : '';
        toast('已彻底删除：' + (s.name || '') + extra + '（目录在 Windows 回收站，可还原）', 5600);
        if (r.taskErrors && r.taskErrors.length) {
          toast('有任务没摘干净：' + r.taskErrors[0], 6000);
        }
        C.load();
        C.pollDl();
      }).catch(function (e) {
        toast('没删成：' + ((e && e.message) || e), 4800);
      });
    });
  }

  /* 键盘：只在动画页、焦点不在输入框时生效（和漫画库同一套规矩） */
  document.addEventListener('keydown', function (ev) {
    var tab = document.getElementById('tab-anime');
    if (!tab || !tab.classList.contains('active')) return;
    var t = ev.target || {};
    if (/^(INPUT|TEXTAREA|SELECT|SL-SWITCH)$/.test(t.tagName || '') || t.isContentEditable) return;
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'a' || ev.key === 'A')) {
      ev.preventDefault();
      ((C.data() && C.data().series) || []).forEach(function (s) { C.setSel(s.dir, true); });
      C.syncSelUI();
    } else if (ev.key === 'Escape') {

      hideCtx();
      C.clearSel();
    }
  });

  /* 视图切换：和书库 `#viewSw` 同一个组件（`.seg` + `.seg-thumb`），
     点一下换容器，条目结构也跟着换（网格 `.thumbcell` / 列表 `.librow`）。 */

  return {
    ensureCtx: ensureCtx,
    paintCtx: paintCtx,
    showCtx: showCtx,
    hideCtx: hideCtx,
    reveal: reveal,
    copyText: copyText,
    blockSeries: blockSeries,
    purgeSeries: purgeSeries
  };
};
