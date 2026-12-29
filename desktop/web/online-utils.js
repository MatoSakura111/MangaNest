/* 在线源的章节/节点归一化工具：不依赖界面状态。
 * 从 online-src.js 拆出；全局名保持 ONLINE_UTILS，原文件用别名接回。
 */
window.ONLINE_UTILS = (function () {
  'use strict';

  /* 章节可能是普通对象、数组、Map（源的 `new Map()` 排过序），
     甚至是一层「分组 → Map」。返回 [{id, title}]：
     id **保持源给的原值**（loadEp 要用它），分组名只在多分组时拼进标题。
     不摊平的话 Object.keys(Map) 是空数组 —— 表现就是"详情 0 章"。 */
  function isMapLike(node) {
    return !!node && typeof node.forEach === 'function' && typeof node.get === 'function';
  }

  function pairs(node) {
    if (!node) return [];
    if (isMapLike(node)) {
      var a = [];
      node.forEach(function (v, k) { a.push([k, v]); });
      return a;
    }
    if (Array.isArray(node)) {
      return node.map(function (x, i) {
        if (x && typeof x === 'object') {
          return [x.id != null ? x.id : (x.key != null ? x.key : i), x];
        }
        return [i, x];
      });
    }
    if (typeof node === 'object') {
      return Object.keys(node).map(function (k) { return [k, node[k]]; });
    }
    return [];
  }

  function leafTitle(v) {
    if (v == null) return '';
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    if (typeof v === 'object') return String(v.title || v.name || v.label || '');
    return String(v);
  }

  /* 叶子 = 这一项本身就是一章。带 title/name/label 的对象也算叶子
     （有的源把章节写成 `{id, title}`）；Map / 数组 / 纯对象当分组。 */
  function isLeaf(v) {
    if (v == null) return true;
    if (typeof v !== 'object') return true;
    if (isMapLike(v) || Array.isArray(v)) return false;
    return !(v.title || v.name || v.label);
  }

  /* READ-06：章节自然排序口径（与 download 侧 chapterSortNo 同源思路）。
     源返回的章节常是插入序/字典序，直接展开会把「第10话」排到「第2话」前面。
     抽标题里第一个数字（第N话/第N卷/12.5话 等）；无号（番外/SP/后记）统一置后。
     仅在**同一分组内**排序，不跨分组（MangaDex 按语言、漫画柜按卷的分组顺序保持）。 */
  function chapterSortNo(title) {
    var m = String(title == null ? '' : title).match(/(\d+(?:\.\d+)?)/);
    if (!m) return null;
    var n = parseFloat(m[1]);
    return isFinite(n) ? n : null;
  }
  function stableSortChapters(list) {
    var gOrder = {}, gSeq = 0;
    return list.map(function (c, i) {
      var g = (c.group == null ? '__nogroup' : String(c.group));
      if (!(g in gOrder)) gOrder[g] = gSeq++;
      return { c: c, i: i, g: g, no: chapterSortNo(c.title) };
    }).sort(function (a, b) {
      if (a.g !== b.g) return gOrder[a.g] - gOrder[b.g];
      if (a.no == null && b.no == null) return a.i - b.i;
      if (a.no == null) return 1;
      if (b.no == null) return -1;
      if (a.no !== b.no) return a.no - b.no;
      return a.i - b.i;
    }).map(function (x) { return x.c; });
  }

  function flatChapters(src) {
    var rows = pairs(src);
    var out = [];
    var groups = 0;
    rows.forEach(function (p) {
      if (isLeaf(p[1])) {
        out.push({ id: String(p[0]), title: leafTitle(p[1]) });
        return;
      }
      groups++;
      pairs(p[1]).forEach(function (q) {
        out.push({ id: String(q[0]), title: leafTitle(q[1]), group: String(p[0]) });
      });
    });
    /* 只有一层分组时（`{"章节": Map}` 这种）不加前缀 —— 每章前面挂个"章节 /"
       是噪音，要的是章节名。多分组（MangaDex 按语言、漫画柜按卷）才标出来。 */
    if (groups > 1) {
      out.forEach(function (c) { if (c.group) c.title = c.group + ' / ' + c.title; });
    }
    out = stableSortChapters(out);
    return out.map(function (c) { return { id: c.id, title: c.title }; });
  }

  return {
    isMapLike: isMapLike, pairs: pairs, leafTitle: leafTitle, isLeaf: isLeaf,
    chapterSortNo: chapterSortNo, stableSortChapters: stableSortChapters,
    flatChapters: flatChapters, esc0: window.esc
  };
})();
