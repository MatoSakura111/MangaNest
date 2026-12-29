/* ============================================================================
   漫画 · 把频道里的图「取回本地」（从旧 ui-library.js 搬过来，逻辑不变）
   ----------------------------------------------------------------------------
   为什么单独一段：重构时漏搬过它，导致右键/批量的「取回本地」会静默无反应
   （守卫 check_frontend.py 把它钉成红色抓出来的）。这里放回来并保持原语义。

   危险点（原注释，别删）：取回的是 **Telegram 转码后的副本**，不是原文件
   （实测 217KB 的 webp 取回来是 403KB 的 jpeg）。后端会把记录改到新路径 + 新大小
   （沿用原 fileId），所以取回后再跑这本书**不会重传** —— 已被 fix/test_download_back.py 钉住。
   ============================================================================ */
'use strict';

var _dlTimer = null;

/** 给一个 promise 加超时。超时不取消请求（fetch 的 AbortController 会打断
 *  后端已经在跑的打包），只把"还在跑"这件事说出来。 */
function withTimeout(pr, ms, what) {
  var t = null;
  var guard = new Promise(function (_, rej) {
    t = setTimeout(function () {
      rej(new Error(what + "超过 " + Math.round(ms / 1000) + " 秒没响应"
        + "（后端可能还在跑，稍后刷新漫画看结果）"));
    }, ms);
  });
  var clear = function () { if (t) { clearTimeout(t); t = null; } };
  return Promise.race([pr, guard]).then(function (v) { clear(); return v; },
                                     function (e) { clear(); throw e; });
}

/*：原来的 archZipResult / archBytesText 随"后端同步返回 archive 详情"那条
   分支一起删了 —— 下载改成后台任务之后，接口回的是 `{ok, started, dest, download}`，
   再也没有 `archive{}` 可读（留着就是两个没人调的函数）。字节数说人话那份在
   ui-settings.js 的 cfgBytesText，设置页那边不反向依赖这里。 */

/** 下载（取回图集 / 打 zip / 导出 PDF）的唯一实现。B3：格式优先级
 *  opts.format（动作表/批量传参）> 批量条 #dlFormat > folder（= 老行为）。 */
async function libDownload(ids, opts) {
  opts = opts || {};
  var f = String(opts.format || (function () {
    var el = get('dlFormat');
    return (el && el.value) || '';
  })());
  var format = (f === 'zip' || f === 'pdf') ? f : 'folder';
 /* .5：格式定了 perBook 就定了，不再让用户勾「每本一个包 / 打成一个包」——
     不合并时 zip 每本一个包、pdf 每本一个文件、folder 每本一个目录；
     合并时（opts.merge）三格式都只出一个输出。

     ⚠ 特意不照抄方案里那句 `perBook = (format === 'zip')`：pdf 那一支在后端退路里
       **必须**是 true，写 false 会被「不支持把多本合成一个 PDF」直接拒
       。 */
  ids = (ids || []).filter(function (x) { return x !== undefined && x !== null; });
  if (!ids.length) {
    return toast(format === 'zip' ? '没有可打包的书'
      : format === 'pdf' ? '没有可导出的书' : '没有可取回的书');
  }
  /* 合并下载：多本按顺序拼进同一个 zip / PDF，folder 则连续编号写进同一个目录（后端 perBook:false）。 */
  var merge = !!opts.merge && ids.length > 1;
  var perBook = merge ? false : (format !== 'folder');
  var mergeName = merge ? (String(opts.name || '').trim() || '合并下载') : '';
  var NL = String.fromCharCode(10);          // 不用 '\n' 字面量（工具链会吞，踩过）
  var dlRoot = get('downloadRoot');
 /* 落点由**下载面板**给（面板里明写「存到 …」+「下次还用这个目录」）。
     opts.dest 没有时才退回设置页那个框 —— 那条路给手机端/旧入口用。 */
  var remember = opts.remember !== false;
  var dest = String(opts.dest || '').trim() || ((dlRoot && dlRoot.value.trim()) || '');
  if (!dest) {
    // 为什么要换掉原来的写法：这里以前自己发目录选择请求，且取消/失败都走
    // `if (!r || r.cancelled || !r.path) return;` —— **静默返回**，用户点了「取回本地」
    // 完全没反应（这就是那条反馈的根因）。全项目唯一的目录选择封装是 core.js 的
    // pickFolder：桌面走系统对话框、安卓自动回退内置浏览器、失败自己 toast。
    var mg = get('mangaRoot');
    dest = await pickFolder((mg && mg.value || '').trim());
    // 任何分支都必须有反馈：取消也要说清楚"怎么让下次不再问"。
    if (!dest) {
      toast('已取消：没选目录（可在设置页「取回目录」预先填好）', 4500);
      return;
    }
    // 可插拔位（现在**不实装**）：若哪天系统对话框在别人的机器上打不开，
    // 桌面端可以在这一行下面加"失败则回退内置浏览器选目录"。
    // pickFolder 自己已经含 needInternal 回退，这里只留位置，别提前写死两套。
  }
  var askMsg;
  /* ⚠ 落点护栏取回/导出的目录**不能是漫画库本身**。
     取回写的是 Telegram 转码副本（体积/格式都变了），落进库目录就是拿低质副本
     盖原始文件；导出更糟 —— zip/pdf 被扔进库根，扫描器会把它们当成新书。
     这个坑很容易踩：pickFolder 的初始目录给的就是 mangaRoot，一路回车就选中它。 */
  var mgRoot = ((get('mangaRoot') && get('mangaRoot').value) || '').trim();
  var normP = function (s) { return String(s || '').replace(/[\\/]+$/, '').toLowerCase(); };
  if (mgRoot && normP(dest) === normP(mgRoot)) {
    toast('这是漫画目录本身，不能当「' + (format === 'folder' ? '取回' : '导出')
      + '」的落点 —— 请另选一个目录（默认会把副本/包写进书库，可能盖掉原文件）', 8000);
    return;
  }
 /* 只有勾了「下次还用这个目录」才写回设置。**这是 改的**：以前不管谁选的、
     选了几次，都往设置里写，于是"换过一次落点之后就再也回不去了"，而界面上
     既看不见也没得选（「选择桌面后换了有点难绷」）。
     跟设置里那份一样就不重复发请求。 */
  if (remember) {
    var curRoot = (dlRoot && dlRoot.value || '').trim();
    if (normP(curRoot) !== normP(dest)) {
      try {
        await post('/api/config', { downloadRoot: dest });
        if (dlRoot) dlRoot.value = dest;      // 设置页那个框跟着变，两处永远是同一个值
      } catch (e) {
        toast('落点没存进设置：' + ((e && e.message) || e) + '（这一次照样下）', 5000);
      }
    }
  }
  if (merge) {
    askMsg = format === 'folder'
      ? ('把这 ' + ids.length + ' 本合并成 1 个文件夹？' + NL + NL
        + '存到：' + dest + NL + NL
        + '文件夹名：' + mergeName + NL
        + '按勾选顺序把所有卷的页面连续编号（00001.jpg…）放进同一个文件夹。' + NL
        + '重名会自己加 (2)，不会盖掉你盘上已有的东西。')
      : ('把这 ' + ids.length + ' 本合并成 1 个 ' + (format === 'zip' ? 'zip' : 'PDF') + '？' + NL + NL
        + '存到：' + dest + NL + NL
        + '文件名：' + mergeName + (format === 'zip' ? '.zip' : '.pdf') + NL
        + '按勾选顺序把所有卷的页面排进同一个文件；重名会自己加 (2)。');
  } else if (format === 'zip') {
    askMsg = ('把这 ' + ids.length + ' 本打包成 zip？' + NL + NL
      + '存到：' + dest + NL + NL
      + '包里放的就是本地这些原始文件（不再走一遍 Telegram 转码）。' + NL
      + '本来就是 zip 的书直接复制一份，不打第二遍。' + NL
      + '每本一个 zip，重名会自己加 (2)。');
  } else if (format === 'pdf') {
    askMsg = ('把这 ' + ids.length + ' 本导出成 PDF？' + NL + NL
      + '存到：' + dest + NL + NL
      + '按库里的页面直接排版导出（不走 Telegram 转码）。' + NL
      + '每本一个 PDF 文件；要合成一个 PDF 请在上一步选「合并成一个文件」。');
  } else {
    askMsg = ('把这 ' + ids.length + ' 本下载成图集目录？' + NL + NL
      + '存到：' + dest + NL + NL
      + '每本一个文件夹，里面就是它的每一页（zip 会解开、PDF 逐页渲染成图片）。' + NL
      + '本机已有的直接复制；只有云端记录的才从频道取回。' + NL
      + '重名会自己加 (2)，不会盖掉你盘上已有的东西。');
  }
  if (!await ask(askMsg)) return;
  /* 三种格式（取回 / zip / PDF）全部交给后端 `/api/library/download`：
     后端在后台线程里逐页读图、按内容认格式（JPEG 直塞 / 其它重编 JPEG）再写 PDF，
     进度从 `/api/status.download` 读。前端不自己探测宿主方法——
     桌面壳的宿主桥是 Proxy，任何 `mh_*` 名字都会被当成"存在的方法"。
     这条请求立刻返回（后端起下载线程），超时给短一点，但**必须**看 ok。 */
  try {
    var out = await withTimeout(
      post('/api/library/download',
        { ids: ids, dest: dest, format: format, perBook: perBook,
          merge: merge, name: mergeName }),
      30000, format === 'folder' ? '下载' : '打包');
    if (!out || out.ok === false) {
      toast('没开始下载：' + ((out && out.error) || '后端没给原因'), 9000);
      return;
    }
    MHDL.dest = out.dest || dest;
    MHDL.format = format;
    MHDL.running = !!out.running;
    MHDL.items = (out.download && out.download.items) || [];
    MHDL.message = (out.download && out.download.message) || '';
    dlPublish();
    var say = (merge ? '开始合并下载 ' + ids.length + ' 本到 ' : '开始下载 ' + (out.started || ids.length) + ' 本到 ') + (out.dest || dest);
    if (out.skipped) say += '（' + out.skipped + ' 个任务本来就在下载队列里）';
    toast(say, 6000);
    watchDownload();
  } catch (e) {
    toast((format === 'zip' ? '打包失败：' : format === 'pdf' ? '导出失败：' : '下载失败：')
      + ((e && e.message) || e), 6000);
  }
}

/* ---------------------------------------------------------------------------
   下载任务的进度 —— 队列球读这份（界面上的数字、进度环、抽屉里那几行都由它来）。
   为什么不让 watchLibDownload 继续轮询 `/api/status.running`：那个字段是**上传任务**
   的开关，下载跑的时候它恒为 false，于是轮询第一次就收工，用户什么都看不到。
   现在读 `/api/status.download`（后端 downloads.py 单独报的一块）。
   --------------------------------------------------------------------------- */
var MHDL = { running: false, items: [], message: '', dest: '', format: '' };

/** 推给队列球。queue-ui.js 暴露了 syncDownloadUI()；没有它也不影响下载本身。 */
function dlPublish() {
  window.MHDL = MHDL;
  if (typeof window.syncDownloadUI === 'function') window.syncDownloadUI();
}

var _dlTimer = null;

/** 跟到跑完为止（最多 20 分钟），结束时报一句结果并刷新漫画库。 */
function watchDownload() {
  if (_dlTimer) clearInterval(_dlTimer);
  var n = 0;
  _dlTimer = mhVisibleEvery(async function () {
    n++;
    var s = null;
    try { s = await api('/api/status'); } catch (e) { }
    var d = (s && s.download) || null;
    if (d) {
      MHDL.running = !!d.running;
      MHDL.items = d.items || [];
      MHDL.message = d.message || '';
      dlPublish();
    }
    if (!d || !d.running || n > 170) {
      if (_dlTimer) { clearInterval(_dlTimer); _dlTimer = null; }
      if (d && d.message) toast(d.message, 8000);
      // 那些"只有云端记录"的书取回本地后就从 cloudOnly 变回本地书，得重扫一遍
      loadLibrary();
      return;
    }
  }, 700);
}
