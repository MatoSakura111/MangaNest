/** 向导子模块：steps.js（从 wizard.js 拆分）：第 2~4 步（机器人 / 频道·转发 / 目录）与完成收尾。 */
window.MHWIZ_STEPS = function (W) {
  'use strict';
  /* ---------------------------- 小工具 ---------------------------- */

  function note(el, kind, html) {
    if (!el) return;
    el.className = 'wz-note ' + (kind || '');
    el.innerHTML = html || '';
    el.hidden = !html;
  }

  function lineTo(id, kind, html) {
    var el = W.$id(id);
    if (!el) return;
    el.dataset.k = kind || 'wait';
    var sp = el.querySelector('span');
    if (sp) sp.innerHTML = html;
  }

  function line(kind, html) { lineTo('wzWorkerLine', kind, html); }

  function busy(on, btn, text) {
    W.S.busy = !!on;
    if (!btn) return;
    if (on) {
      btn.dataset.old = btn.textContent;
      btn.disabled = true;
      btn.textContent = text || '正在验证…';
    } else {
      btn.disabled = false;
      if (btn.dataset.old) btn.textContent = btn.dataset.old;
    }
  }

  /** 跑**一项**自检（后端 /api/selfcheck 支持 only），返回那一项的结果。
   *
   *  为什么不再读 /api/selftest：那个接口回的是书库/缩略图/代理的汇总，
   *  **没有 checks 数组**。旧代码 findCheck() 永远返回 null，于是向导上每个
   *  「验证」按钮点了都只会说"没拿到结果"——五个按钮全是死的。
   *  现在判定只有一个真源：自检那五项。
   */
  async function runCheck(key, tries) {
    var snap = await post('/api/selfcheck', { only: [key] });
    var n = tries || 170;                     // 170 × 350ms ≈ 60 秒封顶
    for (var i = 0; i < n && snap && snap.running; i++) {
      await new Promise(function (res) { setTimeout(res, 350); });
      try { snap = await api('/api/selfcheck'); } catch (e) { break; }
    }
    var list = (snap && snap.checks) || [];
    for (var j = 0; j < list.length; j++) {
      if (list[j].key === key) return list[j];
    }
    return null;
  }

  function isNetErr(s) {
    return /Max retries|timed out|timeout|Connection|Name or service|SSL|Proxy|请求失败|连不上|无法连接/i
      .test(String(s || ''));
  }
  function pickAt(s) {
    var m = String(s || '').match(/@[A-Za-z][A-Za-z0-9_]{2,}/);
    return m ? m[0] : '';
  }

  /** 网络类错误统一给一句话 + 一个能跳去填代理的按钮。
   *  代理这东西新手根本不知道该不该花钱，所以只说「检查代理」，不教育。 */
  function netHint() {
    return '连不上 Telegram —— 检查代理。<button class="wz-copy" type="button" data-goto-proxy="1">去填代理</button>';
  }

  async function cfgSet(obj) { return post('/api/config', obj); }

 /* ---------------- 草稿自动保存（.7） ----------------
     用户："向导的填写内容要能自动保存"。以前只有点「验证」才写盘 —— 填到一半关掉就全没了。
     这里把四个输入框做防抖草稿（wizBot / wizChan / wizRoot / wizCf），下次打开向导
     原样回填。**草稿和正式值是两回事**：草稿不会被当成已验证的配置去用
     （tgBotToken 之类仍然是"点了验证才写"），所以粘了一半的 Token 不会污染配置。 */
  var DRAFT = { wzBotToken: 'wizBot', wzChannel: 'wizChan', wzRoot: 'wizRoot', wzCfToken: 'wizCf' };
  var draftTimers = {};
  function wireDraft(id) {
    var el = W.$id(id);
    if (!el) return;
    el.addEventListener('input', function () {
      var key = DRAFT[id];
      if (!key) return;
      clearTimeout(draftTimers[id]);
      draftTimers[id] = setTimeout(function () {
        var body = {};
        body[key] = String(el.value || '');
        cfgSet(body).catch(function () { });
      }, 700);
    });
  }
  function loadDrafts(cfg) {
    if (!cfg) return;
    Object.keys(DRAFT).forEach(function (id) {
      var el = W.$id(id);
      if (!el || el.value) return;
      var v = cfg[DRAFT[id]];
      if (v) el.value = v;
    });
  }

  /** 把配置里**已经有的**值填进向导的空格子。
   *
   *  「我已经有过漫画根目录了，但是三种导入都还得要我输入」——
   *  三条路（只在本机 / Telegram / 云存储）都要过「漫画目录」那一屏，而以前只有
   *  首次启动那条路会回填（init 里），从设置页「重走向导」进来时全空着，等于让人重填一遍。
   *  ⚠ 只填空格子：草稿（刚打的）优先，用户改到一半的字一个都不许动。 */
  function prefillCfg() {
    var c = W.S.cfg || {};
    var r = W.$id('wzRoot'), ch = W.$id('wzChannel');
    if (r && !r.value && c.mangaRoot) r.value = c.mangaRoot;
    if (ch && !ch.value && c.tgChannelId) ch.value = c.tgChannelId;
 /* ★ （「我要默认根目录都是在包体内部的」）：
       以前这一格只有 HTML 里的 placeholder="D:/漫画" —— 那不是默认值，用户不点就交白卷。
       现在向后台要"软件目录下的默认库路径"，**直接填进输入框**。 */
    if (r && !r.value) {
      api('/api/paths/defaults').then(function (d) {
        if (!d) return;
        if (r && !r.value && d.mangaRoot) r.value = d.mangaRoot;
      }).catch(function () { });
    }
  }

  /* ---------------------------- 第 2 步：机器人 ---------------------------- */

  async function verifyStep(btn, box, cfg, key, onOk, onFail) {
    busy(true, btn, '测试中…');
    note(box, '', '');
    try {
      await cfgSet(cfg);
      var c = await runCheck(key);
      if (c && c.state === 'ok') onOk(c);
      else onFail(c, String((c && c.detail) || '没拿到结果'));
    } catch (e) {
      note(box, 'bad', (window.ICON ? ICON.svg('circleX', 16) : '') + ' ' + esc((e && e.message) || e));
    } finally { busy(false, btn); }
  }

  async function botGo(btn) {
    var tok = (W.$id('wzBotToken').value || '').trim();
    var box = W.$id('wzBotNote');
    if (!tok) return note(box, 'bad', '先把 Token 粘进来。');
    return verifyStep(btn, box, { tgBotToken: tok }, 'bot', function (c) {
      W.S.ok.bot = true;
      W.S.botName = pickAt(c.detail);
      note(box, 'ok', (window.ICON ? ICON.svg('check', 16) : '') + ' ' + esc(W.S.botName || '已连通') + '　<span class="wz-sub">'
        + esc(String(c.detail || '')) + '</span>');
      W.rail();
      setTimeout(function () { W.show('chan', 1); }, 420);
    }, function (c, det) {
      note(box, 'bad', (window.ICON ? ICON.svg('circleX', 16) : '') + ' ' + (isNetErr(det) ? netHint()
        : (/Unauthorized|401|invalid|Not Found/i.test(det)
          ? 'Token 不对：回 @BotFather 重新复制<b>整串</b>（冒号后面那半也要）。'
          : esc(det) + (c && c.fix ? '<br><span class="wz-sub">' + esc(c.fix) + '</span>' : ''))));
    });
  }

  /* ---------------------------- 第 3 步：频道 ---------------------------- */

  async function chanGo(btn) {
    var raw = (W.$id('wzChannel').value || '').trim();
    var box = W.$id('wzChanNote');
    if (!raw) return note(box, 'bad', '填个频道名。');
    var val = (/^-?\d+$/.test(raw) || raw.charAt(0) === '@') ? raw : '@' + raw;
    return verifyStep(btn, box, { tgChannelId: val }, 'chan', function (c) {
      W.S.ok.chan = true;
      W.S.chanTitle = String(c.detail || '');
      note(box, 'ok', (window.ICON ? ICON.svg('checkCircle', 16) : '') + ' ' + esc(W.S.chanTitle));
      W.rail();
      setTimeout(function () { W.show('worker', 1); }, 420);
    }, function (c, det) {
      var why;
      if (isNetErr(det)) why = netHint();
      else if (/chat not found|找不到/i.test(det)) {
        why = '找不到这个频道：<code>@名字</code> 打错了 / 它是私有频道（那种填 <code>-100</code> 数字）/ 机器人还没进频道。';
      } else if (/rights|administrator|管理员|CHAT_ADMIN/i.test(det)) {
        why = '机器人还不是管理员：频道 → 管理员 → 添加 → 选你的机器人 → 给「发送消息」。';
      } else why = esc(det);
      if (c && c.fix) why += '<br><span class="wz-sub">' + esc(c.fix) + '</span>';
      note(box, 'bad', (window.ICON ? ICON.svg('circleX', 16) : '') + ' ' + why);
    });
  }

  /* ---------------------------- 第 3 步：转发 ---------------------------- */

  async function resolveToolDir() {
    try {
      var v = await api('/api/version');
      var m = String((v && v.webDir) || '').match(/^(.*)[\\\/]_internal[\\\/]app[\\\/]web[\\/]?$/i);
      if (m) return m[1] + '\\Worker部署工具';
    } catch (e) { }
    return '';
  }

  /** 把 Cloudflare 那段调用放进页面里**真的试一次**。
   *  ⚠ 实测 api.cloudflare.com 不回 Access-Control-Allow-Origin（curl 验过），
   *    浏览器这一侧必然被跨域拦死；但先试再降级，比一上来就说"做不到"诚实，
   *    万一哪天它放开 CORS，这里自动就通了。 */
  function cfTry(token, path, init) {
    return new Promise(function (resolve) {
      var ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var to = setTimeout(function () { try { if (ac) ac.abort(); } catch (e) { } }, 12000);
      var opt = Object.assign({
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        signal: ac ? ac.signal : undefined,
      }, init || {});
      fetch('https://api.cloudflare.com/client/v4' + path, opt)
        .then(function (r) { return r.json(); })
        .then(function (d) { clearTimeout(to); resolve({ ok: true, data: d }); })
        .catch(function (e) { clearTimeout(to); resolve({ ok: false, err: e }); });
    });
  }

  function prog(on, title, step) {
    var box = W.$id('wzProg');
    if (!box) return;
    box.hidden = !on;
    if (title && W.$id('wzProgTitle')) W.$id('wzProgTitle').textContent = title;
    if (step && W.$id('wzProgStep')) W.$id('wzProgStep').textContent = step;
  }

  async function deploy(btn) {
    var tok = (W.$id('wzCfToken').value || '').trim();
    var noteEl = W.$id('wzWorkerNote');
    if (!tok) return note(noteEl, 'bad', '先把 Cloudflare API Token 粘进来。');
    note(noteEl, '', '');
    busy(true, btn, '部署中…');
    prog(true, '正在部署…', '保存 Token');
    try {
      await cfgSet({ cfToken: tok });         // 先落盘：本机执行那一步要读它
      prog(true, '正在部署…', '连接 Cloudflare');
      var r = await cfTry(tok, '/accounts?per_page=50');
      if (r.ok && r.data && r.data.success) {
        // 走到这里说明 Cloudflare 放开了跨域 —— 理论上不会发生，代码留着
        prog(true, '正在创建 Worker…', '账号 ' + ((r.data.result[0] || {}).name || ''));
        note(noteEl, 'warn', '网页能直连 Cloudflare 了，但建 Worker 需要上传代码，仍要本机执行一次。');
        prog(false);
        return await localRun(noteEl);
      }
      // 跨域 / 网络失败 → 交给本机那一下
      prog(false);
      await localRun(noteEl);
    } catch (e) {
      prog(false);
      note(noteEl, 'bad', (window.ICON ? ICON.svg('circleX', 16) : '') + ' ' + esc((e && e.message) || e));
    } finally { busy(false, btn); }
  }

  async function openTool() {
    if (!W.S.toolDir) W.S.toolDir = await resolveToolDir();
    if (!W.S.toolDir) return toast('这一版没有本机工具', 3000);
    try {
      var r = await post('/api/reveal', { path: W.S.toolDir });
      if (r && r.ok === false) throw new Error(r.error || '打不开');
    } catch (e) {
      toast('打不开：' + ((e && e.message) || e) + '（' + W.S.toolDir + '）', 6000);
    }
  }

  /** 本机执行那一步：Token 已经在配置里了，用户只需要点开文件夹、双击一次启动器。
   *  为什么不能全自动：exe 是编译好的，没有"执行命令"的接口；网页又碰不到 Cloudflare。
   *  启动器是 .vbs（无黑框），跑完这里自己变绿。 */
  async function localRun(noteEl) {
    if (!W.S.toolDir) W.S.toolDir = await resolveToolDir();
    if (!W.S.toolDir) {
      note(noteEl, 'warn', '网页版没有本机工具，这一步只能在桌面版做。');
      return;
    }
    // ⚠ 不自动弹资源管理器：用户会莫名其妙多一个窗口。给一个按钮，点了才开。
    note(noteEl, 'warn', 'Cloudflare 不允许网页直连（跨域），这一步要本机跑一次。'
      + 'Token 已经存好了，<b>不用再填</b>：点下面按钮，在弹出的文件夹里双击 '
      + '<b>部署Worker.vbs</b>（完全无窗口，双击就行），这一页会自己变绿。'
      + '<br><button class="wz-copy" type="button" data-open-tool="1">打开文件夹</button>');
    line('wait', '等待本机部署…');
    prog(false);
    startPoll();
  }

  function stopPoll() { if (W.S.poll) { clearTimeout(W.S.poll); W.S.poll = 0; } }

  async function pollWorker(force) {
    stopPoll();
    if (W.S.closed || W.S.step !== 3) return;
    var ws = '';
    try { ws = String(((await (window.MHCFG ? MHCFG.get() : api('/api/config'))).config || {}).workersBase || '').trim(); } catch (e) { }
    if (!ws) {
      line('wait', '等待部署工具写回地址…');
      W.S.poll = setTimeout(function () { pollWorker(false); }, 3000);
      return;
    }
    if (!force && ws === W.S.lastWs && W.S.ok.worker) return;
    W.S.lastWs = ws;
    line('wait', '拿到地址，正在真取一张图…');
    try {
      var c = await runCheck('worker');
      /* skip = Worker 地址有了、但库里还没有图可以真测（新装就是这种情况）。
         这一步不算失败：等第 5 步传完第一本，自检会真取一张回来。 */
      if (c && (c.state === 'ok' || c.state === 'skip')) {
        W.S.ok.worker = true;
        line('ok', esc(ws) + '<br><span class="wz-sub">' + esc(String(c.detail || '')) + '</span>');
        W.rail();
 //：原来这里跳去"出链接"那步，那一步已删 —— 直接把「完成」露出来
        var fin = document.querySelector('#wizard .wz-pane[data-step="worker"] [data-finish]');
        var dep = W.$id('wzDeploy');
        if (fin) fin.hidden = false;
        if (dep) dep.hidden = true;
        return;
      }
      line('bad', '地址有了，但取图没过：' + esc(String((c && c.detail) || '未知原因'))
        + '<br><span class="wz-sub">' + esc(String((c && c.fix) || '多半是 workers.dev 子域没开或 TG_BOT_TOKEN 写错，再跑一次工具会自动覆盖。')) + '</span>');
    } catch (e) {
      line('bad', '自检失败：' + esc((e && e.message) || e));
    }
    W.S.poll = setTimeout(function () { pollWorker(false); }, 5000);
  }

  function startPoll() { stopPoll(); pollWorker(true); }

  /* ---------------------------- 第 4 步：目录 ---------------------------- */

  async function rootPick(btn) {
    busy(true, btn, '…');
    try {
      var p = await pickFolder((W.$id('wzRoot').value || '').trim());
      if (p) {
        W.$id('wzRoot').value = p;
        await checkRoot();
 /* 选完就落盘：以前只在「完成」时才写 mangaRoot，于是
           "中途关掉向导 / 换一条分支 → 又让人选一次目录"。
           「我在输入完路径的情况下仍然要输入一次，这不搞笑吗？」
           目录是全局的，跟走哪条分支无关，选一次就该一直算数。 */
        if (W.S.ok.root) {
          try {
            await cfgSet({ mangaRoot: p });
            W.S.cfg = W.S.cfg || {};
            W.S.cfg.mangaRoot = p;
            note(W.$id('wzRootNote'), 'ok', (window.ICON ? ICON.svg('checkCircle', 16) : '') + ' 已保存：' + esc(p)
              + '<span class="wz-sub">　之后在设置页或这里都能改</span>');
          } catch (e) {
            note(W.$id('wzRootNote'), 'warn', '这个路径能用，但没能存进设置：'
              + esc((e && e.message) || e) + '<span class="wz-sub">　再点一次「完成」会重试</span>');
          }
        }
      }
    } catch (e) { toast('选择失败：' + ((e && e.message) || e), 4000); }
    finally { busy(false, btn); }
  }

  /** 校验漫画根目录。
   *  ⚠ 别用 /api/list_dir：这个版本的后端对它是坏的 —— 无论传什么路径都回
   *    `{"error": "'NoneType' object has no attribute 'get'"}`（GET 空参也报，
   *    POST 回 unknown endpoint）。之前向导就是拿它验的，用户填 D:/漫画库/示例作品
   *    明明是对的却被判"读不到"。
   *    改走 /api/manga?folder=：它会真扫一遍并回 books，能扫出书就是能读。 */
  async function checkRoot() {
    var p = (W.$id('wzRoot').value || '').trim();
    var box = W.$id('wzRootNote');
    if (!p) { note(box, '', ''); return false; }
    note(box, '', '正在检查…');
    try {
      var d = await api('/api/manga?folder=' + encodeURIComponent(p));
      if (d && d.error) throw new Error(d.error);
      /* 后端当场判"这路径能不能当书库"（整块存储 / 磁盘根 / 用户主目录）。
         判据只在后端那一份（api.py::root_reject_reason），前端不复制一套。 */
      if (d && d.rootWarn) {
        note(box, 'bad', (window.ICON ? ICON.svg('circleX', 16) : '') + ' ' + esc(d.rootWarn)
          + '<span class="wz-sub">　请选里面装漫画的那一层（例如 …/漫画）</span>');
        W.S.ok.root = false;
        W.rail();
        return false;
      }
      var n = ((d && d.books) || []).length;
      note(box, n ? 'ok' : 'warn', esc(p) + '<span class="wz-sub">　'
        + (n ? ('读到 ' + n + ' 本') : '这个目录下一本书都没有（空目录也能用，先确认路径对不对）')
        + '</span>');
      W.S.ok.root = true;
      W.rail();
      return true;
    } catch (e) {
      note(box, 'bad', (window.ICON ? ICON.svg('circleX', 16) : '') + ' 这个路径读不到：' + esc((e && e.message) || e));
      W.S.ok.root = false;
      W.rail();
      return false;
    }
  }

  /** 向导收尾（点完成 / 直接关掉）→ 落到漫画库，问一次云端还有没有书。
   *  「向导啥也不填直接关闭后，居然不会自动跳到该干活的地方」
   *  —— 原来只有「点完成」那条路会走，跳过/关闭就漏了。现在两条路都走这里。
   *  「使用教程彻底删除，包括初次使用的自动打开」——
   *  教程那一段整个没了，只剩「落到漫画库 + 问一次云端」。
   *  ⚠ 只问一次：问过就在 config 里记 cloudOfferShown。因为「没填完就关」不会写
   *    wizardDone，下次启动向导还会出现；不记这一笔的话，每次启动都糊一遍。
   *  ⚠ 手动「重走向导」（S.forced=false）不问 —— 那是来改配置的，不是新人。 */
  function afterWizard() {
    if (!W.S.forced) return;
    if (W.S.cfg && W.S.cfg.cloudOfferShown === 'yes') return;
    /* 先落到"该干活的地方"，再问云端 —— 顺序反了会先弹面板、背后的页面还是空的。 */
    try { gotoTab('lib', { animate: true }); } catch (e) { }
 /*：问一次「云端还有 N 本，要不要放进书库」。
        的纯净版实测：「关闭后，没有针对已有漫画是否去云端查看的提示，
       因为此时的上传页和漫画依旧是空无一物」—— 有客户端密码却看到空库，
       人会以为书全丢了。 */
    try {
      if (window.MHSYNC && typeof MHSYNC.connectSync === 'function') {
        MHSYNC.connectSync({ mode: 'auto', quiet: true }).then(function (r) {
          if (r && r.unconfigured && typeof CLOUDRESTORE !== 'undefined') CLOUDRESTORE.offer();
        });
      } else if (typeof CLOUDRESTORE !== 'undefined') {
        CLOUDRESTORE.offer();
      }
    } catch (e) { }
    W.S.cfg.cloudOfferShown = 'yes';
    cfgSet({ cloudOfferShown: 'yes' }).catch(function () { });
  }

  async function finish(btn) {
    var root = (W.$id('wzRoot').value || '').trim();
    /* 根目录**可以留空**：书源登记之后拖进来就能看。
       填了但没验过，就在这里验一次 —— 读不到就退回第 1 步让人改，别把错路径写进配置。 */
    if (root && !W.S.ok.root) {
      busy(true, btn, '正在检查目录…');
      var okDir = await checkRoot();
      if (!okDir) { busy(false, btn); W.show('root', -1); return; }
    }
    busy(true, btn, '保存中…');
    try {
      if (root) await cfgSet({ mangaRoot: root });
      await cfgSet({ wizardDone: 'yes', wizardStep: 'done' });
      W.hide();
      try { gotoTab('lib', { animate: true }); } catch (e) { }
      toast('配好了。选一本书 → 加入队列 → 开跑。', 5200);
 /* .24 → 2026-11-25：向导跑完不再弹教程，只落到漫画库 + 问一次云端。 */
      afterWizard();
    } catch (e) {
      note(W.$id('wzPickNote'), 'bad', (window.ICON ? ICON.svg('circleX', 16) : '') + ' 保存失败：' + esc((e && e.message) || e));
    } finally { busy(false, btn); }
  }

  return { note: note, lineTo: lineTo, line: line, busy: busy, runCheck: runCheck, isNetErr: isNetErr, pickAt: pickAt, netHint: netHint, cfgSet: cfgSet, DRAFT: DRAFT, draftTimers: draftTimers, wireDraft: wireDraft, loadDrafts: loadDrafts, prefillCfg: prefillCfg, botGo: botGo, chanGo: chanGo, resolveToolDir: resolveToolDir, cfTry: cfTry, prog: prog, deploy: deploy, openTool: openTool, localRun: localRun, stopPoll: stopPoll, pollWorker: pollWorker, startPoll: startPoll, rootPick: rootPick, checkRoot: checkRoot, afterWizard: afterWizard, finish: finish };
};
