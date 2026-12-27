/* ============================================================================
   漫画 · 偏好读写唯一出口（重构版）
   ----------------------------------------------------------------------------
   旧实现里同一份偏好被三个地方各读各写，导致"谁后跑谁赢"：
     · 工具栏滑条、外观页滑条、网格双指缩放 都直接改同一个 `thumbSize` 变量
     · `libView` 由 core.js 的 applyPlatform 与 ui-settings.js 的 loadConfig 各写一次
   本层把读写收成一处：外部只能 PREF.get / PREF.set，持久化策略由这里决定。

   注意（用户已定）：**电脑端靠窗口自适应调缩略图大小**，工具条不再有档位控件。
   所以这里保留 thumbSize 的读/写能力只为兼容：
     · 服务端 config.json 里已有该字段
     · 外观页那条滑条仍会调用 PREF.setThumbSize
   界面渲染不再依赖它（列宽由 CSS 自适应决定）。
   ============================================================================ */
'use strict';

var PREF = (function () {
  var _view = 'thumb';        // card | thumb
 /*：漫画库排序。后端给的顺序是"越新越靠上"，只有这一种 ——
     用户：「似乎少了很多排序方式，这个功能做到分类的功能内部」。
     取 time / name / pages / size，存在 /api/config 的 libSort 里。 */
  var _sort = 'time';
 /*：「只看合集 / 只看离线」两个开关（存 config.libOnly）。
     和排序分开存：排序是"顺序"，这是"范围"，清一个不该影响另一个。 */
  var _only = { set: false, offline: false };
  var _onlyReset = false;      // 本次启动是否已经复位过（见 load）
  var _thumb = null;          // 旧档位字段（仅兼容 config 读取）
  var _thumbCols = 0;         // 0 = 自动（按宽度滞回 5..10 列）；5..8 = 手动固定列数
  var _lastFolder = '';
  var _pins = [];             // 分类条上"换上去"的分类（完整分类名，按显示顺序；空 = 自动排）

  /** 平台判定：手机端固定用缩略图网格（详细列表那行在窄屏挤不下）。 */
  function defaultLibView(platform) {
    if (platform === 'android') return 'thumb';
    return (_view === 'card' || _view === 'thumb') ? _view : 'thumb';
  }

  /** 分类条内容的兜底清洗：只收非空字符串、去重、最多 24 个。 */
  function cleanPins(list) {
    var out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(function (x) {
      var s = String(x == null ? '' : x).trim();
      if (!s || seen[s] || out.length >= 24) return;
      seen[s] = 1; out.push(s);
    });
    return out;
  }

  /** localStorage 里的兜底（服务端还没 libPins 这个键时用；同一次运行内有效）。 */
  function readPinsCache() {
    try {
      var v = JSON.parse(localStorage.getItem('libPins') || '[]');
      if (Array.isArray(v) && v.length) return cleanPins(v);
    } catch (e) { /* 脏值忽略 */ }
    return [];
  }

  return {
    /** 从 /api/config 的返回值灌入（loadConfig 里调用一次）。 */
    load: function (cfg) {
      cfg = cfg || {};
      _view = (cfg.libView === 'card' || cfg.libView === 'thumb') ? cfg.libView : _view;
      _thumb = (cfg.thumbSize === undefined || cfg.thumbSize === null)
        ? null : Number(cfg.thumbSize);
      _thumbCols = (cfg.thumbCols === 0 || (cfg.thumbCols >= 5 && cfg.thumbCols <= 8))
        ? Math.round(cfg.thumbCols) : 0;
      // 一次性迁移（本机只做一次）：把老版本菜单存下的 4 列/5 列固定锁定清回「自动」，
      // 之后用户在「每行列数」菜单里主动选的 5..8 仍正常记住。
      var _colsMigrated = true;
      try { _colsMigrated = localStorage.getItem('mh_cols_min5_auto') === '1'; } catch (e) { }
      if (!_colsMigrated) {
        _thumbCols = 0;
        try { localStorage.setItem('mh_cols_min5_auto', '1'); } catch (e) { }
        if (Number(cfg.thumbCols) !== 0) {
          try { post('/api/config', { thumbCols: 0 }); } catch (e) { }
        }
      }
      _lastFolder = cfg.lastFolder || '';
      _sort = (['time', 'timeAsc', 'name', 'pages', 'size'].indexOf(cfg.libSort) >= 0)
        ? cfg.libSort : _sort;
 /*：**每次启动（= 每次页面加载）都把「合集 / 离线」两个限定复位**。
         「我的做法是每次重启软件重置有关合集和离线的限定，
         但是上面五个功能不用重置就行。」
         为什么必须复位：这俩存进 config 之后会一直开着，第二天打开就是
 "我的书不见了"（那次 66 部被筛成 10 个合集卡，就是它）。
         只在**第一次** load 复位：设置页保存后还会再 load 一次，那时不能把用户
         当场打开的筛选给抹掉。排序（libSort）不在此列 —— 它是稳定偏好。 */
      var lo = cfg.libOnly || {};
      if (!_onlyReset) {
        _onlyReset = true;
        _only = { set: false, offline: false };
        if (lo.set || lo.offline) {
          try { post('/api/config', { libOnly: _only }); } catch (e) { }
        }
      } else {
        _only = { set: !!lo.set, offline: !!lo.offline };
      }
      // 服务端有 libPins 就用它；没有（老后端会静默忽略这个键）就退回 localStorage 兜底
      _pins = Array.isArray(cfg.libPins) ? cleanPins(cfg.libPins) : readPinsCache();
      try { if (typeof applyThumbSize === "function") applyThumbSize(); } catch (e) {}
      return { view: _view, thumb: _thumb, pins: _pins };
    },
    get libView() { return _view; },
    get libSort() { return _sort; },
    get libOnly() { return _only; },
    setLibOnly: function (patch) {
      var next = { set: _only.set, offline: _only.offline };
      Object.keys(patch || {}).forEach(function (k) {
        if (k in next) next[k] = !!patch[k];
      });
      if (next.set === _only.set && next.offline === _only.offline) return;
      _only = next;
      try { post('/api/config', { libOnly: next }); } catch (e) {
        /* 存不下就只对这次会话生效 */
      }
    },
    setLibSort: function (v) {
      if (['time', 'timeAsc', 'name', 'pages', 'size'].indexOf(v) < 0) return;
      if (v === _sort) return;
      _sort = v;
      try { post('/api/config', { libSort: v }); } catch (e) {
        /* 存不下就只对这次会话生效，下次回到"最新" */
      }
    },
    setLibView: function (v) {
      if (v !== 'card' && v !== 'thumb') return;
      if (v === _view) return;
      _view = v;
 /* ⚠ .9：**写 config，不要写 /api/ui_pref**。
         读的那条路是 `/api/config` 的 `libView`（PREF.load 里那一行），
         而这里原来 POST 的是 `/api/ui_pref` —— 两个口不是同一份存储，
         结果就是"切了列表下次打开还是网格"或者反过来（
         「为什么漫画默认是详细列表」）。/api/config 是合并保存、
         没有键白名单，hiddenBooks / libSets 都靠它落盘，样样都验过。 */
      try { post('/api/config', { libView: v }); } catch (e) {
        try { post('/api/ui_pref', { libView: v }); } catch (e2) { /* 忽略 */ }
      }
    },
    get thumbSize() { return _thumb; },
    get thumbCols() { return _thumbCols; },
    setThumbCols: function (v) {
      var n = Number(v);
      if (!isFinite(n) || (n !== 0 && (n < 5 || n > 8))) return;
      n = (n === 0) ? 0 : Math.round(n);
      _thumbCols = n;
      try { post('/api/config', { thumbCols: n }); } catch (e) { }
      try { if (typeof applyThumbSize === 'function') applyThumbSize(); } catch (e2) { }
    },
    setThumbSize: function (v) {
      var n = Number(v);
      if (!isFinite(n) || n < 0 || n > 5) return;
      if (n === _thumb) return;
      _thumb = n;
      /* 同上：读的是 config.json 的 thumbSize，就别往 ui_pref 写（两条口存不到一块儿） */
      try { post('/api/config', { thumbSize: n }); } catch (e) {
        try { post('/api/ui_pref', { thumbSize: n }); } catch (e2) { /* 忽略 */ }
      }
    },
    get pins() { return _pins.slice(); },
    /** 记住分类条的内容（「⇅ 互换」的结果）—— **纯显示偏好**。
     *  口径：「这只是显示的方式而已，点击什么标签就出现对应漫画类型」、
     *  「标签是标签，本地是本地」→ 所以这里**不往服务端/本地配置写**（配置是"本地数据"的地盘：
     *  只放 folder/libView/thumbSize 那种真正要记的设置）。
     *  只留内存 + localStorage：同一次运行里 F5 不丢，**重启回到"按本数自动排"**。
     *  哪天真要它活过重启，再单独决定（那要改 config.py/server.py + 重打包，是另一件事）。 */
    setPins: function (list) {
      _pins = cleanPins(list);
      try { localStorage.setItem('libPins', JSON.stringify(_pins)); } catch (e) { }
      return _pins.slice();
    },
    /** localStorage 兜底（服务端还没这个键时至少同一次运行内不丢）。 */
    loadPinsCache: function () {
      _pins = readPinsCache();
      return _pins.slice();
    },
    get lastFolder() { return _lastFolder; },
    /* R6FIX_218 · 「先不管」的记忆：保存当时弹窗的数量签名
       （"records+entries:leftovers"）。签名不变就不再弹；真有新搬动
       （数量变了）才重新提示。用 localStorage 而不走服务端：
       这是纯界面偏好，同「分类条排序」一个地位。 */
    get staleDismissed() {
      try { return localStorage.getItem('libStaleDismissed') || ''; } catch (e) { return ''; }
    },
    set staleDismissed(v) {
      try {
        if (v) localStorage.setItem('libStaleDismissed', String(v));
        else localStorage.removeItem('libStaleDismissed');
      } catch (e) { }
    },
    defaultLibView: defaultLibView
  };
})();
