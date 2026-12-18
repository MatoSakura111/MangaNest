/* ============================================================================
 一键自检（.0；改成右侧抽屉）

：出口从「设置页那张卡片」换成**漫画工具栏那颗闪电**（刷新左边）。
   原因有两条，都是 说的：
     · 「自检占位太大」—— 五条报告 + 按钮常年占着设置页一大块，可它平时不该出现；
     · 「上传页的自检按钮你居然没搬过来」—— 上传页拆掉之后，那颗闪电跟着消失了，
       而设置页卡片上的按钮从别的页点根本看不见结果（报告渲染在设置页里）。
   现在：点闪电 → 右侧抽屉里跑，跑完一行一行亮；关掉不丢，再点开还是上次的结果，
   按钮变成「重新自检」。
   ----------------------------------------------------------------------------
   为什么要它：向导只走一次，之后软件坏了没人知道从哪看。这一轮踩的两个坑 ——
   「VPN 开着却连不上」（程序压根没用本地代理）、「链接能打开但图全是坏的」
   （页面里是截断的 file_id）—— 都能被这五项一眼照出来。

   跑法：POST 开始 → 700ms 轮询快照。五项里网络那项最慢（要扫代理端口），
   一次请求憋几十秒不如让界面上一行一行亮出来。
   ============================================================================ */
'use strict';

var SELFCHECK = (function () {
  var $id = function (id) { return document.getElementById(id); };
  var timer = 0;
  var busy = false;
  /* 上一次快照。抽屉关着时 draw() 找不到列表元素（什么都不做），
     所以快照必须留在这儿 —— 下次打开先把它画出来，而不是一片空白。 */
  var last = null;

  /** 这次要检哪個库 = 标题栏那颗胶囊选中的库（'' = 默认库）。
   *  「切到对应库保存才是自检哪个库，不然占太多右侧栏空间」——
   *  所以这里**只检一个库**，换库之后再点自检就是检新的那个。 */
  function curStore() {
    try {
      return (typeof RUNSTORE !== 'undefined' && RUNSTORE.key) ? String(RUNSTORE.key() || '') : '';
    } catch (e) { return ''; }
  }

  function curLabel() {
    try {
      var k = curStore();
      var list = (typeof RUNSTORE !== 'undefined' && RUNSTORE.stores) ? RUNSTORE.stores() : [];
      for (var i = 0; i < list.length; i++) {
        if (String(list[i].key) === k) return list[i].label || list[i].key;
      }
    } catch (e) { }
    return '默认库';
  }

  var NAME = { net: '网络连接', bot: '机器人', chan: '频道',
               s3conn: '图床连接', s3io: '上传与读取',
               worker: '图片访问', link: '阅读页链接' };
  var STATE = { wait: '等待中', run: '检查中…', ok: '正常', bad: '异常', skip: '未检测' };

  function row(c) {
    var s = c.state || 'wait';
    var detail = c.detail || STATE[s] || '';
    var fix = '';
    if (s === 'bad' && c.fix) fix = '<span class="scfix"><b>建议：</b>' + esc(c.fix) + '</span>';
    else if (s === 'skip' && c.fix) fix = '<span class="scfix">' + esc(c.fix) + '</span>';
    return '<li class="scrow" data-s="' + s + '">'
      + '<span class="scdot" aria-hidden="true"></span>'
      + '<span class="scname">' + esc(NAME[c.key] || c.name || c.key) + '</span>'
      + '<span class="scbody">' + esc(detail) + fix + '</span>'
      + '</li>';
  }

 /*：这份 esc 原来不转单引号，和 core.js 的那份不是同一套 —— 删掉，
     调用点解析到全局那份（core.js 更早加载）。 */

  function draw(snap) {
    if (snap) last = snap;
    if (snap && snap.storeLabel && typeof PANEL !== 'undefined' && PANEL.setBadge) {
      try { PANEL.setBadge(snap.storeLabel); } catch (e) { }
    }
    var list = $id('selfCheckList');
    var note = $id('selfCheckNote');
    if (!list) return;
    var checks = (snap && snap.checks) || [];
    if (!checks.length) { list.hidden = true; return; }
    list.hidden = false;
    list.innerHTML = checks.map(row).join('');

    if (!note) return;
    if (snap.running) {
      var done = checks.filter(function (c) { return c.state !== 'wait' && c.state !== 'run'; }).length;
      note.textContent = '正在检查：' + done + ' / ' + checks.length + ' 项…';
      return;
    }
    var bad = checks.filter(function (c) { return c.state === 'bad'; });
    var skip = checks.filter(function (c) { return c.state === 'skip'; });
    if (bad.length) note.textContent = '有 ' + bad.length + ' 项异常（' + ((snap.ms || 0) / 1000).toFixed(1) + ' 秒）';
    else if (skip.length) note.textContent = '已测项正常，' + skip.length + ' 项暂未检测';
    else note.textContent = '全部正常（' + ((snap.ms || 0) / 1000).toFixed(1) + ' 秒）';
  }

  function stop() {
    if (timer) { clearTimeout(timer); timer = 0; }
    busy = false;
    var b = $id('selfCheckGo');
    if (b) { b.disabled = false; b.textContent = '重新自检'; }
  }

  function poll() {
    timer = 0;
    api('/api/selfcheck').then(function (snap) {
      draw(snap);
      if (snap && snap.running) timer = setTimeout(poll, 700);
      else stop();
    }).catch(function (e) {
      stop();
      var note = $id('selfCheckNote');
      if (note) note.textContent = '检查失败：' + ((e && e.message) || e);
    });
  }

  function start() {
    if (busy) return;
    busy = true;
    var b = $id('selfCheckGo');
    var note = $id('selfCheckNote');
    if (b) { b.disabled = true; b.textContent = '正在检查…'; }
    if (note) note.textContent = '正在检查：0 / 5 项…';
    post('/api/selfcheck', { store: curStore() }).then(function (snap) {
      draw(snap);
      if (snap && snap.running) timer = setTimeout(poll, 500);
      else stop();
    }).catch(function (e) {
      stop();
      if (note) note.textContent = '无法启动检查：' + ((e && e.message) || e);
    });
  }

  /* 抽屉内容。id 和原来那张卡片**完全一样**（selfCheckGo / selfCheckNote /
     selfCheckList），所以 draw()/start()/stop() 一行都不用改。 */
  function panelHtml() {
    return '<div class="scpanel">'
      + '<div class="actions" style="margin:2px 0 10px">'
      + '<button class="primary small" id="selfCheckGo" type="button">开始自检</button>'
      + '<span class="hint sc-note" id="selfCheckNote"></span>'
      + '</div>'
      + '<ul class="sclist" id="selfCheckList" hidden></ul>'
      + '</div>';
  }

  /** 从漫画库工具栏那颗闪电进来。没跑过就自动开跑，跑过就先把上次的结果摆出来。 */
  function open() {
    if (typeof PANEL === 'undefined' || !PANEL.open) return;
    PANEL.open('selfcheck', {
      title: '连接自检',
      badge: curLabel(),
      html: panelHtml(),
      onMount: function () {
        var b = $id('selfCheckGo');
        if (b) b.onclick = start;
        /* 上次的结果只对**同一个库**有意义：换过库还摆着旧报告，等于撒谎。 */
        var same = last && String(last.store || '') === curStore();
        if (busy) {
          if (b) { b.disabled = true; b.textContent = '正在自检…'; }
        } else if (same && last.checks && last.checks.length) {
          draw(last);                 // 上次的结果：按钮这时写的是「重新自检」
          if (b) b.textContent = '重新自检';
        } else {
          start();                    // 一次都没跑过 —— 点开就直接跑，别让人再点一下
        }
      }
    });
  }

  return { open: open, start: start, _draw: draw };
})();
