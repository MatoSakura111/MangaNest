/** 下载与队列子模块：downloads.js（独立主标签 #tab-dl 的下载列表渲染与事件委托）。 */
window.MHQ_DOWNLOADS = function (C) {
  'use strict';

  C = C || {};

  function getEl(id) {
    try { return (typeof C.$ === 'function') ? C.$(id) : null; } catch (e) { return null; }
  }

  /* 直接调用项目唯一入口：转义 esc / 体积 fmtBytes / 提示 toast / 确认 appConfirm / 请求 post。
     此前这里自造了 escH/fmtB/showToast/askConfirm/postApi 五个平行 fallback 包装层，
     撞「禁平行包装层 / 五个唯一入口」红线，已删除，改直调核心入口（参数与返回/Promise 契约不变）。 */

  function setText(el, val) {
    if (el && el.textContent !== val) el.textContent = val;
  }

  function setHidden(el, hidden) {
    var h = !!hidden;
    if (el && el.hidden !== h) el.hidden = h;
  }

  var pendingBtDel = {};         // 已点删除、尚未到期的 BT 任务 hash：先隐藏，撤回即恢复
  var lastState = { manga: null, acts: null, online: null, anime: null };

  /* 块级整段写入（非列表块）。列表/卡片走 paintRows / paintCard 的按 key 局部更新。 */
  function paintBlock(name, id, html) {
    var prev = lastState[name];
    if (prev && prev.html === html) return;
    lastState[name] = { html: html };
    var el = getEl(id);
    if (el) el.innerHTML = html;
  }

  function blockKeys(rows) {
    var out = [];
    for (var i = 0; i < rows.length; i++) out.push(rows[i].key);
    return out.join('\u0001');
  }
  function rowsHtml(rows) {
    var out = '';
    for (var i = 0; i < rows.length; i++) out += rows[i].html;
    return out;
  }
  /* 只有具备子节点与选择器能力的真实/接近真实 DOM 才做局部更新；测试壳等简单元素退回整段 innerHTML。 */
  function canPatch(el) {
    return !!(el && typeof el.querySelector === 'function' && typeof el.querySelectorAll === 'function'
      && el.children && typeof el.children.length === 'number' && typeof el.removeChild === 'function');
  }
  function keyedChildren(el) {
    var out = [];
    var ch = el.children || [];
    for (var i = 0; i < ch.length; i++) {
      var c = ch[i];
      if (c && typeof c.getAttribute === 'function' && c.getAttribute('data-dl-key') != null) out.push(c);
    }
    return out;
  }
  function qOne(root, sel) {
    if (!root || typeof root.querySelector !== 'function') return null;
    try { return root.querySelector(sel); } catch (e) { return null; }
  }
  function qAll(root, sel) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try { return root.querySelectorAll(sel) || []; } catch (e) { return []; }
  }
  function setClass(node, cls) {
    if (node && node.className !== cls) node.className = cls;
  }
  function setAttr(node, name, val) {
    if (!node) return;
    if (val == null) {
      if (typeof node.removeAttribute === 'function' && typeof node.getAttribute === 'function'
        && node.getAttribute(name) != null) node.removeAttribute(name);
      return;
    }
    var v = String(val);
    if (typeof node.getAttribute === 'function' && node.getAttribute(name) === v) return;
    if (typeof node.setAttribute === 'function') node.setAttribute(name, v);
    else if (name === 'title') node.title = v;
  }
  function progHtml(pct) {
    return '<div class="dlh-prog"><div class="dlh-bar"><i style="width:' + pct + '%"></i></div>'
      + '<span class="dlh-pct">' + pct + '%</span></div>';
  }
  /* 行/卡片内的动作按钮以描述对象生成：结构相同则逐按钮原地改属性/文案，结构变了才换容器内容。 */
  function actBtn(key, cls, attrs, text) {
    return { key: key, cls: cls, attrs: attrs || {}, text: text || '' };
  }
  function actBtnHtml(b) {
    var h = '<button type="button" class="' + b.cls + '"';
    for (var k in b.attrs) {
      if (Object.prototype.hasOwnProperty.call(b.attrs, k)) h += ' ' + k + '="' + esc(b.attrs[k]) + '"';
    }
    return h + '>' + esc(b.text) + '</button>';
  }
  function actsHtml(list) {
    var out = '';
    for (var i = 0; i < (list || []).length; i++) out += actBtnHtml(list[i]);
    return out;
  }
  function actsSameShape(oldList, newList) {
    oldList = oldList || [];
    newList = newList || [];
    if (oldList.length !== newList.length) return false;
    for (var i = 0; i < oldList.length; i++) {
      if (oldList[i].key !== newList[i].key) return false;
    }
    return true;
  }
  function patchActs(actsEl, oldList, newList) {
    if (!actsEl || !actsSameShape(oldList, newList)) return false;
    var btns = qAll(actsEl, 'button');
    if (btns.length !== newList.length) return false;
    for (var i = 0; i < newList.length; i++) {
      var b = newList[i];
      var old = oldList[i];
      var node = btns[i];
      setClass(node, b.cls);
      if (node.disabled) node.disabled = false;
      for (var ok in old.attrs) {
        if (Object.prototype.hasOwnProperty.call(old.attrs, ok)
          && !Object.prototype.hasOwnProperty.call(b.attrs, ok)) setAttr(node, ok, null);
      }
      for (var nk in b.attrs) {
        if (Object.prototype.hasOwnProperty.call(b.attrs, nk)) setAttr(node, nk, b.attrs[nk]);
      }
      setText(node, b.text);
    }
    return true;
  }
  /* 行/卡片共用的内部 HTML：标题 + 徽标 + 动作 + 可选进度 + 副标题。 */
  function cardInner(d) {
    var html = '<div class="' + d.headCls + '">'
      + '<b' + (d.titleAttr != null ? ' title="' + esc(d.titleAttr) + '"' : '') + '>' + esc(d.titleText) + '</b>'
      + '<span class="' + d.badgeCls + '">' + esc(d.badgeText) + '</span>'
      + '<div class="dlh-row-acts">' + actsHtml(d.acts) + '</div></div>';
    if (d.hasProg) html += progHtml(d.pct);
    html += '<div class="dlh-sub2"' + (d.subTitle ? ' title="' + esc(d.subTitle) + '"' : '') + '>' + esc(d.subText) + '</div>';
    return html;
  }
  function rowHtml(d) {
    return '<div class="' + d.cls + '" data-dl-key="' + esc(d.key) + '">' + cardInner(d) + '</div>';
  }
  function patchProg(progEl, d) {
    if (!progEl) return false;
    var bar = qOne(progEl, 'i');
    var w = d.pct + '%';
    if (bar) {
      if (bar.style && bar.style.width !== w) bar.style.width = w;
      else if (!bar.style) setAttr(bar, 'style', 'width:' + w);
    }
    setText(qOne(progEl, '.dlh-pct'), w);
    return true;
  }
  /* 就地改卡片字段；返回 false 表示结构对不上需要调用方整段重建。 */
  function patchCardFields(root, d, oldD) {
    var head = qOne(root, '.' + d.headCls);
    if (!head) return false;
    var b = qOne(head, 'b');
    if (b) {
      setText(b, d.titleText);
      if (d.titleAttr != null) setAttr(b, 'title', d.titleAttr);
    }
    var badge = qOne(head, '.dlh-badge');
    if (!badge) return false;
    setClass(badge, d.badgeCls);
    setText(badge, d.badgeText);
    var actsEl = qOne(head, '.dlh-row-acts');
    if (!actsEl) return false;
    if (!patchActs(actsEl, oldD.acts, d.acts)) actsEl.innerHTML = actsHtml(d.acts);
    if (d.hasProg) {
      if (!patchProg(qOne(root, '.dlh-prog'), d)) return false;
    }
    var sub = qOne(root, '.dlh-sub2');
    if (!sub) return false;
    setAttr(sub, 'title', d.subTitle || null);
    setText(sub, d.subText);
    return true;
  }
  function patchRow(rowEl, d, oldD) {
    setClass(rowEl, d.cls);
    if (d.hasProg !== oldD.hasProg) {
      rowEl.innerHTML = d.inner;
      return true;
    }
    return patchCardFields(rowEl, d, oldD);
  }
  /* 列表块：key 序列不变且能拿到对应行节点时逐行局部更新；新增/删除/重排/筛选切换才整块重写。 */
  function paintRows(name, id, rows) {
    var el = getEl(id);
    var html = rowsHtml(rows);
    var keys = blockKeys(rows);
    var prev = lastState[name];
    if (prev && prev.html === html) return;
    if (prev && prev.keys === keys && canPatch(el)) {
      var rowEls = keyedChildren(el);
      if (rowEls.length === rows.length) {
        var sameKeys = true;
        for (var i = 0; i < rows.length; i++) {
          if (rowEls[i].getAttribute('data-dl-key') !== rows[i].key) { sameKeys = false; break; }
        }
        if (sameKeys) {
          var ok = true;
          for (var j = 0; j < rows.length; j++) {
            if (rows[j].html === prev.rows[j].html) continue;
            if (!patchRow(rowEls[j], rows[j], prev.rows[j])) { ok = false; break; }
          }
          if (ok) {
            lastState[name] = { html: html, keys: keys, rows: rows };
            return;
          }
        }
      }
    }
    lastState[name] = { html: html, keys: keys, rows: rows };
    if (el) el.innerHTML = html;
  }
  /* 在线批次单卡：进度/状态文案变化原地改；结构（进度条出现/消失、按钮结构）变化整卡重写。 */
  function paintCard(id, d) {
    var el = getEl(id);
    var html = d ? d.html : '';
    var prev = lastState.online;
    if (prev && prev.html === html) return;
    if (prev && prev.card && d && canPatch(el) && d.hasProg === prev.card.hasProg
        && patchCardFields(el, d, prev.card)) {
      lastState.online = { html: html, card: d };
      return;
    }
    lastState.online = { html: html, card: d || null };
    if (el) el.innerHTML = html;
  }

  var DL_TEXT = { pending: '排队中', running: '正在下载', done: '已完成',
    error: '失败', cancelled: '已取消' };
  var BT_STATE = { initializing: '准备中', live: '下载中', paused: '已暂停',
    error: '出错' };
  var RUN_TEXT = { listing: '读取章节中', downloading: '正在下载', finishing: '正在打包',
    paused: '已暂停', done: '已完成', error: '失败', cancelled: '已取消' };

  function readUploads() {
    try {
      if (typeof queueItems !== 'undefined' && queueItems) return queueItems;
    } catch (e) { /* 未初始化 */ }
    return [];
  }

  function dlItems(globalName) {
    try {
      var a = (window[globalName] && window[globalName].items) || [];
      return (a && typeof a.filter === 'function') ? a : [];
    } catch (e) { return []; }
  }
  function mangaAll() { return dlItems('MHDL'); }
  function rawAni() { return dlItems('ANIDL'); }

  function revealPath(p) {
    post('/api/reveal', { path: p }).then(function (r) {
      if (r && r.ok === false) toast('打开失败：' + (r.error || ''), 3600, true);
    }).catch(function (e) {
      toast('打开失败：' + ((e && e.message) || e), 3600, true);
    });
  }

  function onlineRun() {
    try {
      if (window.ONLINE && typeof window.ONLINE.downloadRun === 'function') {
        return window.ONLINE.downloadRun();
      }
    } catch (e) { /* 在线模块未加载 */ }
    return null;
  }

  function bucketOf(st, doneFlag) {
    if (doneFlag || st === 'done' || st === 'skipped') return 'done';
    if (st === 'error' || st === 'cancelled') return 'error';
    return 'live';
  }

  function btBucket(t) {
    if (t && t.done) return 'done';
    if (t && t.state === 'error') return 'error';
    return 'live';
  }

  function runBucket(run) {
    var s = run && run.status;
    if (s === 'done') return 'done';
    if (s === 'error' || s === 'cancelled') return 'error';
    return 'live';
  }

  function orderRows(list, bucketFn, filterVal) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var b = bucketFn(item);
      if (filterVal !== 'all' && filterVal !== b) continue;
      out.push({ item: item, b: b, i: i });
    }
    var rank = { live: 0, error: 1, done: 2 };
    out.sort(function (a, c) { return (rank[a.b] - rank[c.b]) || (a.i - c.i); });
    return out;
  }

  function mangaPct(it) {
    if (it.status === 'done') return 100;
    var n = Number(it.pages) || 0;
    if (n > 0) {
      var d = Number(it.done) || 0;
      return Math.max(0, Math.min(100, Math.round(d / n * 100)));
    }
    return 0;
  }

  function mangaRow(it, bucket, key) {
    it = it || {};
    var pct = mangaPct(it);
    var statusText = DL_TEXT[it.status] || it.status || '';
    var pages = Number(it.pages) || 0;
    var done = Number(it.done) || 0;
    var fmtName = !it.format ? '' : (it.format === 'folder' ? '目录' : String(it.format).toUpperCase());
    var meta = (fmtName ? fmtName + ' · ' : '')
      + (pages > 0 ? done + '/' + pages + ' 页' : '')
      + (it.error ? ' · ' + it.error : '');
    if (!meta) meta = statusText;
    var out = it.out || '';
    var acts = [];
    if (out) {
      acts.push(actBtn('open-path', 'ghost small', { 'data-dl-act': 'open-path', 'data-path': out }, '打开位置'));
    }
    var d = {
      key: key, cls: 'dlh-row' + (bucket === 'error' ? ' is-error' : ''), headCls: 'dlh-row-t',
      titleText: it.title || '未命名', titleAttr: it.title || '',
      badgeCls: 'dlh-badge ' + bucket, badgeText: statusText,
      acts: acts, hasProg: bucket !== 'done', pct: pct,
      subTitle: out, subText: meta
    };
    d.html = rowHtml(d);
    d.inner = cardInner(d);
    return d;
  }

  function btLine(t) {
    if (t.done) return '已完成 · ' + fmtBytes(t.size);
    var bits = [];
    if (t.speed) bits.push(fmtBytes(t.speed) + '/s');
    else bits.push(BT_STATE[t.state] || '等引擎调度');
    if ((t.engine || '') !== 'librqbit') {
      bits.push('做种 ' + (Number(t.seeds) || 0) + '/' + (Number(t.swarm) || 0));
      if (Number(t.availability) > 0) {
        bits.push('可用性 ' + Number(t.availability).toFixed(2));
      }
    }
    if (Number(t.left) > 0) bits.push('剩余 ' + fmtBytes(t.left));
    return bits.join(' · ');
  }

  function animeRow(t, key) {
    t = t || {};
    var bucket = btBucket(t);
    var pct = Math.max(0, Math.min(100, Math.round((Number(t.progress) || 0) * 100)));
    var stuck = !t.done && !Number(t.speed)
      && (t.engine || '') !== 'librqbit' && !Number(t.seeds);
    var badgeText;
    if (t.done) badgeText = '已完成';
    else if (t.state === 'error') badgeText = '出错';
    else badgeText = BT_STATE[t.state] || '等引擎调度';
    var path = t.path || '';
    var acts = [];
    if (path) {
      acts.push(actBtn('open-path', 'ghost small', { 'data-dl-act': 'open-path', 'data-path': path }, '打开目录'));
    }
    if (!t.done) {
      var paused = t.state === 'paused';
      acts.push(actBtn('btps', 'ghost small btps', {
        'data-btps': t.hash || '', 'data-paused': paused ? '1' : '0',
        title: '暂停或继续（已下字节保留）'
      }, paused ? '继续' : '暂停'));
    }
    acts.push(actBtn('btdel', 'ghost small danger-act btdel', {
      'data-btdel': t.hash || '', title: '删除任务（含已下载文件）'
    }, '删除'));
    var cls = 'dlh-row dl-bt' + (stuck ? ' is-stall' : '') + (bucket === 'error' ? ' is-error' : '');
    var d = {
      key: key, cls: cls, headCls: 'dlh-row-t',
      titleText: t.name || '', titleAttr: t.name || '',
      badgeCls: 'dlh-badge ' + bucket, badgeText: badgeText,
      acts: acts, hasProg: !t.done, pct: pct,
      subTitle: path, subText: btLine(t)
    };
    d.html = rowHtml(d);
    d.inner = cardInner(d);
    return d;
  }

  function onlinePct(run) {
    var n = Number(run.pageTotal) || 0;
    var d = Number(run.pageDone) || 0;
    if (!(n > 0)) {
      n = Number(run.chapterTotal) || 0;
      d = Number(run.chapterIndex) || 0;
    }
    if (!(n > 0)) return 0;
    return Math.max(0, Math.min(100, Math.round(d / n * 100)));
  }

  function onlineCard(run, bucket) {
    var title = run.comicTitle || run.title || '在线漫画下载';
    var statusText = RUN_TEXT[run.status] || run.status || '';
    var pct = onlinePct(run);
    var bits = [];
    if (run.curChapter) bits.push(String(run.curChapter));
    if (Number(run.chapterTotal) > 0) {
      bits.push('第 ' + (Number(run.chapterIndex) || 0) + '/' + Number(run.chapterTotal) + ' 话');
    }
    if (Number(run.pageTotal) > 0) {
      bits.push('本话 ' + (Number(run.pageDone) || 0) + '/' + Number(run.pageTotal) + ' 页');
    }
    if (run.lastMsg) bits.push(String(run.lastMsg));
    var acts = [];
    if (bucket === 'live') {
      if (run.status === 'paused') {
        acts.push(actBtn('online-resume', 'ghost small', { 'data-dl-act': 'online-resume' }, '继续下载'));
      }
      acts.push(actBtn('online-cancel', 'ghost small', { 'data-dl-act': 'online-cancel' }, '取消批次'));
    }
    var d = {
      key: 'online', headCls: 'dlh-onl-h',
      titleText: title, titleAttr: null,
      badgeCls: 'dlh-badge ' + bucket, badgeText: statusText,
      acts: acts, hasProg: bucket !== 'done', pct: pct,
      subTitle: '', subText: bits.join(' · ')
    };
    d.html = cardInner(d);
    return d;
  }

  /* 单块内行 key：优先稳定标识（id/hash），缺省退回标题/序号，并保证块内唯一。 */
  function rowKey(prefix, id, fallback, i) {
    var raw = (id !== undefined && id !== null && String(id) !== '') ? String(id) : '';
    if (!raw) raw = (fallback !== undefined && fallback !== null && String(fallback) !== '') ? String(fallback) : ('#' + i);
    return prefix + raw;
  }
  function uniqueKey(seen, key, i) {
    var k = key;
    if (seen[k]) k = key + '~' + i;
    seen[k] = 1;
    return k;
  }

  function render() {
    var rawManga = mangaAll();
    var rawBtAll = rawAni();
    var aniVisible = rawBtAll.filter(function (t) { return t && !pendingBtDel[t.hash]; });
    var filterVal = 'all';
    try {
      if (typeof C.getFilter === 'function') filterVal = C.getFilter() || 'all';
    } catch (e) { filterVal = 'all'; }

    var mhdlRunning = false;
    var dest = '';
    try {
      mhdlRunning = !!(window.MHDL && window.MHDL.running);
      dest = (window.MHDL && window.MHDL.dest) || '';
    } catch (e) { /* 模块未加载 */ }

    /* ---------- 漫画本地下载 ---------- */
    var mangaOrder = orderRows(rawManga, function (it) {
      return bucketOf(it && it.status);
    }, filterVal);
    var seenManga = {};
    var mangaRows = mangaOrder.map(function (row, idx) {
      var it = row.item;
      var key = uniqueKey(seenManga, rowKey('m:', it && it.id, it && it.title, row.i), idx);
      return mangaRow(it, row.b, key);
    });
    var mangaHtml = rowsHtml(mangaRows);
    paintRows('manga', 'dlMangaList', mangaRows);

    var actsBlockHtml = '';
    if (mhdlRunning) {
      actsBlockHtml += '<button type="button" class="ghost small" data-dl-act="manga-stop">停止下载</button>';
    }
    var canClear = false;
    for (var i = 0; i < rawManga.length; i++) {
      var ms = rawManga[i] && rawManga[i].status;
      if (ms === 'done' || ms === 'error' || ms === 'cancelled') { canClear = true; break; }
    }
    if (canClear) {
      actsBlockHtml += '<button type="button" class="ghost small" data-dl-act="manga-clear">清除</button>';
    }
    paintBlock('acts', 'dlMangaActs', actsBlockHtml);

    var destEl = getEl('dlMangaDest');
    var destPathEl = getEl('dlMangaDestPath');
    if (dest) {
      setHidden(destEl, false);
      if (destPathEl) {
        setText(destPathEl, dest);
        if (destPathEl.title !== dest) destPathEl.title = dest;
      }
    } else {
      setHidden(destEl, true);
    }

    /* ---------- 在线漫画批次 ---------- */
    var run = onlineRun();
    var runActive = !!(run && run.status && run.status !== 'idle');
    var rBucket = runActive ? runBucket(run) : '';
    var onlineShow = runActive && (filterVal === 'all' || filterVal === rBucket);
    var onlineBox = getEl('dlOnlineBox');
    setHidden(onlineBox, !onlineShow);
    paintCard('dlOnlineBox', onlineShow ? onlineCard(run, rBucket) : null);

    /* ---------- 动画 BT 下载 ---------- */
    var animeOrder = orderRows(aniVisible, btBucket, filterVal);
    var seenBt = {};
    var animeRows = animeOrder.map(function (row, idx) {
      var t = row.item;
      var key = uniqueKey(seenBt, rowKey('b:', t && t.hash, t && t.name, row.i), idx);
      return animeRow(t, key);
    });
    var animeHtml = rowsHtml(animeRows);
    paintRows('anime', 'dlAnimeList', animeRows);

    /* ---------- 计数、空态、目的地 ---------- */
    setText(getEl('dlMangaCount'), String(rawManga.length));
    var mangaEmpty = (mangaHtml === '' && !onlineShow);
    setHidden(getEl('dlMangaEmpty'), !mangaEmpty);
    if (mangaEmpty) {
      var mState = null;
      try { mState = window.MHDL || null; } catch (e) { mState = null; }
      var mangaEmptyHtml;
      if (!mState || mState.__loading) {
        mangaEmptyHtml = window.MHUI.loading('正在读取下载任务…');
      } else if (mState.__failed) {
        mangaEmptyHtml = window.MHUI.empty({
          state: 'error', icon: 'info', title: '下载状态读取失败',
          desc: mState.__error || '无法连接本地服务，请稍后再试',
          action: { label: '重试', cls: 'ghost small', attrs: 'data-dl-act="retry-status"' }
        });
      } else if ((rawManga.length > 0 || runActive) && filterVal !== 'all') {
        mangaEmptyHtml = window.MHUI.empty({
          icon: 'funnel', title: '当前筛选下没有任务',
          desc: '换个筛选条件查看其它漫画下载任务',
          action: { label: '查看全部任务', cls: 'ghost small', attrs: 'data-dl-act="clear-filter"' }
        });
      } else {
        mangaEmptyHtml = window.MHUI.empty({
          icon: 'download', title: '暂无漫画下载',
          desc: '从书库或在线源发起的漫画下载会集中显示在这里',
          action: { label: '打开下载设置', cls: 'ghost small', attrs: 'data-dl-act="open-settings"' }
        });
      }
      paintBlock('mangaEmpty', 'dlMangaEmpty', mangaEmptyHtml);
    }

    setText(getEl('dlAnimeCount'), String(aniVisible.length));
    setHidden(getEl('dlAnimeEmpty'), !(animeHtml === ''));
    if (animeHtml === '') {
      var animeEmptyHtml = (aniVisible.length > 0 && filterVal !== 'all')
        ? window.MHUI.empty({
          icon: 'funnel', title: '当前筛选下没有任务',
          desc: '换个筛选条件查看其它动画下载任务',
          action: { label: '查看全部任务', cls: 'ghost small', attrs: 'data-dl-act="clear-filter"' }
        })
        : window.MHUI.empty({
          icon: 'play', title: '暂无动画下载',
          desc: '在动画详情或发现页添加的 BT 任务会集中显示在这里',
          action: { label: '去动画库', cls: 'ghost small', attrs: 'data-dl-act="go-anime"' }
        });
      paintBlock('animeEmpty', 'dlAnimeEmpty', animeEmptyHtml);
    }

    /* ---------- 全局汇总 ---------- */
    if (typeof C.onSummary === 'function') {
      var live = 0, done = 0, error = 0;
      function tally(list, bucketFn) {
        for (var j = 0; j < list.length; j++) {
          var b = bucketFn(list[j]);
          if (b === 'live') live++; else if (b === 'done') done++; else error++;
        }
      }
      tally(rawManga, function (it) { return bucketOf(it && it.status); });
      tally(aniVisible, btBucket);
      tally(readUploads(), function (it) { return bucketOf(it && it.status); });
      try { C.onSummary({ live: live, done: done, error: error }); } catch (e) { /* 忽略汇总失败 */ }
    }
  }

  function onClick(ev) {
    if (!ev) return;
    var target = ev.target;
    function closest(sel) {
      if (target && typeof target.closest === 'function') return target.closest(sel);
      return null;
    }

    /* 1) 暂停 / 继续 BT 任务 */
    var ps = closest('[data-btps]');
    if (ps) {
      ev.preventDefault();
      ev.stopPropagation();
      var ph = ps.getAttribute('data-btps') || '';
      if (!ph) return;
      var to = ps.getAttribute('data-paused') !== '1';
      var failPause = function (msg) {
        ps.disabled = false;
        toast('没切过来：' + msg, 4200, true);
      };
      ps.disabled = true;
      post('/api/anime/task/pause', { hash: ph, paused: to }).then(function (r) {
        if (!r || r.ok === false) { failPause((r && r.error) || '未知原因'); return; }
        ps.disabled = false;
        try {
          var arr = (window.ANIDL && window.ANIDL.items) || [];
          for (var k = 0; k < arr.length; k++) {
            if (arr[k] && String(arr[k].hash) === String(ph)) {
              arr[k].state = to ? 'paused' : 'live';
              if (to) arr[k].speed = 0;
            }
          }
          if (window.ANIDL) {
            window.ANIDL._at = 0;
            if (typeof window.ANIDL.poll === 'function') window.ANIDL.poll();
          }
        } catch (e) { }
        render();
      }).catch(function (e) {
        failPause((e && e.message) || e);
      });
      return;
    }

    /* 2) 删除 BT 任务（支持撤回） */
    var b = closest('[data-btdel]');
    if (b) {
      ev.preventDefault();
      ev.stopPropagation();
      var h = b.getAttribute('data-btdel') || '';
      if (!h) return;
      var task = rawAni().filter(function (t) {
        return t && String(t.hash) === String(h);
      })[0] || {};
      var taskName = task.name || h;
      var btDelFail = function (msg) {
        b.disabled = false;
        delete pendingBtDel[h];
        render();
        toast('任务没删掉：' + msg, 4800, true);
      };
      var runRemove = function (quiet) {
        b.disabled = true;
        post('/api/anime/task/remove', { hash: h, files: true }).then(function (r) {
          if (!r || r.ok === false) { btDelFail((r && r.error) || '未知原因'); return; }
          delete pendingBtDel[h];
          if (!quiet) toast('任务已删除（含已下载文件）', 3600);
          render();
          try {
            if (window.ANIDL && typeof window.ANIDL.poll === 'function') window.ANIDL.poll();
          } catch (e) { /* 引擎未就绪 */ }
          try {
            if (typeof window.ANI_RELOAD === 'function') window.ANI_RELOAD();
          } catch (e) { /* 未加载 */ }
        }).catch(function (e) { btDelFail((e && e.message) || e); });
      };
      if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
        pendingBtDel[h] = 1;
        render();
        window.MHUNDO.defer({
          msg: '已删除下载任务《' + taskName + '》',
          run: function () { return runRemove(true); },
          cancel: function () {
            delete pendingBtDel[h];
            render();
          }
        });
        return;
      }
      Promise.resolve(appConfirm('删除这个下载任务？\n'
        + '· 停止并从下载引擎移除任务\n'
        + '· **已经下到一半的文件也一起删掉**（不进回收站）')).then(function (yes) {
        if (!yes) return;
        pendingBtDel[h] = 1;
        render();
        runRemove();
      });
      return;
    }

    /* 3) 各数据块动作 */
    var el = closest('[data-dl-act]');
    if (!el) return;
    var act = el.getAttribute('data-dl-act') || '';

    if (act === 'clear-filter') {
      if (window.MHDLPAGE && typeof window.MHDLPAGE.setFilter === 'function') window.MHDLPAGE.setFilter('all');
      return;
    }
    if (act === 'retry-status') {
      if (window.MHDLPAGE && typeof window.MHDLPAGE.refresh === 'function') window.MHDLPAGE.refresh();
      return;
    }
    if (act === 'open-settings') {
      if (typeof window.gotoTab === 'function') window.gotoTab('set', { animate: true });
      return;
    }
    if (act === 'go-anime') {
      if (typeof window.gotoTab === 'function') window.gotoTab('anime', { animate: true });
      return;
    }
    if (act === 'go-lib') {
      if (typeof window.gotoTab === 'function') window.gotoTab('lib', { animate: true });
      return;
    }

    if (act === 'open-path' || act === 'open-dest') {
      var rp = '';
      if (act === 'open-path') rp = el.getAttribute('data-path') || '';
      else { try { rp = (window.MHDL && window.MHDL.dest) || ''; } catch (e) { rp = ''; } }
      if (rp) revealPath(rp);
      return;
    }

    if (act === 'manga-stop') {
      post('/api/download/cancel', {}).then(function (r) {
        toast((r && r.message) || '正在停止…', 4000);
      }).catch(function () {
        toast('停止失败：后端没响应', 4000, true);
      });
      return;
    }

    if (act === 'manga-clear') {
      post('/api/download/clear', {}).then(function (r) {
        if (r && r.download) {
          window.MHDL = window.MHDL || {};
          window.MHDL.items = r.download.items || [];
          window.MHDL.running = !!r.download.running;
        }
        lastState.manga = null;
        lastState.acts = null;
        render();
        if (typeof C.ensureTick === 'function') C.ensureTick();
      }).catch(function (e) {
        toast('清除失败：' + ((e && e.message) || e), 4000, true);
      });
      return;
    }

    if (act === 'online-cancel' || act === 'online-resume') {
      var ofn = act === 'online-cancel' ? 'cancelDownload' : 'resumeDownload';
      try {
        if (window.ONLINE && typeof window.ONLINE[ofn] === 'function') window.ONLINE[ofn]();
      } catch (e) { /* 在线模块未就绪 */ }
      render();
      return;
    }
  }

  if (C.root && typeof C.root.addEventListener === 'function') {
    C.root.addEventListener('click', onClick, false);
  }

  function sources() {
    return {
      scope: 'all-downloads',
      uploads: readUploads().slice(),
      downloads: mangaAll().slice(),
      bt: rawAni().slice()
    };
  }

  function isActive() {
    try {
      if (window.MHDL && window.MHDL.running) return true;
    } catch (e) { /* 未加载 */ }
    var items = mangaAll();
    for (var i = 0; i < items.length; i++) {
      var s = items[i] && items[i].status;
      if (s === 'pending' || s === 'running') return true;
    }
    var bt = rawAni();
    for (var j = 0; j < bt.length; j++) {
      var t = bt[j];
      if (t && !t.done && t.state !== 'error' && !pendingBtDel[t.hash]) return true;
    }
    var run = onlineRun();
    var rs = run && run.status;
    if (rs === 'listing' || rs === 'downloading' || rs === 'finishing') return true;
    return false;
  }

  window.syncDownloadUI = function () {
    render();
    if (typeof C.ensureTick === 'function') C.ensureTick();
  };

  render();

  return {
    render: render,
    sources: sources,
    isActive: isActive,
    refresh: function () { render(); }
  };
};
