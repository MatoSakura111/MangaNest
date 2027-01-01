/* ============================================================================
   漫画 · DOM 与通用原语（重构版）
   ----------------------------------------------------------------------------
   为什么单独一层：旧实现里 `$('xxx').onclick = …` 满地都是，而且**不判空**。
   只要有一个 id 改名，渲染函数就中途抛错，后面所有同步（勾选投影、计数合并、
   按钮显隐）全部不执行 —— 这就是"改一处崩一片"的物理原因。

   本层规则：
     · get(id)      找不到返回 null（调用方自己决定怎么办）
     · mustGet(id)  找不到 → 记入 DIAG 并继续**返回一个安全的空壳**，不抛错、不断链
     · 所有 UI 绑定只允许用 on(id, fn)，内部判空
   ============================================================================ */
'use strict';

/** 启动自检收集箱：缺哪些 id/哪些绑定没接上，最后一次性显示在页脚。 */
var DIAG = {
  problems: [],
  add: function (what) { if (this.problems.indexOf(what) < 0) this.problems.push(what); },
  report: function () {
    if (!this.problems.length) return '';
    return (window.ICON ? ICON.svg('triangleAlert', 15) : '') + ' 漫画 ' + this.problems.length + ' 处异常：' + this.problems.join('；');
  }
};

function get(id) { return document.getElementById(id); }

/** 取元素；缺失时记诊断并返回占位壳（有全部用到的属性/方法，不会抛错）。 */
function mustGet(id) {
  var el = document.getElementById(id);
  if (el) return el;
  DIAG.add('缺 #' + id);
  return {
    id: id, hidden: true, textContent: '', innerHTML: '', value: '',
    dataset: {}, style: { setProperty: function () { }, removeProperty: function () { } },
    classList: { add: function () { }, remove: function () { }, toggle: function () { }, contains: function () { return false; } },
    setAttribute: function () { }, removeAttribute: function () { }, getAttribute: function () { return null; },
    addEventListener: function () { }, removeEventListener: function () { },
    appendChild: function () { }, querySelector: function () { return null; },
    querySelectorAll: function () { return []; }, getBoundingClientRect: function () {
      return { x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };
    }
  };
}

/** 绑定点击：元素不存在就记诊断（**不抛错**）。 */
function on(id, fn) {
  var el = document.getElementById(id);
  if (!el) { DIAG.add('绑定失败 #' + id); return null; }
  el.onclick = fn;
  return el;
}

/** 属性转义：分类名/书名来自磁盘目录，可能含引号或尖括号。
 *
 *：这里原来自己实现了一遍，和 core.js 的 `esc` 逐字符一致 ——
 *  同一件事两份实现的下场是"改了 A 忘了 B"（本文件下方那三个文件就各自
 *  留着一份转义不全的副本：rail-tags 的不转引号、selfcheck 的不转单引号）。
 *  现在全站只有 core.js 那一份实现，这里只保留两个语义别名。
 *  ⚠ core.js 在 index.html 里排在 lib-dom.js 之前，所以这里读得到 `esc`。 */
var escAttr = esc;

/** 文本转义（与 escAttr 同规则，语义上区分"用于文本节点"）。 */
var escText = esc;

/** 路径归一（Windows：不分大小写、正/反斜杠统一成正斜杠、去尾部斜杠）。全站唯一实现。
 *  ⚠ lib-state / anime / anime/dl-updates / lib-health 此前各留一份同体副本，
 *  现统一收敛到这一处；改口径只改这里，别在别处再写一份。 */
window.normPath = function normPath(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
};

/* ---------------- 浮层开合（右键菜单 / 导入弹层 / 确认框都用现成的） -------- */
function showPanel(el) { if (el) el.classList.add('show'); }
