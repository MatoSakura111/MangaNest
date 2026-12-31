/** 向导子模块：bind.js（从 wizard.js 拆分）：DOM 事件绑定、复制、指路与代理跳转。 */
window.MHWIZ_BIND = function (W) {
  'use strict';

  function copy(btn, text, okMsg) {
    if (typeof window.copyText !== 'function') {
      toast('复制失败，请手动选择', 2600);
      return;
    }
    window.copyText(text).then(function (ok) {
      if (ok && btn && window.ANIM && window.ANIM.copyFeedback) {
        window.ANIM.copyFeedback(btn, true);
        return;
      }
      toast(ok ? (okMsg || '已复制') : '复制失败，请手动选择', 2600);
    }, function () {
      toast('复制失败，请手动选择', 2600);
    });
  }

  /** 选完存储后去哪儿：目录还没设就去目录，设过了直接进分支的下一步。 */
  function nextAfterPick(next) {
    W.show(W.rootKnown() ? next : 'root', 1);
  }

  /** 不用再配任何东西的分支（本地 / 在线）：直接收尾。 */
  async function quickFinish(msg, guide) {
    try { await W.cfgSet({ wizardDone: 'yes', wizardStep: 'done' }); } catch (e) { }
    finishTo('lib', {
      noSave: true, msg: msg, ms: 5200,
      after: guide ? guideOnline : null, afterMs: 700
    });
  }

  /** 闪一下某个元素（只闪几秒，不是常驻动画；样式在 css/08-interactions.css 的 .mh-flash）。 */
  function flash(el, ms) {
    if (!el) return;
    el.classList.add('mh-flash');
    setTimeout(function () { el.classList.remove('mh-flash'); }, ms || 2600);
  }

  /** 指路：先闪左上「库」，等面板真的打开再闪「在线源」那张卡。 */
  function guideOnline() {
    var btn = W.$id('libStoreBtn');
    if (!btn) return;
    flash(btn, 3200);
    toast('在线源在左上「库」里：点它，选「在线源」', 6500);
    var once = function () {
      btn.removeEventListener('click', once);
      var waited = 0;
      var timer = setInterval(function () {
        var card = document.querySelector('.storecard.onlinetile');
        if (card) { clearInterval(timer); flash(card, 3600); }
        else if ((waited += 150) > 6000) clearInterval(timer);
      }, 150);
    };
    btn.addEventListener('click', once);
  }

  /** 跳到设置页的代理输入框（网络类报错旁边那个「去填代理」）。 */
  function jumpProxy() {
    try { W.hide(); } catch (e) { }
    try { gotoTab('set', { animate: true }); } catch (e) { }
    setTimeout(function () {
      var cloudBtn = document.querySelector('[data-ws-pane="cloud"], [data-ws-target="cloud"]');
      if (cloudBtn && typeof cloudBtn.click === 'function') {
        try { cloudBtn.click(); } catch (e) { }
      }
      var el = W.$id('httpProxy');
      if (!el) return;
      var det = el.closest('details');
      if (det) det.open = true;
      try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { }
      try { el.focus(); } catch (e) { }
      toast('代理填在这里，改完点「保存设置」再回来', 5200);
    }, 260);
  }

  /** 向导收尾分支：写完成标记、隐藏向导并落到目标主标签。 */
  function finishTo(tab, opts) {
    opts = opts || {};
    if (!opts.noSave) {
      try { W.cfgSet({ wizardDone: 'yes', wizardStep: 'done' }); } catch (e) { }
    }
    if (W.S.cfg) { W.S.cfg.wizardDone = 'yes'; W.S.cfg.wizardStep = 'done'; }
    W.hide();
    try { gotoTab(tab, { animate: true }); } catch (e) { }
    if (opts.msg) toast(opts.msg, opts.ms || 5200);
    if (opts.after) setTimeout(opts.after, opts.afterMs || 150);
  }

  function bind() {
    var box = W.$id('wizard');
    if (!box) return;
    var on = function (id, fn) { var el = W.$id(id); if (el) el.onclick = function () { fn(el); }; };
    on('wzBotGo', W.botGo);
    on('wzChanGo', W.chanGo);
    on('wzDeploy', W.deploy);
    on('wzWorkerAgain', function (btn) {
      W.busy(true, btn, '检测中…');
      W.pollWorker(true).then(function () { W.busy(false, btn); });
    });
    ['wzBotToken', 'wzChannel', 'wzRoot', 'wzCfToken'].forEach(W.wireDraft);
    on('wzRootPick', W.rootPick);
    on('wzRootScan', function (btn) {
      W.busy(true, btn, '扫描中…');
      W.checkRoot().then(function () { W.busy(false, btn); });
    });
    document.querySelectorAll('#wizard [data-finish]').forEach(function (b) {
      b.onclick = function () { W.finish(b); };
    });
    /* 「只想本地离线阅读？前往上传即可」。仍把 wizardDone 记成 done。 */
    on('wzLocalOnly', async function () {
      var root = (W.$id('wzRoot').value || '').trim();
      W.S.closed = true;
      W.hide();
      try { gotoTab('lib', { animate: true }); } catch (e) { }
      try {
        if (root) await W.cfgSet({ mangaRoot: root });
        await W.cfgSet({ wizardDone: 'yes', wizardStep: 'done' });
      } catch (e) { }
      toast('本地阅读不用配 Telegram：把书拖进窗口就能看。', 5200);
    });
    // 粘贴：WebView 里 navigator.clipboard 有时不给用，失败就提示手动
    on('wzBotPaste', async function () {
      try {
        var t = await navigator.clipboard.readText();
        if (t) { W.$id('wzBotToken').value = t.trim(); toast('已粘贴'); return; }
      } catch (e) { }
      toast('读不到剪贴板，直接按 Ctrl+V 粘进输入框', 3600);
    });

    // 顶部圆点：随时跳（不强制按顺序）；第一个圆点永远是"存哪"，改了主意就点它
    var dots = W.$id('wzSteps');
    if (dots) dots.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('button[data-step]') : null;
      if (!b) return;
      W.show(b.dataset.step);
    });

    /* 「上一步」按当前分支路线退一格；若目标步骤已被跳过，同样沿路线回退。 */
    document.querySelectorAll('#wizard [data-go]').forEach(function (b) {
      b.onclick = function () {
        var to = b.dataset.go;
        if (!W.S.route || !W.S.route.length) W.S.route = W.routeFor(W.S.branch) || W.ROUTES.none;
        if (to === 'back' || W.S.route.indexOf(to) < 0) {
          var i = W.S.route.indexOf(W.S.step);
          to = W.S.route[Math.max(0, i - 1)] || 'pick';
        }
        W.show(to, -1);
      };
    });

    /* 「下一步」：目录那一步先真扫一遍再放行（扫不到也让人过 —— 目录可以留空） */
    document.querySelectorAll('#wizard [data-next]').forEach(function (b) {
      b.onclick = function () {
        var nxt = W.S.route[W.S.route.indexOf(W.S.step) + 1];
        if (!nxt) return;
        if (b.dataset.next === 'root') {
          W.busy(true, b, '…');
          W.checkRoot().then(function () { W.busy(false, b); W.show(nxt, 1); });
          return;
        }
        W.show(nxt, 1);
      };
    });

    /* 第一屏各分支入口。目录已经有了就不问（见 rootKnown）。 */
    on('wzPickTg', function () {
      if (window.MHWEB) return;
      W.setBranch('telegram'); nextAfterPick('bot');
    });
    on('wzPickS3', function () {
      if (window.MHWEB) return;
      W.setBranch('s3'); nextAfterPick('s3');
    });
    on('wzPickLocal', function () {
      quickFinish('选择漫画文件夹即可开始扫描。');
      setTimeout(function () {
        if (typeof browseFolder === 'function') browseFolder();
      }, 120);
    });
    on('wzPickAnime', function () {
      finishTo('anime', {
        msg: '选择动画文件夹即可扫描番剧。', ms: 4200,
        after: function () { if (typeof browseFolder === 'function') browseFolder(); }
      });
    });
    on('wzPickWebdav', function () {
      finishTo('set', {
        afterMs: 100,
        after: function () {
          var rTab = document.querySelector('.ws-tab[data-ws-tab="remote"]');
          if (rTab) rTab.click();
          var urlInp = W.$id('dtWdUrl');
          if (urlInp) try { urlInp.focus(); } catch (e) { }
        }
      });
    });
    on('wzPickOnline', function () {
      finishTo('anime', {
        afterMs: 160,
        after: function () {
          var findBtn = W.$id('aniFind');
          if (findBtn) findBtn.click();
          else guideOnline();
        }
      });
    });
    on('wzSkipBtn', W.dismissFromUser);

    /* 云存储那一步：两张卡点谁换谁；先识别右上角「详情」，别顺手切换服务商。 */
    document.querySelectorAll('.wzs3vend button').forEach(function (b) {
      b.onclick = function (ev) {
        var info = ev.target && ev.target.closest ? ev.target.closest('.wzs3info') : null;
        if (info) { W.s3Doc(info.getAttribute('data-doc')); return; }
        document.querySelectorAll('.wzs3vend button').forEach(function (x) {
          x.classList.toggle('on', x === b);
        });
        W.s3Fill();
      };
    });
    on('wzS3Auto', function (btn) { W.s3Auto(btn); });
    on('wzS3Test', function (btn) { W.s3Save(btn, false); });
    on('wzS3Save', function (btn) { W.s3Save(btn, true); });

    // 「复制」小按钮 + 外链跳转
    box.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var cp = t.closest('[data-copy]');
      if (cp) { copy(cp, cp.dataset.copy, '已复制：' + cp.dataset.copy); return; }
      var gp = t.closest('[data-goto-proxy]');
      if (gp) { jumpProxy(); return; }
      var ot = t.closest('[data-open-tool]');
      if (ot) { W.openTool(); return; }
      var a = t.closest('a.wz-link');
      if (a) {
        ev.preventDefault();
        openExternal(a.href);
      }
    });

    var root = W.$id('wzRoot');
    if (root) {
      // ⚠ 只在失焦/回车时扫一次：/api/manga 是**真扫盘**，跟着每个按键跑会把大库拖死
      root.addEventListener('change', W.checkRoot);
      root.addEventListener('blur', W.checkRoot);
      root.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); W.checkRoot(); }
      });
    }
    var cls = W.$id('wzClose');
    if (cls) cls.onclick = W.dismissFromUser;
    /* 契约：向导接入统一 Esc 关闭语义。用冒泡阶段监听，避免抢先截断
       内嵌 S3 说明弹层在捕获阶段的 stopPropagation，保证每次只关最上层。 */
    document.addEventListener('keydown', function (ev) {
      if (W.S.closed) return;
      if (!(ev.key === 'Escape' || ev.key === 'Esc')) return;
      var el = W.$id('wizard');
      if (!el || el.hidden) return;
      ev.preventDefault();
      W.dismissFromUser();
    });
    // 设置页的「重走向导」（.7 起卡片里叫 rerunWizard2，旧 id 也留着）
    ['rerunWizard', 'rerunWizard2'].forEach(function (id) {
      var rr = W.$id(id);
      if (rr) rr.onclick = W.rerun;
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) W.stopPoll();
      else if (!W.S.closed && W.S.step === 'worker') W.startPoll();
    });
  }

  return { bind: bind, jumpProxy: jumpProxy, guideOnline: guideOnline };
};
