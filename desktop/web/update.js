/* ============================================================================
   检查更新（状态栏右侧，版本号左边那颗按钮）
   ----------------------------------------------------------------------------
   为什么要有它：软件装完之后没有任何「我该升级了」的提示，用户只能靠偶然听说。
   现在点一下就去问 GitHub Releases，有新版本直接下安装包并交给安装器。

   口径（与 crates/server/src/update_api.rs / src-tauri/src/update_host.rs 对齐）：
   1. **只在点击时查**。启动不自动查：首屏不该等外网请求，没网时更不该在启动路径上抛错。
   2. 安装版（exe 旁有 uninstall.exe 且注册表 InstallLocation == 当前 exe 目录）走
      「下载 → 安装 → 自动重启」；便携版/自用版只打开发布页并提示下载同款自用版包
      替换本目录，绝不调用 mh_update_install（避免装第二份到 %LOCALAPPDATA%）。
   3. 失败一律回传/复位按钮：安装失败清 last，下次点击重新走检查，不拿陈旧 pageUrl。
   4. 文案全是人话：查不到就说查不到，不写「网络异常（code 0x…）」。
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

  function errText(e, fallback) {
    if (e && e.message) return e.message;
    if (typeof e === 'string' && e) return e;
    return fallback || '未知原因';
  }

  /** 主流程：查 → 有新版就下 → 下完问一次 → 装。 */
  async function run() {
    if (busy) return;
    busy = true;
    if (btn) btn.disabled = true;
    try {
      setLabel('检查中…');
      var info = await host('mh_install_info');
      var checkUrl = '/api/update/check';
      var edition = (info && info.edition) || '';
      if (edition) checkUrl += '?edition=' + encodeURIComponent(edition);
      /* base.js 的 api() 在非 2xx / ok:false 时会 reject；这里仍保留 ok 判断兜底。 */
      var r = await api(checkUrl);
      if (!r || !r.ok) {
        last = null;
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
      /* 便携版/自用版：不支持一键更新，只打开发布页并明示替换本目录。 */
      var portable = !info || info.kind !== 'installer';
      if (portable) {
        var ed = (info && info.edition) || '';
        setLabel('有新版本 v' + ver + '（需手动替换）', '点击打开发布页下载同款自用版包');
        toast(
          '发现新版本 v' + ver + '：' + (ed ? ed + '版' : '便携版') +
          '不支持一键更新，请下载同款自用版包并替换本目录（数据不会丢，别装到其他目录）',
          6500
        );
        return;
      }
      var asset = r.asset || null;
      if (!asset || !asset.url) {
        setLabel('检查更新');
        toast('新版本 v' + ver + ' 还没有安装包，请稍后再试', 4200);
        return;
      }
      if (!asset.sha256) {
        last = null;
        setLabel('检查更新');
        toast('新版本 v' + ver + ' 的安装包缺少 SHA-256 校验值，已拒绝下载', 5200);
        return;
      }
      setLabel('下载 v' + ver + (asset.size ? ' · ' + fmtMB(asset.size) : ''));
      await startDownload(asset, ver);
    } catch (e) {
      last = null;
      setLabel('检查更新');
      toast('无法检查更新：' + errText(e), 4200);
    } finally {
      busy = false;
      if (btn) btn.removeAttribute('disabled');
    }
  }

  /** 下载 + 轮询进度。进度到 done 才允许安装。 */
  async function startDownload(asset, ver) {
    var r = await post('/api/update/download', {
      url: asset.url,
      version: ver,
      sha256: asset.sha256 || '',
    });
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
    try {
      var res = await host('mh_update_install', path);
      if (res && res.ok === false) throw new Error(res.error || '安装失败');
      setLabel('安装完成，请重启');
    } catch (e) {
      /* 安装失败/被签名校验拒绝：清掉陈旧 last，按钮复位，下次点击重新检查。 */
      last = null;
      setLabel('检查更新');
      toast('安装失败：' + errText(e), 5200);
    }
  }

  /** 500ms 轮询一次下载进度；失败抛人话。 */
  function waitDownload() {
    return new Promise(function (resolve, reject) {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
      var pollErrors = 0;
      pollTimer = setInterval(async function () {
        var r = null;
        try {
          r = await api('/api/update/progress');
          pollErrors = 0;
        } catch (e) {
          pollErrors += 1;
          if (pollErrors >= 10) {
            clearInterval(pollTimer); pollTimer = 0;
            setLabel('检查更新');
            reject(new Error('查询下载进度失败：' + errText(e)));
          }
          return;
        }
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
    if (!last || !last.path) return;
    var ver = last.latest || '';
    var ok = await appConfirm(
      '安装已下载的 v' + ver + '？安装过程中软件会关闭，完成后自动重新打开。'
    );
    if (!ok) return;
    setLabel('正在安装…');
    try {
      var res = await host('mh_update_install', last.path);
      if (res && res.ok === false) throw new Error(res.error || '安装失败');
      setLabel('安装完成，请重启');
    } catch (e) {
      last = null;
      setLabel('检查更新');
      toast('安装失败：' + errText(e), 5200);
    }
  }

  function onClick() {
    if (busy) return;
    /* 已下好 → 直接装；其余（含便携版有新版）→ 强制重新走一遍检查，不用陈旧 pageUrl。 */
    if (last && last.path) { installReady(); return; }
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

if (typeof document !== 'undefined' && document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () { UPD.init(); });
} else if (typeof document !== 'undefined') {
  UPD.init();
}
