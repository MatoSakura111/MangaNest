/* ---------- HTML 拖放（只在没有宿主桥时才有机会触发） ---------- */
(function setupDrop() {
  const stop = e => { e.preventDefault(); e.stopPropagation(); };
  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(ev =>
    window.addEventListener(ev, stop, false));

 /* .16：只认「真的把文件从资源管理器拖进来」，不认页面内部的拖拽。
     判据是 dataTransfer.types 里有没有 'Files' —— 合集卷列表拖拽调序用的是
     'text/plain'，框选也不带 Files。 */
  const isFileDrag = e => {
    try {
      const t = e.dataTransfer && e.dataTransfer.types;
      return !!(t && Array.prototype.indexOf.call(t, 'Files') >= 0);
    } catch (err) { return false; }
  };
  /* 第二道闸：凡是从**页面内部**发起的拖拽（合集卷序），dragstart 时记一个标记，
     dragend 清掉；drop 时只要这个标记还在就一律不管。 */
  let innerDrag = false;
  window.addEventListener('dragstart', e => { innerDrag = !isFileDrag(e); }, true);
  window.addEventListener('dragend', () => { setTimeout(() => { innerDrag = false; }, 0); }, true);
  window.addEventListener('dragover', e => {
    if (isFileDrag(e)) dropHint(true);
  });
  window.addEventListener('dragleave', e => {
    if (!e.relatedTarget) dropHint(false);
  });
  window.addEventListener('drop', async e => {
    dropHint(false);
    if (innerDrag || !isFileDrag(e)) return;   // 页面内拖拽 / 非文件：一概不管
    /* 宿主装了原生拖放之后（AllowExternalDrop=False），这里正常不会触发。
       真触发了就先问宿主有没有攒下的真实路径，最后才用 File.path（Electron 才有）。 */
    let paths = [];
    try {
      const a = window.manganest && window.manganest.api;
      if (a && typeof a.mh_take_drop === 'function') {
        const r = await a.mh_take_drop();
        /* `{ver, result}` 是现在的形状（宿主已经把书登记好了，直接转去提示）；
           `{paths:[...]}` 和纯数组是旧桩留下的两种，一并认。 */
        if (r && r.result) { window.__mhDropDone(r.result); return; }
        paths = (r && r.paths) || (Array.isArray(r) ? r : []);
      }
    } catch (err) { }
    if (!paths.length) {
      try {
        paths = Array.prototype.map.call(e.dataTransfer.files || [],
          f => f.path || '').filter(Boolean);
      } catch (err) { }
    }
    if (paths.length) { await mhHandleDropPaths(paths); return; }
    /* 页面拿不到路径是**正常的**（Chromium 不给本地路径，这是安全模型）。
       此时宿主那条 OLE 通道很可能已经接住并在后台复制 —— 别抢着报错，
       给它 2.5 秒；宿主处理完会通过 __mhDropDone 弹正常提示。 */
    const before = mhLibVer;
    setTimeout(function () {
      if (mhLibVer === before) {
        /* 以前这里写的是「要 v74 以上的包」—— 那句话是错的：包里 WebView2 是
           1.0.3856，AllowExternalDrop 一直都在。真正的历史原因是宿主那侧被 A/B
           关掉了（见 backend/dropbox.py）。别再让人去升一个不缺的包。 */
        toast('拖拽没接住：宿主这侧的拖放没装上。'
          + '可以先在漫画「更多 …」里点「添加本地漫画…」，或点「扫描目录」；'
          + '要查原因看 data/logs/drop.log。', 8000);
      }
    }, 2500);
  });
})();

/** 把「设置 → 高级设置 → 启动」里选的那一页落实下去，并缓存一份给下次秒开。
 *  取不到（老配置没有 startTab / 接口把它丢了）→ startTabOf 会回「漫画库」。 */
function applyStartTab() {
  let t = 'lib';
  try { if ($('startTab')) t = startTabOf($('startTab').value); } catch (e) { }
  // 已经停在这一页（上面那段缓存快路径刚画过）就别再切一次，省掉一次重绘和一次库请求
  try { if (currentTab() !== t) gotoTab(t); } catch (e) { }
  try { localStorage.setItem('startTab', t); } catch (e) { }
  revealBoot();
}

(async function init() {
  /* 启动遮罩一定有出口：下面 applyStartTab 正常会摘掉它，万一中间哪一步抛错
     （或接口卡住），1.2s 后也强制摘 —— 绝不能让窗口停在"正文一片空白"。 */
  setTimeout(function () { try { revealBoot(); } catch (e) { } }, 1200);
  /* 启动页先按上次缓存立刻画出来（省掉一段空白）；没缓存就等 loadConfig 回来再定。 */
  try {
    const cached = localStorage.getItem('startTab');
    if (cached) { gotoTab(cached); revealBoot(); }
  } catch (e) { }
  loadLook();
  renderPresets();
  bindLook();          // ← 关键：不调用这个，滑块/选色/上传全都不会响应
  syncLookControls();
  syncBgUI();
  applyLook();         // 先用本地的画出来，别让窗口先闪一下默认白

  // 并发拉取外观同步、壁纸元数据与主配置，避免冷启动串行等待
  const lookSyncP = syncLookFromServer().catch(e => { console.warn('外观同步失败', e); });
  const bgMetaP = api('/api/bg').catch(e => {
    console.warn('读取背景图失败', e);
    return null;
  });
  const cfgLoadP = loadConfig().catch(e => {
    toast('初始化失败：' + e.message, 5000);
  });

  await lookSyncP;
  // 关窗口 / 切后台：把还在防抖里没发出去的改动立刻落盘并触发云端校验/刷盘
  window.addEventListener('beforeunload', () => {
    try { flushLook(); } catch (e) { }
    try { if (window.MHSYNC) window.MHSYNC.flushSync(true); } catch (e) { }
    try { if (window.MHOnlineHist) window.MHOnlineHist.flush(); } catch (e) { }
  });
  window.addEventListener('pagehide', () => {
    try { if (window.MHOnlineHist) window.MHOnlineHist.flush(); } catch (e) { }
  });
  document.addEventListener('visibilitychange', () => {
    try { syncLookOnFocus(); } catch (e) { }
    try { if (window.MHSYNC) window.MHSYNC.onFocus(); } catch (e) { }
  });
  window.addEventListener('focus', () => {
    try { syncLookOnFocus(); } catch (e) { }
    try { if (window.MHSYNC) window.MHSYNC.onFocus(); } catch (e) { }
  });
  try { if (window.MHSYNC) window.MHSYNC.onStartup(); } catch (e) { }

  // 等壁纸下载并解码完成后再放行启动遮罩（上限 3.5s，超时不阻塞并在解码后补画）。
  try {
    const bg = await bgMetaP;
    if (bg && bg.dataUrl) {
      const url = bg.dataUrl;
      const img = new Image();
      if (!/^data:/i.test(url)) {
        try { img.fetchPriority = 'high'; } catch (e) { }
      }
      const decodeP = new Promise((resolve) => {
        img.onload = () => {
          (typeof img.decode === 'function' ? img.decode() : Promise.resolve())
            .catch(() => { }).then(() => resolve(true));
        };
        img.onerror = () => resolve(false);
        img.src = url;
      });
      const loaded = await Promise.race([
        decodeP,
        new Promise((resolve) => setTimeout(() => resolve(false), 3500)),
      ]);
      if (loaded) {
        bgImage = url;
        applyLook();
      } else {
        decodeP.then((ok) => {
          if (!ok) return;
          bgImage = url;
          applyLook();
          syncBgUI();
        });
      }
    }
  } catch (e) {
    console.warn('读取背景图失败', e);
  } finally {
    if (window.BOOT && BOOT.bgReady) BOOT.bgReady();
  }
  syncBgUI();

  await cfgLoadP;
  // ★ r8：配置回来之后才是权威的「启动默认页」——漫画库（出厂）或设置里选的那一页。
  //   ⚠ 必须写在 loadConfig 的 try/catch **外面**：配置读失败也要落回漫画库，
  //     不能让窗口停在空的上传页（下拉的首项就是 lib，读不到配置时它正好是兜底值）。
  try { applyStartTab(); } catch (e) { revealBoot(); }
  /* ★ r13 首次向导：**必须排在 loadConfig 之后**（它看的就是配置里那三样在不在），
     也排在 applyStartTab 之后（先把底下的漫画摆好，向导盖上去时不会露出空白）。
     干净包第一次启动会在这里被拦住；老用户（三样都齐）WIZARD.init 直接返回 false。 */
  try {
    if (window.MHWEB && typeof window.__mhEnsureLazy === 'function' && !window.WIZARD) {
      await window.__mhEnsureLazy();
    }
    if (window.WIZARD) await WIZARD.init();
  } catch (e) { console.warn('首次向导启动失败', e); }
  /* 自绘标题栏：**只在宿主真的开了 frameless 时**才出现（问 mh_shell_info，问不到就不画）。
     老 exe / 浏览器 / 纯净网页版都会走"不画"这条路，永远不会出现两条栏。 */
 /* ⚠ 这里**不能 await**（真机实测）：
     宿主桥注入的时机不稳定，await 一旦挂住，后面 loadLibrary / 版本号 / 队列
     整条链全被挡死 —— 表现就是"界面出来了但一本漫画都没有，顶上也没有自绘栏"。
     画标题栏是装饰性的事，让它自己异步补画，绝不许挡住书架。
     SHELL.init 内部本来就有 1.2s 超时 + 20s 轮询 + manganestready 补画。 */
  try { if (window.SHELL) SHELL.init().catch(function (e) { console.warn('标题栏初始化失败', e); }); } catch (e) { console.warn('标题栏初始化失败', e); }
  try {
    const s = await (window.MHSTATUS ? MHSTATUS.get() : api('/api/status'));
    if (s.running) { startClock(Date.now()); if (!pollTimer) pollTimer = setInterval(poll, 700); poll(); }
  } catch (e) { console.warn('状态读取失败', e); }
  // 关键：启动时就把队列拉出来显示。
  // 以前只在"加入队列/开始"之后才调 pollQueue()，所以关掉软件再打开时
  // 队列区一直是隐藏的 —— 上次没跑完的书看不到，也没法接着跑，
  // 用户会以为"进度没保存"。
  try {
    if (!window.MHWEB) {
      await pollQueue();
    }
  } catch (e) { }
  try {
    if (typeof window.MHSET_REDESIGN === 'function') window.MHSET_REDESIGN();
  } catch (e) { console.warn('设置页重排失败', e); }

  try {
    const v = await api('/api/version');
    // 版本号的唯一真源是 `/api/version`（`Cargo.toml` 的 workspace 版本）。
    // core.js 里那个只是兜底，拿到接口就覆盖 —— 否则界面和更新日志对不上。
    if (v && v.version) APP_VER = String(v.version);
    $('footInfo').textContent = 'v' + APP_VER;
    $('footInfo').title = 'v' + v.version + ' · 数据目录：' + v.dataDir;
    // 设置页第三栏的「软件信息」与页脚同源（改造 7）
    $('setVer').textContent = 'v' + APP_VER;
 // 左栏那个版本号以前是**写死在 index.html 里的**（.13），永远不动 ——
    // 用户截图里看到的就是它，还以为是旧版。现在跟后端同一个真源。
    $('railVer').textContent = 'v' + APP_VER + ' · 本地版';
    // 自绘标题栏上的版本号是 SHELL.render() 时写进去的，那时可能还没拿到接口，
    // 这里补一次（同一个真源，两边不会打架）
    try {
      const sv = document.getElementById('shVer');
      if (sv) sv.textContent = 'v' + APP_VER;
    } catch (e) { }
    if ($('setDataDir')) {
      $('setDataDir').textContent = v.dataDir;
      $('setDataDir').title = v.dataDir;
    }
  } catch (e) {
    $('footInfo').textContent = '版本信息读取失败';
  }
  /* 不再“启动即最大化”。改为设置项「进入时全屏」：打开阅读器即真全屏，
     退出还原到进入前的窗口大小（见 reader/chrome.js readerEnterMax）。 */
})();
