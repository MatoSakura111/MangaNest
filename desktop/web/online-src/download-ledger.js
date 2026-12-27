/** 在线下载子模块：download-ledger.js — 追新账本：章节判重、订阅读写、详情页自动追新绑定与手动记录。 */
window.MHONLINE_DL_LEDGER = function (O, D) {
  'use strict';

  /* 跨子模块依赖：由入口在全部子模块挂到 D 后统一接线（见 download.js）。 */
  var AUTO, chapterKey, chapterListOf, chapterSortNo, isWebClient, joinPath, manualAutoCheck, normNo, parseChapterNo, setAutoStatus;

  /* ---------------- 追新账本（C2） ---------------- */
  function todayKey() {
    var d = new Date();
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
  }

  function isChapterDownloaded(sub, ch) {
    var chs = (sub && sub.chapters) || {};
    var key = ch && ch.id != null ? String(ch.id) : '';
    if (key && chs[key]) return true;
    var wantNo = ch && ch.no != null ? normNo(ch.no) : parseChapterNo(ch && ch.title, null);
    if (wantNo == null) return false;
    for (var k in chs) {
      if (!Object.prototype.hasOwnProperty.call(chs, k)) continue;
      var rec = chs[k] || {};
      var recNo = rec.no != null ? normNo(rec.no) : parseChapterNo(rec.title, null);
      if (recNo != null && normNo(recNo) === normNo(wantNo)) return true;
    }
    return false;
  }

  function filterNewChapters(sub, chapters, existingByIndex) {
    var out = [];
    (chapters || []).forEach(function (c) {
      if (isChapterDownloaded(sub, c)) return;
      if (existingByIndex && existingByIndex[String(c.index)]) return;
      out.push(c);
    });
    out.sort(function (a, b) {
      return chapterSortNo(a) - chapterSortNo(b) || Number(a.index) - Number(b.index);
    });
    return out;
  }

  async function loadSubsDoc() {
    var r = await api('/api/online/dl/subs');
    var doc = (r && r.doc) || {};
    if (!Array.isArray(doc.subs)) doc.subs = [];
    if (!doc.version) doc.version = 1;
    return doc;
  }

  async function saveSub(sub) {
    var r = await post('/api/online/dl/subs', { sub: sub });
    if (r && r.ok === false) throw new Error(r.error || '保存追新账本失败');
    return sub;
  }

  function findSub(doc, id) {
    return (doc.subs || []).filter(function (s) { return String(s.id) === String(id); })[0] || null;
  }

  async function loadChannelTarget() {
    try {
      var d = await api('/api/channels');
      var rows = (d && d.channels) || [];
      var def = String((d && d.defaultKey) || '');
      var row = rows.filter(function (c) { return String(c.key) === def; })[0] || rows[0] || null;
      return {
        key: def || (row && row.key) || '',
        name: (row && (row.label || row.name || row.key)) || def || '',
        workersBase: (row && row.workersBase) || '',
        rows: rows,
      };
    } catch (e) {
      return { key: '', name: '', workersBase: '', rows: [] };
    }
  }

  function channelTargetText(info, pinnedKey) {
    var rows = (info && info.rows) || [];
    var k = String(pinnedKey || (info && info.key) || '');
    var row = rows.filter(function (c) { return String(c.key) === k; })[0] || null;
    var name = (row && (row.label || row.name || row.key)) || k || '默认库';
    var tg = !row || row.provider !== 's3';
    var note = '';
    if (tg) note = (row && row.workersBase) ? '（已配阅读页 Worker，会生成阅读页）' : '（未配阅读页 Worker，只传图不生成阅读页）';
    return '传至库：' + name + note;
  }

  async function ensureSubFromDetail(detail, comicId) {
    var srcKey = O.S.cur;
    var id = String(srcKey) + ':' + String(comicId);
    var doc = await loadSubsDoc();
    var sub = findSub(doc, id);
    var chapters = chapterListOf(detail);
    var res = await post('/api/online/dl/check', {
      source: srcKey,
      comicTitle: detail.title || '未命名',
      chapters: chapters.map(function (c) {
        return { id: c.id == null ? '' : c.id, title: c.title, index: c.index, chapterNo: c.no != null ? c.no : '' };
      }),
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '检查下载目录失败');
    if (!sub) {
      sub = {
        id: id,
        sourceId: String(srcKey),
        comicId: String(comicId),
        title: detail.title || '未命名',
        destDir: res.dir || '',
        autoDl: false,
        autoCloud: false,
        storeKey: '',
        makeLink: true,
        chapters: {},
      };
    }
    if (!sub.destDir && res.dir) sub.destDir = res.dir;
    sub.chapters = sub.chapters || {};
    (res.chapters || []).forEach(function (r) {
      if (!r.exists) return;
      var key = String(r.id == null || r.id === '' ? ('no-' + (r.chapterNo != null ? r.chapterNo : r.index)) : r.id);
      if (!sub.chapters[key]) {
        sub.chapters[key] = {
          title: r.title || ('第 ' + r.index + ' 话'),
          no: r.chapterNo != null ? normNo(r.chapterNo) : parseChapterNo(r.title, null),
          zip: joinPath(res.dir || sub.destDir || '', r.name),
          doneAt: Math.floor(Date.now() / 1000),
        };
      }
    });
    if (!sub.storeKey) {
      var info = await loadChannelTarget();
      if (info.key) sub.storeKey = info.key;
    }
    return { doc: doc, sub: sub };
  }

  async function bindDetailAuto(cid, detail) {
    if (isWebClient()) return;
    var tgl = document.getElementById('onAutoTgl');
    var cloud = document.getElementById('onAutoCloud');
    var nowBtn = document.getElementById('onAutoNow');
    var cloudTxt = document.getElementById('onAutoCloudTxt');
    if (!tgl || !cloud) return;
    var subId = String(O.S.cur) + ':' + String(cid);
    var chanInfo = await loadChannelTarget();
    var refresh = async function () {
      try {
        var doc = await loadSubsDoc();
        var sub = findSub(doc, subId);
        tgl.classList.toggle('on', !!(sub && sub.autoDl));
        cloud.checked = !!(sub && sub.autoCloud);
        if (cloudTxt) cloudTxt.textContent = channelTargetText(chanInfo, sub && sub.storeKey);
        var n = sub && sub.chapters ? Object.keys(sub.chapters).length : 0;
        var err = AUTO.lastErrorBySub[subId] || '';
        setAutoStatus(err ? ('最近错误：' + err) : (sub && sub.autoDl ? ('已开启 · 已记录 ' + n + ' 话') : (n ? ('已记录 ' + n + ' 话（未开启自动追新）') : '')));
      } catch (e) { setAutoStatus(''); }
    };
    tgl.onclick = async function () {
      try {
        var pair = await ensureSubFromDetail(detail, cid);
        pair.sub.autoDl = !pair.sub.autoDl;
        await saveSub(pair.sub);
        tgl.classList.toggle('on', !!pair.sub.autoDl);
        await refresh();
        toast(pair.sub.autoDl ? '已开启自动追新（每天最多自动检查一次）' : '已关闭自动追新', 3200);
      } catch (e) { toast('自动追新设置失败：' + ((e && e.message) || e), 4500); }
    };
    cloud.onchange = async function () {
      try {
        chanInfo = await loadChannelTarget();
        var pair = await ensureSubFromDetail(detail, cid);
        if (!pair.sub.storeKey && chanInfo.key) pair.sub.storeKey = chanInfo.key;
        pair.sub.autoCloud = !!cloud.checked;
        await saveSub(pair.sub);
        if (cloud.checked) {
          var row = (chanInfo.rows || []).filter(function (c) { return String(c.key) === String(pair.sub.storeKey); })[0];
          var isTg = !row || row.provider !== 's3';
          if (isTg && !(row && row.workersBase)) {
            toast('已开启自动传云：当前库未配置阅读页 Worker 地址，图会传入库但不会生成 Telegraph 阅读页', 6500);
          } else {
            toast('已开启自动传云：' + channelTargetText(chanInfo, pair.sub.storeKey), 4200);
          }
        }
        await refresh();
      } catch (e) {
        cloud.checked = !cloud.checked;
        toast('保存失败：' + ((e && e.message) || e), 4500);
      }
    };
    if (nowBtn) nowBtn.onclick = function () { manualAutoCheck(); };
    await refresh();
  }

  async function recordManualDownload(ctx, okList) {
    var id = String(ctx.source) + ':' + String(ctx.comicId);
    var doc = await loadSubsDoc();
    var sub = findSub(doc, id);
    var isNew = !sub;
    if (!sub) {
      sub = {
        id: id,
        sourceId: String(ctx.source),
        comicId: String(ctx.comicId),
        title: ctx.comicTitle || '未命名',
        destDir: ctx.destDir || '',
        autoDl: false,
        autoCloud: false,
        storeKey: '',
        makeLink: true,
        chapters: {},
      };
    }
    if (!sub.destDir && ctx.destDir) sub.destDir = ctx.destDir;
    sub.title = ctx.comicTitle || sub.title;
    sub.chapters = sub.chapters || {};
    var now = Math.floor(Date.now() / 1000);
    var patch = {};
    (okList || []).forEach(function (it) {
      var ch = it.chapter;
      var res = it.result || {};
      var rec = {
        title: ch.title || ('第 ' + ch.index + ' 话'),
        no: ch.no != null ? ch.no : (parseChapterNo(ch.title, null) || String(ch.index)),
        zip: res.zip || res.path || '',
        doneAt: now,
      };
      if (sub.autoCloud) rec.cloudQueued = false;
      sub.chapters[chapterKey(ch)] = rec;
      patch[chapterKey(ch)] = rec;
    });
    if (isNew) {
      sub.chapters = patch;
      await saveSub(sub);
    } else {
      await saveSub({ id: sub.id, chapters: patch });
    }
    return sub;
  }

  return {
    bindDetailAuto: bindDetailAuto,
    channelTargetText: channelTargetText,
    ensureSubFromDetail: ensureSubFromDetail,
    filterNewChapters: filterNewChapters,
    findSub: findSub,
    isChapterDownloaded: isChapterDownloaded,
    loadChannelTarget: loadChannelTarget,
    loadSubsDoc: loadSubsDoc,
    recordManualDownload: recordManualDownload,
    saveSub: saveSub,
    todayKey: todayKey,
    _wire: function () {
      AUTO = D.AUTO; chapterKey = D.chapterKey; chapterListOf = D.chapterListOf; chapterSortNo = D.chapterSortNo; isWebClient = D.isWebClient; joinPath = D.joinPath; manualAutoCheck = D.manualAutoCheck; normNo = D.normNo; parseChapterNo = D.parseChapterNo; setAutoStatus = D.setAutoStatus;
    },
  };
};
