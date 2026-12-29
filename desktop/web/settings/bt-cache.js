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
  function gb(n) { return (Number(n || 0) / 1073741824).toFixed(2); }
  function kb(n) { return (Number(n || 0) / 1024).toFixed(0) + ' KB'; }
  var box = null, onKey = null, LIMIT_KEY = 'animeBtCacheGB';
  var enhVendor = 0;

  function mark(el, txt) { if (el) el.textContent = txt; }

  function paint(r) {
    mark(box.querySelector('[data-bt-total]'), gb(r.totalBytes) + ' GB');
    mark(box.querySelector('[data-bt-bt]'), (Number(r.tasks) || 0) + ' 个');
    mark(box.querySelector('[data-bt-media]'), gb(r.streamBytes) + ' GB');
    var note = box.querySelector('[data-bt-note]');
    if (note) {
      var big = Number(r.totalLogicalBytes || 0) > Number(r.totalBytes || 0) * 1.15;
      note.textContent = '上限 ' + r.limitGB + ' GB'
        + (big ? ' · 逻辑大小 ' + gb(r.totalLogicalBytes) + ' GB（稀疏文件，不额外占盘）' : '');
    }
    var cap = box.querySelector('#btCapGB');
    if (cap && document.activeElement !== cap) cap.value = String(r.limitGB);
  }

  /** UL 档提示：i 卡走 UL·i，N/A 只在 4K 源标红；这里没有片源，只给方向。 */
  function tierNote(t, vendor) {
    if (!box) return;
    var sel = box.querySelector('#btTier');
    var el = box.querySelector('[data-bt-tiernote]');
    var ul = String(t || '').toLowerCase() === 'ul';
    var risky = ul && (!window.MHUL || MHUL.risky(vendor, 0));
    if (sel) sel.classList.toggle('risky', risky);
    if (!el) return;
    el.classList.toggle('bad', risky);
    el.textContent = ul
      ? (window.MHUL ? MHUL.hint(vendor, 0)
        : 'UL 最吃 GPU；4K 片源上容易出现明显错时和卡顿，1080p 源可先试 L/VL。')
      : '档位越高越吃 GPU；改完点「安装」只装该档三件套（S/M/L/VL/UL 随发布包自带，不联网）。';
  }

  function load() {
    if (!box) return;
    api('/api/anime/bt/cache').then(function (r) {
      if (r && r.ok) paint(r);
    }).catch(function () {
      mark(box.querySelector('[data-bt-note]'), '读不到缓存信息（后端没响应）');
    });
  }

  function paintOsList() {
    if (!box) return;
    var host = box.querySelector('[data-oslist]');
    if (!host) return;
    Promise.all([
      api('/api/anime/onsrc/sources'),
      (window.MHCFG ? MHCFG.get() : api('/api/config'))
    ]).then(function (rs) {
      if (!box || !host.isConnected) return;
      var list = ((rs[0] && rs[0].sources) || []).slice();
      var cfg = (rs[1] && rs[1].config) || {};
      var os = cfg.animeOnsrcSources || {};
      list.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
      host.innerHTML = '';
      list.forEach(function (s) {
        var lab = document.createElement('label');
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.setAttribute('data-os', s.id);
        cb.checked = os[s.id] !== false;
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(' ' + (s.label || s.id)));
        host.appendChild(lab);
      });
      if (!list.length) host.textContent = '源清单读取失败';
    }).catch(function () {
      if (host) host.textContent = '源清单读取失败';
    });
  }

  function paintSubStatus() {
    if (!box) return;
    var el = box.querySelector('[data-bt-substate]');
    if (!el) return;
    api('/api/anime/onsrc/subscription/status').then(function (s) {
      if (!box || !s) return;
      var when = s.at ? new Date(s.at * 1000).toLocaleString() : '';
      if (s.ok === true) {
        el.textContent = '上次更新：成功（' + (s.applied || 0) + ' 源）' + (when ? ' · ' + when : '');
      } else if (s.ok === false) {
        el.textContent = '上次更新：失败 · ' + (s.error || s.code || '未知原因') + (when ? ' · ' + when : '');
      } else {
        el.textContent = '上次更新：还没拉取过';
      }
    }).catch(function () {
      el.textContent = '上次更新：读不到状态';
    });
  }

  /** 插帧包状态：已装版本 / 模型数 / 下载进度。 */
  function paintEnhance() {
    if (window.MHWEB || !box) return;
    var el = box.querySelector('[data-bt-enhstate]');
    api('/api/anime/enhance').then(function (r) {
      if (!r || !r.ok || !box) return;
      var j = r.job || {};
      var txt;
      if (j.running) {
        txt = '下载中 ' + mb(j.done) + ' / ' + (j.total ? mb(j.total) : '?');
      } else if (r.installed) {
        txt = '已装 ' + r.version + ' · ' + (r.models || []).length + ' 套模型 · ' + mb(r.bytes)
          + ((r.backends || []).length ? ' · ' + r.backends.join(' / ') : '');
      } else if (j.error) {
        txt = '上次失败：' + j.error;
      } else {
        txt = '未安装（插帧会显示为不可用）';
      }
      mark(el, txt);
      var inp = box.querySelector('#btEnhBase');
      if (inp && !inp.value && r.base) inp.value = r.base;
      var btn = box.querySelector('[data-bt="enhinstall"]');
      if (btn) btn.disabled = !!j.running;
      /* Rust 轻量包只给 i 卡可选装；装过就收掉入口，后端下拉里自然出现 Rust。 */
      var rsBtn = box.querySelector('[data-bt="rsinstall"]');
      if (rsBtn) {
        var gv = Number((r.gpu && r.gpu.vendor_id) || 0);
        var hasRs = (r.backends || []).indexOf('rs') >= 0;
        rsBtn.hidden = gv !== 0x8086 || hasRs;
        rsBtn.disabled = !!j.running;
      }
      var remBtn = box.querySelector('[data-bt="enhremove"]');
      if (remBtn) {
        remBtn.disabled = !!j.running || !r.installed;
        remBtn.textContent = (r.installed && r.bytes > 0)
          ? ('卸载（' + mb(r.bytes) + '）')
          : '卸载';
      }
      if (j.running) setTimeout(paintEnhance, 1000);
    }).catch(function () {
      mark(el, '读不到插帧包状态（后端没响应）');
    });
  }

  function mb(n) {
    n = Number(n) || 0;
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function closeBt() {
    if (!box) return;
    var el = box;
    box = null;
    if (onKey) { document.removeEventListener('keydown', onKey, true); onKey = null; }
    MHMOTION.leave(el, function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    });
  }

  function openBt() {
    if (box) return;
    var wrap = document.createElement('div');
    wrap.className = 'modal btcachebox';
    wrap.innerHTML = '<div class="modalbox">'
      + '<div class="mhead"><b>动画播放与 BT</b>'
      + ICON.btn('close', '关闭（Esc）', 'data-bt="close"') + '</div>'
      + '<div class="mbody">'
      + '<div class="btstat">'
      + '<div class="btcell"><b data-bt-total>统计中…</b><span>缓存总量</span></div>'
      + '<div class="btcell"><b data-bt-bt>统计中…</b><span>下载任务</span></div>'
      + '<div class="btcell"><b data-bt-media>统计中…</b><span>种子分片</span></div>'
      + '</div>'
      + '<div class="field"><label>缓存上限<span class="tagpill">GB</span></label>'
      + '<input type="text" id="btCapGB" spellcheck="false" autocomplete="off" placeholder="20">'
      + '<p class="hint">这里统计 BT 缓存目录（data/bt）里的种子分片与已下临时媒体；'
      + '补缺集下载完成会移入动画库、不在缓存里。「下载任务」是引擎里还没下完的任务数，清空缓存不会动它们。</p></div>'
      + '<div class="btacts">'
      + '<button class="primary small" type="button" data-bt="save">保存</button>'
      + '<button class="ghost small" type="button" data-bt="clear">清空缓存</button>'
      + '<span class="hint" data-bt-note></span></div>'
      + '</div></div>';
    document.body.appendChild(wrap);
    box = wrap;

    wrap.querySelector('[data-bt="close"]').onclick = closeBt;
    wrap.addEventListener('click', function (ev) { if (ev.target === wrap) closeBt(); });
    onKey = function (ev) {
      if (ev.key !== 'Escape' && ev.key !== 'Esc') return;
      ev.preventDefault();
      ev.stopPropagation();
      closeBt();
    };
    document.addEventListener('keydown', onKey, true);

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
      appConfirm('清空动画播放与 BT 的缓存？已下好的临时片子会一起删掉'
        + '（动画库里的文件不受影响）。').then(function (yes) {
        if (!yes) return;
        btn.disabled = true;
        post('/api/anime/bt/cache/clear', {}).then(function (r) {
          btn.disabled = false;
          if (!r || !r.ok) { toast('没清成：' + ((r && r.error) || '未知原因'), 4600); return; }
          toast('缓存已清空', 3200);
          load();
          if (window.MHCACHE) MHCACHE.reload();      /* 维护·缓存那一行跟着归零 */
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

