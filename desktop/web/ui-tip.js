/* ============================================================================
 全站统一的深色浮签（标题 + 副标题） —— 
   ----------------------------------------------------------------------------
   「这几个选项的副标题选择悬浮后光标右下角显示，就像是（左栏收起态
   那个深色浮签）的样子，如果可以的话，所有与此功能相同的都换成这种样式，很多都没同一过」。

   所以：
     · 外观**就是**左栏那枚 `#railTip`（css/07-flows.css 里两个选择器共用一段规则），
       不另画一套；
     · 出现位置 = 光标右下角，贴边时自己翻到左上（右下角是明确要求的位置）；
     · 触发只需要在元素上写一个 `data-tipsub`，**不用在每处 onMount 里再绑一次**
       —— 抽屉是 innerHTML 整块重画的，绑在元素上的监听每次都要重接，漏一处就静默失效。

 取文案的口径（三种都认，优先级从高到低）：
     1. `data-tip="标题"` + `data-tipsub="描述"` —— 纯属性，不用往按钮里塞 b/span；
     2. `data-tipsub`（空值）+ 子节点：标题 = 第一个 `<b>`，描述 = 直接子节点里
        第一个 `<span>`。只认直接子节点是故意的 ——「管理来源」那种行里嵌着 span，
        一 closest 就取错。
 3. **原生 `title`**（收编）。

   为什么要收编 title： 拍屏：「所有像是 png 这种悬浮有描述的都要用
   png 的这套」，但左栏「合集」那颗弹的还是**系统原生的白底方角提示** —— 因为它
   只有 `title`，没走 data-tipsub。原生 tooltip 的样式改不了，唯一办法是**把 title
   摘掉**换成自己的浮签：文案转存 `data-tiptitle`，同时补 `aria-label`（读屏照样读得到）。
   过长（>30 字）的 title 当描述行显示 —— 路径这类东西塞进 nowrap 的标题会把浮签撑爆。
   ============================================================================ */
'use strict';

var MHTIP = (function () {
  var el = null, t = 0, cur = null, mx = 0, my = 0;

  function node() {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'mhtip';
    document.body.appendChild(el);
    return el;
  }

  function hide() {
    clearTimeout(t);
    t = 0;
    cur = null;
    if (el) el.classList.remove('on');
  }

  /** 真正的显示：x/y 是光标坐标，浮签落在右下角。 */
  function show(x, y, title, sub) {
    if (!title && !sub) return;
    var n = node();
    n.textContent = '';
    if (title) {
      var b = document.createElement('b');
      b.textContent = title;
      n.appendChild(b);
    }
    if (sub) {
      var i = document.createElement('i');
      i.textContent = sub;
      n.appendChild(i);
    }
    /* 先定位再亮：opacity 为 0 时照样量得到宽高，反过来会先在旧位置闪一帧。 */
    var w = n.offsetWidth, h = n.offsetHeight;
    var left = x + 12, top = y + 16;
    if (left + w > window.innerWidth - 8) left = Math.max(8, x - w - 12);
    if (top + h > window.innerHeight - 8) top = Math.max(8, y - h - 12);
    n.style.left = Math.round(left) + 'px';
    n.style.top = Math.round(top) + 'px';
    n.classList.add('on');
  }

  function textsOf(box) {
    /* 属性写法优先：按钮里塞 b/span 会改变按钮自身的排版，能不加节点就不加 */
    var at = String(box.getAttribute('data-tip') || '').trim();
    if (at) return { title: at, sub: String(box.getAttribute('data-tipsub') || '').trim() };
    var b = box.querySelector('b');
    var title = b ? String(b.textContent || '').trim() : '';
    var sub = '';
    for (var i = 0; i < box.children.length; i++) {
      var c = box.children[i];
      if (c.tagName === 'SPAN') { sub = String(c.textContent || '').trim(); break; }
    }
    return { title: title, sub: sub };
  }

  var SEL = '[data-tipsub]';

  /** 把原生 title 摘下来换成我们的浮签。
   *  ⚠ 必须**在 mouseover 当场就摘**：系统 tooltip 有约 1 秒延迟，我们 260ms 就弹，
   *    先摘掉它才不会两个提示同时出现。
   *  ⚠ 摘之前把文案存进 data-tiptitle 并补 aria-label —— 无障碍不能因为换皮就丢。 */
  function adoptTitle(node) {
    if (!node || !node.getAttribute) return '';
    var t = node.getAttribute('title');
    if (t == null || t === '') return '';
    node.setAttribute('data-tiptitle', t);
    if (!node.getAttribute('aria-label')) node.setAttribute('aria-label', t);
    node.removeAttribute('title');
    return t;
  }

  /** 这个元素该弹什么？返回 null 表示不弹。 */
  function infoOf(target) {
 /* `data-notip` = 这一块不要浮签。
        截图：「咋这个悬浮的图片功能又又又出来了」—— 书卡带着
       `title="书名 + 双击阅读"`，我把 title 收编之后，鼠标停在封面上就弹一条
       盖住封面的大黑条。**收编 title 时没检查"哪些 title 是高频 hover 的"**，
       这是那次改动的漏洞。
       规则：内容卡（封面 / 书名 / 缩略图）一律标 data-notip，鼠标扫过不弹；
       卡片里那些**解释性小标记**（合集、离线、同名重复）不标，仍然能弹说明。 */
    if (target.closest && target.closest('[data-notip]')) return null;
    /* 左栏**收起态**那一列图标由 rail-compact.js 的 `#railTip` 负责（它读按钮里的
       `<b>标题</b><i>副标题</i>`）。这里再弹一条，就是两个框叠在同一颗按钮上 ——
        截图：左栏「分类」图标同时挂着「分类 / 筛选·新建·拖拽」和
       一条只有「分类」的小黑条，来源就是它身上那句原生 `title`。
       只让位给收起态：展开态没有 #railTip，title 还得靠这里收编。 */
    if (document.body && document.body.classList.contains('rail-compact')
        && target.closest('aside.rail')) {
      /* 光"不弹"还不够：原生 title 是**系统**画的，约 1 秒后照弹，那时就变成
         两个框叠在一起（用户截图那一幕）。所以先把 title 摘掉（文案进
         data-tiptitle，展开态照样能弹），显示交给 #railTip。 */
      adoptTitle(target.closest('[title]'));
      return null;
    }
    var subBox = target.closest ? target.closest(SEL) : null;
    if (subBox) {
      adoptTitle(subBox);                 // 同时挂了 title 的，也一并摘掉
      return { el: subBox, info: textsOf(subBox) };
    }
    var plain = target.closest ? target.closest('[title], [data-tiptitle]') : null;
    if (!plain) return null;
    var txt = adoptTitle(plain) || String(plain.getAttribute('data-tiptitle') || '');
    if (!txt) return null;
 /*：**不再按长度换字号**。
       之前 >30 字就降级成副标题（10.5px 灰），于是同一套浮签里「刷新」是 12px 粗、
       「连接自检：机器人/频道/…」是 10.5px 小灰 —— 截图：
       「用同样的模板写着不同型号的字又何意味」。现在一律当标题，长句自动换行
       （`.mhtip b` 已经允许 normal 换行、max-width 280px）。 */
    return { el: plain, info: { title: txt, sub: '' } };
  }

  document.addEventListener('mousemove', function (ev) {
    mx = ev.clientX;
    my = ev.clientY;
  }, { passive: true });

  document.addEventListener('mouseover', function (ev) {
    var got = infoOf(ev.target);
    if (!got) {
      /* 移到"不该弹"的区域（书卡封面这类 data-notip）：立刻收起。
         少了这一句，从上一条提示直接滑到卡片上，旧提示会一直挂在屏幕上。 */
      if (cur) { hide(); cur = null; }
      return;
    }
    if (got.el === cur) return;
    cur = got.el;
    clearTimeout(t);
    /* 360ms 才出：扫过一排卡片时不会一路闪字。
       「整个软件凡黑色背景的提示，触发时间延长 100ms，太快了」
       —— 原 260，与左栏浮签（rail-compact.js）一起 +100，两边手感保持一致。 */
    t = setTimeout(function () {
      if (cur !== got.el) return;
      show(mx, my, got.info.title, got.info.sub);
    }, 360);
  });

  document.addEventListener('mouseout', function (ev) {
    if (!cur) return;
    /* 元素内部从 <b> 移到 <span> 也会发 mouseout，那不是"离开" */
    if (ev.relatedTarget && cur.contains && cur.contains(ev.relatedTarget)) return;
    var from = ev.target;
    if (from === cur || (cur.contains && cur.contains(from))) {
      hide();
      cur = null;
    }
  });

  /* 滚动 / 按下 / 键盘（Esc）一律收起：浮签跟着光标走，页面一动就过期了。 */
  document.addEventListener('scroll', hide, { passive: true, capture: true });
  document.addEventListener('mousedown', hide, true);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' || ev.key === 'Esc') hide();
  }, true);

  return { show: show, hide: hide };
})();
