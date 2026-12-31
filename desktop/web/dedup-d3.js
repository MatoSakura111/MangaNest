(function () {
  'use strict';
  var D = window.DedupD3 = window.DedupD3 || {};

  /** 只把真正活动下载中的任务算成「正在下载」（card / fill 同口径）。 */
  D.isActiveDl = function (t) {
    if (!t) return false;
    if (t.done === true) return false;
    if ((Number(t.progress) || 0) >= 0.999) return false;
    var st = String(t.state || '').toLowerCase();
    if (st === 'error' || st === 'stopped') return false;
    if (st.indexOf('paused') === 0) return false;
    if (st === 'queued' || st === 'stalled') return false;
    return true;
  };

  /** 本地是否已齐：放送数据优先，没有就按本地无缺集判（card / fill 同口径）。 */
  D.localComplete = function (s, haveEps, missing) {
    var localN = haveEps.length;
    if (localN <= 0) return false;
    var aired = Math.max(0, Number(s && s.bgmAired) || 0);
    var epTotal = Math.max(0, Number(s && s.bgmEps) || 0);
    if (aired > 0) return localN >= aired;
    if (epTotal > 0 && s && s.bgmFinished) return localN >= epTotal;
    var count = Math.max(0, Number(s && s.count) || 0);
    return (!missing || missing.length === 0) && count > 0 && localN >= count;
  };

  /** 详情「正在下载」行内部结构（card 首屏与 fill 动态补行共用）。 */
  D.pendRowInner = function (hash, labelHtml) {
    return '<b>正在下载</b><span>' + (labelHtml || '') + '</span><span class="sp"></span>'
      + '<button class="ghost small" type="button" data-a="research">换源</button>'
      + '<button class="ghost small" type="button" data-a="dlcancel" data-hash="'
      + hash + '">取消</button>';
  };

  /** 色块同步：底色 + 父节点 aria-label（look-ui / ui-appearance 共用）。 */
  D.paintSwatch = function (el, color, label) {
    if (!el) return;
    el.style.background = color;
    if (el.parentNode && el.parentNode.setAttribute) {
      el.parentNode.setAttribute('aria-label', label + '（当前 ' + color + '）');
    }
  };
})();
