/* ============================ BT 缓存面板 ============================
   「这边的缓存上限应该做到（维护 · 缓存）这边，在空白位置给个
   符合前端审美的入口，用类如动画库的搜索那边的遮罩和新一页来放」。

   以前这一块（上限输入 + 实际占用 + 清空按钮）摊在「高级设置」里，而「维护 · 缓存」
   那一行只显示 0 B —— 同一个东西两个地方说两套数。现在整块搬进一个弹层：
   入口 = 维护·缓存 里「动画播放与 BT」那一行右端的一颗文字链。
   弹层是 createElement 出来的 `.modal`（和搜索页同一个壳，同一个遮罩与进场），
 数据来自 `/api/anime/bt/cache`（是总账：种子分片 + 已下媒体）。
   ⚠ 不能用 `$('animeBtCacheGB')` 那个 id 直接当输入框 —— 它在 core.js 的 FIELDS
     里，设置页保存时会按这个 id 取值；弹层里的输入框另用 `btCapGB`，
     保存走单独的一次 POST。 */
(function () {
  var box = null, LIMIT_KEY = 'animeBtCacheGB', shellClose = null;

  function paint(r) {
    var D = window.DedupD4;
    D.mark(box.querySelector('[data-bt-total]'), D.fmtGB(r.totalBytes));
    D.mark(box.querySelector('[data-bt-bt]'), (Number(r.tasks) || 0) + ' 个');
    D.mark(box.querySelector('[data-bt-media]'), D.fmtGB(r.partialBytes));
    var note = box.querySelector('[data-bt-note]');
    if (note) {
      note.textContent = '上限 ' + r.limitGB + ' GB（仅作提示，不会自动删除；清理需你手动确认）';
    }
    var cap = box.querySelector('#btCapGB');
    if (cap && document.activeElement !== cap) cap.value = String(r.limitGB);
  }

  /** UL 档提示：i 卡走 UL·i，N/A 只在 4K 源标红；这里没有片源，只给方向。 */
  function tierNote(t, vendor) {
    var D = window.DedupD4;
    D.tierNote(box && box.querySelector('#btTier'), box && box.querySelector('[data-bt-tiernote]'),
      t, vendor, '档位越高越吃 GPU；改完点「安装」只装该档三件套（S/M/L/VL/UL 随发布包自带，不联网）。');
  }

  function load() {
    if (!box) return;
    api('/api/anime/bt/cache').then(function (r) {
      if (r && r.ok) paint(r);
    }).catch(function () {
      window.DedupD4.mark(box.querySelector('[data-bt-note]'), '读不到缓存信息（后端没响应）');
    });
  }

  function paintOsList() {
    var host = box && box.querySelector('[data-oslist]');
    window.DedupD4.paintOsList(host, {
      attr: 'data-os',
      alive: function () { return host.isConnected; }
    });
  }

  function paintSubStatus() {
    window.DedupD4.paintSubStatus(box && box.querySelector('[data-bt-substate]'), {
      alive: function () { return !!box; },
      catchText: '上次更新：读不到状态'
    });
  }

  /** 插帧包状态：已装版本 / 模型数 / 下载进度。 */
  function paintEnhance() {
    window.DedupD4.paintEnhance({
      alive: function () { return !!box; },
      el: function () { return box && box.querySelector('[data-bt-enhstate]'); },
      base: function () { return box && box.querySelector('#btEnhBase'); },
      install: function (r, j) {
        var btn = box.querySelector('[data-bt="enhinstall"]');
        if (btn) btn.disabled = !!j.running;
      },
      rs: function () { return box && box.querySelector('[data-bt="rsinstall"]'); },
      remove: function () { return box && box.querySelector('[data-bt="enhremove"]'); },
      catchText: '读不到插帧包状态（后端没响应）'
    });
  }

  function closeBt() {
    if (!box) return;
    box = null;
    if (shellClose) shellClose();
  }

  function openBt() {
    if (box) return;
    var shell = window.MHUI.modalShell({
      className: 'btcachebox',
      backdrop: true,
      html: '<div class="mhead"><b>动画播放与 BT</b>'
        + '<button class="iconbtn mclose" type="button" title="关闭（Esc）" aria-label="关闭" data-bt="close">'
        + (window.ICON && typeof window.ICON.svg === 'function' ? window.ICON.svg('close', 16) : '×') + '</button></div>'
        + '<div class="mbody">'
        + '<div class="btstat">'
        + '<div class="btcell"><b data-bt-total>统计中…</b><span>缓存总量</span></div>'
        + '<div class="btcell"><b data-bt-bt>统计中…</b><span>未完成任务</span></div>'
        + '<div class="btcell"><b data-bt-media>统计中…</b><span>未完成残片</span></div>'
        + '</div>'
        + '<div class="field"><label>缓存上限<span class="tagpill">GB</span></label>'
        + '<input type="text" id="btCapGB" spellcheck="false" autocomplete="off" placeholder="20">'
        + '<p class="hint">现在 BT 直接下到番剧目录、不做边下边播。这里统计和清理的是'
        + '<b>还没下完的未完成种子分片</b>（清理会移除对应未完成任务并删除这些残缺文件，'
        + '不影响已下完的正片与动画库）。</p></div>'
        + '<div class="btacts">'
        + '<button class="primary small" type="button" data-bt="save">保存</button>'
        + '<button class="ghost small" type="button" data-bt="clear">清空缓存</button>'
        + '<span class="hint" data-bt-note></span></div>'
        + '</div>'
    });
    var wrap = shell.wrap;
    box = wrap;
    shellClose = shell.close;
    shell.promise.then(function () { if (box === wrap) box = null; });
    if (window.MHFOCUS) window.MHFOCUS.enter(wrap, wrap.querySelector('#btCapGB'));
    wrap.querySelector('[data-bt="close"]').onclick = closeBt;

    wrap.querySelector('[data-bt="save"]').onclick = function (ev) {
      var btn = ev.currentTarget;
      var n = parseFloat((box.querySelector('#btCapGB') || {}).value);
      if (!isFinite(n) || n < 1) { toast('上限要在 1 GB 以上', 3600); return; }
      n = Math.min(500, n);
      btn.disabled = true;
      post('/api/config', { animeBtCacheGB: n }).then(function () {
        btn.disabled = false;
        toast('已保存：缓存上限 ' + n + ' GB', 3200);
        load();
      }).catch(function (e) {
        btn.disabled = false;
        toast('没存上：' + ((e && e.message) || e), 4200);
      });
    };

    wrap.querySelector('[data-bt="clear"]').onclick = function (ev) {
      var btn = ev.currentTarget;
      appConfirm('清理 BT 缓存？会移除所有未完成下载任务并删除它们的残缺分片'
        + '（不影响已下完的正片与动画库里的文件）。').then(function (yes) {
        if (!yes) return;
        btn.disabled = true;
        post('/api/cache/purge', { ids: ['bt'] }).then(function (r) {
          btn.disabled = false;
          if (!r || !r.ok) {
            var why = (r && r.failed && r.failed[0] && r.failed[0].why) || '未知原因';
            toast('没清成：' + why, 4600);
            return;
          }
          toast('BT 缓存已清理', 3200);
          load();
          if (window.MHCACHE) MHCACHE.reload();      /* 维护·缓存那一行跟着更新 */
        }).catch(function (e) {
          btn.disabled = false;
          toast('没清成：' + ((e && e.message) || e), 4600);
        });
      });
    };
    load();
  }

  /* 入口：委托在 body 上 —— 那一行是 loadCaches 现画的，绑不到具体节点 */
  document.addEventListener('click', function (ev) {
    var b = ev.target.closest && ev.target.closest('[data-btcfg]');
    if (!b) return;
    /* 这一行是 <label>：不拦的话点一下会顺手勾上复选框 */
    ev.preventDefault();
    ev.stopPropagation();
    openBt();
  });
  window.MHBTCACHE = { open: openBt };
})();

