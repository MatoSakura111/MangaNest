/** 设置页频道子模块：channels-list.js — 频道配置读取、容量查询与列表/规则渲染、界面收集。 */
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
