/* ============================================================================
   检查更新（状态栏右侧，版本号左边那颗按钮）
   ----------------------------------------------------------------------------
   为什么要它：软件装完之后没有任何「我该升级了」的提示，用户只能靠偶然听说。
   现在点一下就去问 GitHub Releases，有新版本直接下安装包并交给安装器。

   三条口径（与 crates/server/src/update_api.rs 对齐）：
   1. **只在点击时查**。启动不自动查：首屏不该等外网请求，没网时更不该在启动路径上抛错。
   2. 安装版（exe 旁边有 uninstall.exe）走「下载 → 安装 → 自动重启」；
      便携版只打开发布页 —— 便携目录可能在只读盘、也可能正被别的实例占用，
      自替换的风险远大于收益。
   3. 文案全是人话：查不到就说查不到，不写「网络异常（code 0x…）」。
   ============================================================================ */
'use strict';

var UPD = (function () {
  var btn = null;
  var busy = false;
  /* 上一次检查的结果。按钮文案要跨多次点击保留（用户可能先看版本号再决定）。 */
  var last = null;
  var pollTimer = 0;

  function $(id) { return document.getElementById(id); }

  function setLabel(text, title) {
    if (!btn) return;
    btn.textContent = text;
    if (title === undefined) btn.removeAttribute('title');
    else btn.title = title;
  }

  /** 宿主桥：与 player-dock 同一个入口（window.manganest.api）。 */
  function host(name) {
    var a = (window.manganest && window.manganest.api) || null;
    if (!a || typeof a[name] !== 'function') {
      return Promise.reject(new Error('宿主桥没有 ' + name));
    }
    var args = Array.prototype.slice.call(arguments, 1);
    return Promise.resolve(a[name].apply(a, args)).then(function (r) {
      if (r && r.ok === false) throw new Error(r.error || '宿主调用失败');
      return r;
    });
  }

  function fmtMB(n) {
    if (!n) return '';
    return (n / 1048576).toFixed(0) + ' MB';
  }

  /** 主流程：查 → 有新版就下 → 下完问一次 → 装。 */
  async function run() {
    if (busy) return;
    busy = true;
    try {
      setLabel('检查中…');
      var info = await host('mh_install_info');
      var r = await api('/api/update/check');
      if (!r || !r.ok) {
        setLabel('检查更新');
        toast('无法检查更新：' + ((r && r.error) || '未知原因'), 4200);
        return;
      }
      last = r;
      if (!r.hasUpdate) {
        setLabel('已是最新', '当前 v' + r.current);
        setTimeout(function () { if (!busy) setLabel('检查更新'); }, 3000);
        return;
      }
      var ver = r.latest || '';
      /* 便携版：只打开发布页。没有安装器就没有安全的替换路径。 */
      if (!info || info.kind !== 'installer') {
        setLabel('有新版本 v' + ver, '点击打开发布页下载');
        toast('发现新版本 v' + ver + '（便携版请手动下载）', 5000);
        busy = false;
        return;
      }
      var asset = r.asset || null;
      if (!asset || !asset.url) {
        setLabel('检查更新');
        toast('新版本 v' + ver + ' 还没有安装包，请稍后再试', 4200);
        return;
      }
      setLabel('下载 v' + ver + (asset.size ? ' · ' + fmtMB(asset.size) : ''));
      await startDownload(asset, ver);
    } catch (e) {
      setLabel('检查更新');
      toast('无法检查更新：' + ((e && e.message) || e), 4200);
    } finally {
      busy = false;
      if (btn) btn.removeAttribute('disabled');
    }
  }

  /** 下载 + 轮询进度。进度到 done 才允许安装。 */
  async function startDownload(asset, ver) {
    var r = await post('/api/update/download', { url: asset.url, version: ver, sha256: asset.sha256 || '' });
    if (!r || !r.ok) throw new Error((r && r.error) || '下载没能开始');
    var path = await waitDownload();
    var ok = await appConfirm(
      '新版本 v' + ver + ' 已下载完成。\n\n现在关闭软件并安装？安装完成后会自动重新打开。'
    );
    if (!ok) {
      setLabel('已下载 v' + ver, '点击安装');
      last.path = path;
      return;
    }
    setLabel('正在安装…');
    await host('mh_update_install', path);
  }

  /** 500ms 轮询一次下载进度；失败抛人话。 */
  function waitDownload() {
    return new Promise(function (resolve, reject) {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
      pollTimer = setInterval(async function () {
        var r = null;
        try { r = await api('/api/update/progress'); } catch (e) { return; }
        var j = (r && r.job) || {};
        if (j.phase === 'error') {
          clearInterval(pollTimer); pollTimer = 0;
          setLabel('检查更新');
          reject(new Error(j.error || '下载失败'));
          return;
        }
        if (j.phase === 'done' && j.path) {
          clearInterval(pollTimer); pollTimer = 0;
          resolve(j.path);
          return;
        }
        var pct = j.total ? Math.floor(j.received * 100 / j.total) : 0;
        setLabel(j.total ? ('下载 ' + pct + '%') : '下载中…');
      }, 500);
    });
  }

  /** 已经下好时，再点一次直接安装（不重复下 70MB）。 */
  async function installReady() {
    var ver = (last && last.latest) || '';
    var ok = await appConfirm(
      '安装已下载的 v' + ver + '？安装过程中软件会关闭，完成后自动重新打开。'
    );
    if (!ok) return;
    setLabel('正在安装…');
    try {
      await host('mh_update_install', last.path);
    } catch (e) {
      setLabel('已下载 v' + ver);
      toast('安装没能启动：' + ((e && e.message) || e), 4200);
    }
  }

  function onClick() {
    if (busy) return;
    /* 已下好 → 直接装；便携版 → 打开发布页；其余 → 走一遍检查。 */
    if (last && last.path) { installReady(); return; }
    if (last && last.hasUpdate) {
      host('mh_install_info').then(function (info) {
        if (info && info.kind === 'installer') run();
        else if (last.pageUrl) host('mh_update_open_page', last.pageUrl).catch(function () { });
      }).catch(run);
      return;
    }
    run();
  }

  /** 初始化：只有桌面宿主才显示（网页版没有安装包，也没有安装器）。 */
  function init() {
    btn = $('updBtn');
    if (!btn) return;
    if (!(window.manganest && window.manganest.api && window.manganest.api.mh_install_info)) return;
    btn.hidden = false;
    setLabel('检查更新');
    btn.addEventListener('click', onClick);
  }

  return { init: init, run: run, _setLabel: setLabel };
})();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () { UPD.init(); });
} else {
  UPD.init();
}