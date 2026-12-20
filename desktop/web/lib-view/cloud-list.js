'use strict';

/* ============================ 云端清单（重写） ============================
 * 三件事分开：拉数据（renderCloudList）→ 画（drawCloud）→ 单本动作（cloudOp）。
 * 数据形状见 backend/cloudlist.py：
 *   {ok, stores:[{key,label,provider,state,error,objects,bytes,unverified,truncated,
 *                 books:[{id,title,pages,bytes,thumb,inLib,localPath,source,missing}]}]}
 *
 * 的实现（R7FIX_219 那套）是按「书名原文」聚合 频道清单的产物：
 * 归一正则、remote|书名|序号|file_id 的拆法、勾选删除……全都是 数据形状。
 * 账本按 id 走（一本书只在一个库），那套规则一条都用不上，整段删掉。
 * ============================================================================ */
var _cloudSeq = 0;
var _cloudAfterPull = 0;   /* 下载结束后自动重列清单的定时器 */

/** 云端清单的加载态（三点 + 一句），与书库 `.libload` 同一套。 */
function cloudLoadingHtml() {
  return '<div class="libload">' + dotsHtml() + '<em>正在读取云端清单…</em></div>';
}

/*：这里原来的 已并入 core.js 的 fmtBytes（全站一份）。 */

/** 一本书的入口：拉清单。`_cloudData` 有就用（切库标签 / 切视图不重新走网络）。
 *
 *  `fresh` = 那颗刷新按钮：跳过磁盘缓存，真列一遍桶。
 *  平时走「上次结果 + 后台刷新」：后端 6 小时内的清单直接回（0 网络），
 *  超过 90 秒就在后台再拉一次换掉画面（见 backend/cloudlist.collect_cached）。 */
async function renderCloudList(box, fresh) {
  if (_cloudData && !fresh) {
    drawCloud(box);
    if ((_cloudData.cache_age || 0) > 90) revalidateCloud(box);
    return;
  }
  /* 2026-11-26：云端清单的等待也换成三点（和书库 / 在线源 / 选集同一套），
     不再是一行灰字。列桶本来就要几秒，这段现在至少"看得出在动"。 */
  if (_cloudBusy) { box.innerHTML = cloudLoadingHtml(); return; }
  _cloudBusy = true;
  var seq = ++_cloudSeq;
  if (!_cloudData) box.innerHTML = cloudLoadingHtml();
  try {
    var res = await api('/api/cloud/list' + (fresh ? '?fresh=1' : ''));   /* 读接口用 GET：列桶是幂等的 */
 /* 两道闸门（.27 那条老账）：回来时人可能已经切回本机库了 */
    if (seq !== _cloudSeq || !LIB.cloudMode) return;
    if (!res || res.ok === false) throw new Error((res && res.error) || '接口没给清单');
    _cloudData = res;
    drawCloud(box);
  } catch (e) {
    if (seq !== _cloudSeq || !LIB.cloudMode) return;
    box.innerHTML = '<div class="libload bad">'
      + '<b>读取云端清单失败</b>'
      + '<p>' + escText((e && e.message) || e) + '</p>'
      + '<button class="ghost small" type="button" data-cloudop="retry">重试</button></div>';
    bindCloudOps(box);
  } finally {
    /* 复位必须在 finally：写在 catch 之后，一旦 catch 里再抛，_cloudBusy 永远 true，
       云端清单从此再也刷不出来（而且界面上没有任何报错）。 */
    _cloudBusy = false;
  }
}

/** 后台重拉一次清单，成功后原地换画面。
 *  三道闸门：还在云端态、数据真的变了（列桶耗时几秒，别白换两次）。 */
var _cloudRevBusy = false;
async function revalidateCloud(box) {
  if (_cloudRevBusy || !LIB.cloudMode) return;
  _cloudRevBusy = true;
  var seq = _cloudSeq;
  try {
    var res = await api('/api/cloud/list?fresh=1');
    if (!res || res.ok === false) return;
    if (seq !== _cloudSeq || !LIB.cloudMode) return;
    _cloudData = res;
    drawCloud(mustGet('libContent'));
  } catch (e) {
    /* 后台刷新失败就继续用旧的：不要拿一个错误盖掉已经画好的清单 */
  } finally {
    _cloudRevBusy = false;
  }
}

/* ---------------- 画 ---------------- */
function cloudCounts(stores) {
  var books = 0, have = 0, pages = 0, bytes = 0, verified = true, truncated = false;
  stores.forEach(function (s) {
    (s.books || []).forEach(function (b) {
      if (b.missing) return;              /* 记录对不上的不算"云端有这本" */
      books++;
      pages += Number(b.pages) || 0;
      bytes += Number(b.bytes) || 0;
      if (b.inLib) have++;
    });
    if (s.unverified) verified = false;
    if (s.truncated) truncated = true;
  });
  return { books: books, have: have, pages: pages, bytes: bytes,
           verified: verified, truncated: truncated };
}

/* ★ （「切换全部，r2和tele的按钮也不太满意」）：
   三个胶囊换成**分段控件** —— 和「最新 / 最早 / 书名 / 页数」那一排是同一个组件
   （.seg + .seg-thumb），整个软件的"在几项里选一个"从此只有一种长相。
   计数塞在按钮里、用 tabular-nums 对齐，不再是一颗孤零零的数字胶囊。 */
function cloudTabHtml(key, label, n) {
  return '<button class="' + (key === _cloudLib ? 'on' : '') + '"'
    + ' data-cloudlib="' + escAttr(key) + '" type="button" role="tab">'
    + escText(label) + '<b>' + n + '</b></button>';
}

function cloudStoreCount(s) {
  var n = 0;
  (s.books || []).forEach(function (b) { if (!b.missing) n++; });
  return n;
}

function cloudTabs(all, legacy) {
  /* 空库不占标签位；只剩一个库有内容时也不需要筛选。 */
  var live = all.filter(function (s) { return cloudStoreCount(s) > 0 || s.state === 'error'; });
  if (live.length < 2) return '';
  var html = live.map(function (s) {
    /* 连不上的库标个 ⚠：它的 0 本和"真是空的"长相要分开。 */
    return cloudTabHtml(s.key, s.label + (s.state === 'error' ? ' ⚠' : ''), cloudStoreCount(s));
  }).join('');
  var total = cloudCounts(live).books + ((legacy || []).length);
  return '<div class="cloudseg seg" id="cloudSeg" role="tablist">'
    + '<span class="seg-thumb" aria-hidden="true"></span>'
    + cloudTabHtml('', '全部', total) + html + '</div>';
}

function cloudStoreMeta(s) {
  if (s.state === 'error') return '连不上';
  return cloudStoreCount(s) + ' 部';
}

function cloudStoreBlock(s) {
  var head = '<div class="cloudstore"><b>' + escText(s.label) + '</b>'
    + '<span class="csmeta">' + escText(cloudStoreMeta(s)) + '</span></div>';
  if (s.state === 'error') {
    return head + '<p class="hint bad">' + escText(s.error || '这个库连不上')
      + ' <button class="ghost small" data-cloudop="retry">重试</button></p>';
  }
  if (!s.books || !s.books.length) return head + '<p class="hint">这个库里还没有书。</p>';
  /* PREF.libView 的口径与本机库一致：'card' = 详细列表，其余 = 缩略图网格。
 这里 第一版写反过 —— 网格里出现列表行、切换按钮看着像没反应。 */
  var map = function (b) {
    return PREF.libView === 'card' ? cloudRow(b, s.key) : cloudCard(b, s.key);
  };
  /* 老书补清单：这库里有账本、桶里却没写 mh.json 的那几本（上传时的版本还没有这机制）。
     补完之后，任何一台新装的实例都能从云端认出书名。 */
  var back = Number(s.backfillable) || 0;
  var backRow = back
    ? '<div class="libcloudsum tiny">这个库里有 ' + back + ' 本还没写书名清单 —— '
      + '补上之后换电脑/重装也能认出书名。 <button class="ghost small" type="button"'
      + ' data-cloudop="backfill" data-store="' + escAttr(s.key) + '">写到云端</button></div>'
    : '';
  return head + backRow + (PREF.libView === 'card'
    ? '<div class="cloudlist">' + s.books.map(map).join('') + '</div>'
    : '<div class="cloudgrid">' + s.books.map(map).join('') + '</div>');
}

function legacyBlock(list) {
  var head = '<div class="cloudstore"><b>Telegraph 页面</b>'
    + '<i>旧图床</i>'
    + '<span class="csmeta">' + list.length + ' 部 · 图不在库里</span></div>'
    + '<div class="libcloudsum tiny">这 ' + list.length + ' 本是以前传到 telegra.ph 的，'
    + '图片既不在 Telegram 频道也不在 R2/B2 桶里，所以不算「云端」。'
    + '要进库得在漫画选中它们、走一次上传。</div>';
  return head + (PREF.libView === 'card'
    ? '<div class="cloudlist">' + list.map(function (b) { return cloudRow(b, ''); }).join('') + '</div>'
    : '<div class="cloudgrid">' + list.map(function (b) { return cloudCard(b, ''); }).join('') + '</div>');
}

function cloudTitle(b) {
  /* 桶里有、账本没有的书：**认不出是哪本就不猜**。显示 id 让人能对上号就够了。 */
  return b.title || ('未登记的云端书 · ' + b.id);
}

function cloudThumbSrc(b) {
  /* 本机有文件 → 走本机封面（快、不花流量）；否则用库的公开地址首图。
     Telegram 那栏既没有公开地址也没有本机文件时就是空 —— 不编一个假封面。 */
  if (b.inLib && b.id) return '/api/thumb/' + encodeURIComponent(b.id);
  return b.thumb || '';
}

function cloudMeta(b) {
  var bits = [];
  if (b.pages) bits.push(b.pages + ' 张');
  if (b.bytes) bits.push(fmtBytes(b.bytes));
 /*：云书还没统计过就写「未统计」，不留「—」（约定占位符全部改掉）。 */
  return bits.join(' · ') || '未统计';
}

function cloudAct(b, store) {
  store = store || '';
 /* 删除按钮：云端这一页原来只能进、不能出 —— 删了账本桶里还在，
     S3 按量计费就是白花钱。删除只动云端那一份，本机文件不受影响。 */
  var del = (b.kind === 'legacy') ? ''
    : '<button class="ghost small danger cdel" type="button" data-cloudop="del"'
      + ' data-cid="' + escAttr(b.id) + '" data-store="' + escAttr(store) + '"'
      + ' data-title="' + escAttr(cloudTitle(b)) + '" data-missing="' + (b.missing ? '1' : '') + '"'
      + ' title="从云端删掉这一本（本机文件不动）">删除</button>';
  if (b.kind === 'legacy') {
    return b.url
      ? '<button class="ghost small" data-cloudop="open" data-url="' + escAttr(b.url)
        + '" title="在浏览器里打开这个 telegra.ph 页面">打开页面</button>'
      : '<span class="cloudtag warn">旧图床</span>';
  }
  if (b.missing) return '<span class="cloudtag warn" title="账本里记着这本书传到过这个库，'
    + '但桶里已经没有它的对象了">记录对不上</span>' + del;
  if (b.inLib) return '<span class="cloudtag off">本机已有</span>' + del;
  /* 已经在书库里（本机没有文件，是云端态）—— 打开就能看。还想留一份离线文件
     就点这颗；它走的是漫画那套唯一的下载实现（落点选择 / 进度都在里面）。 */
  if (b.inLedger) {
    return '<button class="ghost small" data-cloudop="fetch" data-cid="' + escAttr(b.id)
      + '" title="已经放进书库了，打开就能看；点这里再把文件存一份到本机">'
      + '在书库 · 取回本机</button>' + del;
  }
  /* 云端认得出这本书（桶里有它的 mh.json 清单）→ 一键放回书库。
     **不下载任何文件**：只往 index.json 写一条账本记录，看的时候才取图。 */
  if (b.importable) {
    return '<button class="primary small" data-cloudop="claim" data-store="' + escAttr(store)
      + '" data-cid="' + escAttr(b.id) + '" title="放进漫画（不会下载文件，'
      + '打开时才从云端取图）">放进书库</button>' + del;
  }
  return '<span class="cloudtag warn" title="桶里有这本书，但本机账本里没有它的'
    + '记录，云端也没有它的清单（mh.json）—— 认不出是哪一本，所以不敢猜">未登记</span>' + del;
}

/* 没封面时的占位：一颗淡云。Telegram 那边的云端书**没有可用的封面来源**
   （频道消息列不出来，也就没有首图），不留一块黑砖头。 */
var CLOUD_PH = '<svg viewBox="0 0 16 16" aria-hidden="true">'
  + '<path d="M4.7 12.3h6.7a2.8 2.8 0 0 0 .3-5.6 3.9 3.9 0 0 0-7.5-.6 2.55 2.55 0 0 0 .5 6.2Z"/>'
  + '</svg>';

function cloudCard(b, store) {
  var t = cloudTitle(b), src = cloudThumbSrc(b);
  return '<div class="cloudcell' + (b.inLib ? ' inlib' : '') + '">'
    + '<div class="ccimg">'
    + (src ? '<img class="skel" loading="lazy" decoding="async" alt="" src="' + escAttr(src) + '"'
        + ' onerror="this.style.display=\'none\'">'
      : '<span class="ccph">' + CLOUD_PH + '</span>')
 /* 卡片上**不贴库名**（用户：「我不想继续在漫画库里头搞更多标签了」）——
       分组标题已经写着这是哪个库了。 */
    + '</div>'
    + '<div class="ccname" data-notip="1">' + escText(t) + '</div>'
    + '<div class="ccmeta">' + escText(cloudMeta(b)) + '</div>'
    + '<div class="ccfoot">' + cloudAct(b, store) + '</div>'
    + '</div>';
}

function cloudRow(b, store) {
  var t = cloudTitle(b), src = cloudThumbSrc(b);
  return '<div class="cloudrow' + (b.inLib ? ' inlib' : '') + '" data-cid="' + escAttr(b.id) + '">'
    + '<div class="cloudthumbwrap">'
    + (src ? '<img class="cloudthumb skel" loading="lazy" decoding="async" alt="" src="' + escAttr(src) + '"'
        + ' onerror="this.parentNode.hidden=true">' : '')
    + '</div>'
    + '<div class="cloudmain">'
    + '<div class="cloudtitle" title="' + escAttr(t) + '">' + escText(t) + '</div>'
    + '<div class="cloudsub">' + escText(cloudMeta(b)) + '</div></div>'
    + '<div class="cloudrowacts">' + cloudAct(b, store) + '</div>'
    + '</div>';
}

/** 云端「还没进书库」的那几本。纯净版/换机第一次打开时，就是这 34 本。 */
function cloudImportables(stores) {
  var out = [];
  (stores || []).forEach(function (s) {
    (s.books || []).forEach(function (b) {
      if (b.importable) out.push({ store: s.key, id: b.id, title: b.title || '' });
    });
  });
  return out;
}

function cloudOnboardHtml(stores) {
  var list = cloudImportables(stores);
  if (!list.length) return '';
  return '<div class="libcloudonboard">'
    + '<span class="cogrow">云端有 <b>' + list.length + '</b> 本还没进书库 —— '
    + '放进去不用下载，打开哪本才取哪本的图。</span>'
    + '<button class="primary small" type="button" data-cloudop="importall">'
    + '全部放进书库</button></div>';
}

function drawCloud(box) {
  var all = (_cloudData && _cloudData.stores) || [];
  var legacy = (_cloudData && _cloudData.legacy) || [];
  /* 「全部」只铺有内容的库，空库不占一整段高度；单独点某个空库标签时才显示空态。 */
  var live = all.filter(function (s) { return cloudStoreCount(s) > 0 || s.state === 'error'; });
  var shown = _cloudLib ? all.filter(function (s) { return s.key === _cloudLib; }) : live;
  var html = '';
  if (!all.length) {
    html = '<p class="hint">还没有配置云端库，请先到设置里添加。</p>';
  } else if (!shown.length && !legacy.length) {
    html = '<p class="hint">云端库里还没有书。</p>';
  } else {
    html = cloudOnboardHtml(shown) + cloudTabs(all, legacy)
      + shown.map(cloudStoreBlock).join('')
      + (_cloudLib ? '' : (legacy.length ? legacyBlock(legacy) : ''));
  }
  box.innerHTML = html;
  bindCloudOps(box);
  if (window.SEG && SEG.all) SEG.all();     /* 新画的 .seg 要重新挂观察者 + 摆 thumb */
  var cnt = get('libCount');
  if (cnt) {
    var c = cloudCounts(all);
    cnt.textContent = '云端 ' + c.books + ' 部 · 本机已有 ' + c.have + ' 部';
  }
  if (window.ANIM && ANIM.listIn) {
    ANIM.listIn(box, PREF.libView === 'card' ? '.cloudrow' : '.cloudcell');
  }
}

async function cloudOp(op, d, box) {
  d = d || {};
  var cid = d.cid || '';
  if (op === 'back') return cloudBackToLocal();
  if (op === 'retry') { return renderCloudList(box, true); }
  if (op === 'del') {
    var st = ((_cloudData && _cloudData.stores) || []).filter(function (x) {
      return x.key === (d.store || '');
    })[0];
    var isS3 = !!(st && st.provider === 's3');
    var name = d.title || d.cid;
    var msg = d.missing
      ? '清掉《' + name + '》这条云端记录？\n\n账本里记着它，但桶里已经没有对象了 —— 只删记录，不动别的。'
      : (isS3
        ? '从云端删掉《' + name + '》？\n\n**桶里的图会一起删掉，删了找不回来。**\n本机文件不受影响。'
        : '从云端删掉《' + name + '》？\n\n频道里的消息**删不掉**（Bot API 没有这个能力），只清掉本机账本记录。\n本机文件不受影响。');
    if (!await appConfirm(msg)) return;
    var got = await post('/api/cloud/delete',
      { store: d.store || '', ids: [d.cid], keys: [] });
    if (!got || got.ok === false) {
      toast('没删成：' + ((got && got.errors && got.errors[0])
        || (got && got.error) || '接口没回话'), 6000);
      return;
    }
    toast('已从云端删除' + (got.deleted ? '（' + got.deleted + ' 个对象）' : '')
      + (got.messages ? '' : '，频道消息还在'), 5000);
    _cloudData = null;
    return renderCloudList(box);
  }
  /* 「放进书库 / 全部放进书库 / 写清单」——实现和首启提示在 cloud-restore.js
     （同一件事只有一份：写账本的接口、失败怎么说、放完怎么重画）。 */
  if (op === 'claim' || op === 'importall' || op === 'backfill') {
    if (typeof CLOUDRESTORE === 'undefined') {
      return toast('云端恢复模块没加载好，刷新一下再试', 4000);
    }
    return CLOUDRESTORE.run(op, d, box);
  }
  if (op === 'open') {
    /* 旧图床那本 → 系统浏览器。 */
    var url = d.url || '';
    if (!url) return;
    openExternal(url);
    return;
  }
  if (op === 'fetch') {
    /* 取回走本机库那套唯一的下载实现（落点选择 / 护栏 / 后台进度都在里面），
       不在这里另写一份。传的是本机书 id —— 云端条目用的就是它。 */
    if (typeof libDownload !== 'function') return toast('下载模块还没加载好，稍等一下再点', 4000);
    var pr = libDownload([cid], { format: 'folder' });
    /* 下载是后台任务，清单里的 inLib 不会自己变 —— 落完之后重列一遍，
       否则这本会一直显示「下载到本机」（用户会以为没下成）。 */
    clearTimeout(_cloudAfterPull);
    _cloudAfterPull = setTimeout(function () {
      if (!LIB.cloudMode) return;
      _cloudData = null;
      renderCloudList(mustGet('libContent'));
    }, 25000);
    return pr;
  }
}

