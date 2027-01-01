/* ============================================================================
   统一空态 / 加载 / 错误态组件（window.MHUI.empty / window.MHUI.loading）
   ----------------------------------------------------------------------------
   · 纯函数返回 HTML：空态 = 线性图标 + 标题 + 说明 + 可选主操作；
   · 加载态复用全站唯一三点 .afdots（dotsHtml），附细骨架条；
   · 错误态 role=alert，可带重试/补动作；样式统一在 07b-anime-grid.css 的 .mh-empty。
   ============================================================================ */
'use strict';

(function () {
  var MHUI = window.MHUI = window.MHUI || {};

  var FALLBACK_ICO = '<svg class="ico" viewBox="0 0 24 24" width="20" height="20" '
    + 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" '
    + 'stroke-linejoin="round" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="8.4"/><path d="M12 11.2v5.2"/><path d="M12 7.9h.01"/></svg>';

  function escText(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function iconHtml(name) {
    var nm = name || 'info';
    var ic = window.ICON;
    if (ic && typeof ic.svg === 'function') {
      var ok = (typeof ic.has === 'function') ? ic.has(nm) : true;
      if (ok) return ic.svg(nm, 20);
      if (typeof ic.has !== 'function' || ic.has('info')) return ic.svg('info', 20);
    }
    return FALLBACK_ICO;
  }

  function actionHtml(a) {
    if (!a) return '';
    if (Array.isArray(a)) return a.map(actionHtml).filter(Boolean).join('');
    var label = a.label == null ? '' : String(a.label);
    if (!label) return '';
    var cls = a.cls || 'primary small';
    var attrs = ' class="' + escText(cls) + '" type="button"';
    if (a.id) attrs += ' id="' + escText(a.id) + '"';
    if (a.act) attrs += ' data-act="' + escText(a.act) + '"';
    if (a.attrs) attrs += ' ' + String(a.attrs);
    var body = label;
    if (a.icon && window.ICON && typeof window.ICON.text === 'function') {
      body = window.ICON.text(a.icon, label, 15);
    } else {
      body = escText(label);
    }
    return '<button' + attrs + '>' + body + '</button>';
  }

  /** 空态 / 错误态：{icon,title,desc,descHtml,action,state,compact,card,className} */
  function empty(opts) {
    opts = opts || {};
    var state = opts.state === 'error' ? 'error' : 'empty';
    var role = state === 'error' ? 'alert' : 'status';
    var live = state === 'error' ? 'assertive' : 'polite';
    var cls = 'mh-empty' + (opts.compact ? ' compact' : '')
      + (opts.card ? ' is-card' : '')
      + (opts.className ? (' ' + String(opts.className)) : '');
    var title = opts.title == null ? '' : String(opts.title);
    var descHtml = '';
    if (opts.descHtml != null) descHtml = String(opts.descHtml);
    else if (opts.desc != null) descHtml = escText(opts.desc);
    var acts = actionHtml(opts.action);
    var html = '<div class="' + escText(cls) + '" data-state="' + state + '" role="' + role
      + '" aria-live="' + live + '">';
    if (opts.icon !== false) {
      html += '<span class="mh-empty-ico" aria-hidden="true">' + iconHtml(opts.icon) + '</span>';
    }
    if (title) html += '<div class="mh-empty-b">' + escText(title) + '</div>';
    if (descHtml) html += '<p class="mh-empty-p">' + descHtml + '</p>';
    if (acts) html += '<div class="mh-empty-acts">' + acts + '</div>';
    html += '</div>';
    return html;
  }

  /** 加载态：细骨架 + 全站三点动画 + 一句说明 */
  function loading(text) {
    var t = text == null ? '' : String(text);
    var dots = (typeof window.dotsHtml === 'function')
      ? window.dotsHtml()
      : '<span class="afdots mhspin" role="status" aria-label="加载中"></span>';
    return '<div class="mh-empty" data-state="loading" role="status" aria-live="polite" aria-busy="true">'
      + '<span class="mh-empty-skel" aria-hidden="true"><i></i><i></i></span>'
      + '<span class="mh-empty-load">' + dots + (t ? ('<em>' + escText(t) + '</em>') : '') + '</span>'
      + '</div>';
  }

  MHUI.empty = empty;
  MHUI.loading = loading;
})();
