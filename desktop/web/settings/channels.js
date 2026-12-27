/* ============================================================================
   P1 多仓库：设置页的「频道列表 + 分类规则」
   依赖 core.js（esc / api / post / toast / appConfirm / showSaveNote）。

   三条约定（与后端 app/api_channels.py 对齐，动这里之前先看那边的注释）：
   1. GET /api/channels 给的 botToken 是**打码值**（前 8 位 + … + 末 4 位）——
      界面拿它当"已保存"的凭据，绝不显示真值。
   2. 输入框留空 = 不改动：保存时把 /api/channels 给回来的打码值**原样**放进
      botToken 字段；后端凭 "…" 认出"这是打码值"，保留磁盘上的真 token。
      ★ 前端不许截断 / 重排 / 重新打码这个字符串。
   3. 频道 key 是主键：已保存的通道 key 不许改（改了等于新建一条，会留下一条
      指向旧 key 的规则）。只有还没保存过的新通道可以改。
   ============================================================================ */

let chanChannels = [];        // 编辑中的通道（botToken 是打码值）
let chanRules = [];           // [{cat, key}] 分类 → 通道
let chanDefaultKey = 'main';  // 兜底通道（后端 defaultKey）
let chanDirty = false;        // 频道区有未保存改动 → loadConfig 不覆盖它
let chanPendingDel = [];      // 待删除的通道 key（保存时 POST delete）
let chanTidyTimer = 0;        // 整理 TG 旧仓库的轮询定时器
let chanTidyToken = 0;        // 防止旧 tick 在清理后继续跑

/** 关掉设置页 / 页面销毁时清掉整理观察定时器，别让 setTimeout 在后台挂着。 */
function chanTidyStopWatch() {
  chanTidyToken++;
  if (chanTidyTimer) { clearTimeout(chanTidyTimer); chanTidyTimer = 0; }
}
window.addEventListener('mh:tableave', function (ev) {
  if (ev && ev.detail && ev.detail.from === 'set') chanTidyStopWatch();
});
window.addEventListener('pagehide', chanTidyStopWatch);
window.addEventListener('beforeunload', chanTidyStopWatch);
window.chanTidyStopWatch = chanTidyStopWatch;

/** 把 /api/channels 的响应灌进本地模型（GET 与 POST 共用这一份映射）。 */
function chanSetFrom(d) {
  const list = (d && d.channels) || [];
  chanDefaultKey = (d && d.defaultKey) || chanDefaultKey || 'main';
  chanChannels = list.map(function (c) {
    return {
      key: c.key || '', label: c.label || '',
      provider: c.provider === 's3' ? 's3' : 'telegram',
      kind: c.kind === 'files' ? 'files' : 'pages',
      chatId: c.chatId || '', workersBase: c.workersBase || '',
      botToken: c.botToken || '',      // 打码值，原样留着（见文件头约定 2）
      endpoint: c.endpoint || '', region: c.region || 'auto',
      bucket: c.bucket || '', publicBase: c.publicBase || '',
      prefix: c.prefix || 'mh', quotaGB: Number(c.quotaGB || 0),
      accessKey: c.accessKey || '', secretKey: c.secretKey || '',
      _new: false,
    };
  });
  const rules = (d && d.channelRules) || {};
  chanRules = Object.keys(rules).map(function (cat) { return { cat: cat, key: rules[cat] }; });
  chanPendingDel = [];
  chanDirty = false;
  chanRender();
}

/** 拉一次频道配置。失败只提示不抛 —— 设置页其它部分不该被它拖住。 */
async function chanLoad() {
  let d = null;
  try {
    d = await api('/api/channels');
  } catch (e) {
    chanNote('bad', '频道列表读取失败：' + ((e && e.message) || e));
    return;
  }
  chanSetFrom(d);
}

function chanNote(kind, text) {
  const el = $('chanNote');
  if (!el) return;
  el.className = 'hint chan-note' + (kind ? ' ' + kind : '');
  el.textContent = text || '';
}

/* -------------------------------- 渲染 -------------------------------- */

function chanKindOptions(cur) {
  const files = cur === 'files';
  // 卡片头只有 ~112px 宽，长文案会被 select 截断（"传图 + 建 Tele…"），
  // 所以用短标签；value 仍是 pages/files，逻辑不受影响。
  return '<option value="pages"' + (files ? '' : ' selected') + '>建页上传</option>'
    + '<option value="files"' + (files ? ' selected' : '') + '>只存文件</option>';
}

/** 库的类型。Telegram = 老样子（频道 + Bot + Worker 出图）；
 *  S3 = 任何说 S3 协议的桶（R2 / B2 / IDrive e2 / MinIO / 腾讯云 COS / 阿里云 OSS）。 */
function chanProvOptions(cur) {
  const s3 = cur === 's3';
  return '<option value="telegram"' + (s3 ? '' : ' selected') + '>Telegram</option>'
    + '<option value="s3"' + (s3 ? ' selected' : '') + '>S3 兼容</option>';
}

/** 一个输入格。secret=true 时 value 恒空、placeholder 放打码值（留空 = 不改动）。 */
function chanField(label, cls, value, placeholder, hint, secret, type) {
  return '<div class="field"><label>' + label + '</label>'
    + '<input type="' + (type || 'text') + '" class="' + cls + '" value="'
    + (secret ? '' : esc(value == null ? '' : String(value)))
    + '" placeholder="' + esc(placeholder || '') + '">'
    + (hint ? '<span class="hint">' + esc(hint) + '</span>' : '')
    + '</div>';
}

/** 一行通道：key / 名称 / 类型 / 用途 + 该类型的凭证。
 *
 *  Telegram：频道 ID + Bot Token + Worker 地址（原来那三个，一字未改）。
 *  S3：endpoint / 区域 / 桶 / AK / SK / 公开地址 / 路径前缀 / 免费额度。
 *  两套字段**只渲染当前类型那一套** —— 另一套的输入框不存在，收集时自然是空，
 *  后端也只按类型取自己那几个键，不会互相污染。 */
function chanRowHtml(c) {
  const isMain = c.key === chanDefaultKey;
  const masked = c.botToken || '';
  const lock = (isMain || !c._new);      // 已保存的通道（含 main）不许改 key
  const s3 = c.provider === 's3';
  return ''
    + '<div class="chanrow" data-chankey="' + esc(c.key) + '">'
    + '<div class="chanhead">'
    + '<input type="text" class="chan-key" value="' + esc(c.key)
    + '" placeholder="key（唯一，如 r2）"' + (lock ? ' disabled' : '') + '>'
    + '<input type="text" class="chan-label" value="' + esc(c.label || '') + '"'
    + ' placeholder="显示名（如 R2 图床）">'
    + '<select class="chan-prov" title="这个库用什么存图">' + chanProvOptions(c.provider) + '</select>'
    + '<select class="chan-kind">' + chanKindOptions(c.kind) + '</select>'
    + '<button type="button" class="ghost small chan-del"' + (isMain
      ? ' disabled title="main 是没配规则时的兜底库，不能删除"' : '') + '>删除</button>'
    + '</div>'
    + (isMain ? '<p class="hint chan-mainhint" title="默认库：没匹配到分类规则的书都进它，不能删除。Telegram 那条的 Token / 频道 ID / 转发地址与上面「手动填写」是同一份值。">'
      + '默认库，没配规则的书都进它，不能删除。</p>' : '')
    + (s3
 //：R2 这一条原来把 8 个格子平铺，看着比 Telegram 复杂一倍 —— 可实际上
      // 端点/区域/两把密钥/公开地址全是程序自己算的（见 cfr2.s3_keys、cf.provision）。
      // 主视图只留「桶名」，其余收进抽屉；B2 / MinIO 才真的需要手填。
      ? '<p class="hint">R2 只要<b>上面那个 Token</b> + 这里填<b>桶名</b>就够了：'
        + '端点、区域、两把密钥、公开地址程序都会自己算好，「一键准备」一次全填。</p>'
        + '<div class="grid3">'
        + chanField('桶名', 'chan-bucket', c.bucket, 'manga', '')
        + '</div>'
        + '<details class="exp"><summary>手动填写（R2 一般不用动；B2 / MinIO 才要）</summary>'
        + '<div class="grid3">'
        + chanField('Endpoint', 'chan-endpoint', c.endpoint,
                    'https://<账号>.r2.cloudflarestorage.com',
                    'R2 / B2 / MinIO 的 S3 地址，不带桶名')
        + chanField('区域', 'chan-region', c.region || 'auto',
                    'auto', 'R2 填 auto；B2 填 us-west-004 这类')
        + chanField('Access Key', 'chan-ak', '', c.accessKey || '未设置',
                    c.accessKey ? '留空=不改动' : '未设置', true, 'password')
        + chanField('Secret Key', 'chan-sk', '', c.secretKey || '未设置',
                    c.secretKey ? '留空=不改动' : '未设置', true, 'password')
        + chanField('公开访问地址', 'chan-pub', c.publicBase,
                    'https://img.example.com/',
                    '桶的公开域名，图靠它显示（建阅读页必须要）')
        + chanField('路径前缀', 'chan-prefix', c.prefix || 'mh', 'mh',
                    '桶里放在哪个目录下')
        + chanField('免费额度(GB)', 'chan-quota', c.quotaGB || 0, '10',
                    '只用来算"还剩多少"，超了是云端拒绝')
        + '</div></details>'
      : '<div class="grid3">'
        + chanField('频道 ID', 'chan-chat', c.chatId, '-100xxx', '')
        + chanField('机器人 Token', 'chan-token', '', masked || '未设置（可留空）',
                    masked ? '留空=不改动' : '未设置', true, 'password')
        + chanField('Worker 地址', 'chan-base', c.workersBase, '…/i/',
                    '必须以 /i/ 结尾；留空则用 main 那份')
        + '</div>')
    + '<div class="chan-foot">'
    + '<span class="chan-use" data-use="' + esc(c.key) + '">'
    + (s3 ? '容量：点「刷新容量」查一次' : 'Telegram 不限容量')
    + '</span>'
    + (isMain ? '' : '<button type="button" class="ghost small chan-setdef" title="设为默认上传库（没匹配分类规则的书都进它）">设为默认</button>')
    + '<button type="button" class="ghost small chan-test" title="真连一次：Telegram 走 getMe，S3 列一次桶（只读，不会在你桶里留东西）">测试</button>'
    + '</div>'
    + '</div>';
}

/** 一条库的容量文案。**只报真数字**：列过桶（exact）才说"已用多少"，
 *  查不到就说查不到 —— 编一个 0 上去比不显示更糟。 */
function chanUseText(s) {
  if (!s || s.provider !== 's3') return 'Telegram 不限容量';
  if (s.bytes == null) return '容量查不到：' + (s.error || '没连上');
  const used = Number(s.bytes) || 0;
  const quota = Number(s.quota) || 0;
  let t = '已用 ' + fmtBytes(used);
  if (quota > 0) t += ' / ' + fmtBytes(quota) + '（还剩 ' + fmtBytes(Math.max(0, quota - used)) + '）';
  t += ' · ' + (Number(s.objects) || 0) + ' 个对象';
  return t;
}

/** 真去列一遍桶（S3 没有"查账户已用"的接口）。只在点按钮时跑，不轮询。 */
async function chanLoadUsage() {
  const btn = $('chanUsage');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '正在查…'; }
  try {
    const d = await api('/api/stores/usage');
    const byKey = {};
    (d.stores || []).forEach(function (s) { byKey[s.key] = s; });
    document.querySelectorAll('.chanrow').forEach(function (row) {
      const el = row.querySelector('.chan-use');
      if (!el) return;
      const s = byKey[row.getAttribute('data-chankey')];
      if (!s) { el.textContent = '这条还没保存过，保存后才能查'; return; }
      el.textContent = chanUseText(s);
      const q = Number(s.quota) || 0;
      const ratio = q > 0 && s.bytes != null ? s.bytes / q : 0;
      el.className = 'chan-use' + (s.bytes == null && s.provider === 's3' ? ' bad'
        : (ratio >= 0.95 ? ' over' : (ratio >= 0.8 ? ' warn' : '')));
    });
  } catch (e) {
    if (btn) btn.textContent = '查询失败';
    toast('容量查询失败：' + ((e && e.message) || e), 5000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

function chanChannelOptions(cur) {
  return chanChannels.map(function (c) {
    return '<option value="' + esc(c.key) + '"' + (c.key === cur ? ' selected' : '') + '>'
      + esc(c.label || c.key) + '（' + esc(c.key) + '）</option>';
  }).join('');
}

function chanRuleRowHtml(r) {
  return '<div class="chanrule">'
    + '<input type="text" class="chan-rule-cat" list="chanCatList" value="' + esc(r.cat || '')
    + '" placeholder="分类名（manga 根目录下的一级文件夹）">'
    + '<span class="chan-arrow">→</span>'
    + '<select class="chan-rule-key">' + chanChannelOptions(r.key) + '</select>'
    + '<button type="button" class="ghost small chan-rule-del">删除</button>'
    + '</div>';
}

/** 分类候选：漫画库里读到的分类 + 已经配了规则的分类（不为它多发一个请求）。 */
function chanCatOptions() {
  const set = new Set();
  try {
    const books = (typeof LIB !== 'undefined' && LIB.books) || [];
    books.forEach(function (b) { if (b && b.category) set.add(b.category); });
  } catch (e) { }
  chanRules.forEach(function (r) { if (r && r.cat) set.add(r.cat); });
  return [...set].sort(function (a, b) { return a.localeCompare(b, 'zh'); });
}

function chanRenderCats() {
  const dl = $('chanCatList');
  if (!dl) return;
  dl.innerHTML = chanCatOptions().map(function (c) {
    return '<option value="' + esc(c) + '"></option>';
  }).join('');
}

function chanRender() {
  const box = $('chanList');
  if (box) {
    box.innerHTML = chanChannels.length
      ? chanChannels.map(chanRowHtml).join('')
      : '<p class="hint">还没有频道。点「+ 新增频道」加一条。</p>';
  }
  const rbox = $('chanRules');
  if (rbox) {
    rbox.innerHTML = chanRules.length
      ? chanRules.map(chanRuleRowHtml).join('')
      : '<p class="hint">没有规则：所有分类都走 main。</p>';
  }
  const cnt = $('chanCount');
  if (cnt) cnt.textContent = String(chanChannels.length);
  chanRenderCats();
}

/* ---------------- 界面 → 模型（保存与增删之前都要先收一遍） ---------------- */

function chanCollectChannels() {
  const out = [];
  const box = $('chanList');
  if (!box) return out;
  const rows = box.querySelectorAll('.chanrow');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const old = chanChannels[i] || {};
    const val = function (sel) {
      const el = row.querySelector(sel);
      return el ? String(el.value || '').trim() : '';
    };
    const typed = val('.chan-token');
    const ak = val('.chan-ak');
    const sk = val('.chan-sk');
    out.push({
      key: val('.chan-key') || old.key || '',
      label: val('.chan-label'),
      provider: val('.chan-prov') === 's3' ? 's3' : 'telegram',
      kind: val('.chan-kind') === 'files' ? 'files' : 'pages',
      chatId: val('.chan-chat'),
      // ★ 约定 2：留空就把服务端给回来的打码值原样送回去（不做任何加工）
      botToken: typed ? typed : (old.botToken || ''),
      workersBase: val('.chan-base'),
      endpoint: val('.chan-endpoint'),
      region: val('.chan-region'),
      bucket: val('.chan-bucket'),
      publicBase: val('.chan-pub'),
      prefix: val('.chan-prefix'),
      quotaGB: Number(val('.chan-quota') || 0),
      accessKey: ak ? ak : (old.accessKey || ''),
      secretKey: sk ? sk : (old.secretKey || ''),
      _new: !!old._new,
    });
  }
  return out;
}

function chanCollectRules() {
  const out = [];
  const box = $('chanRules');
  if (!box) return out;
  const rows = box.querySelectorAll('.chanrule');
  for (let i = 0; i < rows.length; i++) {
    const catEl = rows[i].querySelector('.chan-rule-cat');
    const keyEl = rows[i].querySelector('.chan-rule-key');
    const cat = catEl ? String(catEl.value || '').trim() : '';
    const key = keyEl ? String(keyEl.value || '').trim() : '';
    if (cat) out.push({ cat: cat, key: key });      // 空分类名不提交（后端也会丢）
  }
  return out;
}

/* ------------------------------ 增 / 删 ------------------------------ */

/** 给新通道挑一个没被占用的 key（key 是主键，撞了后端会直接拒）。 */
function chanNewKey() {
  const used = new Set(chanChannels.map(function (c) { return c.key; }));
  for (let i = 1; i < 200; i++) {
    if (!used.has('ch' + i)) return 'ch' + i;
  }
  return 'ch' + Date.now();
}

function chanAddChannel() {
  chanAddPreset('telegram');
}

/** 新增一条库。`prov` 决定要不要预填模板 —— 对没接触过对象存储的人，
 *  「endpoint / region / prefix」这三格是纯天书，预填能省掉大半出错。
 *  模板里的 endpoint 故意写成"替换成…"这种一眼就知道要改的值：
 *  忘了改，「测试」会原样把它回显出来，比默默拼出一个错地址好查得多。 */
function chanAddPreset(prov) {
  chanChannels = chanCollectChannels();     // 先把界面上已改的收回来（否则会丢）
  const row = {
    key: chanNewKey(), label: '', provider: 'telegram',
    kind: 'pages',       // 新通道默认 kind=pages
    chatId: '', workersBase: '', botToken: '', _new: true,
    endpoint: '', region: 'auto', bucket: '', publicBase: '', prefix: 'mh',
    quotaGB: 0, accessKey: '', secretKey: '',
  };
  if (prov === 'r2') {
    row.provider = 's3';
    row.label = 'R2 图床';
    row.region = 'auto';
    row.endpoint = 'https://替换成你的账户ID.r2.cloudflarestorage.com';
    row.publicBase = '';
    row.quotaGB = 10;
  } else if (prov === 'b2') {
    row.provider = 's3';
    row.label = 'B2 存储';
    row.region = 'us-west-004';
    row.endpoint = 'https://s3.us-west-004.backblazeb2.com';
    row.quotaGB = 10;
  }
  chanChannels.push(row);
  chanTouch();
  chanRender();
  const keys = $('chanList').querySelectorAll('.chan-key');
  if (keys.length && keys[keys.length - 1].focus) keys[keys.length - 1].focus();
  return false;
}

/** 真连一次这条库。**这是"我填对了吗"的唯一答案** —— 光看输入框永远看不出来。
 *  S3 只 list 不写：在用户桶里留测试对象，比"没验到写"更糟。 */
async function chanTestRow(btn) {
  const row = btn.closest ? btn.closest('.chanrow') : null;
  if (!row) return;
  const key = row.getAttribute('data-chankey');
  const use = row.querySelector('.chan-use');
  if (!key) {
    if (use) use.textContent = '先保存这条库，再点测试（新加的还没有 key）';
    return;
  }
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '测试中…';
  if (use) { use.textContent = '正在连…'; use.className = 'chan-use'; }
  try {
    const r = await post('/api/store/probe', { key: key });
    if (r && r.ok) {
      const info = r.info || {};
      if (use) {
        use.textContent = r.provider === 's3'
          ? ('连上了：桶 ' + (info.bucket || '?') + ' · ' + (Number(info.objects) || 0)
             + ' 个对象 · 出图 ' + (info.publicBase || '未填')
             + (info.note ? ' · ' + info.note : ''))
          : ('连上了：' + (info.username ? '@' + info.username : (info.name || '机器人'))
             + ' · 出网走 ' + ((r.net && r.net.source) || '?'));
        use.className = 'chan-use ok';
      }
      if (window.MHSYNC && typeof MHSYNC.connectSync === 'function') {
        var syncTarget = (r.provider === 's3' ? 's3:' : 'tg:') + key;
        MHSYNC.connectSync({ target: syncTarget, mode: 'auto', toast: true });
      }
    } else {
      if (use) {
        use.textContent = '没通：' + ((r && r.error) || '未知原因');
        use.className = 'chan-use bad';
      }
    }
  } catch (e) {
    if (use) {
      use.textContent = '测试失败：' + ((e && e.message) || e);
      use.className = 'chan-use bad';
    }
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function chanDeleteChannel(btn) {
  const row = btn.closest ? btn.closest('.chanrow') : null;
  if (!row) return;
  const keyEl = row.querySelector('.chan-key');
  const labEl = row.querySelector('.chan-label');
  const key = keyEl ? String(keyEl.value || '').trim() : '';
  const label = labEl ? String(labEl.value || '').trim() : '';
  if (!key || key === chanDefaultKey) return;       // main 的按钮本来就 disabled
  const saved = !!(keyEl && keyEl.disabled);        // 已保存的才需要让后端删
  const snapChannels = chanCollectChannels();
  const snapRules = chanCollectRules();
  const applyRemove = function () {
    chanChannels = chanCollectChannels().filter(function (c) { return c.key !== key; });
    if (saved && chanPendingDel.indexOf(key) < 0) chanPendingDel.push(key);
    // 指向被删通道的规则一并去掉：界面上留着会让人以为它还生效
    chanRules = chanCollectRules().filter(function (r) { return r.key !== key; });
    chanTouch();
    chanRender();
    toast(saved ? '已从列表移除，点「保存频道设置」生效' : '已从列表移除');
  };
  if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
    /* 界面先移除，6 秒后到点才真正落到待删除名单；撤回恢复原列表。 */
    chanChannels = snapChannels.filter(function (c) { return c.key !== key; });
    chanRules = snapRules.filter(function (r) { return r.key !== key; });
    chanRender();
    window.MHUNDO.defer({
      msg: '已移除频道「' + (label || key) + '」',
      run: applyRemove,
      cancel: function () {
        chanChannels = snapChannels;
        chanRules = snapRules;
        chanRender();
      }
    });
    return;
  }
  const ok = await appConfirm('删除频道 **' + (label || key) + '**（' + key + '）？\n\n'
    + (saved
      ? '保存后它就不再可用；指向它的分类规则会被一起丢弃（那些分类回到 main）。\n'
      : '这条还没保存，直接从列表里去掉。\n')
    + '已经传上去的图、已经建好的阅读页**都不会**被删除。');
  if (!ok) return;
  applyRemove();
}

function chanAddRule() {
  chanRules = chanCollectRules();
  chanRules.push({ cat: '', key: chanDefaultKey });
  chanTouch();
  chanRender();
  const els = $('chanRules').querySelectorAll('.chan-rule-cat');
  if (els.length && els[els.length - 1].focus) els[els.length - 1].focus();
  return false;
}

/* 点击走委托：列表是整块重绘的，逐行绑事件会随重绘一起丢 */
function chanListClick(ev) {
  const t = ev && ev.target;
  if (!t || !t.closest) return;
  const del = t.closest('.chan-del');
  if (del) {
    if (!del.disabled) chanDeleteChannel(del);
    return;
  }
  const test = t.closest('.chan-test');
  if (test && !test.disabled) chanTestRow(test);
  const setdef = t.closest('.chan-setdef');
  if (setdef && !setdef.disabled) chanSetDefault(setdef);
}

/** 设为默认上传库：只改 defaultStore 并清掉旧 runStore，不动其它频道配置。 */
async function chanSetDefault(btn) {
  const row = btn.closest ? btn.closest('.chanrow') : null;
  if (!row) return;
  const keyEl = row.querySelector('.chan-key');
  const key = String((keyEl && keyEl.value) || row.getAttribute('data-chankey') || '').trim();
  if (!key || key === chanDefaultKey) return;
  if (keyEl && !keyEl.disabled) {
    toast('先保存这条库，再设为默认', 3600);
    return;
  }
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '设置中…';
  try {
    const r = await post('/api/channels/default', { key: key });
    if (!r || !r.ok) throw new Error((r && r.error) || '设置失败');
    chanChannels = chanCollectChannels();
    chanDefaultKey = key;
    chanRender();
    toast('默认上传库已切换为「' + key + '」', 3600);
    chanNote('ok', '默认上传库已切换为「' + key + '」，没配分类规则的书都进它。');
    if (window.RUNSTORE && typeof RUNSTORE.load === 'function') RUNSTORE.load(true);
  } catch (e) {
    btn.disabled = false;
    btn.textContent = old;
    toast('设置默认库失败：' + ((e && e.message) || e), 5000);
  }
}

/** 换类型要**重画这一行**：Telegram 和 S3 的输入格是两套，不重画就会出现
 *  「界面上有 8 个框、实际存了 3 个」这种对不上的状态。先收再画，已填的值不丢。 */
function chanProvChange(ev) {
  const t = ev && ev.target;
  if (!t || !t.classList || !t.classList.contains('chan-prov')) return;
  chanChannels = chanCollectChannels();
  chanTouch();
  chanRender();
}

function chanRuleClick(ev) {
  const t = ev && ev.target;
  const btn = (t && t.closest) ? t.closest('.chan-rule-del') : null;
  if (!btn) return;
  const box = $('chanRules');
  const row = btn.closest('.chanrule');
  const rows = box ? Array.prototype.slice.call(box.querySelectorAll('.chanrule')) : [];
  const idx = row ? rows.indexOf(row) : -1;
  chanRules = chanCollectRules();
  if (idx >= 0) chanRules.splice(idx, 1);
  chanTouch();
  chanRender();
}

/** 频道区任何输入都算"有未保存改动" —— 这样 loadConfig 不会把它刷掉。 */
function chanTouch() {
  chanDirty = true;
  chanNote('', '有未保存的频道改动 —— 点「保存频道设置」生效');
}

/* ------------------------------- 保存 ------------------------------- */

async function chanSaveChannels() {
  const btn = $('chanSave');
  const old = btn ? btn.textContent : '';
  const channels = chanCollectChannels();
  chanRules = chanCollectRules();
  // 先在前端拦一遍最要命的几种：key 空 / 重复 / main 丢了。
  // （后端也会拒，但那要等一个来回，错误信息也没这么直白。）
  if (!channels.some(function (c) { return c.key === chanDefaultKey; })) {
    chanNote('bad', '列表里没有默认频道 ' + chanDefaultKey + '，已停止保存');
    toast('列表里没有默认频道 ' + chanDefaultKey + '，已停止保存', 5000);
    return;
  }
  const seen = new Set();
  for (let i = 0; i < channels.length; i++) {
    if (!channels[i].key) {
      chanNote('bad', '有频道的 key 是空的，先填上');
      toast('有频道的 key 是空的，先填上', 4000);
      return;
    }
    if (seen.has(channels[i].key)) {
      chanNote('bad', '频道 key 重复：' + channels[i].key);
      toast('频道 key 重复：' + channels[i].key, 4000);
      return;
    }
    seen.add(channels[i].key);
  }
  const rules = {};
  chanRules.forEach(function (r) { if (r.cat && r.key) rules[r.cat] = r.key; });

  if (btn) { btn.disabled = true; btn.textContent = '正在保存…'; }
  try {
    const res = await post('/api/channels', {
      channels: channels, channelRules: rules, delete: chanPendingDel,
    });
    chanSetFrom(res);        // 用**响应**重绘：token 又变回打码值、_new 清掉
    let msg = '频道设置已保存';
    if (res && res.note) msg += '：' + res.note;
    if (res && (res.droppedRules || []).length) {
      msg += '（丢弃：' + res.droppedRules.map(function (d) {
        return d.category + ' → ' + d.channel;
      }).join('、') + '）';
    }
    chanNote('ok', msg);
    toast(msg, 5000);
    // main 的三元组会被后端同步回 telegram 那组的三个旧键 → 必须重读一次配置，
    // 否则上面「频道 ID / 图片转发地址 / Token 状态」还停在旧值上（分叉最难查）。
    try { await loadConfig(); } catch (e2) { }
    if (window.MHSYNC && typeof MHSYNC.connectSync === 'function') {
      MHSYNC.connectSync({ mode: 'auto', toast: true });
    }
  } catch (e) {
    const err = (e && e.message) || String(e);     // 后端返回的 error 原文，别吞
    chanNote('bad', '保存失败：' + err);
    showSaveNote('bad', '<b>✗ 频道设置保存失败</b>' + esc(err));
    toast('频道保存失败：' + err, 5000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

/* --------------------------- 整理 TG 旧仓库 --------------------------- */

/** 只允许沿用旧仓库的 Bot Token / Worker 地址（换 Bot 会让旧 file_id 失效）。 */
function chanTidyOpen() {
  if (typeof PANEL === 'undefined' || !PANEL || typeof PANEL.open !== 'function') {
    toast('面板组件还没就绪', 3000);
    return;
  }
  const tgs = chanChannels.filter(function (c) { return c.provider === 'telegram' && c.key; });
  if (!tgs.length) {
    toast('先添加并保存一个 Telegram 仓库', 4000);
    return;
  }
  let def = tgs.some(function (c) { return c.key === chanDefaultKey; }) ? chanDefaultKey : tgs[0].key;
  const opts = tgs.map(function (c) {
    return '<option value="' + esc(c.key) + '"' + (c.key === def ? ' selected' : '') + '>'
      + esc(c.label || c.key) + '（' + esc(c.key) + '）</option>';
  }).join('');
  const html = ''
    + '<div class="tidybox" style="display:flex;flex-direction:column;gap:12px">'
    + '<p class="hint">Telegram 早期逐张传的图片存在消息 ID 缺失，软件无法按图片 ID 删除它们。最干净的做法是：新建一个空 Telegram 频道并把你这台 Bot 加为管理员，软件把书按 10 页一相册整整齐齐搬过去，原 Telegraph 阅读页链接保持不变。</p>'
    + '<p class="hint">Telegram 官方 Bot 接口不允许机器人创建新频道，这一步需要你在 Telegram 里手动建一下（约 30 秒）。</p>'
    + '<div class="field"><label>旧仓库（沿用它的 Bot Token 与 Worker 地址）</label>'
    + '<select id="tidyFrom" class="tidy-from">' + opts + '</select></div>'
    + '<div class="field"><label>新仓库名称</label>'
    + '<input id="tidyLabel" type="text" value="TG 相册库" placeholder="TG 相册库"></div>'
    + '<div class="field"><label>新频道 ID</label>'
    + '<input id="tidyChat" type="text" placeholder="-100… 或 @频道名"></div>'
    + '<p class="hint">只支持同一个 Bot 换频道：新仓库会自动沿用旧仓库的 Bot Token 与 Worker 出图地址。旧频道里的早期散图不会自动删除，确认新书与阅读页正常后可自行清理。</p>'
    + '<div class="ws-actbar"><button id="tidyGo" class="primary small" type="button">开始整理</button></div>'
    + '<p class="hint bad" id="tidyErr"></p>'
    + '</div>';
  PANEL.open('tgtidy', {
    title: '整理 TG 旧仓库',
    badge: '同 Bot 换新频道',
    html: html,
    onMount: function () {
      const btn = $('tidyGo');
      if (btn) btn.onclick = chanTidyGo;
    },
  });
}

async function chanTidyGo() {
  const btn = $('tidyGo');
  const errEl = $('tidyErr');
  const from = $('tidyFrom') ? $('tidyFrom').value : '';
  const label = $('tidyLabel') ? String($('tidyLabel').value || '').trim() : '';
  const chatId = $('tidyChat') ? String($('tidyChat').value || '').trim() : '';
  if (errEl) errEl.textContent = '';
  if (!from) { if (errEl) errEl.textContent = '请选择旧仓库'; return; }
  if (!chatId) { if (errEl) errEl.textContent = '请填写新频道 ID'; return; }
  if (btn) { btn.disabled = true; btn.textContent = '正在校验新频道…'; }
  try {
    const res = await post('/api/channels/tg_tidy', {
      from: from, label: label || 'TG 相册库', chatId: chatId,
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '整理启动失败');
    if (typeof PANEL !== 'undefined' && PANEL && typeof PANEL.close === 'function') PANEL.close('tgtidy');
    const total = Number(res.total) || 0;
    const added = Number(res.added) || 0;
    const skipped = Number(res.skipped) || 0;
    const newLabel = res.label || label;
    const msg = '已新建仓库「' + newLabel + '」并加入整理队列：' + added + ' / ' + total + ' 本'
      + (skipped ? '（' + skipped + ' 本已在队列中，跳过）' : '')
      + (res.defaultStore || res.defaultChanged ? '；默认上传库已切到新仓库「' + newLabel + '」' : '')
      + ((res.started || (res.queue && res.queue.running)) ? '，正在后台搬家。' : '，队列当前未启动，请到队列抽屉点继续。');
    toast(msg, 6000);
    chanNote('ok', msg);
    try { await chanLoad(); } catch (e) { }
    if (res.paths && res.paths.length) chanTidyWatch(res.paths, res.label || label, total, res.storeKey || '');
  } catch (e) {
    if (errEl) errEl.textContent = '失败：' + ((e && e.message) || e);
    toast('整理失败：' + ((e && e.message) || e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '开始整理'; }
  }
}

/** 只看本次入队的 path 列表是否全部落定（不拿全局 running/pending 卡无关任务）。 */
function chanTidyWatch(paths, label, total, storeKey) {
  chanTidyStopWatch();
  const token = chanTidyToken;
  const want = {};
  paths.forEach(function (p) { want[String(p)] = true; });
  const started = Date.now();
  const MAX_MS = 60 * 60 * 1000;
  const schedule = function (ms) {
    if (token !== chanTidyToken) return;
    chanTidyTimer = setTimeout(function () {
      chanTidyTimer = 0;
      if (token !== chanTidyToken) return;
      tick();
    }, ms);
  };
  const finish = async function (items, timedOut) {
    if (token !== chanTidyToken) return;
    let okN = items.filter(function (it) { return it.status === 'done'; }).length;
    try {
      const lib = await api('/api/library');
      if (lib && Array.isArray(lib.books)) {
        const matched = lib.books.filter(function (b) {
          return want[String(b.path)] && b.store === storeKey;
        });
        if (matched.length > okN) okN = matched.length;
      }
    } catch (e) { }
    if (token !== chanTidyToken) return;
    const badN = Math.max(0, total - okN);
    const tail = '。旧频道里的早期散图因 Telegram 接口限制未自动删除，软件已不再引用它们——你确认新书与阅读页正常后，可在 Telegram 里自行删除旧频道（或清空旧频道聊天记录）。';
    if (timedOut) {
      const t = '整理观察已超时（最长 60 分钟）：当前已落定 ' + okN + ' / ' + total
        + ' 本，其余请到队列抽屉查看进度或重试' + tail;
      toast(t, 12000);
      chanNote('bad', t);
      return;
    }
    let summary = '已整理到「' + label + '」' + okN + ' / ' + total + ' 本';
    if (badN > 0) {
      summary += '（' + badN + ' 本失败或未入队/未搬完，可在队列里查看并重试；未搬成的书仍留在原库）';
    } else {
      summary += '，原阅读页链接已全部保留';
    }
    summary += tail;
    toast(summary, 12000);
    chanNote(badN ? 'bad' : 'ok', summary);
  };
  const tick = async function () {
    if (token !== chanTidyToken) return;
    try {
      if (typeof currentTab === 'function' && currentTab() !== 'set') { chanTidyStopWatch(); return; }
    } catch (e) { }
    let snap = null;
    try { snap = await api('/api/queue'); } catch (e) { snap = null; }
    if (token !== chanTidyToken) return;
    const timedOut = Date.now() - started > MAX_MS;
    if (!snap) {
      if (timedOut) return finish([], true);
      schedule(2000);
      return;
    }
    const items = (snap.items || []).filter(function (it) { return want[String(it.path)]; });
    const byPath = {};
    items.forEach(function (it) { byPath[String(it.path)] = it; });
    const allSettled = paths.every(function (p) {
      const it = byPath[String(p)];
      if (!it) return true;          // 已经不在队列（移出 / 清掉）也算落定
      return it.status === 'done' || it.status === 'error'
        || it.status === 'cancelled' || it.status === 'skipped';
    });
    if (!allSettled && !timedOut) { schedule(2000); return; }
    finish(items, timedOut && !allSettled);
  };
  schedule(1500);
}

