/* ============================================================================
 首次使用向导（.0 · 五步）
   ----------------------------------------------------------------------------
   五步：目录 → 机器人 → 频道 → 转发 → 传一本出链接。走完就进漫画，以后不再出现。

 和 .7 那版的区别：
   · **目录排到第 1 步**。新人第一件想做的事是"让软件看到我的书"，而不是先去
     BotFather 开机器人。只想本地看的人在第 1 步就能出去。
   · **每一步都能当场验证**（除了目录和最后一步，那两步验的是"扫到几本""出了几条链接"）。
   · **验证统一走 /api/selfcheck**（只跑这一项）。以前这里读 /api/selftest 的
     `checks` 数组 —— 而重建版后端**根本不返回 checks**，于是每一处验证都落到
     "没拿到结果"，五个按钮点了永远红。判定只能有一个真源，就是自检。
   · **第 5 步是新增的**：前四步全绿也不等于"能看"，只有真传一本、拿到链接才算通。

   界面照设置页的模板来：卡片就是 .setcard，字段 .field/.hint/.section-title，
   所以它会跟着外观预设走（配色 / 圆角 / 玻璃 / 深浅），不再自配色。
   ============================================================================ */

'use strict';

var WIZARD = (function () {
  var $id = function (id) { return document.getElementById(id); };

  var S = {
    step: 'pick',
    branch: 'telegram',
    route: null,
    ok: { pick: true, root: false, bot: false, chan: false, worker: false, s3: false },
    busy: false,
    closed: false,
    cfg: {},
    poll: 0,
    lastWs: '',
    toolDir: '',
    botName: '',
    chanTitle: '',
  };

 /*：步骤**按 key 走，不按下标**。
     以前是五个写死的位置（0 目录 / 1 机器人 / 2 频道 / 3 转发 / 4 出链接），
     加一条"云存储"分支之后下标必然错位（选 S3 的人第 3 步不该是"频道"）。
     现在 route 是一串 key，rail() 照着它画圆点，show() 按 key 找面板。
     「先让用户选择哪个库就好咯，突然变主意了就切换向导就好了」。 */
  var LABELS = {
    pick: '存储', root: '目录', bot: '机器人', chan: '频道',
    worker: '转发', s3: '云存储'
  };
 /*：**删掉「出链接」那一步**（「出链接的那一步就是画蛇添足要删」）。
     它只是把已经配好的东西再演一遍，真正的验证在上传页和设置页的自检里。 */
 /*：根目录**已经有值**时，ROUTES 里那一步就不该再出现。
     「telegram 和 r2 甚至直接本地看都要先输入路径，然而我在输入完路径的
     情况下仍然要输入一次，这不搞笑吗？」—— 目录是全局的一份，配过一次就该一直算数。 */
  function rootKnown() {
    return !!String((S.cfg || {}).mangaRoot || '').trim();
  }
  function routeFor(b) {
    var r = (ROUTES[b] || ROUTES.none).slice();
    return rootKnown() ? r.filter(function (k) { return k !== 'root'; }) : r;
  }

  var ROUTES = {
    // 还没选之前只显示"存储"一个 —— 用户：「为什么选择存放位置的界面，右上还有
    // telegram 的向导方案？」选完才把那条分支的步骤接在后面。
    none: ['pick'],
    telegram: ['pick', 'root', 'bot', 'chan', 'worker'],
    s3: ['pick', 'root', 's3'],
    local: ['pick', 'root'],
 /*：在线源单开一条（「应该给在线库入口单开一条」）。
       它不需要任何存储配置，但**仍然要设漫画目录** —— 缓存和"下载到本地"都落在那儿，
       所以步骤和 local 一样，只是收尾的提示不同。 */
    online: ['pick', 'root']
  };

  /* 步骤 2~4 逻辑（wizard/steps.js）与云存储那步（wizard/cloud.js）已拆出，经共享上下文 W 挂回。 */
  var W = { $id: $id, S: S, LABELS: LABELS, ROUTES: ROUTES, rootKnown: rootKnown, routeFor: routeFor,
            rail: rail, show: show, hide: hide };
  Object.assign(W, window.MHWIZ_STEPS(W));
  Object.assign(W, window.MHWIZ_CLOUD(W));
  var afterWizard = W.afterWizard, botGo = W.botGo, busy = W.busy, cfgSet = W.cfgSet, chanGo = W.chanGo,
      checkRoot = W.checkRoot, deploy = W.deploy, finish = W.finish, loadDrafts = W.loadDrafts, openTool = W.openTool,
      pollWorker = W.pollWorker, prefillCfg = W.prefillCfg, rootPick = W.rootPick, startPoll = W.startPoll,
      stopPoll = W.stopPoll, wireDraft = W.wireDraft;
  var s3Auto = W.s3Auto, s3Doc = W.s3Doc, s3Fill = W.s3Fill, s3Save = W.s3Save;

  /* ---------------------------- 第 5 步：出链接 ---------------------------- */

  /* ---------------------------- 步骤与动效 ---------------------------- */

  function rail() {
    if (!S.route) S.route = routeFor(S.branch) || ROUTES.none;
    /* 顶部步骤条不显示「存储」（pick）：卡片页本身就是存储选择，
       后续步骤点「上一步」即可回到存储选择。 */
    var steps = S.route.filter(function (k) { return k !== 'pick'; });
    var box = $id('wzSteps');
    if (box) {
      box.hidden = steps.length === 0;
      box.innerHTML = steps.map(function (k) {
        var cls = (k === S.step) ? ' class="on"' : (S.ok[k] ? ' class="ok"' : '');
        return '<button type="button" data-step="' + k + '"' + cls + '>'
          + '<i></i><span>' + (LABELS[k] || k) + '</span></button>';
      }).join('');
    }
    var c = $id('wzCount');
    if (c) {
      var idx = steps.indexOf(S.step);
      c.textContent = (steps.length > 1 && idx >= 0) ? ((idx + 1) + ' / ' + steps.length) : '';
    }
  }

  /** 切分支：Telegram 五步 / 云存储三步。中途改主意只要回第一个圆点再选一次。 */
  function setBranch(b) {
    S.branch = (b === 's3' || b === 'local' || b === 'telegram' || b === 'online') ? b : '';
    S.route = S.branch ? routeFor(S.branch) : ROUTES.none;
    rail();
  }

  /** 切步。dir>0 前进（从右进），dir<0 后退（从左进）。
   *  动画只用 transition + rAF 设终点：起点是"当前这一帧"的真实位置，
   *  不会出现先跳一下再补（项目里踩过的坑）。 */
  function show(key, dir) {
    // 回到主开关就把分支收起来：否则停在"存储"上却还挂着上一条分支的步骤
    if (key === 'pick') setBranch('');
    if (!S.route) S.route = routeFor(S.branch) || ROUTES.none;
    var at = S.route.indexOf(key);
    if (at < 0) return;
    var cur = S.route.indexOf(S.step);
    dir = dir || (at > cur ? 1 : -1);
    var from = document.querySelector('#wizard .wz-pane.on');
    var to = document.querySelector('#wizard .wz-pane[data-step="' + key + '"]');
    if (!to) return;
    if (from && from !== to) {
      from.style.transition = 'none';
      from.style.opacity = '1';
      from.style.transform = 'none';
      from.classList.remove('on');
      from.style.opacity = '';
      from.style.transform = '';
      from.style.transition = '';
    }
    to.classList.add('on');
    /* 优先走全站统一的 rAF 单相入场（ANIM.paneIn）：与设置页签 / 在线源同一套缓动与令牌，
       连点不会叠补间；没有 ANIM 时退回原 CSS transition 兜底。 */
    if (window.ANIM && ANIM.paneIn) {
      ANIM.paneIn(to, dir ? { axis: 'x', dir: dir, dist: 14, ms: 200, from: .25 }
        : { axis: 'none', ms: 160, from: .4 });
    } else {
      /* 起终点都写死：起点=当前位置（无过渡地摆过去），下一拍再解到终点。
         ⚠ 用 setTimeout 而不是 rAF：后台标签页/无头环境里 rAF 可能不触发，
           那一帧就永远停在 opacity:0（实测整张卡片空白）。最后再兜一次
           清掉内联样式，保证任何情况下都不会"卡在透明"。 */
      to.style.transition = 'none';
      to.style.opacity = '1';
      to.style.transform = 'none';
      if (dir) {
        to.style.opacity = '0';
        to.style.transform = 'translateX(' + (dir > 0 ? 14 : -14) + 'px)';
        setTimeout(function () {
          to.style.transition = 'opacity .24s cubic-bezier(.22,.61,.36,1),transform .24s cubic-bezier(.22,.61,.36,1)';
          to.style.opacity = '1';
          to.style.transform = 'translateX(0)';
        }, 16);
        setTimeout(function () {
          to.style.opacity = '';
          to.style.transform = '';
          to.style.transition = '';
        }, 420);
      }
    }
    S.step = key;
    rail();
    stopPoll();
    if (key === 'worker') startPoll();
    if (key === 'root') checkRoot();
    if (key === 's3') s3Fill();
    /* 只在本机看：目录填完就该结束，不该再把人推去"机器人"那步。
       ⚠ 只在**目录**这步动这两个按钮：转发那步的「完成」是部署成功后才露出来的，
         在这里一刀切会把它又藏回去（踩过）。 */
    if (key === 'root') {
      var nx = to.querySelector('[data-next]');
      var fin = to.querySelector('[data-finish]');
      if (nx) nx.hidden = (S.branch === 'local');
      if (fin) fin.hidden = (S.branch !== 'local' && S.branch !== 'online');
    }
    var card = document.querySelector('#wizard .wz-card');
    if (card) {
      // 高度换步时轻微"呼吸"一下，避免卡片高度突变
      card.style.minHeight = card.offsetHeight + 'px';
      requestAnimationFrame(function () { card.style.minHeight = ''; });
    }
    var inp = to.querySelector('input');
    if (inp && (key === 'root' || key === 'bot' || key === 's3')) {
      try { inp.focus(); } catch (e) { }
    }
  }

  /* ---------------------------- 开关 ---------------------------- */

  /** 等启动过场（#bootVeil 整页翻走）彻底结束再浮现。
   *  boot.js 翻完会**把遮罩元素从 DOM 里删掉**，所以直接盯着它消失就行；
   *  4 秒硬兜底之外再加 5 秒上限，任何情况下都不会卡着不出。 */
  function afterBoot(fn) {
    var t0 = Date.now();
    (function tick() {
      var v = $id('bootVeil');
      if (!v || Date.now() - t0 > 5000) return fn();
      setTimeout(tick, 60);
    })();
  }

  function open(startAt, forced) {
    S.closed = false;
    S.forced = !!forced;
    var box = $id('wizard');
    if (!box) return;
    /* ★ 先藏着，等启动过场（#bootVeil 整片滑走）翻完再露脸。
       .wizard 的 z-index(10150) 比 #bootVeil(10100) 高 —— 以前这里直接
       hidden=false，整张向导（连那层 48% 暗幕）就压在过场动画上，
        报的「向导没等进入动画结束就衔接上了」就是这一步：
       下面的 afterBoot 只推迟了 .in（卡片上浮），没推迟"出现"本身。
       现在出现与上浮都排在 afterBoot 之后，中间不留空窗、也不重叠。 */
    box.hidden = true;
    box.classList.remove('in');
    box.__wzHideTok = (box.__wzHideTok || 0) + 1;
    box.style.opacity = '';
    box.style.pointerEvents = '';
    S.cfg = S.cfg || {};
    if (typeof loadDrafts === 'function') loadDrafts(S.cfg);   // 草稿回填（重走向导也生效）
    prefillCfg();                        // 配置里已经有的值补进空格子（三条导入路都过这一屏）
    var adv = $id('wzCloudAdv');
    if (adv) adv.hidden = !!window.MHWEB;
    show(typeof startAt === 'string' && startAt ? startAt : 'pick', 0);
    // 先让启动动画自己播完（它要 4 秒兜底），再出现 + 上浮 —— 不再盖在过场上面
    afterBoot(function () {
      if (S.closed) return;
      box.__wzHideTok = (box.__wzHideTok || 0) + 1;
      box.style.opacity = '';
      box.style.pointerEvents = '';
      box.hidden = false;
      document.body.classList.add('wiz-on');
      /* 强推一帧：.wz-wrap 的起点（translateY(10px)）必须在挂 .in 之前已经落定，
         否则同一帧加 class 浏览器没有起点，过渡整段不播（项目里踩过的坑）。 */
      void box.offsetWidth;
      setTimeout(function () {
        if (S.closed) return;
        box.classList.add('in');
        // 兜底：万一过渡没跑（后台标签页 / 无头截图），420ms 后直接钉死终态，
        // 绝不留下"半透明卡片"这种状态。
        var wrap = box.querySelector('.wz-wrap');
        if (wrap) setTimeout(function () {
          wrap.style.opacity = '1';
          wrap.style.transform = 'none';
        }, 420);
      }, 16);
    });
  }

  function hide() {
    S.closed = true;
    stopPoll();
    var box = $id('wizard');
    document.body.classList.remove('wiz-on');
    if (!box) return;
    box.classList.remove('in');
    var tok = (box.__wzHideTok = (box.__wzHideTok || 0) + 1);
    var put = function () {
      if (tok !== box.__wzHideTok) return;
      box.hidden = true;
      box.style.opacity = '';
      box.style.pointerEvents = '';
    };
    /* 关向导补一个 180ms 淡出，避免整屏遮罩硬切；无 ANIM / 减少动效时立即隐藏。 */
    if (window.ANIM && ANIM.tween && !box.hidden) {
      box.style.pointerEvents = 'none';
      ANIM.tween(180, function (e) {
        if (tok === box.__wzHideTok) box.style.opacity = String(1 - e);
      }, put, ANIM.easeOutCubic);
    } else {
      put();
    }
  }

  /** 用户主动关向导（X / 跳过 / Esc）—— 写入 wizardDone 不再反复弹窗。 */
  function dismissFromUser() {
    if (S.closed) return;
    hide();
    if (S.cfg) { S.cfg.wizardDone = 'yes'; S.cfg.wizardStep = 'done'; }
    cfgSet({ wizardDone: 'yes', wizardStep: 'done' }).catch(function () { });
    toast('已跳过引导，可在设置页「重走向导」再次打开。', 3800);
    afterWizard();
  }

  /* ---------------------------- 入口 ---------------------------- */

  async function init() {
    var c = {};
    try { c = (await (window.MHCFG ? MHCFG.get() : api('/api/config'))).config || {}; } catch (e) { return false; }
    S.cfg = c;
    var flag = String(c.wizardDone == null ? '' : c.wizardDone);
    var done = (flag === 'yes' || flag === 'true' || flag === '1');
    /* ⚠ 后端从来没有 `tgBotToken_set` 这个字段（/api/config 发的是原始配置），
       以前这么写等于「永远当没配过」，机器人那个圆点从来没打上过勾。 */
    var hasBot = !!String(c.tgBotToken || '').trim();
    var hasChan = !!String(c.tgChannelId || '').trim();
    var hasWorker = !!String(c.workersBase || '').trim();
    var hasRoot = !!String(c.mangaRoot || '').trim();
    S.ok.bot = hasBot; S.ok.chan = hasChan; S.ok.worker = hasWorker;
    S.ok.root = hasRoot;

    if (done || (hasBot && hasChan && hasWorker)) {
      if (!done) cfgSet({ wizardDone: 'yes', wizardStep: 'done' }).catch(function () { });
      return false;
    }
    /* 2026-12-01：删掉「默认根目录 + 没有云端 = 直接跳过向导」。
       纯净版首启的默认 mangaRoot 是软件内部的 data\manga，这条短路会让第一次
       打开软件的人根本看不到漫画向导（用户实测：「我首次进去软件的漫画向导呢」）。
       现在只认 wizardDone；没配完就从「选存储方式」开始，用户选「只在本机」
       再确认目录即可。 */
    /* 根目录 / 频道 ID 的回填统一在 open() 里做（prefillCfg）—— 重走向导也走那条路，
       以前只在这里填，于是「重走向导」进来时全是空的。 */
    loadDrafts(c);                       // 上次没填完的草稿接着填
    /* 从第一个"还没配"的步骤开始 —— 目录在第一步，所以老用户（已经填过目录的）
       会直接从机器人那步进来，不会又被人催一遍选目录。 */
    var start = 'pick';
    if (hasRoot && hasBot && hasChan && hasWorker) start = 'worker';
    else if (hasRoot && hasBot && hasChan) start = 'worker';
    else if (hasRoot && hasBot) start = 'chan';
    else if (hasRoot && (hasBot || hasChan || hasWorker)) start = 'bot';
    open(start, true);
    return true;
  }

  async function rerun() {
    /* 重走向导时**重新读一次配置**：用户可能刚在设置页改过根目录 / 频道，
       拿启动时那份 S.cfg 会把旧值填回去。读不到就沿用上次那份，不拦着向导打开
       （api() 自己会用 mhErr 记一笔，这里不再吞一遍）。 */
    var fresh = await (window.MHCFG ? MHCFG.get(true) : (window.MHCFG ? MHCFG.get() : api('/api/config')))
      .then(function (d) { return (d && d.config) || null; })
      .catch(function () { return null; });
    if (fresh) S.cfg = fresh;
    S.ok = { pick: true, root: false, bot: false, chan: false, worker: false, s3: false };
    var c = S.cfg || {};
    S.ok.bot = !!String(c.tgBotToken || '').trim();
    S.ok.chan = !!String(c.tgChannelId || '').trim();
    S.ok.worker = !!String(c.workersBase || '').trim();
    S.ok.root = !!String(c.mangaRoot || '').trim();
    open('pick', false);
  }

  /* ---------------------------- 绑定 ---------------------------- */

  function copy(text, okMsg) {
    var done = false;
    try {
      if (typeof copyText === 'function') { copyText(text); done = true; }
    } catch (e) { }
    if (!done) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove(); done = true;
      } catch (e) { }
    }
    toast(done ? (okMsg || '已复制') : '复制失败，请手动选择', 2600);
  }

  (function bind() {
    var box = $id('wizard');
    if (!box) return;
    var on = function (id, fn) { var el = $id(id); if (el) el.onclick = function () { fn(el); }; };
    on('wzBotGo', botGo);
    on('wzChanGo', chanGo);
    on('wzDeploy', deploy);
    on('wzWorkerAgain', function (btn) {
      busy(true, btn, '检测中…');
      pollWorker(true).then(function () { busy(false, btn); });
    });
    ['wzBotToken', 'wzChannel', 'wzRoot', 'wzCfToken'].forEach(wireDraft);
    on('wzRootPick', rootPick);
    on('wzRootScan', function (btn) {
      busy(true, btn, '扫描中…');
      checkRoot().then(function () { busy(false, btn); });
    });
    document.querySelectorAll('#wizard [data-finish]').forEach(function (b) {
      b.onclick = function () { finish(b); };
    });
    /* 「只想本地离线阅读？前往上传即可」。
       点它 = 不走 Telegram 那四步、也不弹使用教程，直接去上传页挑书。
       仍然把 wizardDone 记成 done：本地阅读的人不需要每次启动都被向导拦一下；
       以后想配 Telegram，设置页还有「重走向导」。 */
    on('wzLocalOnly', async function () {
      var root = ($id('wzRoot').value || '').trim();
      S.closed = true;
      hide();
      try { gotoTab('lib', { animate: true }); } catch (e) { }
      try {
        if (root) await cfgSet({ mangaRoot: root });
        await cfgSet({ wizardDone: 'yes', wizardStep: 'done' });
      } catch (e) { }
      toast('本地阅读不用配 Telegram：把书拖进窗口就能看。', 5200);
    });
    // 粘贴：WebView 里 navigator.clipboard 有时不给用，失败就提示手动
    on('wzBotPaste', async function (btn) {
      try {
        var t = await navigator.clipboard.readText();
        if (t) { $id('wzBotToken').value = t.trim(); toast('已粘贴'); return; }
      } catch (e) { }
      toast('读不到剪贴板，直接按 Ctrl+V 粘进输入框', 3600);
    });

    // 顶部圆点：随时跳（不强制按顺序）；第一个圆点永远是"存哪"，改了主意就点它
    var dots = $id('wzSteps');
    if (dots) dots.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('button[data-step]') : null;
      if (!b) return;
      show(b.dataset.step);
    });

    /* 「上一步」按当前分支路线退一格；若目标步骤已被跳过（例如已设根目录时跳过 root），
       同样沿路线回退上一格，不再静默失效。 */
    document.querySelectorAll('#wizard [data-go]').forEach(function (b) {
      b.onclick = function () {
        var to = b.dataset.go;
        if (!S.route || !S.route.length) S.route = routeFor(S.branch) || ROUTES.none;
        if (to === 'back' || S.route.indexOf(to) < 0) {
          var i = S.route.indexOf(S.step);
          to = S.route[Math.max(0, i - 1)] || 'pick';
        }
        show(to, -1);
      };
    });

    /* 「下一步」：目录那一步先真扫一遍再放行（扫不到也让人过 —— 目录可以留空） */
    document.querySelectorAll('#wizard [data-next]').forEach(function (b) {
      b.onclick = function () {
        var nxt = S.route[S.route.indexOf(S.step) + 1];
        if (!nxt) return;
        if (b.dataset.next === 'root') {
          busy(true, b, '…');
          checkRoot().then(function () { busy(false, b); show(nxt, 1); });
          return;
        }
        show(nxt, 1);
      };
    });

 /* 第一屏三条路。选了就定分支 —— 后面的步骤、圆点、上一步全跟着变。 */
    /* 目录已经有了就不问（见 rootKnown）。本地/在线这两条本来就不需要存储配置，
       所以根目录一旦齐了，连"目录"那一屏都不该出现 —— 直接收尾进漫画。 */
    on('wzPickTg', function () {
      if (window.MHWEB) return;
      setBranch('telegram'); nextAfterPick('bot');
    });
    on('wzPickS3', function () {
      if (window.MHWEB) return;
      setBranch('s3'); nextAfterPick('s3');
    });
    on('wzPickLocal', function () {
      quickFinish('选择漫画文件夹即可开始扫描。');
      setTimeout(function () {
        if (typeof browseFolder === 'function') browseFolder();
      }, 120);
    });
    on('wzPickAnime', function () {
      try { cfgSet({ wizardDone: 'yes', wizardStep: 'done' }); } catch (e) { }
      if (S.cfg) { S.cfg.wizardDone = 'yes'; S.cfg.wizardStep = 'done'; }
      hide();
      try { gotoTab('anime', { animate: true }); } catch (e) { }
      toast('选择动画文件夹即可扫描番剧。', 4200);
      setTimeout(function () {
        if (typeof browseFolder === 'function') browseFolder();
      }, 150);
    });
    on('wzPickWebdav', function () {
      try { cfgSet({ wizardDone: 'yes', wizardStep: 'done' }); } catch (e) { }
      if (S.cfg) { S.cfg.wizardDone = 'yes'; S.cfg.wizardStep = 'done'; }
      hide();
      try { gotoTab('set', { animate: true }); } catch (e) { }
      setTimeout(function () {
        var rTab = document.querySelector('.ws-tab[data-ws-tab="remote"]');
        if (rTab) rTab.click();
        var urlInp = $id('dtWdUrl');
        if (urlInp) try { urlInp.focus(); } catch (e) { }
      }, 100);
    });
    on('wzPickOnline', function () {
      try { cfgSet({ wizardDone: 'yes', wizardStep: 'done' }); } catch (e) { }
      if (S.cfg) { S.cfg.wizardDone = 'yes'; S.cfg.wizardStep = 'done'; }
      hide();
      try { gotoTab('anime', { animate: true }); } catch (e) { }
      setTimeout(function () {
        var findBtn = $id('aniFind');
        if (findBtn) findBtn.click();
        else guideOnline();
      }, 160);
    });
    on('wzSkipBtn', dismissFromUser);

  /** 选完存储后去哪儿：目录还没设就去目录，设过了直接进分支的下一步。 */
  function nextAfterPick(next) {
    show(rootKnown() ? next : 'root', 1);
  }

  /** 不用再配任何东西的分支（本地 / 在线）：直接收尾。
   *  「只在本机看若已填写根目录，那么直接跳过就进入漫画库就好，
   *  只需要给点简单提示」。 */
  async function quickFinish(msg, guide) {
    try { await cfgSet({ wizardDone: 'yes', wizardStep: 'done' }); } catch (e) { }
    if (S.cfg) { S.cfg.wizardDone = 'yes'; S.cfg.wizardStep = 'done'; }
    hide();
    try { gotoTab('lib', { animate: true }); } catch (e) { }
    toast(msg, 5200);
    if (guide) setTimeout(guideOnline, 700);
  }

  /** 闪一下某个元素（只闪几秒，不是常驻动画；样式在 css/08-interactions.css 的 .mh-flash）。 */
  function flash(el, ms) {
    if (!el) return;
    el.classList.add('mh-flash');
    setTimeout(function () { el.classList.remove('mh-flash'); }, ms || 2600);
  }

  /** 指路：先闪左上「库」，等面板真的打开再闪「在线源」那张卡。
   *   的原话：「高亮闪烁『库』这个选项，用户点进去后再闪烁在线源选项」。 */
  function guideOnline() {
    var btn = $id('libStoreBtn');
    if (!btn) return;
    flash(btn, 3200);
    toast('在线源在左上「库」里：点它，选「在线源」', 6500);
    var once = function () {
      btn.removeEventListener('click', once);
      var waited = 0;
      var timer = setInterval(function () {
        var card = document.querySelector('.storecard.onlinetile');
        if (card) { clearInterval(timer); flash(card, 3600); }
        else if ((waited += 150) > 6000) clearInterval(timer);
      }, 150);
    };
    btn.addEventListener('click', once);
  }

    /* 云存储那一步：两张卡点谁换谁，模板跟着变（不是下拉 —— 下拉里藏着的选项等于没有）。
       卡右上角的「详情」也是点它，但那是另一件事：先认出来，别顺手把服务商换了。 */
    document.querySelectorAll('.wzs3vend button').forEach(function (b) {
      b.onclick = function (ev) {
        var info = ev.target && ev.target.closest ? ev.target.closest('.wzs3info') : null;
        if (info) { s3Doc(info.getAttribute('data-doc')); return; }
        document.querySelectorAll('.wzs3vend button').forEach(function (x) {
          x.classList.toggle('on', x === b);
        });
        s3Fill();
      };
    });
    on('wzS3Auto', function (btn) { s3Auto(btn); });
    on('wzS3Test', function (btn) { s3Save(btn, false); });
    on('wzS3Save', function (btn) { s3Save(btn, true); });

    // 「复制」小按钮 + 外链跳转
    box.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var cp = t.closest('[data-copy]');
      if (cp) { copy(cp.dataset.copy, '已复制：' + cp.dataset.copy); return; }
      var gp = t.closest('[data-goto-proxy]');
      if (gp) { jumpProxy(); return; }
      var ot = t.closest('[data-open-tool]');
      if (ot) { openTool(); return; }
      var a = t.closest('a.wz-link');
      if (a) {
        ev.preventDefault();
        openExternal(a.href);
      }
    });

    var root = $id('wzRoot');
    if (root) {
      // ⚠ 只在失焦/回车时扫一次：/api/manga 是**真扫盘**，跟着每个按键跑会把大库拖死
      root.addEventListener('change', checkRoot);
      root.addEventListener('blur', checkRoot);
      root.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') { ev.preventDefault(); checkRoot(); }
      });
    }
    var cls = $id('wzClose');
    if (cls) cls.onclick = dismissFromUser;
    /* 契约：向导接入统一 Esc 关闭语义。用冒泡阶段监听，避免抢先截断
       内嵌 S3 说明弹层在捕获阶段的 stopPropagation，保证每次只关最上层。 */
    document.addEventListener('keydown', function (ev) {
      if (S.closed) return;
      if (!(ev.key === 'Escape' || ev.key === 'Esc')) return;
      var box = $id('wizard');
      if (!box || box.hidden) return;
      ev.preventDefault();
      dismissFromUser();
    });
 // 设置页的「重走向导」（.7 起卡片里叫 rerunWizard2，旧 id 也留着）
    ['rerunWizard', 'rerunWizard2'].forEach(function (id) {
      var rr = $id(id);
      if (rr) rr.onclick = rerun;
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopPoll();
      else if (!S.closed && S.step === 'worker') startPoll();
    });
  })();

  /** 跳到设置页的代理输入框（网络类报错旁边那个「去填代理」）。
   *  向导不关，填完回来接着验证；所以这里只是切页 + 滚动 + 聚焦。 */
  function jumpProxy() {
    try { hide(); } catch (e) { }
    try { gotoTab('set', { animate: true }); } catch (e) { }
    setTimeout(function () {
      var cloudBtn = document.querySelector('[data-ws-pane="cloud"], [data-ws-target="cloud"]');
      if (cloudBtn && typeof cloudBtn.click === 'function') {
        try { cloudBtn.click(); } catch (e) { }
      }
      var el = $id('httpProxy');
      if (!el) return;
      var det = el.closest('details');
      if (det) det.open = true;
      try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { }
      try { el.focus(); } catch (e) { }
      toast('代理填在这里，改完点「保存设置」再回来', 5200);
    }, 260);
  }

  return { init: init, open: open, rerun: rerun, close: hide, _state: S };
})();
