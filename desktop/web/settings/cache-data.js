/* ============ 缓存（设置页，一级可见） ============ */
/* 「我的缓存除了 bt 缓存我看的到，到底在哪啊？」「把清理旧备份删了，
   原位置换成缓存，里面可以把各个种类的缓存勾选删除。」
   2026-11-18：「前端太丑，没有全选功能也不能滑动勾选（不要重复造轮子），
   而且种类太细致，尽量压在 8 种以内」——
   所以这里只做三件事：按后端 CACHE_GROUPS 画 8 行、全选、复用书库的 MARQUEE 划选。
   清单唯一真源仍是后端 cachepath.CACHE_GROUPS；书库索引 / 配置 / 进度 / 收藏都不在里面。 */
var CACHE_ROWS = [];
var CACHE_MQ = null;

function cacheSizeText(n) {
  var b = Number(n) || 0;
  if (b >= 1024 * 1024 * 1024) return (b / 1073741824).toFixed(2) + ' GB';
  if (b >= 1024 * 1024) return (b / 1048576).toFixed(1) + ' MB';
  if (b >= 1024) return Math.round(b / 1024) + ' KB';
  return b + ' B';
}

function cacheBoxes() {
  return [].slice.call(document.querySelectorAll('#cacheList input[data-cache]'));
}

function cachePicked() {
  return cacheBoxes().filter(function (b) { return b.checked; })
    .map(function (b) { return b.getAttribute('data-cache'); });
}

/** 全选框三态：全选 / 半选 / 未选。半选必须画出来，否则「点了全选却像没生效」。 */
function syncCacheAll() {
  var all = $('cacheAll'), boxes = cacheBoxes();
  if (!all) return;
  var on = boxes.filter(function (b) { return b.checked; }).length;
  all.checked = !!boxes.length && on === boxes.length;
  all.indeterminate = on > 0 && on < boxes.length;
  all.disabled = !boxes.length;
}

function cacheMsg(text) {
  var m = $('cacheMsg');
  if (m) m.textContent = text || '';
}

async function loadCaches() {
  var box = $('cacheList'), total = $('cacheTotal'), all = $('cacheAll');
  if (!box) return;
  cacheMsg('');
  box.innerHTML = '<p class="afload">' + dotsHtml() + '<em>正在统计…</em></p>';
  if (total) total.textContent = '统计中…';
  if (all) { all.checked = false; all.indeterminate = false; all.disabled = true; }
  try {
    var r = await api('/api/cache/list');
    CACHE_ROWS = (r && r.items) || [];
    if (!CACHE_ROWS.length) {
      box.innerHTML = '<p class="hint">没有可统计的缓存</p>';
      if (total) total.textContent = '共 0 B';
      return;
    }
    box.innerHTML = CACHE_ROWS.map(function (x) {
      var where = (x.paths || []).join('\n');
      var n = Number(x.files) || 0;
 /* ★          · 入口放在**大小左边**，而且必须是全站那套 `ghost small` 按钮 —— 上一版
           做成一枚蓝色文字链，还把「大小 / 文件数」两列挤歪了；
         · 列宽全部写死（见 05-workspace 的 .cacherow），每行都是同一个网格，
           没有 cact 的行也不会少一列 —— 这是"歪"的根因（每行各自算 auto 列）。
         · 0 个文件就写「0 个文件」，不写「—」。 */
      var isBt = x.id === 'bt';
      return '<label class="check cacherow" title="' + (where || '') + '">'
        + '<input type="checkbox" data-cache="' + x.id + '">'
        + '<span class="cname">' + (x.label || x.id)
        + (x.hint ? '<i>' + x.hint + '</i>' : '') + '</span>'
        + (isBt ? '<button class="ghost small cact" type="button" data-btcfg="1">'
          + '上限与清理…</button>' : '')
        + '<span class="csize">' + cacheSizeText(x.size) + '</span>'
        + '<span class="cfiles">' + n + ' 个文件</span>'
        + '</label>';
    }).join('');
    if (total) total.textContent = '共 ' + cacheSizeText((r && r.total) || 0);
    var w = $('cacheWhere');
    if (w && r && r.roots) {
      w.textContent = '位置：' + r.roots.map(function (z) {
        return z.kind + ' ' + z.path + (z.note ? '（' + z.note + '）' : '');
      }).join('；')
        + '；data ' + (r.data || '') + '。拖动行可以连续勾选。';
    }
    syncCacheAll();
    /* 8 行一起淡入（240ms，和书库同一个 ANIM）；第一次展开才播。 */
    if (window.ANIM) { ANIM.armList(); ANIM.listIn(box, '.cacherow'); }
    /* 划选复用书库那一套（MARQUEE.attach），不另造轮子。
       ⚠ 脚本顺序：ui-settings.js 在 marquee.js 之前加载，所以只能在这里挂。 */
    if (!CACHE_MQ && window.MARQUEE) {
      CACHE_MQ = MARQUEE.attach(box, '.cacherow', {
        isOn: function (row) {
          var b = row.querySelector('input');
          return !!(b && b.checked);
        },
        set: function (row, on) {
          var b = row.querySelector('input');
          if (b) b.checked = on;
        },
        commit: syncCacheAll
      });
    }
  } catch (e) {
    box.innerHTML = '<p class="hint">统计失败：' + esc(((e && e.message) || e)) + '</p>';
    if (total) total.textContent = '统计失败';
  }
}

async function purgeCaches() {
  var btn = $('cachePurge');
  var ids = cachePicked();
  if (!ids.length) {
    cacheMsg('先勾选要清理的组');
    return;
  }
  var picked = CACHE_ROWS.filter(function (x) { return ids.indexOf(x.id) >= 0; });
  var bytes = picked.reduce(function (a, x) { return a + (Number(x.size) || 0); }, 0);
  var ok = await ask('清理选中的 ' + ids.length + ' 组缓存？\n约 **' + cacheSizeText(bytes)
    + '**。\n只删缓存文件，书库、配置、播放进度一个都不动。');
  if (!ok) return;
  if (btn) { btn.disabled = true; btn.textContent = '正在清理…'; }
  try {
    var r = await post('/api/cache/purge', { ids: ids });
    var freed = (r && r.freed) || 0;
    cacheMsg('已清理 ' + ((r && r.files) || 0) + ' 个文件，释放 ' + cacheSizeText(freed));
    toast('已清理缓存，释放 ' + cacheSizeText(freed), 5000);
    await loadCaches();
  } catch (e) {
    cacheMsg('清理失败：' + ((e && e.message) || e));
    toast('清理失败：' + ((e && e.message) || e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '清理选中…'; }
  }
}

/* ============ 维护 · 数据安全（2.10） ============
   健康检查只读；备份/恢复只动 data/ 下的本地文件，不接任何云端。
   恢复只覆盖 config / index / progress / meta 四份核心账本，且先自动备份当前状态。 */
var DATA_HEALTH = null;

function dataMsg(text) {
  var el = $('dataMsg');
  if (el) el.textContent = text || '';
}

function dataFileState(f) {
  if (!f.exists) return f.required ? ['缺失', 'dbstate-bad'] : ['未生成（按需）', ''];
  if (f.valid) return ['正常', 'dbstate-ok'];
  return ['损坏', 'dbstate-bad'];
}

function renderDataHealth(r) {
  DATA_HEALTH = r || null;
  var badge = $('dataHealthBadge'), box = $('dataFiles');
  if (!r) return;
  if (badge) {
    badge.textContent = r.ok ? '数据正常' : ('发现 ' + ((r.issues || []).length || 1) + ' 个问题');
  }
  if (box) {
    var files = r.files || [];
    box.innerHTML = files.length ? files.map(function (f) {
      var st = dataFileState(f);
      var versions = f.versions || [];
      var vn = versions.filter(function (v) { return v.kind === 'backup'; }).length;
      var cn = versions.filter(function (v) { return v.kind === 'corrupt'; }).length;
      var note = [];
      if (vn) note.push(vn + ' 份上一版');
      if (cn) note.push(cn + ' 份已隔离损坏文件');
      if (f.error) note.push(f.error);
      return '<div class="dbrow"><div class="dbname"><b>' + escText(f.name)
        + '</b><i>' + (note.length ? escText(note.join(' · ')) : (f.mtime || '尚未写入')) + '</i></div>'
        + '<span class="dbsize ' + st[1] + '">' + st[0] + '</span>'
        + '<div class="dbacts"><span class="dbsize">' + cacheSizeText(f.bytes || 0) + '</span></div></div>';
    }).join('') : '<p class="hint">没有可检查的数据文件。</p>';
  }
  var count = $('dataBackupCount');
  if (count) count.textContent = (r.backupCount || 0) + ' 份';
  renderDataBackups(r.backups || []);
}

function renderDataBackups(rows) {
  var box = $('dataBackups');
  if (!box) return;
  if (!rows.length) {
    box.innerHTML = '<p class="hint">还没有本地备份。点「立即备份」生成第一份。</p>';
    return;
  }
  box.innerHTML = rows.map(function (b) {
    return '<div class="dbrow"><div class="dbname"><b>' + escText(b.name) + '</b>'
      + '<i>' + escText(b.mtime || '') + '</i></div>'
      + '<span class="dbsize">' + cacheSizeText(b.bytes || 0) + '</span>'
      + '<div class="dbacts"><button class="ghost small" type="button" data-restore="'
      + escAttr(b.name) + '">恢复…</button></div></div>';
  }).join('');
}

async function loadDataHealth() {
  var btn = $('dataHealthRefresh');
  dataMsg('正在检查…');
  if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
  try {
    var r = await api('/api/data/health');
    renderDataHealth(r);
    dataMsg(r && r.ok ? '配置、账本与进度都可以正常读取。'
      : ('需要关注：' + ((r && r.issues || []).join('；') || '有文件无法解析')));
  } catch (e) {
    dataMsg('检查失败：' + ((e && e.message) || e));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '重新体检'; }
  }
}

async function dataBackupNow() {
  var btn = $('dataBackupNow');
  if (btn) { btn.disabled = true; btn.textContent = '备份中…'; }
  try {
    var r = await post('/api/data/backup', { note: 'manual-ui' });
    var b = (r && r.backup) || {};
    dataMsg('已生成 ' + (b.name || '备份') + '（' + cacheSizeText(b.bytes || 0) + '）');
    toast('本地数据备份完成', 4200);
    if (r) {
      var h = { files: DATA_HEALTH ? DATA_HEALTH.files : [], issues: DATA_HEALTH ? DATA_HEALTH.issues : [],
        ok: DATA_HEALTH ? DATA_HEALTH.ok : true, backups: r.backups || [], backupCount: (r.backups || []).length };
      renderDataHealth(h);
    }
  } catch (e) {
    dataMsg('备份失败：' + ((e && e.message) || e));
    toast('备份失败：' + ((e && e.message) || e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '立即备份'; }
  }
}

async function dataRestore(name) {
  if (!name) return;
  var ok = await ask('恢复备份 **' + name + '**？\n\n会覆盖配置、书库账本、阅读进度和元数据；'
    + '恢复前会自动备份当前状态，完成后建议关闭并重新打开软件。');
  if (!ok) return;
  try {
    var r = await post('/api/data/restore', { name: name, apply: true, confirm: 'RESTORE' });
    dataMsg('已恢复 ' + ((r && r.files) || 0) + ' 个核心文件；建议立即重启软件。');
    toast('恢复完成，请重启软件让所有模块重新读取数据', 7000);
    await loadDataHealth();
  } catch (e) {
    dataMsg('恢复失败：' + ((e && e.message) || e));
    toast('恢复失败：' + ((e && e.message) || e), 7000);
  }
}

async function copyDiagnostics() {
  var btn = $('dataDiagCopy');
  if (btn) { btn.disabled = true; btn.textContent = '整理中…'; }
  try {
    var r = await api('/api/diagnostics');
    var txt = JSON.stringify(r, null, 2);
    var ok = await copyText(txt);
    toast(ok ? '诊断信息已复制（不含请求正文和密钥）' : '复制失败，请检查剪贴板权限', 5000);
  } catch (e) {
    toast('诊断失败：' + ((e && e.message) || e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '复制诊断'; }
  }
}


/* 绑定：与 init.js 同一套做法（本文件排在 init.js 之前，但 DOM 已经解析完）。
   之所以不写进 init.js：设置页的这套 UI 归这个文件管，挪出去就会分叉。 */
(function chanBindUI() {
  /* 缓存：同一页的 UI 归同一个文件管（和下面的频道绑定在一起） */
  const cacheRefresh = $('cacheRefresh'), cachePurge = $('cachePurge');
  if (cacheRefresh) cacheRefresh.onclick = loadCaches;
  if (cachePurge) cachePurge.onclick = purgeCaches;
  const mangaSrcBtn = $('mangaSrcBtn');
  if (mangaSrcBtn) mangaSrcBtn.onclick = function () { return mangaSourcesPanel(); };
  const animeRootPick = $('animeRootPick');
  if (animeRootPick) animeRootPick.onclick = function () { return pickAnimeRoot(animeRootPick); };
  const animeSrcBtn = $('animeSrcBtn');
  if (animeSrcBtn) animeSrcBtn.onclick = function () { return animeSourcesPanel(); };
  const cacheRootInput = $('cacheRoot');
  if (cacheRootInput) cacheRootInput.addEventListener('input', cacheRootNote);
  const cacheAll = $('cacheAll'), cacheListBox = $('cacheList');
  if (cacheAll) {
    cacheAll.onchange = function () {
      var on = cacheAll.checked;
      cacheBoxes().forEach(function (b) { b.checked = on; });
      syncCacheAll();
    };
  }
  if (cacheListBox) {
    cacheListBox.addEventListener('change', function (ev) {
      if (ev.target && ev.target.getAttribute && ev.target.getAttribute('data-cache')) syncCacheAll();
    });
  }
  /* ⚠ 不在启动时统计：缓存目录动辄上千个分片，扫一遍要好几秒。
     第一次展开这个折叠块时才算（之后点「重新统计」）。 */
  const cacheBox = $('cacheList');
  const cacheSec = cacheBox && cacheBox.closest('details');
  if (cacheSec) cacheSec.addEventListener('toggle', function () {
    if (cacheSec.open && !CACHE_ROWS.length) loadCaches();
  });
  window.MHCACHE = { reload: function () { loadCaches(); } };
  /* 维护 · 数据安全：首次展开才算，和缓存面板一样不在启动时扫盘。 */
  const dataRefresh = $('dataHealthRefresh'), dataBackup = $('dataBackupNow');
  const dataDiag = $('dataDiagCopy'), dataBackupRefresh = $('dataBackupRefresh');
  const dataSec = $('dataSec'), dataBackupList = $('dataBackups');
  if (dataRefresh) dataRefresh.onclick = loadDataHealth;
  if (dataBackupRefresh) dataBackupRefresh.onclick = loadDataHealth;
  if (dataBackup) dataBackup.onclick = dataBackupNow;
  if (dataDiag) dataDiag.onclick = copyDiagnostics;
  if (dataBackupList) {
    dataBackupList.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-restore]') : null;
      if (b) dataRestore(b.getAttribute('data-restore') || '');
    });
  }
  if (dataSec) dataSec.addEventListener('toggle', function () {
    if (dataSec.open && !DATA_HEALTH) loadDataHealth();
  });
  const add = $('chanAdd'), save = $('chanSave'), radd = $('chanRuleAdd');
  const list = $('chanList'), rlist = $('chanRules');
  if (add) add.onclick = chanAddChannel;
  const addR2 = $('chanAddR2'), addB2 = $('chanAddB2');
  if (addR2) addR2.onclick = function () { return chanAddPreset('r2'); };
  if (addB2) addB2.onclick = function () { return chanAddPreset('b2'); };
  if (save) save.onclick = chanSaveChannels;
  if (radd) radd.onclick = chanAddRule;
  const use = $('chanUsage');
  if (use) use.onclick = chanLoadUsage;
  const auditBtn = $('chanAudit');
  if (auditBtn) auditBtn.onclick = chanAudit;
 /* 右键菜单：只有「全部显示」一颗（默认就是全显示，恢复默认 = 同一件事） */
  const ctxAll = $('ctxPickAll');
  if (ctxAll) ctxAll.onclick = function () { return setCtxAll(true); };
  const aniCtxAll = $('aniCtxPickAll');
  if (aniCtxAll) aniCtxAll.onclick = function () { return setAniCtxAll(true); };
  if (list) list.addEventListener('click', chanListClick);
  if (list) list.addEventListener('change', chanProvChange);
  if (rlist) rlist.addEventListener('click', chanRuleClick);
  [list, rlist].forEach(function (box) {
    if (!box) return;
    box.addEventListener('input', chanTouch);
    box.addEventListener('change', chanTouch);
  });
})();
/* ---------------------------------------------------------------- 云端体检
   口径：「无论库中多么混乱，只认定真正在库的」。
   所以这里不拿账本当真相，而是**列一遍桶**，再和账本对：
     · 桶里有、账本没有 → 能认领回来的书（换机 / 纯净版 / 删过账本）
     · 账本有、桶里没有 → 坏账（点开会报错）
     · 形状不对的散对象 / 只剩 mh.json 的空目录 → 白花钱的垃圾
   -------------------------------------------------------------------------- */
function auditMB(n) {
  n = Number(n) || 0;
  if (n >= 1024 * 1024 * 1024) return (n / 1073741824).toFixed(2) + ' GB';
  return (n / 1048576).toFixed(1) + ' MB';
}

function auditHtml(d) {
  var c = d.counts || {};
  var out = [];
  out.push('<div class="audit-head"><b>' + esc(d.label || d.store) + '</b>'
    + '<span class="hint">' + d.objects + ' 个对象 · ' + auditMB(d.bytes) + '</span></div>');
  out.push('<div class="audit-tags">'
    + '<span class="audit-tag ok">在架 ' + (c.inBucket || 0) + ' 本</span>'
    + (c.notInLedger ? '<span class="audit-tag warn">不在账本 ' + c.notInLedger + ' 本</span>' : '')
    + (c.missing ? '<span class="audit-tag bad">坏账 ' + c.missing + ' 本</span>' : '')
    + (c.junk ? '<span class="audit-tag warn">散对象 ' + c.junk + ' · ' + auditMB(c.junkBytes) + '</span>' : '')
    + '</div>');

  if (!c.notInLedger && !c.missing && !c.junk) {
    out.push('<p class="hint">桶里和账本完全对得上，没有孤儿也没有坏账。</p>');
    return out.join('');
  }

  if (d.missing && d.missing.length) {
    out.push('<p class="hint bad">账本里有、桶里没有（点开会报错，建议删掉这些记录）：</p>');
    out.push('<ul class="audit-list">');
    d.missing.slice(0, 8).forEach(function (m) {
      out.push('<li><i>' + esc(String(m.title || m.id).slice(0, 40)) + '</i>'
        + '<span class="hint">' + esc(m.why || '') + '</span></li>');
    });
    out.push('</ul>');
    if (d.missing.length > 8) out.push('<p class="hint">…还有 ' + (d.missing.length - 8) + ' 本</p>');
  }

  var extra = (d.books || []).filter(function (b) { return !b.inLedger; });
  if (extra.length) {
    out.push('<p class="hint">桶里有、本机账本没有（可以在云端页「放进书库」认领）：</p>');
    out.push('<ul class="audit-list">');
    extra.slice(0, 8).forEach(function (b) {
      out.push('<li><i>' + esc(String(b.title || b.id).slice(0, 40)) + '</i>'
        + '<span class="hint">' + b.pages + ' 页 · ' + auditMB(b.bytes) + '</span></li>');
    });
    out.push('</ul>');
  }

  if (d.junk && d.junk.length) {
    out.push('<p class="hint">散对象（不属于任何一本书，删了不影响阅读）：</p>');
    out.push('<ul class="audit-list">');
    d.junk.slice(0, 8).forEach(function (j) {
      out.push('<li><code>' + esc(j.key) + '</code>'
        + '<span class="hint">' + auditMB(j.bytes) + ' · ' + esc(j.why || '') + '</span></li>');
    });
    out.push('</ul>');
    if (c.junk > 8) out.push('<p class="hint">…还有 ' + (c.junk - 8) + ' 个</p>');
  }
  return out.join('');
}

async function chanAudit() {
  const btn = $('chanAudit');
  const box = $('chanAuditBox');
  if (!btn || !box) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在列桶…';
  box.hidden = false;
  box.innerHTML = '<p class="afload">' + dotsHtml()
    + '<em>正在列一遍桶… 几千个对象要十几秒，别关窗口。</em></p>';
  try {
    const d = await api('/api/cloud/audit');
    if (!d || !d.ok) throw new Error((d && d.error) || '体检失败');
    box.innerHTML = auditHtml(d);
  } catch (e) {
    box.innerHTML = '<p class="hint bad">体检失败：' + esc((e && e.message) || e) + '</p>';
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ---- 阅读位置保存上限----
   「修改自动保存阅读位置的漫画数量，一旦超出 10 个漫画，
   自动保存阅读位置即失效；从 1-99 都可以，用滑块搞定」。
   拖的时候立刻更新数字，停手 350ms 才落盘（一次拖动几十个 input 事件，
   每个都 POST 一遍就是几十次整文件写）。后端收到 progressLimit 会**当场**
   裁一遍 progress.json，不用等下次翻页。 */
(function bindProgressKeep() {
  const el = $('sldProgressKeep');
  if (!el) return;
  let t = 0;
  const paint = () => {
    const n = Math.min(99, Math.max(1, parseInt(el.value, 10) || 10));
    if ($('valProgressKeep')) $('valProgressKeep').textContent = n + ' 本';
    return n;
  };
  const push = () => {
    const n = paint();
    post('/api/config', { progressLimit: n }).then(() => {
      /* 裁完左栏可能少几条 —— 立刻刷，别等下次开关阅读器 */
      if (window.MHRESUME) MHRESUME.reload();
    }).catch(() => { /* 存不上就算了，滑块本身还是动的 */ });
  };
  el.addEventListener('input', () => {
    paint();
    clearTimeout(t);
    t = setTimeout(push, 350);
  });
  el.addEventListener('change', () => {
    clearTimeout(t);
    push();
  });
})();

