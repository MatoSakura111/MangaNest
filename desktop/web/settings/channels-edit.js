/** 设置页频道子模块：channels-edit.js — 频道/规则增删改、事件委托、默认库切换与保存。 */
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
