/** 在线看子模块：probe.js（从 anime-onsrc.js 拆分）：体检缓存 / 自动测线 / 线路选择 / 换线浮窗。 */
window.MH_ONSRC_PROBE = function (OS) {
  'use strict';
  var esc = OS.esc, post = OS.post, toast = OS.toast;
  var onsrcEmpty = OS.onsrcEmpty, onsrcEmptyHide = OS.onsrcEmptyHide;
  var onsrcPaintLines = OS.onsrcPaintLines;

    /* 体检结果的跨次缓存：同一个「源 + sid」再打开就不用重测（后端也有 10 分钟缓存）。
 键必须是 source:sid —— 同一部作品在不同源的 sid 可能撞号，
       只按 sid 存会把上一家的 ok/bad 当成这一家的线路状态。 */
    var OSPROBE = {};
    function osProbeKey(src, sid) {
      return String(src || '') + ':' + String(sid || '');
    }
    function osProbeOf(src, sid) {
      return OSPROBE[osProbeKey(src, sid)] || {};
    }
    function osProbeDrop(src, sid) {
      if (!src && !sid) return;
      delete OSPROBE[osProbeKey(src, sid)];
    }

    /** 站方在限流：停下来、说清楚、给重试。继续测下去只会把每条线路都判成坏的。 */
    function onsrcSiteBusy(ui, why) {
      ui.msgEl.className = 'osmsgtxt bad';
      ui.msgEl.innerHTML = esc(why || '站方在限流，等一会儿再试')
        + ' <button class="ghost small" type="button" data-osretry="1">重试</button>';
      if (ui.epEl) ui.epEl.innerHTML = '';
      onsrcEmpty(ui, '站方暂时不让测', '等十来秒点「重试」，或者换一部试试');
      ui.msgEl.hidden = false;
    }

 /** ★ /：线路真的不通时的**浮动小窗**（不是遮罩弹层）。
     *
     *  「除非网络的确是不能正常用，才会提示正在使用的用户是否要换源
     *  （浮动的小窗），然后播放器要自动切换源并且来到同个播放时间」。
     *
     *  所以：正常播放绝不出现；只有"线路全测不通"或"播放连试三条都失败"才弹。
 * 「换个源接着播」走 `/auto`（跨源），不再走 `/switch` ——
     *  后者只会在同一家源里重新解析，整家限流时点多少次都换不出去。
     *  点击是用户手势，允许打开播放器；`onsrcProbeDone` 的自动恢复不走这条。 */
    function onsrcAskSwitch(o, st, ep, why, ui) {
      /* 面板已经退出去了就别再弹：体检/播放的 Promise 可能比 quit 晚一步回来，
         那会让浮窗“凭空”出现在别的一页上。 */
      if (st && st.halted) return;
      var old = document.getElementById("osSwitchAsk");
      if (old && old.parentNode) old.parentNode.removeChild(old);
      if (!o || !o.sid) return;
      var box = document.createElement("div");
      box.id = "osSwitchAsk";
      box.className = "osswitchask";
      box.innerHTML = "<b>这条线路不通了</b>"
        + "<span>" + esc(why || "网络看起来不通") + "</span>"
        + "<div><button class=\"primary small\" type=\"button\" data-oss=\"go\">换个源接着播</button>"
        + "<button class=\"ghost small\" type=\"button\" data-oss=\"no\">先这样</button></div>";
      document.body.appendChild(box);
      var timer = setTimeout(function () { shut(); }, 30000);
      function shut() {
        clearTimeout(timer);
        if (box.parentNode) box.parentNode.removeChild(box);
      }
      box.addEventListener("click", function (ev) {
        var b = ev.target.closest && ev.target.closest("[data-oss]");
        if (!b) return;
        if (b.getAttribute("data-oss") === "no") { shut(); return; }
        /* 自动恢复正在找下一家：这一秒不重复发 /auto，等它回来。 */
        if (st && st.recovering) {
          var busySpan = box.querySelector("span");
          if (busySpan) busySpan.textContent = "正在找下一家…";
          return;
        }
        b.disabled = true;
        b.textContent = "正在换…";
        OS.SWITCH.autoSwitch(ui, o, ep, st, null).then(function (r) {
          shut();
          toast("已换到 " + ((r && (r.label || OS.srcLabelOf(r.source))) || "另一个源") + "，接着播", 4200);
        }, function (e) {
          b.disabled = false;
          b.textContent = "换个源接着播";
          var sp = box.querySelector("span");
          if (sp) sp.textContent = (e && e.message) || String(e);
        });
      });
    }

    /** 测一条：和播放器走同一条链路（后端 probe），只是不交给播放器。
        只在卡片里更新线路标记，**不写状态条** —— 体检是后台动作，不是加载进度。 */
    function onsrcProbeOne(ui, o, st, L) {
      st.probe[L.line] = { state: 'testing', reason: '正在测这条线路…' };
      onsrcPaintLines(ui, st);
      return post('/api/anime/onsrc/probe',
        { sid: o.sid, line: L.line, ep: st.ep, key: L.key || '', source: st.src || '' }).then(function (r) {
        if (st.halted) return false;
        if (r && r.site) {
          st.probe[L.line] = { state: 'todo', reason: r.reason || '站方在限流' };
          st.halted = true;
          onsrcPaintLines(ui, st);
          onsrcSiteBusy(ui, r.reason);
          return false;
        }
        var ok = !!(r && r.ok);
        st.probe[L.line] = { state: ok ? 'ok' : 'bad',
          reason: (r && (r.reason || r.error)) || (ok ? '可播' : '测不通'),
          height: (r && Number(r.height)) || 0, ads: (r && r.ads) || null };
 /* ★ （「我希望在线源是画质优先的」）：
           以前是"顺序里第一条测通的就选中"，不管 608p 还是 1080p；
           现在**按实测分辨率挑最高的**，同档再按顺序（非凡→无尽→计算云→暴风）。
           吞吐仍然不参与决策（那是瞬时值，和播放器实际速率不是一回事）。 */
        if (ok) {
          var best = st.picked ? st.lines.filter(function (x) {
            return x.line === st.cur;
          })[0] : null;
          var bestH = best ? (Number((st.probe[best.line] || {}).height) || 0) : 0;
          var myH = Number(st.probe[L.line].height) || 0;
          if (!st.picked || myH > bestH) { st.picked = true; st.cur = L.line; }
        }
        var pkeys = Object.keys(OSPROBE);
        if (pkeys.length >= 100) delete OSPROBE[pkeys[0]];
        OSPROBE[osProbeKey(st.src || o.src, o.sid)] = st.probe;
        onsrcPaintLines(ui, st);
        return ok;
      }, function (e) {
        if (st.halted) return false;
        st.probe[L.line] = { state: 'bad', reason: '测的时候出错：' + ((e && e.message) || e) };
        onsrcPaintLines(ui, st);
        return false;
      });
    }

    /** 自动测：一次一条（源站 WAF 挨不了并发），最多测 3 条、够 2 条能播就收手 ——
        剩下的标"没测"，点一下才测。站方限流很凶，能少打一次就少打一次。 */
    function onsrcProbeNext(ui, o, st) {
      if (st.halted) return;
      var okN = 0, triedN = 0;
      st.lines.forEach(function (L) {
        var p = st.probe[L.line];
        if (p && p.state === 'ok') okN++;
        if (p) triedN++;
      });
      var L = st.lines.filter(function (x) { return !st.probe[x.line] && !x.vip; })[0];
 /* 广告由后端在重写播放列表时整块剔掉，选源不再看断点数：
         最多测 3 条、够 2 条能播就收手，少打一次上游。 */
 /* ★ 画质优先需要比较样本，所以最多测到 4 条；
         只要已经有 ≥2 条能播且其中一条到了 1080p，就收手（不再多打上游）。 */
      var bestH = 0;
      st.lines.forEach(function (x) {
        var p = st.probe[x.line];
        if (p && p.state === 'ok') bestH = Math.max(bestH, Number(p.height) || 0);
      });
      if (!L || triedN >= 4 || (okN >= 2 && bestH >= 1080)) { onsrcProbeDone(ui, o, st); return; }
      onsrcProbeOne(ui, o, st, L).then(function () {
        /* 两条线路之间歇一下：源站那层 WAF 被连着打就整体 RST */
        setTimeout(function () { onsrcProbeNext(ui, o, st); }, 500);
      });
    }

    /** 全测完一条能播的都没有：把话说清楚，并给「再测一遍」（源站偶尔抽风）。 */
    function onsrcProbeDone(ui, o, st) {
      var okN = st.lines.filter(function (L) {
        var p = st.probe[L.line];
        return p && p.state === 'ok';
      }).length;
      if (okN) {
 /*：静默模式下不报"用哪条线路"（线路区都不显示了），只说画质和速度 */
        var curL = st.lines.filter(function (L) { return L.line === st.cur; })[0];
        var curP = curL ? st.probe[curL.line] : null;
        ui.msgEl.className = 'osmsgtxt ok';
        ui.msgEl.textContent = '准备就绪'
          + (curP && curP.height ? ' · ' + curP.height + 'p' : '')
          + '，点一集就播';
        onsrcEmptyHide(ui);
        return;
      }
      /* 全部不通：**不再往卡片里塞大字报**（本来就有浮动小窗说同一件事）。
         「类似这种情况的不要擅自放到显眼的位置」。
：浮窗照旧给手动按钮，同时让面板自己静默跨源一次（最多一次，不自动播放）。 */
      var whyNow = '这几条线路都测不通（可能站方限流 / 网络抖动）';
      onsrcAskSwitch(o, st, st.ep, whyNow, ui);
      if (st && st.onAllDead) st.onAllDead(whyNow);
    }

    /** 播这一集：解析出中继地址 → 交给本机播放器。btn 是那颗集数按钮（显示进度用）。

        ★ 播放器起不来 / 一秒闪退时，**话必须留在弹层里**（toast 会自己消失，
          「闪退无任何提示」）。所以失败走 msgEl，成功才用 toast。 */
    function onsrcPickLine(st, ep, want, tried) {
      tried = tried || {};
      var has = function (L) {
        return (L.eps || []).some(function (e) { return e.no === ep; }) && !tried[L.line];
      };
      var byNo = function (ln) {
        return st.lines.filter(function (x) { return x.line === ln; })[0];
      };
      var okOf = function (L) {
        var p = st.probe[L.line];
        return p && p.state === 'ok';
      };
      if (want) { var w = byNo(want); if (w && has(w)) return w; }
      var cur = byNo(st.cur);
 /* ★ 画质优先。当前线路还通、而且已经是已知最高分辨率时才继续用它；
         否则在"测通了 + 这一集有"的候选里挑分辨率最高的那条。
         全都一样高（或都没测出分辨率）时才回落到原顺序。 */
      var heightOf = function (L) {
        var p = st.probe[L.line] || {};
        return Number(p.height) || 0;
      };
      var cands = st.lines.filter(has);
      var oks = cands.filter(okOf);
      if (oks.length) {
        var top = oks[0];
        oks.forEach(function (L) { if (heightOf(L) > heightOf(top)) top = L; });
        if (cur && okOf(cur) && heightOf(cur) >= heightOf(top)) return cur;
        return top;
      }
      if (cur && has(cur)) return cur;
      return cands[0] || cur;
    }

  return {
    osProbeOf: osProbeOf,
    osProbeDrop: osProbeDrop,
    onsrcAskSwitch: onsrcAskSwitch,
    onsrcProbeNext: onsrcProbeNext,
    onsrcPickLine: onsrcPickLine
  };
};
