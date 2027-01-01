/* ============================ 设置 → 动画与播放（U2） ============================ */
window.MHANIME_SETTINGS = (function () {
  var bound = false;
  var enhVendor = 0;
  var installedTiers = [];
  function setDirty(on) {
    var d = $('wsAnimeDirty');
    if (d) d.hidden = !on;
  }

  /* Anime4K 当前档位已装时禁用「安装」并标成已安装，避免重复复制/误以为没装。 */
  function paintSr() {
    var tier = String(($('wsBtTier') || {}).value || 'm').toLowerCase();
    var btn = $('wsSrInstall');
    if (!btn) return;
    var have = installedTiers.indexOf(tier) >= 0;
    btn.disabled = have;
    btn.textContent = have ? '已安装' : '安装';
    btn.title = have ? '当前档位已安装，无需重复安装' : '';
  }

  function tierNote(t, vendor) {
    window.DedupD4.tierNote($('wsBtTier'), $('wsBtTierNote'), t, vendor,
      '档位越高越吃 GPU；改完点「安装」只装该档三件套。');
  }

  function paintOsList() {
    window.DedupD4.paintOsList($('wsOsList'), {
      attr: 'data-ws-os', labelClass: 'ws-os-pill', labelTitle: '点击启用或停用该在线源',
      onChange: function () { saveAll(true); }, textFirst: true
    });
  }

  function paintSubStatus() {
    window.DedupD4.paintSubStatus($('wsOsSubState'), {
      emptyText: '留空使用内置快照；上次更新：还没拉取过'
    });
  }

  function paintEnhance() {
    window.DedupD4.paintEnhance({
      el: function () { return $('wsEnhState'); },
      base: function () { return $('wsBtEnhBase'); },
      install: function (r, j) {
        var btn = $('wsEnhInstall');
        if (!btn) return;
        var gv = Number((r.gpu && r.gpu.vendor_id) || 0);
        var gpuName = String((r.gpu && r.gpu.name) || '');
        var backends = r.backends || [];
        var intelDgpu = gv === 0x8086 && /\b[AB]\d{3}\b/.test(gpuName);
        /* 已装齐推荐后端时收起下载入口，避免手滑重下整包；
           仅 i 卡独显缺 OpenVINO 增量时保留「下载 Intel 加速包」。 */
        var needOv = !!r.installed && intelDgpu && backends.indexOf('ov') < 0;
        btn.hidden = !!r.installed && !needOv;
        btn.disabled = !!j.running;
        btn.dataset.backend = needOv ? 'ov' : '';
        btn.textContent = j.running
          ? (needOv ? '下载 Intel 加速包中…' : '下载插帧包中…')
          : (needOv ? '下载 Intel 加速包' : '下载插帧包');
      },
      rs: function () { return $('wsRsInstall'); },
      remove: function () { return $('wsEnhRemove'); },
      catchText: '读不到插帧包状态'
    });
  }

  function saveAll(silent) {
    var osEnabled = !!($('wsOsEnabled') || {}).checked;
    var osSub = ((($('wsOsSubUrl') || {}).value) || '').trim();
    var boxes = document.querySelectorAll('#wsOsList [data-ws-os]');
    var osSources = boxes.length ? {} : null;
    Array.prototype.forEach.call(boxes, function (cb) {
      osSources[cb.getAttribute('data-ws-os')] = !!cb.checked;
    });
    var cfgPatch = {
      animeOnsrcEnabled: osEnabled,
      animeOnsrcSubscription: osSub
    };
    if (osSources) cfgPatch.animeOnsrcSources = osSources;
    var jobs = [post('/api/config', cfgPatch)];
    if (!window.MHWEB) {
      var enhBase = ((($('wsBtEnhBase') || {}).value) || '').trim();
      if (enhBase) cfgPatch.animeEnhanceBase = enhBase;
      jobs.push(post('/api/anime/plugins/toggle', {
        frameMode: !!($('wsBtFrameGen') || {}).checked ? 'rife' : 'off',
        frameHeight: Number(($('wsBtFrameH') || {}).value || 0),
        superRes: !!($('wsBtSuperRes') || {}).checked,
        tier: ($('wsBtTier') || {}).value || 'm'
      }).catch(function () { return null; }));
    }
    return Promise.all(jobs).then(function () {
      setDirty(false);
      /* 与「保存设置」共用同一 savenote 反馈，不再各弹独立成功 toast。 */
      if (!silent && typeof window.showSaveNote === 'function') {
        window.showSaveNote('ok', '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.8"/></svg><span>已保存</span>');
      }
      setTimeout(paintSubStatus, 1000);
    }).catch(function (e) {
      toast('保存失败：' + ((e && e.message) || e), 4000);
    });
  }

  function bindOnce() {
    if (bound) return;
    bound = true;
    ['wsOsEnabled', 'wsBtFrameGen', 'wsBtFrameH', 'wsBtSuperRes', 'wsBtTier'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('change', function () {
        if (id === 'wsBtTier') { tierNote(el.value, enhVendor); paintSr(); }
        saveAll(true);
      });
    });
    ['wsOsSubUrl', 'wsBtEnhBase'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('input', function () { setDirty(true); });
      el.addEventListener('blur', function () { saveAll(true); });
    });
    var saveBtn = $('wsAnimeSave');
    if (saveBtn) saveBtn.onclick = function () { saveAll(false); };
    var resetBtn = $('wsOsReset');
    if (resetBtn) resetBtn.onclick = function () {
      if ($('wsOsEnabled')) $('wsOsEnabled').checked = true;
      Array.prototype.forEach.call(document.querySelectorAll('#wsOsList [data-ws-os]'), function (cb) {
        cb.checked = true;
      });
      if ($('wsOsSubUrl')) $('wsOsSubUrl').value = '';
      saveAll(false);
    };
    var srInst = $('wsSrInstall');
    if (srInst) srInst.onclick = function () {
      var tier = ($('wsBtTier') || {}).value || 'm';
      srInst.disabled = true;
      post('/api/anime/plugins/superres/install', { tier: tier }).then(function (r) {
        srInst.disabled = false;
        if (!r || !r.ok) { toast('没装成：' + ((r && r.error) || '未知原因'), 5200); return; }
        toast('Anime4K ' + String(r.installedTier || tier).toUpperCase() + ' 档已安装', 3600);
        if (Array.isArray(r.installedTiers)) {
          installedTiers = r.installedTiers.map(function (x) { return String(x).toLowerCase(); });
          paintSr();
        }
        load();
      }).catch(function (e) { srInst.disabled = false; toast('没装成：' + ((e && e.message) || e), 4600); });
    };
    function confirmRemove(btn, msg, url, okMsg, errMs, after) {
      if (!btn) return;
      btn.onclick = function () {
        appConfirm(msg).then(function (yes) {
          if (!yes) return;
          post(url, {}).then(function (r) {
            if (!r || !r.ok) { toast('没卸载成：' + ((r && r.error) || '未知原因'), errMs); return; }
            toast(okMsg, 3200);
            after();
          }).catch(function () { toast('没卸载成', 4200); });
        });
      };
    }
    confirmRemove($('wsSrRemove'), '卸载 Anime4K 超分模块？会清理已安装的 shader 文件。',
      '/api/anime/plugins/superres/remove', 'Anime4K 超分已卸载', 4600, load);
    function startEnh(backend) {
      var btn = backend === 'rs' ? $('wsRsInstall') : $('wsEnhInstall');
      var base = ((($('wsBtEnhBase') || {}).value) || '').trim();
      if (btn) btn.disabled = true;
      var payload = backend ? { base: base, backend: backend } : { base: base };
      post('/api/anime/enhance/install', payload).then(function (r) {
        if (!r || !r.ok) {
          if (btn) btn.disabled = false;
          if (r && r.alreadyInstalled) {
            toast(r.error || '已经装好了，无需重复下载', 4600);
            paintEnhance();
            return;
          }
          toast('没开始下载：' + ((r && r.error) || '未知原因'), 5600);
          return;
        }
        toast(backend === 'rs' ? '开始下载 Rust 轻量包…'
          : (backend === 'ov' ? '开始下载 Intel 加速包…' : '开始下载插帧包…'), 3000);
        if (base) post('/api/config', { animeEnhanceBase: base }).catch(function () { });
        paintEnhance();
      }).catch(function (e) {
        if (btn) btn.disabled = false;
        toast('没开始下载：' + ((e && e.message) || e), 4600);
      });
    }
    if ($('wsEnhInstall')) $('wsEnhInstall').onclick = function () { startEnh(this.dataset.backend || ''); };
    if ($('wsRsInstall')) $('wsRsInstall').onclick = function () { startEnh('rs'); };
    confirmRemove($('wsEnhRemove'), '卸载插帧引擎？会清理 extras\\enhance\\current 与 previous。',
      '/api/anime/enhance/remove', '插帧引擎已卸载', 5200, paintEnhance);
  }

  function load() {
    bindOnce();
    (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (r) {
      var c = (r && r.config) || {};
      if ($('wsOsEnabled')) $('wsOsEnabled').checked = c.animeOnsrcEnabled !== false;
      if ($('wsOsSubUrl')) $('wsOsSubUrl').value = String(c.animeOnsrcSubscription || '');
      if ($('wsBtEnhBase') && c.animeEnhanceBase) $('wsBtEnhBase').value = String(c.animeEnhanceBase);
      setDirty(false);
    }).catch(function () { });
    if (!window.MHWEB) {
      api('/api/anime/plugins').then(function (p) {
        if (!p || !p.ok) return;
        enhVendor = Number(p.gpuVendor) || 0;
        if ($('wsBtFrameGen')) $('wsBtFrameGen').checked = String(p.frameMode || 'off') !== 'off';
        if ($('wsBtSuperRes')) $('wsBtSuperRes').checked = !!p.superRes;
        if ($('wsBtTier')) { $('wsBtTier').value = String(p.tier || 'm'); tierNote($('wsBtTier').value, enhVendor); }
        if ($('wsBtFrameH')) $('wsBtFrameH').value = String(p.frameHeight == null ? 0 : p.frameHeight);
        var have = (p.installedTiers || []).map(function (x) { return String(x).toUpperCase(); }).join('/');
        installedTiers = (p.installedTiers || []).map(function (x) { return String(x).toLowerCase(); });
        paintSr();
        var srBytes = Number(p.superResBytes) || 0;
        window.DedupD4.mark($('wsSrState'), (p.superResInstalled ? '当前档已装 · ' : '当前档未装 · ')
          + window.DedupD4.fmtKB(srBytes) + (have ? ' · 已装 ' + have : ''));
        var srRem = $('wsSrRemove');
        if (srRem) {
          srRem.disabled = !srBytes && !have;
          srRem.textContent = srBytes > 0 ? ('卸载（' + window.DedupD4.fmtKB(srBytes) + '）') : '卸载';
        }
      }).catch(function () { });
      paintEnhance();
    }
    paintSubStatus();
    paintOsList();
  }

  return { load: load };
})();

/* ============================ 折叠条：展开归位 + 收起复位（重做收起） ============================
   「这几个选项点开后我想要动画库已经实现的自动移动…」（展开）
   「所有设置条目关闭时压根没有对应的动画回去，导致非常生硬」（收起）
   「折叠条收起动画很垃圾，极度不丝滑，尤其是基本收回的时候会莫名卡一两下
 非常快的固定卡顿」（用上之后的反馈）。

 ★ 收起整条重做。那版是**三条时间线互相踩**：
     ① CSS transition 收高度（200ms）；
     ② setTimeout(210) 到点清 inline 样式 + open=false；
     ③ 紧接着再跑一段 240ms 的滚动补间。
     收尾那一瞬三者挤在一起：清样式时高度还没真落到 0（掉一帧就差得更多）→ 跳一下；
     open=false 让 summary 的 1px 下边框消失 → 页面再矮 1px → 又跳一下；
     滚动补间同时改 scrollTop → 每帧强制重排，和高度动画抢主线程。
     观感就是"快收回时卡一两下"。

   现在只有**一条时间线**：一个 rAF 循环，每帧只写一个 `height`，不读布局、不碰
   scrollTop（贴底时由浏览器在布局里连续夹住，免费且连续）；收完直接 open=false
   —— 没有第二段动画，也没有 1px 的收尾跳（下边框改成了内阴影，不参与布局）。
   同轮修掉两处真·卡顿源：
   · `main` 滚动时每帧写 localStorage（同步 I/O）—— 见 ui-polish.js 的防抖；
   · 动画期间关掉滚动锚定，否则浏览器会为了"锚点不动"自己改 scrollTop，跟我们对着干。
 ⚠ 底下**不垫任何空白**（那版垫过，收起后一片空 —— 用户图1否掉了）。
   ⚠ 展开/收起都由我们 preventDefault 自己驱动，不再"点完等一帧看 open"：
     那个空档正是硬切的来源。
   ⚠ 绑在 `.setstack` 上做**委托**：以后往设置里加折叠条不用再接一次。 */
/* （旧 .setsec 折叠动画已随设置页静态化移除） */

