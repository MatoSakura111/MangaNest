(function () {
  'use strict';
  var D = window.DedupD4 = window.DedupD4 || {};

  D.mark = function (el, txt) { if (el) el.textContent = txt; };
  D.fmtMB = function (n) { return (Number(n || 0) / 1048576).toFixed(1) + ' MB'; };
  D.fmtKB = function (n) { return (Number(n || 0) / 1024).toFixed(0) + ' KB'; };
  D.fmtGB = function (n) { return (Number(n || 0) / 1073741824).toFixed(2) + ' GB'; };

  /** 按钮忙碌态：禁用并改文案，返回恢复函数（可传恢复后的文案）。 */
  D.busyBtn = function (btn, text) {
    if (!btn) return function () { };
    var old = btn.textContent;
    btn.disabled = true;
    if (text != null) btn.textContent = text;
    return function (doneText) {
      btn.disabled = false;
      btn.textContent = doneText != null ? doneText : old;
    };
  };

  /** 统一 MHUNDO.defer 入口：没有撤回栈时返回 false，调用方走确认/直删。 */
  D.undoDefer = function (msg, run, cancel) {
    if (!(window.MHUNDO && typeof window.MHUNDO.defer === 'function')) return false;
    window.MHUNDO.defer({ msg: msg, run: run, cancel: cancel });
    return true;
  };

  D.tierNote = function (sel, el, t, vendor, plain) {
    var ul = String(t || '').toLowerCase() === 'ul';
    var risky = ul && (!window.MHUL || window.MHUL.risky(vendor, 0));
    if (sel) sel.classList.toggle('risky', risky);
    if (!el) return;
    el.classList.toggle('bad', risky);
    el.textContent = ul
      ? (window.MHUL ? window.MHUL.hint(vendor, 0)
        : 'UL 最吃 GPU；4K 片源上容易出现明显错时和卡顿，1080p 源可先试 L/VL。')
      : plain;
  };

  D.paintOsList = function (host, opts) {
    if (!host) return;
    opts = opts || {};
    Promise.all([
      window.api('/api/anime/onsrc/sources'),
      (window.MHCFG ? window.MHCFG.get() : window.api('/api/config'))
    ]).then(function (rs) {
      if (opts.alive && !opts.alive()) return;
      var list = ((rs[0] && rs[0].sources) || []).slice();
      var os = ((rs[1] && rs[1].config) || {}).animeOnsrcSources || {};
      list.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
      host.innerHTML = '';
      list.forEach(function (s) {
        var lab = document.createElement('label');
        if (opts.labelClass) lab.className = opts.labelClass;
        if (opts.labelTitle) lab.title = opts.labelTitle;
        var cb = document.createElement('sl-switch');
        cb.setAttribute(opts.attr, s.id);
        cb.checked = os[s.id] !== false;
        if (opts.onChange) cb.onchange = opts.onChange;
        if (opts.textFirst) {
          var txt = document.createElement('span');
          txt.textContent = s.label || s.id;
          lab.appendChild(txt);
          lab.appendChild(cb);
        } else {
          lab.appendChild(cb);
          lab.appendChild(document.createTextNode(s.label || s.id));
        }
        host.appendChild(lab);
      });
      if (!list.length) host.textContent = '源清单读取失败';
    }).catch(function () {
      if (!(opts.alive && !opts.alive())) host.textContent = '源清单读取失败';
    });
  };

  D.paintSubStatus = function (el, opts) {
    if (!el) return;
    opts = opts || {};
    window.api('/api/anime/onsrc/subscription/status').then(function (s) {
      if ((opts.alive && !opts.alive()) || !s) return;
      var when = s.at ? new Date(s.at * 1000).toLocaleString() : '';
      if (s.ok === true) {
        el.textContent = '上次更新：成功（' + (s.applied || 0) + ' 源）' + (when ? ' · ' + when : '');
      } else if (s.ok === false) {
        el.textContent = '上次更新：失败 · ' + (s.error || s.code || '未知原因') + (when ? ' · ' + when : '');
      } else {
        el.textContent = opts.emptyText || '上次更新：还没拉取过';
      }
    }).catch(function () {
      if (opts.catchText) el.textContent = opts.catchText;
    });
  };

  D.paintEnhance = function (cfg) {
    if (window.MHWEB || (cfg.alive && !cfg.alive())) return;
    var el = cfg.el();
    window.api('/api/anime/enhance').then(function (r) {
      if (!r || !r.ok || (cfg.alive && !cfg.alive())) return;
      var j = r.job || {}, txt;
      if (j.running) txt = '下载中 ' + D.fmtMB(j.done) + ' / ' + (j.total ? D.fmtMB(j.total) : '?');
      else if (r.installed) {
        txt = '已装 ' + r.version + ' · ' + (r.models || []).length + ' 套模型 · ' + D.fmtMB(r.bytes)
          + ((r.backends || []).length ? ' · ' + r.backends.join(' / ') : '');
      } else if (j.error) txt = '上次失败：' + j.error;
      else txt = '未安装（插帧会显示为不可用）';
      D.mark(el, txt);
      var inp = cfg.base();
      if (inp && !inp.value && r.base) inp.value = r.base;
      if (cfg.install) cfg.install(r, j);
      /* Rust 轻量包只给 i 卡可选装；装过就收掉入口，后端下拉里自然出现 Rust。 */
      var rsBtn = cfg.rs();
      if (rsBtn) {
        var gv = Number((r.gpu && r.gpu.vendor_id) || 0);
        rsBtn.hidden = gv !== 0x8086 || (r.backends || []).indexOf('rs') >= 0;
        rsBtn.disabled = !!j.running;
      }
      var remBtn = cfg.remove();
      if (remBtn) {
        remBtn.disabled = !!j.running || !r.installed;
        remBtn.textContent = (r.installed && r.bytes > 0)
          ? ('卸载（' + D.fmtMB(r.bytes) + '）') : '卸载';
      }
      if (j.running) setTimeout(function () { D.paintEnhance(cfg); }, 1000);
    }).catch(function () {
      D.mark(el, cfg.catchText || '读不到插帧包状态');
    });
  };
})();
