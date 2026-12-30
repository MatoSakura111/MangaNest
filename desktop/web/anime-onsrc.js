/* 动画库 · 在线看面板（从 anime.js 拆出来的第一块）
   在线播放接「AGE 动漫」的 HLS 直链，点一集就出画面，不用先下载。
   链路（搜索 → 详情 → 播放页 → 解析页 → m3u8）和「为什么要走本机中继」
   写在 backend/anime_onsrc.py 文件头，这里只管界面：
     · 搜索页（下载那条路）搜索框右边那颗「在线看」→ 命中就开这个选择器；
     · 动画详情弹层底栏的「在线看」→ 同一个入口，只是番名已经是本地那一部。
 （是个「在线看」页签：空页面、还得再点一次搜索，已删）

   为什么是工厂函数、不是又一个独立 IIFE：
   面板要用 anime.js 里的 escPush（Esc 栈）、reloadList（存进库后刷列表）和
   DATA（猜下一集要看哪一集），这三样是模块私有状态，挂到 window 上只会让下一个
   改代码的人更迷惑。工厂把它们当参数收进来；面板自己的一次性状态
   （OSPROBE / SCROLL_SEQ）跟着一起搬走，不占 anime.js 的行数。
   对外只出四样：onsrcRun / onsrcByName / onsrcEmbed / onsrcTweenScroll。 */
window.MHANIME_ONSRC = function (ctx) {
  'use strict';

  var esc = ctx.esc, escAttr = ctx.escAttr;
  var api = ctx.api, post = ctx.post;
  var toast = ctx.toast;
  var MHMOTION = ctx.MHMOTION;
  var escPush = ctx.escPush, reloadList = ctx.reloadList;

  /* 共享上下文：子模块通过 OS.xxx 读取本文件与先挂上的子模块；返回键由 Object.assign 挂回。
     一次性状态（PREFETCH / LAST_ONSR / SCROLL_SEQ / OSPROBE）留在各自子模块闭包内。 */
  var OS = {
    ctx: ctx,
    esc: esc, escAttr: escAttr,
    api: api, post: post, toast: toast,
    MHMOTION: MHMOTION,
    escPush: escPush, reloadList: reloadList,
    /* 起播时间参数覆盖（可选）：play.js 允许用 OS.PLAY_TIMING 覆盖内置 TIMING，
       缺省走默认值。这里从 ctx 透传，便于调参 / 单测显式注入。 */
    PLAY_TIMING: ctx.PLAY_TIMING
  };
  Object.assign(OS, window.MH_ONSRC_DOM(OS));
  Object.assign(OS, window.MH_ONSRC_PROBE(OS));
  Object.assign(OS, window.MH_ONSRC_PLAY(OS));
  Object.assign(OS, window.MH_ONSRC_KEEP(OS));
  Object.assign(OS, window.MH_ONSRC_RUN(OS));

  var onsrcDom = OS.onsrcDom, onsrcHoist = OS.onsrcHoist, onsrcRun = OS.onsrcRun;
  var onsrcTweenScroll = OS.onsrcTweenScroll, onsrcSkeleton = OS.onsrcSkeleton;
  var onsrcScrollToHost = OS.onsrcScrollToHost, srcLabelOf = OS.srcLabelOf;
  var removeLocalAnime = OS.removeLocalAnime;

    /** 独立弹层版（没有"当前页"可切的时候用，比如从下载列表点进来）。 */
    function onsrcPicker(o) {
      o = o || {};
      var ui = onsrcDom(o, false);
      var escPop = escPush(function () { shut(); });
      function shut() {
        escPop();
        MHMOTION.leave(ui.wrap, function () {
          if (ui.wrap.parentNode) ui.wrap.parentNode.removeChild(ui.wrap);
        });
      }
      document.body.appendChild(ui.wrap);
      onsrcRun(ui, o, shut);
    }

    /** 嵌进当前弹层（切页，不叠新窗口）。host 是摆放位置，back 是"返回"要干的事。
        返回 quit；宿主已经离屏（调用方在源站回话前就退出了）就返回 null ——
        再建面板只会留下一个看不见、却会抢 Esc 的孤儿。 */
    function onsrcEmbed(host, o, back) {
      o = o || {};
      if (!host || !host.isConnected) return null;
      /* 详情卡里也用「标签 / 值」事实表（一行一条），和搜索页左栏完全一致 */
      if (host.closest && host.closest('.modal.anidetail')) o.cardFacts = true;
      var ui = onsrcDom(o, true);
      host.innerHTML = '';
      host.appendChild(ui.wrap);
      /* 详情页：把番名 / 事实表 / 简介搬进页签行（搜索页没有槽位，空转） */
      onsrcHoist(ui);
      var escPop = null;
      var quit = onsrcRun(ui, o, function () {
        if (escPop) { escPop(); escPop = null; }
        host.innerHTML = '';
        host._onsrcQuit = null;
        if (back) back();
      });
 /* ★ 在线看自己占一层 Esc —— 按 Esc 只退回上一层（资源下载结果 /
         本地剧集），不再让搜索弹层的 goBack 把整层关掉或跳回主题首页。 */
 /* ★ 搜索页按 Esc 要跟「返回」一个动作（先收面板再退一层），
         不是把页面切成资源下载。onEsc 由调用方给；详情页没给就还是退回剧集。 */
      escPop = escPush(function () {
        if (o.onEsc) {
          /* 调用方要整层退出（详情卡按 Esc 直接关卡）：先把这一层弹掉，
             否则栈里会留一个指向已销毁面板的监听。 */
          if (escPop) { escPop(); escPop = null; }
          o.onEsc();
          return;
        }
        quit();
      });
 /*：搜索页没有「‹ 返回」了，外层那组 .seg 要能主动把这一页收掉，
         顺便让后台体检停下来（st.halted），所以把退出函数挂给 host。 */
      host._onsrcQuit = quit;
 /*：切页瞬间不滚 —— 那时线路 / 集数还没渲染，滚早了会被后来的
         内容撑开顶回去。等 load() 画完再固定回顶部（不把番剧信息卷走，见图 4）。 */
      return quit;
    }

    /** 选源结果 → 面板的 one：详情只有这一份字段定义。 */
    function oneFromItem(hit, ex) {
      return {
        sid: hit.sid, title: hit.title,
        compact: !!ex.compact,
        onEsc: ex.onEsc || null,
        src: hit.source || '', srcLabel: srcLabelOf(hit.source),
        /* 作品身份跟着面板走：线路全死时要用同一个 subject / 原名去发 exclude，
           否则会退回「番名|年份」另一个缓存键，下一次打开还是旧源。 */
        subject: ex.subject || '', jp: ex.jp || '',
        /* 数字 Bangumi id：run.js 拿它做「秒填元数据/集数」的本地缓存查询键。
           来源是 prepare 返回的 r.subject（数字），缺省回落到调用方传的 subject。 */
        bgmNum: Number(hit.bgmNum) || 0,
        cover: hit.cover || '', desc: hit.desc || '', year: hit.year || '',
        kind: hit.kind || '', status: hit.status || '',
        dir: ex.dir || '',
        onMeta: ex.onMeta || null,
        autoPlay: !!ex.autoPlay,
        resumeEp: Number(ex.resumeEp) || 0,
        resumeStart: Number(ex.resumeStart) || 0,
        backLabel: ex.backLabel || null, pager: ex.pager || null,
        keepable: !!ex.keepable,
        onKeepChange: ex.onKeepChange || null,
        onLocalRemoved: ex.onLocalRemoved || null
      };
    }
    /** 拿番名问后端要这一部的详情。

        · `opts.sid + opts.source` 是已知条目（库里那张卡）：作为 hint 领先 150ms，
          名字被改过 / 中译名和源站不一致也不再靠重搜碰运气；
        · 不再自己先 search 再 detail —— 哪一家、哪一条由后端一场比赛定，
          没选中的候选直接取消；
        · 每次打开领一个序号，晚到的旧响应直接丢（和 LOAD_SEQ 同一思路）。

        返回 Promise<true|false> —— 调用方据此收回 busy 态、决定该不该收骨架。 */
    var PREP_SEQ = 0;
    function onsrcByName(name, host, back, opts) {
      var q = String(name || '').trim();
      if (!q) return Promise.resolve(false);
      var ex = opts || {};
      var my = ++PREP_SEQ;
      return post('/api/anime/onsrc/prepare', {
        q: q, dir: ex.dir || '', year: ex.year || '',
        /* Bangumi subject id / 原名：后端按 subject 落映射缓存，下一次直接
           走 sid，不再只拿一个中文标题去源站猜。 */
        subject: ex.subject || '', jp: ex.jp || '',
        source: ex.source || '', sid: ex.sid || '',
        /* 库卡自带海报：后端 hint 路径拿不到封面时直接用它，搜索页靠比赛结果里的 cover。 */
        cover: ex.cover || '',
        /* 死源恢复：这一家不要再参赛（也跳过它的缓存）。 */
        exclude: ex.exclude || ''
      }).then(function (r) {
        if (my !== PREP_SEQ) return false;
        if (!r || r.ok === false) {
          toast('在线源没找到《' + q + '》'
            + (r && r.error ? '：' + r.error : ''), 5600);
          return false;
        }
        /* 新面板已经成功：上一部残留的「在线源没找到」不能再挂在底部。 */
        if (toast.clear) toast.clear();
        /* 比赛赢下的详情已经带回来，load() 直接画，不再打第二次源站。 */
        var bgmIdNum = 0;
        var _rs = Number(r.subject);
        if (isFinite(_rs) && _rs > 0) bgmIdNum = _rs;
        else { var _es = Number(ex.subject); if (isFinite(_es) && _es > 0) bgmIdNum = _es; }
        var one = oneFromItem({
          sid: r.sid, title: ex.title || r.title || q,
          source: r.source || '', cover: ex.cover || r.cover || '',
          desc: r.desc || ex.desc || '', year: r.year || ex.year || '',
          kind: r.kind || ex.kind || '', status: r.status || ex.status || '',
          bgmNum: bgmIdNum
        }, ex);
        /* 调用方没带 subject 时，用 prepare 解析出的 Bangumi id 补上（死源恢复/库匹配都要它）。 */
        if (!one.subject && bgmIdNum > 0) one.subject = String(bgmIdNum);
        one.detail = r;
        if (host) {
          return !!onsrcEmbed(host, one, back);
        }
        onsrcPicker(one);
        return true;
      }, function (e) {
        if (my !== PREP_SEQ) return false;
        toast('在线看没打开：' + ((e && e.message) || e), 5600);
        return false;
      });
    }
  return {
    onsrcRun: onsrcRun,
    onsrcByName: onsrcByName,
    onsrcEmbed: onsrcEmbed,
    onsrcTweenScroll: onsrcTweenScroll,
    onsrcSkeleton: onsrcSkeleton,
    onsrcScrollToHost: onsrcScrollToHost,
    srcLabelOf: srcLabelOf,
    removeLocalAnime: removeLocalAnime
  };
};
