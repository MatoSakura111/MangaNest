/* ============================================================================
 合集 · 数据层（.9）
   ----------------------------------------------------------------------------
   口径：
     「不如真的只是视为一套漫画，不用硬合成为一本」
     「上传依旧分开传」「漫画呈现的好比已有功能为同名但不同格式的那样」
     「阅读器可选第一本阅读完毕后是否到下一集」

   所以这里**不产生新书**，只存一条分组关系：
       一组合集 = { id, name, keys: [...] }
   · 每卷仍是原来那本书：自己的 path、自己的上传记录、自己的阅读页；
   · 存 key 不存 id（key 是后端给的稳定标识，id 是自增数字，删了重建会变）；
   · 不存封面、不存页数 —— 全部实时从成员取，某卷换封面自动跟着变；
   · 成员失踪不算错：少一节而已，下次搬回来还在。

   持久化：data/config.json 的 `libSets` 键。
   ⚠ 为什么可以这么写：`POST /api/config` 是**合并保存、没有白名单**
     （实测：POST {"libSets":…} 会落盘，GET /api/config 能原样读回）。
     而 /api/ui_pref 有白名单，未知键会被静默丢弃 —— 别用那个。

   依赖：core.js 的 api / post / toast。不依赖任何视图层。
   ============================================================================ */
'use strict';

var LIBSET = (function () {
  var _sets = [];                 // [{id, name, keys: []}]
  var _loaded = false;
  var _loading = null;

  /* ---------------- 归一 & 校验 ---------------- */

  function uniqKeys(list) {
    var out = [], seen = Object.create(null);
    (Array.isArray(list) ? list : []).forEach(function (k) {
      var s = String(k == null ? '' : k).trim();
      if (!s || seen[s]) return;
      seen[s] = 1; out.push(s);
    });
    return out;
  }

  /** 读时校验：一条脏记录不许把整个合集系统搞崩，也不许显示成半截。
   *  少于两卷的分组直接丢掉 —— 一卷不构成"一套"。 */
  function sanitize(raw) {
    var out = [];
    (Array.isArray(raw) ? raw : []).forEach(function (s) {
      if (!s || typeof s !== 'object') return;
      var keys = uniqKeys(s.keys);
      if (keys.length < 2) return;
      out.push({
        id: String(s.id || '').trim() || newId(),
        name: String(s.name || '').trim() || defaultName(keys),
        keys: keys
      });
    });
    return out;
  }

  function newId() {
    return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function defaultName(keys) {
    var leaf = String((keys && keys[0]) || '').split('/').filter(Boolean).pop() || '合集';
    return stripVolume(leaf) || leaf;
  }

  /* ---------------- 书名：去掉结尾的卷号 ----------------
     「去掉卷号的书名，但是可修改」。
     只认结尾那一段，而且**必须有分隔迹象**，否则「…故事1~3」这种合法书名会被切坏：
       示例书名1                → 示例书名（数字紧贴书名）
       示例书名 2               → 示例书名（空格 + 卷号）
       [社团名] 示例作品 (5)     → [社团名] 示例作品（括号卷号）
       第12話                   → 第12話（整名就是"话"，不动）
       04911 [某作者] 故事 1~3   → 04911 [某作者] 故事 1~3（区间不算单卷号）
     切完如果剩不到 2 个字，就原样返回 —— 宁可不切，也不能把名字切没。 */
  function stripVolume(title) {
    var s = String(title == null ? '' : title).trim();
    if (!s) return '';
    var out = s
      .replace(/(?:\s|　)*(?:第\s*)?\d{1,3}(?:\s*[话話回巻卷集篇部])$/u, '')   // 第12话 / 12话
      .replace(/(?:\s|　)*[（(【\[]\s*\d{1,3}\s*[）)】\]]$/u, '')              // (5) 【5】
      .replace(/(?:\s|　)*(?:vol\.?|v|#)\s*\d{1,3}$/iu, '')                    // Vol.3 / #3
      .replace(/(?:\s|　)*\d{1,3}$/u, '')                                      // 结尾裸数字
      .replace(/[\s　·・\-—_]+$/u, '');
    if (out.length < 2) return s;
    return out;
  }

  /* ---------------- 自然排序 ----------------
     用户：「自动排（若名字有自然排序优先采用）」。
     卷2 要排在 卷10 前面 —— 纯字符串比较会反。

：原来是自己把数字段补零成固定 10 位再比字符串（natKey）。那套能跑，
     但**同一件事浏览器已经做对了**：Intl.Collator 带 numeric 就是干这个的，
     顺带把中文按拼音排（「純愛」排在「未来」前面），老实现只能拿到码位序。
     实测（WebView2 156）：`阿, 纯爱, 卷2, 卷10, 未来, GL` —— 卷2 确实在 卷10 前。
     ⚠ 别加 sensitivity:'base'：那会让 A/a 判等，排序结果不稳定。 */
  var collator = (function () {
    try {
      return new Intl.Collator('zh-Hans-CN', { numeric: true });
    } catch (e) {
      return null;            // 没有 Intl 就退回 localeCompare，仍然是"能排"
    }
  })();

  function sortKeysByTitle(keys, titleOf) {
    return keys.slice().sort(function (a, b) {
      var ta = String(titleOf(a) == null ? '' : titleOf(a));
      var tb = String(titleOf(b) == null ? '' : titleOf(b));
      return collator ? collator.compare(ta, tb) : ta.localeCompare(tb);
    });
  }

  /* ---------------- 读写 ---------------- */

  function load(force) {
    if (_loaded && !force) return Promise.resolve(_sets);
    if (_loading) return _loading;
    _loading = (async function () {
      try {
        var d = await (window.MHCFG ? MHCFG.get() : api('/api/config'));
        var cfg = (d && d.config) || d || {};
        _sets = sanitize(cfg.libSets);
      } catch (e) {
        _sets = [];       // 拿不到就当没有：合集是增强，不该因此让页面挂掉
      } finally {
        _loaded = true;
        _loading = null;
      }
      return _sets;
    })();
    return _loading;
  }

  function persist() {
    try { post('/api/config', { libSets: _sets }); } catch (e) { }
  }

  /* ---------------- 查询 ---------------- */

  function all() { return _sets.slice(); }

  function byId(id) {
    for (var i = 0; i < _sets.length; i++) if (_sets[i].id === id) return _sets[i];
    return null;
  }

  /** 这本书在哪些合集里（用户允许一本书属于多套）。 */
  function ofKey(key) {
    var k = String(key || '');
    if (!k) return [];
    return _sets.filter(function (s) { return s.keys.indexOf(k) >= 0; });
  }

  function firstOfKey(key) {
    var l = ofKey(key);
    return l.length ? l[0] : null;
  }

  /** 组成合集前的检查：某本书是否已经在别的合集里。
   *  返回冲突的合集名数组（空 = 没冲突）。多套是允许的，这里只提示不阻断。 */
  function conflicts(keys, exceptId) {
    var names = [];
    (keys || []).forEach(function (k) {
      ofKey(k).forEach(function (s) {
        if (exceptId && s.id === exceptId) return;
        if (names.indexOf(s.name) < 0) names.push(s.name);
      });
    });
    return names;
  }

  /* ---------------- 修改 ---------------- */

  function create(name, keys) {
    var ks = uniqKeys(keys);
    if (ks.length < 2) return null;
    var s = { id: newId(), name: String(name || '').trim() || defaultName(ks), keys: ks };
    _sets.push(s);
    persist();
    return s;
  }

  function rename(id, name) {
    var s = byId(id); if (!s) return false;
    var n = String(name || '').trim();
    if (!n) return false;
    s.name = n; persist(); return true;
  }

  function setKeys(id, keys) {
    var s = byId(id); if (!s) return false;
    var ks = uniqKeys(keys);
    if (ks.length < 2) return false;
    s.keys = ks; persist(); return true;
  }

  function addMember(id, key) {
    var s = byId(id); if (!s) return false;
    var k = String(key || '').trim(); if (!k) return false;
    if (s.keys.indexOf(k) >= 0) return false;
    s.keys.push(k); persist(); return true;
  }

  /** 移出一个成员；剩不到两卷就整条解散（一卷不构成一套）。 */
  function removeMember(id, key) {
    var s = byId(id); if (!s) return false;
    s.keys = s.keys.filter(function (k) { return k !== String(key); });
    if (s.keys.length < 2) { return remove(id); }
    persist(); return true;
  }

  function remove(id) {
    var n = _sets.length;
    _sets = _sets.filter(function (s) { return s.id !== id; });
    if (_sets.length === n) return false;
    persist(); return true;
  }

  /* ---------------- 视图层要的两件 ---------------- */

  /** 把一组 key 还原成"按卷序排好的书对象"。找不到的 key 单独返回，
   *  视图要能说清"有 1 卷不在本地"，而不是静默少一行。 */
  function resolve(set, bookByKey) {
    var books = [], missing = [];
    (set.keys || []).forEach(function (k) {
      var b = bookByKey ? bookByKey[k] : null;
      if (b) books.push(b); else missing.push(k);
    });
    return { books: books, missing: missing };
  }

  /** 合集进度：按"已完成卷数"算，判据由调用方传进来（上传页用 libComplete）。 */
  function progress(set, bookByKey, isDone) {
    var r = resolve(set, bookByKey), done = 0;
    r.books.forEach(function (b) { if (isDone && isDone(b)) done++; });
    return { done: done, total: (set.keys || []).length, books: r.books, missing: r.missing };
  }

  return {
    load: load, all: all, byId: byId,
    ofKey: ofKey, firstOfKey: firstOfKey, conflicts: conflicts,
    create: create, rename: rename, setKeys: setKeys,
    addMember: addMember, removeMember: removeMember, remove: remove,
    resolve: resolve, progress: progress,
    stripVolume: stripVolume, sortKeysByTitle: sortKeysByTitle,
    defaultName: defaultName,
    /** 测试/调试用：直接替换内存里的集合（不落盘） */
    _setAll: function (list) { _sets = sanitize(list); _loaded = true; }
  };
})();
