/* 下载整页（#dlpage）与工具栏「更多」抽屉。
   下载整页走 PAGES + MHESC 导航子页契约：顶栏 #railBack 与 Esc 统一返回，不进 START_TABS。 */

'use strict';

(function () {
  if (typeof document === 'undefined' || !document.getElementById) return;

  var $ = function (id) { return document.getElementById(id); };
  var page = $('dlpage');
  var topBtn = $('topDlBtn');
  var moreBtn = $('moreOptsBtn');
  var escPop = null, mirrorApi = null;

  function isOpen() { return !!(page && !page.hidden); }

  function syncTopBtn() {
    if (!topBtn) return;
    topBtn.classList.toggle('is-open', isOpen());
    topBtn.setAttribute('aria-expanded', isOpen() ? 'true' : 'false');
  }

  function shut() {
    if (!isOpen()) return;
    /* 退场完成置 hidden 后再同步 PAGES/MHROUTER 与顶栏；Esc 栈立即弹出防连按重入。 */
    window.MHMOTION.hide(page, function () {
      if (window.PAGES && typeof window.PAGES.rescan === 'function') window.PAGES.rescan();
      if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync();
      syncTopBtn();
    });
    if (escPop) { var pop = escPop; escPop = null; pop(); }
  }

  function openPage() {
    if (!page || isOpen()) return;
    if (typeof PANEL !== 'undefined' && PANEL.isOpen && PANEL.isOpen()) PANEL.close();
    var tab = (document.body && document.body.dataset && document.body.dataset.tab) || 'lib';
    page.setAttribute('data-mh-tab', tab);
    /* 与全站其它 .page 同走 MHMOTION 入场入口（统一 .page 的 modalIn 浮入节奏）。 */
    window.MHMOTION.enter(page);
    if (window.MHESC) escPop = window.MHESC.push(shut, { page: true, el: page, tab: tab });
    if (window.PAGES && typeof window.PAGES.rescan === 'function') window.PAGES.rescan();
    if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync();
    if (typeof window.pollQueue === 'function') window.pollQueue();
    if (mirrorApi) mirrorApi.ensureTick();
    syncTopBtn();
  }

  window.MHDLPAGE = {
    open: openPage,
    close: shut,
    toggle: function () { if (isOpen()) shut(); else openPage(); },
    isOpen: isOpen
  };
  if (topBtn) topBtn.addEventListener('click', window.MHDLPAGE.toggle);
  window.addEventListener('mh:tabchange', syncTopBtn);

  /* 「更多」= 通用右侧抽屉（PANEL.spdrawer），与下载整页互不影响。 */
  function mountMore(host) {
    host.querySelector('#pickAny').onclick = function () { addAny(); };
    host.querySelector('#retryMissing').onclick = function () { retryMissing(); };
    if (!host.querySelector('[data-moreextra="selfcheck"]')) {
      var grp = document.createElement('div');
      grp.className = 'spgroup';
      grp.innerHTML =
        '<div class="spgt">书库工具</div>'
        + '<button class="spitem" data-moreextra="selfcheck" data-tipsub type="button">'
        + '<b>连接自检（机器人 / 网络 / 取图）</b>'
        + '<span>五项一次跑完：机器人 · 频道 · 网络 · 取图 · 链接</span>'
        + '</button>'
        + '<button class="spitem" data-moreextra="health" data-tipsub type="button">'
        + '<b>书库体检与合集建议</b>'
        + '<span>离线只读：检查缺页、重复与可合并的合集</span>'
        + '</button>';
      host.appendChild(grp);
    }
    var sc = host.querySelector('[data-moreextra="selfcheck"]');
    if (sc) sc.onclick = function () {
      if (typeof PANEL !== 'undefined' && PANEL.close) PANEL.close();
      var b = document.getElementById('libSelfCheck');
      if (b) b.click();
    };
    var hb = host.querySelector('[data-moreextra="health"]');
    if (hb) hb.onclick = function () {
      if (typeof PANEL !== 'undefined' && PANEL.close) PANEL.close();
      var b = document.getElementById('libHealthBtn');
      if (b) b.click();
    };
  }

  function openMore() {
    if (typeof PANEL === 'undefined') return;
    var tpl = $('tplMore');
    PANEL.open('more', {
      title: '更多',
      badge: '',
      html: tpl ? tpl.innerHTML : '<p class="hint">（缺少模板 tplMore）</p>',
      onMount: mountMore,
    });
  }

  function syncMoreBtn() {
    var on = (typeof PANEL !== 'undefined') && PANEL.isOpen('more');
    if (!moreBtn) return;
    moreBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
    moreBtn.classList.toggle('is-open', on);
  }

  if (moreBtn) {
    moreBtn.addEventListener('click', function () {
      if (typeof PANEL === 'undefined') return;
      if (PANEL.isOpen('more')) PANEL.close(); else openMore();
    });
  }
  window.addEventListener('spdrawer:change', syncMoreBtn);
  syncMoreBtn();

  if (document.body && !document.body.dataset.tab && typeof setTabAttr === 'function') setTabAttr('lib');

  document.addEventListener('click', function (e) {
    var el = e.target;
    if (!el || !el.closest) return;
    var btn = el.closest('nav button[data-tab]');
    if (!btn || !btn.dataset) return;
    if (typeof PANEL !== 'undefined' && PANEL.isOpen()) PANEL.close();
  });

  var C = {
    $: $, page: page,
    qdCount: $('qdCount'), qdEmpty: $('qdEmpty')
  };
  mirrorApi = window.MHQ_MIRROR(C);
  window.MHQ_ENSURE_TICK = mirrorApi.ensureTick;
})();
