/* ============================================================================
 重传保护（.8）
   ----------------------------------------------------------------------------
   要防的不是"手滑点了两次"，是**看不出已经传完**：
     · 索引 files 表里 book_key / page_no 全是空，"这本书传了多少张"只能按
       local_path 前缀去数 —— 路径一改（搬家 / 改书名 / 换个父目录）就数成 0；
     · 于是卡片显示"没传过"，用户重跑一遍 → 频道里多一份，索引里多一套行，
       而且两套行的 local_path 不同，谁也认不出谁。

   所以判据**不读索引**，只看阅读页覆盖（复用 libComplete）：
       pages[0].images >= totalImages   才算"线上真的齐了"
   这是用户在 Telegraph 上能亲眼验证的事实，比索引可靠。

   挡住不等于禁止：弹窗给三个选择，其中一个是「全部照传」，从不硬拦；
   任何一步拿不到数据（库接口失败 / 库还是空的）都**放行**——守卫不能变成新的阻断点。

   依赖：core.js（$ / fmtMsg / toast）
         ui-generate.js（books / _r6norm / r6LibBook / libComplete / r6LoadLib）
   调用点：入队 / 起跑之前一行，见 ui-generate.js、ui-queue.js 里的 reupGuard()。
   ============================================================================ */
'use strict';

/* ---------------- 通用"多选一"弹窗 ----------------
   为什么不复用 appConfirm：那个只有"取消/确定"两个按钮，而这里要
   「跳过已完成的 / 全部照传 / 取消」三种语义 —— 硬塞进两按钮会让"取消"变成
   "照传"，是最糟的一种暗示。自建节点，样式全部复用 .modal 那一套。 */
function appChoose(title, bodyHtml, choices) {
  return new Promise(function (resolve) {
    var wrap = document.createElement('div');
    wrap.className = 'modal guardbox';
    wrap.innerHTML = '<div class="modalbox" style="width:min(560px,96vw)">'
      + '<div class="mhead"><b></b></div>'
      + '<div class="mbody"></div>'
      + '<div class="mfoot"></div>'
      + '</div>';
    wrap.querySelector('.mhead b').textContent = title || '请确认';
    wrap.querySelector('.mbody').innerHTML = bodyHtml || '';

    var foot = wrap.querySelector('.mfoot');
    var picked = null;
    var escPop = null;
    function close(v) {
      if (picked !== null) return;
      picked = v;
      if (escPop) { escPop(); escPop = null; }
      MHMOTION.leave(wrap);
      resolve(v);
    }
    (choices || []).forEach(function (c) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = c.primary ? 'primary' : 'ghost';
      btn.textContent = c.label;
      btn.onclick = function () { close(c.value); };
      foot.appendChild(btn);
    });
    escPop = window.MHESC ? window.MHESC.push(function () { close('cancel'); }, { modal: true }) : null;
    document.body.appendChild(wrap);
    var first = foot.querySelector('button.primary') || foot.querySelector('button');
    if (first) try { first.focus(); } catch (e) { }
  });
}

/* ---------------- 按路径找回扫描条目 ----------------
   上传页的 books 是 /api/manga 的原始条目（有 count / archiveFile / path），
   入队传进来的 path 可能是目录，也可能是归档文件本身。两边都归一后比。 */
function reupBookOf(path) {
  var list = (typeof books !== 'undefined' && books) || [];
  var k = (typeof _r6norm === 'function') ? _r6norm(path) : String(path || '').toLowerCase();
  if (!k) return null;
  for (var i = 0; i < list.length; i++) {
    var b = list[i];
    if (!b) continue;
    var bp = (typeof _r6norm === 'function') ? _r6norm(b.path) : '';
    var bf = (typeof _r6norm === 'function') ? _r6norm(b.folder) : '';
    if (bp === k || bf === k) return b;
  }
  return null;
}

/** 这些 path 里，哪些"线上已经齐了"。
 *  返回 [{path,title,cover,total}]；空数组 = 一个都不用拦（也包含"拿不到数据"）。 */
async function reupFindDone(paths) {
  var list = (paths || []).filter(Boolean);
  if (!list.length) return [];
  if (typeof r6LoadLib !== 'function' || typeof libComplete !== 'function'
    || typeof r6LibBook !== 'function') return [];
  try { await r6LoadLib(false); } catch (e) { return []; }
  // 库数据没拉到（首屏 / 接口失败）→ 一律放行。宁可漏拦，不能误拦。
  var byKey = (typeof _r6lib === 'object' && _r6lib && _r6lib.byKey) || {};
  var byTitle = (typeof _r6lib === 'object' && _r6lib && _r6lib.byTitle) || {};
  if (!Object.keys(byKey).length && !Object.keys(byTitle).length) return [];

  var out = [];
  for (var i = 0; i < list.length; i++) {
    var b = reupBookOf(list[i]);
    if (!b) continue;
    if (!libComplete(b)) continue;
    var lb = r6LibBook(b) || {};
    var pg = (lb.pages || [])[0] || {};
    var total = Number(lb.totalImages || 0) || Number(b.count || 0) || Number(pg.images || 0);
    out.push({
      path: list[i],
      title: String(b.title || list[i]).trim() || String(list[i]),
      cover: Number(pg.images || 0),
      total: total
    });
  }
  return out;
}

/** 主入口：入队 / 起跑前的最后一道。
 *  返回 **允许继续的 path 数组**（可能已经被去掉几本）；
 *  返回 null 表示"用户取消，什么都别做"（调用方直接 return）。 */
async function reupGuard(paths) {
  var list = (paths || []).filter(Boolean);
  if (!list.length) return list;

  var done = [];
  try { done = await reupFindDone(list); } catch (e) { return list; }
  if (!done.length) return list;                       // 常规情况：全部还没传完

  var rest = list.filter(function (p) {
    for (var i = 0; i < done.length; i++) if (done[i].path === p) return false;
    return true;
  });

  var rows = done.map(function (d) {
    var num = d.cover && d.total
      ? (d.cover >= d.total ? (d.total + ' 张，全覆盖') : (d.cover + '/' + d.total + ' 张'))
      : (d.total ? d.total + ' 张' : '已在线上');
    return '<li><b>' + (typeof fmtMsg === 'function' ? fmtMsg(d.title) : d.title)
      + '</b><em>' + num + '</em></li>';
  }).join('');

  var body = '这几本的<b>阅读页已经覆盖了全书</b> —— 也就是线上真的传完了。'
    + '再跑一遍会在 Telegram 频道里多出一份，索引里也会多一套认不出的记录。'
    + '<ul class="guard-list">' + rows + '</ul>'
    + '<p class="guard-note">刚改过图、或者就是想重传一遍，选「全部照传」——'
    + '不会坏任何东西。</p>';

  var choices = [];
  if (rest.length) {
    choices.push({
      label: '跳过这 ' + done.length + ' 本，只传剩下的 ' + rest.length + ' 本',
      value: 'skip', primary: true
    });
  } else {
    choices.push({ label: '知道了，不传了', value: 'skip', primary: true });
  }
  choices.push({ label: '全部照传', value: 'all' });
  choices.push({ label: '取消', value: 'cancel' });

  var v = await appChoose('重传保护 · 线上已经有这些书', body, choices);

  if (v === 'all') return list;
  if (v === 'skip') {
    if (!rest.length) {
      if (typeof toast === 'function') toast('这些书线上都齐了，没有需要再传的');
      return null;
    }
    return rest;
  }
  return null;
}
