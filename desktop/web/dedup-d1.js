(function () {
  'use strict';
  var D1 = window.DedupD1 = window.DedupD1 || {};

  /** 建元素并一次写好 class / 文本（收敛重复的 createElement 三连）。 */
  D1.el = function (tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  D1.btn = function (cls, text, onClick) {
    var b = D1.el('button', cls, text);
    b.type = 'button';
    if (onClick) b.onclick = onClick;
    return b;
  };

  /** 数值夹取：非数字回落 def，再夹进 [lo, hi]。 */
  D1.clampNum = function (v, lo, hi, def) {
    var n = Number(v);
    if (!isFinite(n)) n = def;
    return Math.min(hi, Math.max(lo, n));
  };

  /** 栏底色档位归一：只认 dark / light，其余 auto。 */
  D1.glassTone = function (v) {
    v = String(v || '').toLowerCase();
    return (v === 'dark' || v === 'light') ? v : 'auto';
  };

  /** 宿主桥统一调用：缺方法或宿主回 ok:false 一律 reject。 */
  D1.hostCall = function (bridge, name, args) {
    if (!bridge || typeof bridge[name] !== 'function') {
      return Promise.reject(new Error('宿主桥没有 ' + name));
    }
    return Promise.resolve(bridge[name].apply(bridge, args)).then(function (r) {
      if (r && r.ok === false) throw new Error(r.error || '宿主调用失败');
      return r;
    });
  };

  /** 集身份：sessionSeq 优先，否则媒体键 + 队列下标。 */
  D1.epIdentity = function (s, queueIndex, withTitle) {
    if (!s) return '';
    if (s.sessionSeq !== undefined && s.sessionSeq !== null) return String(s.sessionSeq);
    return String(s.media || s.path || s.url || (withTitle ? s.title : '') || '')
      + '#' + (queueIndex || 0);
  };

  /** 入队前重传保护 + POST /api/queue/add 唯一实现；被拦下返回 null。 */
  D1.queueAdd = async function (paths) {
    var list = paths || [];
    if (typeof window.reupGuard === 'function') {
      list = await window.reupGuard(list);
      if (!list || !list.length) return null;
    }
    var res = await window.api('/api/queue/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        store: (window.RUNSTORE ? window.RUNSTORE.key() : ''),
        paths: list,
      }),
    });
    return { list: list, res: res };
  };
})();
