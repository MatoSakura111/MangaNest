/* ============================================================================
   设置页：字段收集、改动追踪、保存提示与保存动作。
依赖 core.js。
   —— 由 app.js 拆分而来（内容未改，只是搬了位置）。
   加载顺序见 index.html 末尾的 <script> 标签。
   ============================================================================ */

/* ============================ 设置 ============================ */
/* ============ 设置页：改动追踪 + 保存反馈 ============ */
const CFG_KEYS = () => FIELDS.concat(SECRETS).filter(k => $(k));
const cfgsnap = {};
let unsavedCount = 0;
let _cfgSaving = false;

window.MHSET_DIRTY = function () {
  return {
    config: unsavedCount > 0,
    channels: !!(typeof chanDirty !== 'undefined' && chanDirty),
  };
};

function snapshotConfig() {
  CFG_KEYS().forEach(k => { cfgsnap[k] = $(k).value; });
  cfgsnap.__verify = $('verifyUploads').checked;
}

function markDirty() {
  const n = CFG_KEYS().filter(k => $(k).value !== cfgsnap[k]).length
    + ($('verifyUploads').checked !== cfgsnap.__verify ? 1 : 0);
  unsavedCount = n;
  const bar = $('saveBar');
  if (bar) bar.classList.toggle('show', n > 0);
  if ($('dirtyCount')) $('dirtyCount').textContent = n;
  CFG_KEYS().forEach(k => {
    const el = $(k);
    const changed = el.value !== cfgsnap[k];
    el.classList.toggle('dirty', changed);
    const f = el.closest('.field');
    if (f) f.classList.toggle('changed', changed);
  });
}

function showSaveNote(kind, html) {
  const el = $('saveNote');
  if (!el) return;
  el.className = 'savenote show ' + kind;
  el.innerHTML = html;
  el.hidden = false;
}

function buildConfigSaveBody(before, getVal, verifyChecked) {
  const body = {};
  const changedFields = [];
  FIELDS.forEach(k => {
    if (k === 'verifyUploads') return;
    const v = getVal(k);
    if (v === undefined) return;
    if (String(v).trim() !== (before[k] || '')) {
      changedFields.push(k);
      body[k] = String(v).trim();
    }
  });
  const verifyChanged = !!verifyChecked !== !!before.__verify;
  if (verifyChanged) body.verifyUploads = !!verifyChecked;
  const has = k => Object.prototype.hasOwnProperty.call(body, k);
  if (has('maxImagesPerPage')) body.maxImagesPerPage = parseInt(body.maxImagesPerPage || '300', 10) || 300;
  if (has('pageBudgetBytes')) body.pageBudgetBytes = parseInt(body.pageBudgetBytes || '61440', 10) || 61440;
  if (has('batchGapSec')) {
    body.batchGapSec = parseFloat(body.batchGapSec || '3');
    if (!isFinite(body.batchGapSec) || body.batchGapSec < 0) body.batchGapSec = 3;
  }
  if (has('uploadConcurrency')) {
    body.uploadConcurrency = parseInt(body.uploadConcurrency || '4', 10);
    if (!isFinite(body.uploadConcurrency) || body.uploadConcurrency < 1) body.uploadConcurrency = 4;
    body.uploadConcurrency = Math.min(8, body.uploadConcurrency);
  }
  if (has('verifyConcurrency')) {
    body.verifyConcurrency = parseInt(body.verifyConcurrency || '8', 10);
    if (!isFinite(body.verifyConcurrency) || body.verifyConcurrency < 1) body.verifyConcurrency = 8;
  }
  if (has('minSendIntervalSec')) {
    body.minSendIntervalSec = parseFloat(body.minSendIntervalSec || '0.5');
    if (!isFinite(body.minSendIntervalSec) || body.minSendIntervalSec < 0) body.minSendIntervalSec = 0.5;
  }
  SECRETS.forEach(k => { const v = getVal(k); if (v !== undefined && String(v).trim()) body[k] = String(v).trim(); });
  return {
    body: body,
    changedFields: changedFields,
    secretsFilled: SECRETS.filter(k => !!String(getVal(k) || '').trim()),
    verifyChanged: verifyChanged,
  };
}

async function saveConfig() {
  const before = { ...cfgsnap };
  const built = buildConfigSaveBody(before, k => ($(k) ? $(k).value : undefined),
    $('verifyUploads') ? $('verifyUploads').checked : false);
  const body = built.body;
  const changedFields = built.changedFields;
  const secretsFilled = built.secretsFilled;
  const verifyChanged = built.verifyChanged;
  const ICO_OK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.8"/></svg>';
  const ICO_INFO = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 5.2v3.2M8 10.8h.01"/></svg>';
  const ICO_BAD = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/></svg>';
  if (!Object.keys(body).length) {
    showSaveNote('warn', ICO_INFO + '<span>无改动</span>');
    toast('没有检测到改动');
    return;
  }

  const btn = $('saveCfg');
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '正在保存…'; }
  _cfgSaving = true;
  try {
    const res = await post('/api/config', body);
    SECRETS.forEach(k => { if ($(k)) $(k).value = ''; });
    await loadConfig();          // 重新读回，snapshot 在 loadConfig 里刷新
    markDirty();
    const parts = [];
    if (res && res.workersBaseNote) {
      // 地址被自动改了（缺 /i/ 之类）必须说清，否则用户会以为"我明明填对了"
      parts.push('Worker 地址已规范化（' + res.workersBaseNote + '）→ ' + (res.workersBase || ''));
      toast('Worker 地址已自动补成 …/i/，否则图片会 404', 7000);
    }
    if (changedFields.length) parts.push('改了 ' + changedFields.length + ' 项设置');
    if (secretsFilled.length) parts.push('更新了 ' + secretsFilled.map(k => ({
      telegraphToken: 'Telegraph 访问令牌（可留空）', tgBotToken: 'Telegram 机器人 Token',
    }[k] || k)).join('、'));
    if (verifyChanged) parts.push('改了上传校验开关');
    if (parts.length) {
      showSaveNote('ok', ICO_OK + '<span>已保存</span>');
      if (window.MHSYNC && (body.tgToken !== undefined || body.tgChannel !== undefined || body.tgChatId !== undefined || body.tgImgBase !== undefined || body.tgUploadBase !== undefined)) {
        MHSYNC.connectSync({ mode: 'auto', toast: true });
      }
      const isMob = !!(document.body && document.body.classList.contains('mh-mobile'));
      toast(isMob ? '设置已自动保存' : '设置已保存');
    } else {
      showSaveNote('warn', ICO_INFO + '<span>无改动</span>');
      toast('没有检测到改动');
    }
  } catch (e) {
    showSaveNote('bad', ICO_BAD + '<span>保存失败</span>');
    toast('保存失败：' + e.message, 4500);
  } finally {
    _cfgSaving = false;
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
  }
}

/* 目录框旁边的「选择」：选完**立刻校验并保存**。
   为什么不只是"填进框里等用户点保存"：手机上点完系统选择器，人会以为事情已经完了；
   回头没点保存，下一次又看到空的 → 也就是的"设了不管用"。
   校验只有后端那一份（/api/config 会拒设备根目录并回一句人话），这里只负责显示。 */
async function pickRootInto(btn, inputId, noteId, label) {
  if (!btn) return;
  const inp = $(inputId), note = noteId ? $(noteId) : null;
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '…';
  try {
    const p = await pickFolder(inp && inp.value ? inp.value.trim() : '');
    if (!p) return;                       // 取消：什么都不改（也别弹"失败"）
    const body = {}; body[inputId] = p;
    await post('/api/config', body);      // 根目录不合法 → 这里 throw 出后端那句话
    if (inp) inp.value = p;
    if (note) {
      note.className = 'hint ok';
      note.textContent = '✅ ' + label + '已保存：' + p;
    }
    toast(label + '已保存');
    await loadConfig();                   // 重读配置 = 刷新 cfgsnap，别让"已保存"变成脏
    try { if (typeof loadLibrary === 'function') loadLibrary(true); } catch (e) { }
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (note) { note.className = 'hint bad'; note.textContent = '✗ ' + msg; }
    toast('没有保存：' + msg, 7000);
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
}

/** 动画主目录的「选择」：**单值覆盖**。
 *  下载落点和默认管理范围都只认它一个 —— 以前这里是"往列表里追加"，
 *  于是"扫描根"和"下载落点"共用一个键，下到 A、扫描看 B。 */
async function pickAnimeRoot(btn) {
  if (!btn) return;
  const inp = $('animeRoot');
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '…';
  try {
    const p = await pickFolder((inp && inp.value) || '');
    if (!p) return;                       // 取消：什么都不改
    await post('/api/config', { animeRoot: p });
    if (inp) inp.value = p;
    toast('动画主目录已保存：BT 下载会落到这里');
    await loadConfig();
  } catch (e) {
    toast('没有保存：' + ((e && e.message) || e), 7000);
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
}

/** 附加目录在页面上只显示个数 —— 列表本身进抽屉。
 *  做成一行输入框的话，加到十几个就会把设置页撑爆，也看不出有哪几个。 */
function syncMangaSrcNote(n) {
  const el = $('mangaSrcNote');
  if (!el) return;
  const k = Number(n);
  el.textContent = (k > 0) ? ('已登记 ' + k + ' 个') : '还没有附加目录';
}

function mangaSrcList(cfg) {
  const v = cfg && cfg.sources;
  if (!Array.isArray(v)) return [];
  return v.map(x => (typeof x === 'string' ? x : (x && x.path)) || '').map(s => s.trim()).filter(Boolean);
}

async function mangaSourcesPanel() {
  let list = [];
  try {
    const r = await (window.MHCFG ? MHCFG.get() : api('/api/config'));
    list = mangaSrcList(r && r.config);
  } catch (e) { list = []; }

  async function save(next) {
    await post('/api/config', { sources: next.map(p => ({ path: p })) });
    list = next;
    syncMangaSrcNote(list.length);
    draw();
    if (typeof loadLibrary === 'function') loadLibrary(true);
  }

  function row(p, i) {
    return '<div class="spitem" style="flex-direction:row;align-items:center;gap:10px">'
      + '<span style="flex:1;min-width:0;text-align:left">'
      + '<b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
      + esc(p) + '</b></span>'
      + '<button class="ghost small" type="button" data-i="' + i + '">移除</button></div>';
  }

  function draw() {
    PANEL.open('mangasrc', {
      title: '漫画附加目录',
      badge: list.length ? (list.length + ' 个') : '',
      force: true,
      html: (list.length
            ? '<div class="spgroup">' + list.map(row).join('') + '</div>'
            : '<p class="hint">还没有附加目录：可以直接把任意位置的漫画文件夹拖进窗口，或点下方添加。</p>')
        + '<div class="spgroup"><button class="spitem" id="mangaSrcAdd" type="button">'
        + '<b>添加目录…</b><span>选一个存放漫画的文件夹</span></button></div>'
        + '<p class="hint" style="margin:6px 0 0">原地引用：不动盘上的原文件，也不要求先设漫画主目录。</p>',
      onMount: function (host) {
        const add = host.querySelector('#mangaSrcAdd');
        if (add) add.onclick = async function () {
          add.disabled = true;
          try {
            const p = await pickFolder('');
            if (!p) return;
            if (list.some(x => x.toLowerCase() === p.toLowerCase())) {
              toast('这个目录已经在列表里');
              return;
            }
            await save(list.concat([p]));
            toast('已添加漫画附加目录');
          } catch (e) {
            toast('没加上：' + ((e && e.message) || e), 6000);
          } finally { add.disabled = false; }
        };
        host.querySelectorAll('button[data-i]').forEach(function (btn) {
          btn.onclick = async function () {
            const i = Number(btn.dataset.i);
            if (!(i >= 0 && i < list.length)) return;
            btn.disabled = true;
            try { await save(list.filter((_, k) => k !== i)); }
            catch (e) { btn.disabled = false; toast('移除失败：' + ((e && e.message) || e), 6000); }
          };
        });
      },
    });
  }
  draw();
}

function syncAnimeSrcNote(n) {
  const el = $('animeSrcNote');
  if (!el) return;
  const k = Number(n);
  el.textContent = (k > 0) ? ('已登记 ' + k + ' 个') : '还没有附加目录';
}

/** 读当前附加目录（数组 / `;` 字符串都认）。 */
function animeSrcList(cfg) {
  const v = cfg && cfg.animeSources;
  if (Array.isArray(v)) return v.filter(x => typeof x === 'string' && x.trim());
  if (typeof v === 'string' && v.trim()) return v.split(';').map(x => x.trim()).filter(Boolean);
  return [];
}

/** 「管理附加目录…」：抽屉里列出来，可加可删。
 *  只读管理 —— 不动盘上的文件，也不往这些目录下载。 */
async function animeSourcesPanel() {
  let list = [];
  try {
    const r = await (window.MHCFG ? MHCFG.get() : api('/api/config'));
    list = animeSrcList(r && r.config);
  } catch (e) { list = []; }

  async function save(next) {
    await post('/api/config', { animeSources: next });
    list = next;
    syncAnimeSrcNote(list.length);
    draw();
  }

  function row(p, i) {
    return '<div class="spitem" style="flex-direction:row;align-items:center;gap:10px">'
      + '<span style="flex:1;min-width:0;text-align:left">'
      + '<b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
      + esc(p) + '</b></span>'
      + '<button class="ghost small" type="button" data-i="' + i + '">移除</button></div>';
  }

  function draw() {
    PANEL.open('anisrc', {
      title: '动画附加目录',
      badge: list.length ? (list.length + ' 个') : '',
      force: true,
      html: (list.length
            ? '<div class="spgroup">' + list.map(row).join('') + '</div>'
            : '<p class="hint">还没有附加目录：加一个就能把别处的番剧纳进库里。</p>')
        + '<div class="spgroup"><button class="spitem" id="animeSrcAdd" type="button">'
        + '<b>添加目录…</b><span>选一个存放番剧的文件夹</span></button></div>'
        + '<p class="hint" style="margin:6px 0 0">只读管理：不动盘上的文件，也不会往这里下载。'
        + '加完去动画库点「重新扫描」才会纳入。</p>',
      onMount: function (host) {
        const add = host.querySelector('#animeSrcAdd');
        if (add) add.onclick = async function () {
          add.disabled = true;
          try {
            const p = await pickFolder('');
            if (!p) return;
            if (list.some(x => x.toLowerCase() === p.toLowerCase())) {
              toast('这个目录已经在列表里');
              return;
            }
            await save(list.concat([p]));
            toast('已添加：去动画库点「重新扫描」才会纳入');
          } catch (e) {
            toast('没加上：' + ((e && e.message) || e), 6000);
          } finally { add.disabled = false; }
        };
        host.querySelectorAll('button[data-i]').forEach(function (btn) {
          btn.onclick = async function () {
            const i = Number(btn.dataset.i);
            if (!(i >= 0 && i < list.length)) return;
            btn.disabled = true;
            try { await save(list.filter((_, k) => k !== i)); }
            catch (e) { btn.disabled = false; toast('移除失败：' + ((e && e.message) || e), 6000); }
          };
        });
      },
    });
  }
  draw();
}

/** 「缓存会落在哪」那一行：2.9 起只有一个缓存根。 */
function cacheRootNote() {
  const el = $('cacheRootNote');
  if (!el) return;
  const raw = String(($('cacheRoot') || {}).value || '').trim();
  el.textContent = '缓存位置：' + (raw || '默认（安装目录\\cache）')
    + (raw ? '' : '') + '。清理见下面「维护 · 缓存」。';
}

/* 「复制 Worker 代码」：把安装包里的 Worker 源码送到剪贴板。
   自建 Worker 是整套东西门槛最高的一步，至少别让用户再去发行包里翻文件。
   代码本身只有 100 多行，剩下的两步（加变量、部署）在按钮旁边的说明里。 */
async function copyWorkerCode() {
  const btn = $('workerCodeBtn');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '取代码…'; }
  try {
    const d = await api('/api/worker_code');
    const ok = await copyText(d.code || '');
    if (ok) {
      toast('Worker 代码已复制（' + (d.chars || 0) + ' 字符）。'
        + '到 Cloudflare 新建 Worker → 粘贴 → 加变量 TG_BOT_TOKEN / TG_CHAT_ID → 部署，'
        + '然后把地址填到上面的输入框（要带 /i/）。', 10000);
    } else {
      toast('复制失败，请手动选择', 5000);
    }
  } catch (e) {
    toast('取 Worker 代码失败：' + ((e && e.message) || e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

/* ---------------- 漫画库 · 右键菜单 ----------------
   「我的设想是可以自定义右键出现的功能，其入口放在设置里面」。

   勾选表**直接由 ACTIONS 表生成** —— 以后加一个动作，这里自动多一行，
   不会出现"菜单里有、设置里没有"这种两边对不上。
   ⚠ 「阅读」固定勾着且不许点：它是右键这张菜单的主入口，全勾掉等于右键没东西可点。
   存的是 config.ctxHidden（**隐藏名单**），点一下即时落盘（与左栏收起态同一套做法：
   这种"开关型"偏好不该再要求人去按「保存设置」）。 */
function syncPickCount(boxId, countId) {
  const box = $(boxId);
  const els = box ? Array.from(box.querySelectorAll('sl-switch[data-ctx]')) : [];
  const n = els.filter(cb => cb.checked).length;
  const all = els.length;
  if ($(countId)) $(countId).textContent = all ? (n + ' / ' + all) : '0 项';
}

/** 当前要隐藏的动作（= 没勾的）。固定项是 disabled，天然不会进来。 */
function pickHiddenNow(boxId) {
  const out = [];
  document.querySelectorAll('#' + boxId + ' sl-switch[data-ctx]').forEach(cb => {
    if (!cb.disabled && !cb.checked) out.push(cb.dataset.ctx);
  });
  return out;
}

/** 两张勾选表（漫画 / 动画）共用这一套画法：数据源不同，行为一模一样。 */
function renderPickBox(boxId, countId, items, hidden, fixedId, onSave) {
  const box = $(boxId);
  if (!box) return;
  const hide = {};
  (hidden || []).forEach(id => { hide[id] = 1; });
  box.innerHTML = items.map(a => {
    const fixed = fixedId && a.id === fixedId;
    const on = fixed || !hide[a.id];
    return '<label class="ctxrow' + (fixed ? ' fixed' : '') + '" title="' + escText(a.label) + '">'
      + '<sl-switch data-ctx="' + a.id + '"' + (on ? ' checked' : '')
      + (fixed ? ' disabled' : '') + '></sl-switch><span>' + escText(a.label) + '</span>'
      + (fixed ? '<i>固定</i>' : '') + '</label>';
  }).join('');
  box.querySelectorAll('sl-switch[data-ctx]').forEach(cb => { cb.onchange = onSave; });
  syncPickCount(boxId, countId);
}

function renderCtxPick(hidden) {
  const items = (typeof ACTIONS === 'undefined') ? [] : ACTIONS.filter(a => a.ctx);
  renderPickBox('ctxPick', 'ctxCount', items, hidden, 'reader', saveCtxPick);
}

/* 动画库那张表读 core.js 的 ANICTX_ITEMS —— 菜单和设置同一个来源，
   不会出现「菜单里有、设置里没有」。 */
function renderAniCtxPick(hidden) {
  const items = (window.ANICTX_ITEMS || []).filter(x => !x.sep);
  renderPickBox('aniCtxPick', 'aniCtxCount', items, hidden, '', saveAniCtxPick);
}

function syncCtxCount(boxId, countId) {
  syncPickCount(boxId || 'ctxPick', countId || 'ctxCount');
}

async function saveCtxPick() {
  syncPickCount('ctxPick', 'ctxCount');
  const note = $('ctxPickNote');
  try {
    if (typeof CTXMENU === 'undefined') throw new Error('菜单模块没加载出来');
    await CTXMENU.save(pickHiddenNow('ctxPick'));
    if (note) { note.textContent = '已保存 · 右键立即生效'; note.style.color = ''; }
  } catch (e) {
    if (note) {
      note.textContent = '没保存上：' + ((e && e.message) || e);
      note.style.color = 'var(--bad, #c0392b)';
    }
  }
}

async function saveAniCtxPick() {
  syncPickCount('aniCtxPick', 'aniCtxCount');
  const note = $('aniCtxPickNote');
  const hidden = pickHiddenNow('aniCtxPick');
  try {
    /* 走 anime.js 那个模块保存：它同时把缓存的那份名单换掉，右键立刻生效
       （右键不该等接口，所以那边有一份内存缓存）。模块没加载出来就直接存。 */
    if (window.ANICTX) await window.ANICTX.save(hidden);
    else await post('/api/config', { aniCtxHidden: hidden });
    if (note) { note.textContent = '已保存 · 右键立即生效'; note.style.color = ''; }
  } catch (e) {
    if (note) {
      note.textContent = '没保存上：' + ((e && e.message) || e);
      note.style.color = 'var(--bad, #c0392b)';
    }
  }
}

function setCtxAll(show) {
  const box = $('ctxPick');
  if (!box) return;
  box.querySelectorAll('sl-switch[data-ctx]').forEach(cb => { if (!cb.disabled) cb.checked = !!show; });
  return saveCtxPick();
}

function setAniCtxAll(show) {
  const box = $('aniCtxPick');
  if (!box) return;
  box.querySelectorAll('sl-switch[data-ctx]').forEach(cb => { cb.checked = !!show; });
  return saveAniCtxPick();
}

async function loadConfig(opts) {
  const preserveDirty = !!(opts && opts.preserveDirty);
  const dirtyKeys = new Set();
  if (preserveDirty) {
    FIELDS.forEach(k => {
      if ($(k) && cfgsnap[k] !== undefined && $(k).value !== cfgsnap[k]) dirtyKeys.add(k);
    });
  }
  const { config: c } = await (window.MHCFG ? MHCFG.get() : api('/api/config'));
 /*：右键菜单那张勾选表跟配置一起刷 —— 它读的是同一个 config
     （config.ctxHidden，隐藏名单）。 */
  renderCtxPick(c.ctxHidden);
  renderAniCtxPick(c.aniCtxHidden);
  FIELDS.forEach(k => {
    if (!$(k)) return;
    if (preserveDirty && dirtyKeys.has(k)) return;
    $(k).value = (c[k] === undefined || c[k] === null) ? '' : c[k];
  });
  syncMangaSrcNote(mangaSrcList(c).length);
  syncAnimeSrcNote(animeSrcList(c).length);
  var prevCloud = window.__mhCloudReady;
  window.__mhCloudReady = !window.MHWEB && !!(
    (!!String(c.tgBotToken || '').trim() && String(c.tgChannelId || '').trim())
    || (Array.isArray(c.channels) && c.channels.length > 0)
  );
  if (prevCloud !== window.__mhCloudReady && typeof renderLib === 'function') {
    try { renderLib(); } catch (e) { }
  }
  /* 空着时把**真实默认值**写进 placeholder：光写"留空 = 安装目录\download"，
     用户还是不知道盘上到底是哪个路径。 */
  if ($('animeRoot') && !String($('animeRoot').value || '').trim()) {
    api('/api/paths/defaults').then(function (d) {
      if ($('animeRoot') && !String($('animeRoot').value || '').trim() && d && d.animeRoot) {
        $('animeRoot').placeholder = '留空 = ' + d.animeRoot;
      }
    }).catch(function () { /* 拿不到就留静态提示 */ });
  }
  cacheRootNote();
  // F3 P4：archiveMode 是 <select>，磁盘上的值不在选项里时 .value 会是 ""，
  // 那样保存时就把配置写成空值了 → 兜成默认 split（'raw' 是另一个合法值，原样留着）。
  if ($('archiveMode') && $('archiveMode').value !== 'raw') $('archiveMode').value = 'split';
// P6 阅读器「平时在哪看」：<select id="readingPref">，磁盘上的值不在选项里时
// .value 会是 ""（下拉框显示空白但实际会存空值）—— 与 archiveMode 同一处理。
if ($('readingPref') && !['local', 'cloud'].includes($('readingPref').value)) {
  $('readingPref').value = 'local';
}
// r8 启动默认页：老配置没有 startTab 这个键 → .value 是 ""（下拉会显示空白，
// 保存时还会把它写成空值）。兜回漫画库，也就是要的出厂行为。
/*：'run' 从白名单里删掉 —— 上传页没了，config 里存着 run 会落到漫画库，
   但下拉框还停在 run 就是"显示的和实际做的不一样"。 */
if ($('startTab') && !['lib', 'anime', 'look', 'dl', 'set'].includes($('startTab').value)) {
  $('startTab').value = 'lib';
}
  if (!(preserveDirty && $('verifyUploads') && $('verifyUploads').checked !== cfgsnap.__verify)) {
    $('verifyUploads').checked = !!c.verifyUploads;
  }
  SECRETS.forEach(k => {
    const st = $(k + 'State');
    // Telegraph 的 token 可以**自动回填**（匿名建页时 Telegraph 会给一个新账号，
    // 软件把它存下来）—— 状态行要说清这件事，不然用户以为"必须自己搞一个 token"。
    const autoTg = (k === 'telegraphToken');
    const saved = !!String(c[k] || '').trim();
    if (st) {
      st.textContent = saved
        ? ('已保存：' + c[k] + '（留空则不改动）' + (autoTg ? ' · 建页时也会自动回填' : ''))
        : (autoTg ? '还没填 —— 留空也能用：第一次建页会自动创建并回填到这里' : '未保存');
    }
    if ($(k)) $(k).placeholder = saved ? '留空 = 不改动' : '未设置';
  });
  // 上次用过的漫画文件夹：输入框为空时自动填回（用户清空输入框 = 删除记忆）
  try {
    if ($('folder') && !$('folder').value.trim() && c.lastFolder) {
      $('folder').value = c.lastFolder;
    }
  } catch (e) { }
 /*：上传页那个目录框，**空着就等于「漫画根目录」**（后端就是这么回落的）。
     以前 placeholder 是一句写死的 "F:\manga\某本书" 例子，用户看不出"不填会怎样"，
     于是每次都要再选一次 —— 「输入完路径仍然要输入一次，这不搞笑吗？」
     现在把默认值**显式写在 placeholder 里**，空着就能用。 */
  try {
    const f = $('folder');
    if (f) {
      const r = String(c.mangaRoot || '').trim();
      f.placeholder = r ? ('留空 = 用漫画主目录（' + r + '）') : '漫画文件夹，例如 D:\\manga\\某本书';
    }
  } catch (e) { }
  // 漫画库偏好（视图 card/thumb、缩略图档位、上次的文件夹）：**统一交给 PREF 一处读写**。
  // 以前 libView 由 core.js 的 applyPlatform 和这里各写一次（谁后跑谁赢），
  // 而 _libViewStored 只读不写 → 存过的偏好读不回。现在 PREF 是唯一出口。
  // 这里只刷按钮高亮，**不调 renderLibrary()** —— 启动时漫画库还没加载，重绘会渲染出一片空白。
  try {
    PREF.load(c);
    syncLibViewUI();
  } catch (e) { }
  if (preserveDirty) {
    FIELDS.forEach(k => {
      if ($(k)) cfgsnap[k] = String((c[k] === undefined || c[k] === null) ? '' : c[k]);
    });
    cfgsnap.__verify = !!c.verifyUploads;
  } else {
    snapshotConfig();
  }
  markDirty();
  // P1 多仓库：频道列表跟着配置一起刷（频道保存后 main 的三元组会被后端同步回
  // telegram 那组的三个旧键，所以这里必须重读一次）。
  // ⚠ 有未保存的频道改动时**不覆盖** —— 否则用户切个页签/保存其它设置，
  //   刚填的频道就被刷回旧值（这类"手一抖白填一场"的坑不允许再出现）。
  if (typeof chanLoad === 'function' && !chanDirty) {
    try { await chanLoad(); } catch (e) { }
  }
 /*：标题栏那颗「● 库名」的名单也要跟着重读。
     以前它靠"切到上传页"时刷一次，上传页拆掉之后那个监听没了，于是加/删库
     之后胶囊上的名字一直是旧的（点开面板却又是新的，两处不同源）。 */
  if (typeof RUNSTORE !== 'undefined' && RUNSTORE.load) {
    try { RUNSTORE.load(true); } catch (e) { }
  }
}

/* UI-06：外部（其它窗口/云端恢复/其它模块）改配置 → 无脏输入的重填，有脏输入只更新基线不覆盖输入；
   切回设置页签时也重读一次。自己保存引起的 mh:configchange 由 _cfgSaving 抑制，避免重复/竞争。 */
function refreshSettingsFromConfig() {
  if (_cfgSaving) return;
  loadConfig({ preserveDirty: true }).catch(function (e) {
    if (window.console && console.warn) console.warn('[settings] config reload failed:', e);
  });
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('mh:configchange', refreshSettingsFromConfig);
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('click', function (ev) {
    var t = ev && ev.target;
    var b = t && t.closest && t.closest('nav button[data-tab="set"], .ws-tab');
    if (b) refreshSettingsFromConfig();
  }, true);
}


