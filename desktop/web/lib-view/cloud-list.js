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
/* 正在进行的后台删除任务：key = store + '|' + cid → {taskId, cid, store, label, done, total}
   渲染按钮/切 tab 重绘时查它，所以重绘后按钮仍显示「删除中 done/total」且 disabled。 */
var _cloudDelJobs = {};
var _cloudDelTimer = 0;
var _cloudDelPollBusy = false;
/* 上一次云端清单外层分组结构的签名：相同则原地 patch 各分组卡片，不重写整块 innerHTML。 */
var _cloudLayoutSig = '';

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
    + ' data-cloudlib="' + escAttr(key) + '" data-cloud-tab="' + escAttr(key)
    + '" type="button" role="tab">'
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
    + '<span class="csmeta" data-cloud-meta="s:' + escAttr(s.key) + '">'
    + escText(cloudStoreMeta(s)) + '</span></div>';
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
  var gattr = ' data-cloud-group="s:' + escAttr(s.key) + '"';
  return head + backRow + (PREF.libView === 'card'
    ? '<div class="cloudlist"' + gattr + '>' + s.books.map(map).join('') + '</div>'
    : '<div class="cloudgrid"' + gattr + '>' + s.books.map(map).join('') + '</div>');
}

function legacyBlock(list) {
  var head = '<div class="cloudstore"><b>Telegraph 页面</b>'
    + '<i>旧图床</i>'
    + '<span class="csmeta" data-cloud-meta="legacy">' + list.length + ' 部 · 图不在库里</span></div>'
    + '<div class="libcloudsum tiny">这 ' + list.length + ' 本是以前传到 telegra.ph 的，'
    + '图片既不在 Telegram 频道也不在 R2/B2 桶里，所以不算「云端」。'
    + '要进库得在漫画选中它们、走一次上传。</div>';
  return head + (PREF.libView === 'card'
    ? '<div class="cloudlist" data-cloud-group="legacy">' + list.map(function (b) { return cloudRow(b, ''); }).join('') + '</div>'
    : '<div class="cloudgrid" data-cloud-group="legacy">' + list.map(function (b) { return cloudCard(b, ''); }).join('') + '</div>');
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
  var del = (b.kind === 'legacy') ? '' : cloudDelBtnHtml(b, store);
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
  return '<div class="cloudcell' + (b.inLib ? ' inlib' : '') + '" data-cid="' + escAttr(b.id) + '">'
    + '<div class="ccimg">'
    + (src ? coverImgHtml(src, {
      cls: 'skel', w: libCoverFitWidth(150), loading: 'lazy', decoding: 'async', alt: '',
      onerror: "this.style.display='none'",
      order: ['class', 'loading', 'decoding', 'alt', 'src', 'onerror'],
    })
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
    + (src ? coverImgHtml(src, {
      cls: 'cloudthumb skel', w: LIB_W_CLOUD_ROW, loading: 'lazy', decoding: 'async', alt: '',
      onerror: 'this.parentNode.hidden=true',
      order: ['class', 'loading', 'decoding', 'alt', 'src', 'onerror'],
    }) : '')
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

/* 云端卡片列表原地 patch：同 data-cid 且内容签名未变的节点原样复用（<img> 不重挂、不重新解码），
   只替换变化项、移除消失项，并按新顺序归位。 */
function patchCloudChildren(host, items, keyOf, htmlFn) {
  if (!host) return;
  var doc = host.ownerDocument || document;
  var oldMap = {};
  var kids = host.children || host.childNodes || [];
  var i, el, key;
  for (i = 0; i < kids.length; i++) {
    key = kids[i].getAttribute && kids[i].getAttribute('data-cid');
    if (key != null) oldMap[String(key)] = kids[i];
  }
  var keep = {};
  var seq = [];
  for (i = 0; i < items.length; i++) {
    var item = items[i];
    key = String(keyOf(item));
    if (keep[key]) continue;
    keep[key] = true;
    var html = htmlFn(item);
    el = oldMap[key];
    if (el && el.getAttribute('data-cloud-sig') === html) {
      seq.push(el);
      continue;
    }
    var tmp = doc.createElement('div');
    tmp.innerHTML = html;
    var fresh = (tmp.children && tmp.children[0])
      || (tmp.childNodes && tmp.childNodes[0]);
    if (!fresh) continue;
    fresh.setAttribute('data-cloud-sig', html);
    seq.push(fresh);
  }
  kids = host.children || host.childNodes || [];
  for (i = kids.length - 1; i >= 0; i--) {
    if (seq.indexOf(kids[i]) < 0) host.removeChild(kids[i]);
  }
  var cur = host.children || host.childNodes || [];
  var inOrder = cur.length === seq.length;
  for (i = 0; inOrder && i < seq.length; i++) {
    if (cur[i] !== seq[i]) inOrder = false;
  }
  if (!inOrder) {
    for (i = 0; i < seq.length; i++) host.appendChild(seq[i]);
  }
}

/* patch 后同步外层不变区域里的计数（库头、标签页计数、首启提示条数字），不重建外层 DOM。 */
function syncCloudMeta(box, all, legacy, shown) {
  if (!box || !box.querySelectorAll) return;
  var live = all.filter(function (s) { return cloudStoreCount(s) > 0 || s.state === 'error'; });
  var counts = {};
  live.forEach(function (s) { counts[s.key] = cloudStoreCount(s); });
  var total = cloudCounts(live).books + (legacy || []).length;
  Array.prototype.forEach.call(box.querySelectorAll('[data-cloud-tab]'), function (el) {
    var k = el.getAttribute('data-cloud-tab') || '';
    var b = el.querySelector ? el.querySelector('b') : null;
    if (b) b.textContent = String(k === '' ? total : (counts[k] || 0));
  });
  var metas = { legacy: (legacy || []).length + ' 部 · 图不在库里' };
  shown.forEach(function (s) { metas['s:' + s.key] = cloudStoreMeta(s); });
  Array.prototype.forEach.call(box.querySelectorAll('[data-cloud-meta]'), function (el) {
    var k = el.getAttribute('data-cloud-meta') || '';
    if (Object.prototype.hasOwnProperty.call(metas, k)) el.textContent = metas[k];
  });
  var ob = box.querySelector ? box.querySelector('.libcloudonboard .cogrow b') : null;
  if (ob) ob.textContent = String(cloudImportables(shown).length);
}

function drawCloud(box) {
  var all = (_cloudData && _cloudData.stores) || [];
  var legacy = (_cloudData && _cloudData.legacy) || [];
  /* 「全部」只铺有内容的库，空库不占一整段高度；单独点某个空库标签时才显示空态。 */
  var live = all.filter(function (s) { return cloudStoreCount(s) > 0 || s.state === 'error'; });
  var shown = _cloudLib ? all.filter(function (s) { return s.key === _cloudLib; }) : live;
  var view = PREF.libView === 'card' ? 'card' : 'thumb';
  var hasLegacy = !_cloudLib && legacy.length > 0;
  var hasBody = !!(all.length && (shown.length || legacy.length));
  var hasOnboard = cloudImportables(shown).length > 0;
  var sig = view + '|' + (_cloudLib || '') + '|' + shown.map(function (s) {
    return s.key + ':' + (s.state === 'error' ? 'e' : ((s.books && s.books.length) ? 'b' : '0'))
      + ':' + (Number(s.backfillable) || 0);
  }).join(',') + '|' + (hasLegacy ? 'L' : '') + (hasOnboard ? 'o' : '');
  var groups = [];
  if (hasBody) {
    shown.forEach(function (s) {
      if (s.state === 'error' || !s.books || !s.books.length) return;
      groups.push({
        id: 's:' + s.key, items: s.books, store: s.key,
        htmlFn: function (b) { return view === 'card' ? cloudRow(b, s.key) : cloudCard(b, s.key); }
      });
    });
    if (hasLegacy) {
      groups.push({
        id: 'legacy', items: legacy, store: '',
        htmlFn: function (b) { return view === 'card' ? cloudRow(b, '') : cloudCard(b, ''); }
      });
    }
  }
  var patched = false;
  if (hasBody && groups.length && sig === _cloudLayoutSig) {
    var byGroup = {};
    var kids = box.children || box.childNodes || [];
    var gi;
    for (gi = 0; gi < kids.length; gi++) {
      var gid = kids[gi].getAttribute && kids[gi].getAttribute('data-cloud-group');
      if (gid) byGroup[gid] = kids[gi];
    }
    patched = groups.every(function (g) { return !!byGroup[g.id]; });
    if (patched) {
      groups.forEach(function (g) {
        patchCloudChildren(byGroup[g.id], g.items, function (b) { return b.id; }, g.htmlFn);
      });
    }
  }
  if (!patched) {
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
    _cloudLayoutSig = hasBody ? sig : '';
    if (hasBody && groups.length) {
      var stamp = {};
      var nk = box.children || box.childNodes || [];
      var si;
      for (si = 0; si < nk.length; si++) {
        var sgid = nk[si].getAttribute && nk[si].getAttribute('data-cloud-group');
        if (sgid) stamp[sgid] = nk[si];
      }
      groups.forEach(function (g) {
        var host = stamp[g.id];
        if (!host) return;
        var sigs = {};
        g.items.forEach(function (b) {
          var k = String(b.id);
          if (!Object.prototype.hasOwnProperty.call(sigs, k)) sigs[k] = g.htmlFn(b);
        });
        var ch = host.children || host.childNodes || [];
        for (var ci = 0; ci < ch.length; ci++) {
          var cid = ch[ci].getAttribute && ch[ci].getAttribute('data-cid');
          if (cid != null && Object.prototype.hasOwnProperty.call(sigs, String(cid))) {
            ch[ci].setAttribute('data-cloud-sig', sigs[String(cid)]);
          }
        }
      });
    }
  } else {
    syncCloudMeta(box, all, legacy, shown);
  }
  bindCloudOps(box);
  if (window.SEG && SEG.all) SEG.all();     /* 新画的 .seg 要重新挂观察者 + 摆 thumb */
  var cnt = get('libCount');
  if (cnt) {
    var c = cloudCounts(all);
    cnt.textContent = '云端 ' + c.books + ' 部 · 本机已有 ' + c.have + ' 部';
  }
  if (window.ANIM && ANIM.listIn && !patched) {
    ANIM.listIn(box, PREF.libView === 'card' ? '.cloudrow' : '.cloudcell');
  }
}

/** 删除状态 key：同一本书在同一库只允许一个后台删除任务。 */
function cloudDelKey(store, cid) {
  return String(store || '') + '|' + String(cid == null ? '' : cid);
}

/** 按钮文案：统一由活跃任务状态派生，不依赖旧闭包里的 DOM。 */
function cloudDelBtnText(job) {
  if (!job) return '删除';
  return '删除中 ' + (Number(job.done) || 0) + '/' + (Number(job.total) || 0);
}

function cloudDelBtnHtml(b, store) {
  var key = cloudDelKey(store, b.id);
  var job = _cloudDelJobs[key] || null;
  var label = job ? cloudDelBtnText(job) : '删除';
  return '<button class="ghost small danger cdel" type="button" data-cloudop="del"'
    + (job ? ' disabled' : '')
    + ' data-cid="' + escAttr(b.id) + '" data-store="' + escAttr(store) + '"'
    + ' data-title="' + escAttr(cloudTitle(b)) + '" data-missing="' + (b.missing ? '1' : '') + '"'
    + ' title="' + escAttr(job ? label : '从云端删掉这一本（本机文件不动）') + '">'
    + escText(label) + '</button>';
}

/** 合并一次状态轮询结果。纯函数：不碰 DOM，方便 Node 测试。 */
function cloudDelApplyStatus(job, st) {
  if (!job) return { keep: false, finished: false, status: null, gone: true };
  if (!st || st.ok === false) {
    return { keep: false, finished: false, status: null, gone: true, job: job };
  }
  var next = {
    taskId: job.taskId,
    cid: job.cid,
    store: job.store,
    label: job.label,
    done: Math.max(0, Number(st.done) || 0),
    total: Math.max(0, Number(st.total) || 0),
  };
  if (st.finished) return { keep: false, finished: true, status: st, job: next };
  return { keep: true, finished: false, status: st, job: next };
}

/** 收尾文案：全部成功才说「已从云端删除」；有失败说「部分删除失败（成功 X / 共 N）」。 */
function cloudDeleteVerdict(name, st) {
  var total = Math.max(0, Number(st && st.total) || 0);
  var done = Math.max(0, Number(st && st.done) || 0);
  var deleted = Math.max(0, Number(st && st.deleted) || 0);
  var failed = (st && st.failed != null)
    ? Math.max(0, Number(st.failed) || 0)
    : (st && Array.isArray(st.errors) ? st.errors.length : 0);
  var ok = !!(st && st.success === true && failed === 0);
  var errs = (st && Array.isArray(st.errors)) ? st.errors : [];
  if (!ok) {
    var succ = deleted > 0 ? deleted : Math.max(0, done - failed);
    return {
      ok: false,
      finished: true,
      text: '部分删除失败（成功 ' + succ + ' / 共 ' + total + '，已保留重试记录）',
      detail: errs.length ? ('原因：' + errs[0]) : '',
      refresh: true,
    };
  }
  var bits = [];
  if (deleted) bits.push('删掉 ' + deleted + ' 个对象');
  if (st.ledger) bits.push('清理 ' + st.ledger + ' 条书库记录');
  if (st.messages === false) bits.push('频道消息还在');
  var notes = (st && Array.isArray(st.notes)) ? st.notes.filter(Boolean) : [];
  var extra = notes.length ? '；' + notes.join('；') : '';
  return {
    ok: true,
    finished: true,
    text: '已从云端删除《' + (name || '') + '》'
      + (bits.length ? '：' + bits.join('，') : '') + extra,
    detail: '',
    refresh: true,
  };
}

function setCloudDelButtons(key) {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  var nodes = document.querySelectorAll('.cdel');
  Array.prototype.forEach.call(nodes, function (b) {
    if (cloudDelKey(b.getAttribute('data-store'), b.getAttribute('data-cid')) !== key) return;
    var job = _cloudDelJobs[key];
    if (job) {
      b.disabled = true;
      b.textContent = cloudDelBtnText(job);
      b.setAttribute('title', cloudDelBtnText(job));
    } else {
      b.disabled = false;
      b.textContent = '删除';
      b.setAttribute('title', '从云端删掉这一本（本机文件不动）');
    }
  });
}

function restoreCloudDelButtons() {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  var nodes = document.querySelectorAll('.cdel');
  Array.prototype.forEach.call(nodes, function (b) {
    var key = cloudDelKey(b.getAttribute('data-store'), b.getAttribute('data-cid'));
    var job = _cloudDelJobs[key];
    if (job) {
      b.disabled = true;
      b.textContent = cloudDelBtnText(job);
      b.setAttribute('title', cloudDelBtnText(job));
    } else {
      b.disabled = false;
      b.textContent = '删除';
      b.setAttribute('title', '从云端删掉这一本（本机文件不动）');
    }
  });
}

function ensureCloudDelPoll() {
  if (_cloudDelTimer) return;
  _cloudDelTimer = setInterval(function () {
    pollCloudDelJobs().catch(function () { });
  }, 700);
}

function stopCloudDelPollIfIdle() {
  if (Object.keys(_cloudDelJobs).length === 0 && _cloudDelTimer) {
    clearInterval(_cloudDelTimer);
    _cloudDelTimer = 0;
  }
}

/* 页面隐藏即暂停云端删除轮询；恢复可见且仍有任务才续上（收口仍为 stopCloudDelPollIfIdle） */
try {
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (_cloudDelTimer) { clearInterval(_cloudDelTimer); _cloudDelTimer = 0; }
    } else if (!_cloudDelTimer && Object.keys(_cloudDelJobs).length) {
      _cloudDelTimer = setInterval(function () { pollCloudDelJobs().catch(function () { }); }, 700);
    }
  });
} catch (e) { }

function handleCloudDelDone(key, job, st, goneReason) {
  delete _cloudDelJobs[key];
  var name = (job && job.label) || (job && job.cid) || '';
  if (st && st.finished) {
    var v = cloudDeleteVerdict(name, st);
    toast(v.text, v.ok ? 6000 : 8000);
    if (!v.ok && v.detail) toast(v.detail, 7000);
  } else {
    toast('删除任务查不到或已结束' + (goneReason ? '：' + goneReason : '') + '，请刷新查看', 6000);
  }
  restoreCloudDelButtons();
  stopCloudDelPollIfIdle();
  if (typeof LIB !== 'undefined' && LIB.cloudMode) {
    var box = (typeof document !== 'undefined' && document.getElementById)
      ? document.getElementById('libContent') : null;
    if (box) refreshAfterCloudDelete(box).catch(function () { });
  }
}

async function pollCloudDelJobs() {
  if (_cloudDelPollBusy) return;
  var keys = Object.keys(_cloudDelJobs);
  if (!keys.length) {
    stopCloudDelPollIfIdle();
    return;
  }
  _cloudDelPollBusy = true;
  try {
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var job = _cloudDelJobs[key];
      if (!job || !job.taskId) continue;
      var st = null;
      try {
        st = await api('/api/cloud/delete/status?id=' + encodeURIComponent(job.taskId));
        job._netFails = 0;
      } catch (e) {
        job._netFails = (Number(job._netFails) || 0) + 1;
        if (job._netFails >= 5) {
          handleCloudDelDone(key, job, null, '网络连续失败');
        }
        continue;
      }
      var res = cloudDelApplyStatus(job, st);
      if (!res.keep) {
        if (res.finished) {
          handleCloudDelDone(key, res.job || job, res.status, '');
        } else {
          handleCloudDelDone(key, job, null, (st && st.error) || '任务不存在或已清理');
        }
      } else {
        res.job._netFails = 0;
        _cloudDelJobs[key] = res.job;
        setCloudDelButtons(key);
      }
    }
  } finally {
    _cloudDelPollBusy = false;
  }
  stopCloudDelPollIfIdle();
}

/** 删完云端：云端清单与本机书库都要重画 —— 账本记录没了，本地那张卡也得消失。 */
async function refreshAfterCloudDelete(box) {
  /* 不清空 _cloudData：fresh=true 本来就会强制重拉；保留旧画面等新数据回来后原地 patch，避免闪一下加载态。 */
  try { if (typeof loadLibrary === 'function') await loadLibrary(true); } catch (e) { }
  try {
    if (typeof LIB !== 'undefined' && LIB.cloudMode) {
      await renderCloudList(mustGet('libContent'), true);
    }
  } catch (e) { }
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
    var isTg = !!(st && st.provider === 'telegram');
    var name = d.title || d.cid;
    var msg = d.missing
      ? '清掉《' + name + '》这条云端记录？\n\n账本里记着它，但桶里已经没有对象了 —— 只删记录，不动别的。'
      : (isS3
        ? '从云端删掉《' + name + '》？\n\n**桶里的图会一起删掉，删了找不回来。**\n本机文件不受影响。'
        : (isTg
          ? '从云端删掉《' + name + '》？\n\n频道里的图会一起删掉（早期没有记录消息 ID 的旧图删不掉，会留在频道里），删了找不回来。\n本机文件不受影响。'
          : '从云端删掉《' + name + '》？\n\n只清掉本机账本记录，本机文件不受影响。'));
    if (!await appConfirm(msg)) return;
    var delKey = cloudDelKey(d.store || '', cid);
    if (_cloudDelJobs[delKey]) {
      toast('这本已经在删除中了', 3200);
      return;
    }
    var job = {
      taskId: '', cid: cid, store: d.store || '', label: name, done: 0, total: 0
    };
    _cloudDelJobs[delKey] = job;
    setCloudDelButtons(delKey);
    var got = null;
    try {
      got = await post('/api/cloud/delete',
        { store: d.store || '', ids: [cid], keys: [], background: true });
    } catch (e) {
      got = { ok: false, error: (e && e.message) || String(e) };
    }
    if (!got || got.ok === false) {
      delete _cloudDelJobs[delKey];
      setCloudDelButtons(delKey);
      toast('没删成：' + ((got && got.errors && got.errors[0])
        || (got && got.error) || '接口没回话'), 6000);
      return;
    }
    if (!got.taskId) {
      delete _cloudDelJobs[delKey];
      var synVerdict = cloudDeleteVerdict(name, got);
      toast(synVerdict.text, synVerdict.ok ? 6000 : 8000);
      if (!synVerdict.ok && synVerdict.detail) toast(synVerdict.detail, 7000);
      if (box) return refreshAfterCloudDelete(box);
      return;
    }
    job.taskId = got.taskId;
    job.done = Number(got.done) || 0;
    job.total = Number(got.total) || 0;
    _cloudDelJobs[delKey] = job;
    setCloudDelButtons(delKey);
    toast(got.alreadyRunning
      ? '这本已经在删除中，继续显示进度'
      : '已开始后台删除《' + name + '》，可以继续做别的', 3600);
    ensureCloudDelPoll();
    return;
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

/* 纯状态函数导出（Node 测试用；浏览器下挂在 window 上不影响现有全局函数）。 */
if (typeof window !== 'undefined') {
  window.MHCLOUDLIST = {
    delKey: cloudDelKey,
    delBtnText: cloudDelBtnText,
    delApplyStatus: cloudDelApplyStatus,
    delVerdict: cloudDeleteVerdict,
  };
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    cloudDelKey: cloudDelKey,
    cloudDelBtnText: cloudDelBtnText,
    cloudDelApplyStatus: cloudDelApplyStatus,
    cloudDeleteVerdict: cloudDeleteVerdict,
    _jobs: function () { return _cloudDelJobs; },
  };
}
