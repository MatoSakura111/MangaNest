/* 在线看 · 换源编排
   只管：手动换源 pending/原子提交、自动转源闸门、播放器侧栏上下文。
   不管：面板 DOM、线路渲染、搜索、详情。 */

window.MHANIME_ONSRC_SWITCH = function (deps) {
  'use strict';

  var post = deps.post, toast = deps.toast;
  var srcLabelOf = deps.srcLabelOf, playerTitle = deps.playerTitle;
  var paintLines = deps.paintLines, facts = deps.facts, epN = deps.epN;
  var rebuildEps = deps.rebuildEps, sources = deps.sources;
  /* 体检缓存按「源 + sid」分开（P2）：换源不能继承上一家的 ok/bad。 */
  var probeOf = deps.probeOf, probeDrop = deps.probeDrop;

  /** 自动转源回调：手动换源期间一律让位；成功后按新源重挂。 */
  function armFail(ui, o, ep, st, dock) {
    if (!dock || !dock.watchFail) return;
    if (st && st.failT) { clearTimeout(st.failT); st.failT = 0; }
    var go = function () {
      if (st) st.failT = 0;
      if (!ui || !ui.wrap || !ui.wrap.isConnected) return;
      if (!st || st.manualBusy || st.autoBusy) return;
      dock.watchFail(function () {
        if (!ui || !ui.wrap || !ui.wrap.isConnected) return;
        if (!st || st.manualBusy || st.autoBusy) return;
        st.autoBusy = true;
        if (dock.clearFail) dock.clearFail();
        autoSwitch(ui, o, ep, st, null).then(function () {
          st.autoBusy = false;
        }, function (e2) {
          st.autoBusy = false;
          /* 闸门拒绝（没出画面/冷却/额度用完）是正常状态，不是错误，静默。 */
          if (dock.say && !(e2 && e2.code === 'auto_blocked')) {
            dock.say('源断了：' + ((e2 && e2.message) || e2), 5000);
          }
        });
      });
    };
    /* 起播/换源后的首帧 error 不算“源断了”：等 3 秒稳定期再挂。 */
    if (st) st.failT = setTimeout(go, 3000);
    else go();
  }

  /** token → 播放器打开。自动转源与手动换源共用这一条，别各写一遍。 */
  function openToken(r, o, ep, label) {
    if (!r || r.seeked) return Promise.resolve(r);
    return post('/api/anime/onsrc/open', {
      token: r.token,
      title: playerTitle(o, ep, label),
      start: Number(r.pos) || 0
    }).then(function (r2) {
      if (!r2 || r2.ok === false) throw new Error((r2 && r2.error) || '播放器没打开');
      if (window.MHPLAYER && MHPLAYER.kickTick) MHPLAYER.kickTick();
      return r;
    });
  }

  /** 静默跨源：后端闸门决定能不能转；全失败把错误抛给调用方。
      opts（可选）：{ startup:true, gen, exclude:[源id], probe:fn(候选线路)→Promise<线路|null> }
      —— 起播期接力用：带 gen / startup，候选线路先走受控并行 probe，按实测 height 选优；
      旧调用（不传 opts）行为完全不变。 */
  function autoSwitch(ui, o, ep, st, err, opts) {
    opts = opts || {};
    if (st && st.manualBusy) return Promise.reject(new Error('正在手动换源'));
    var src = (st && st.src) || (o && o.source) || '';
    var dock = window.MHPLAYER;
    var curPos = (dock && dock.currentPos) ? dock.currentPos() : 0;
    var seq = st ? (st.swSeq = (st.swSeq || 0) + 1) : 0;
    if (dock && dock.clearFail) dock.clearFail();
    var ready = dock ? dock.ensure() : Promise.resolve();
    var reqGen = Number(opts.gen);
    var hasReqGen = opts.gen != null && opts.gen !== '' && isFinite(reqGen) && reqGen > 0;
    return ready.then(function () {
      var body = {
        title: (o && o.title) || '', ep: ep, year: (o && o.year) || '', source: src,
        subject: (o && o.subject) || '',
        pos: curPos > 0 ? curPos : 0
      };
      if (hasReqGen) body.gen = opts.gen;
      if (opts.startup) body.startup = true;
      if (opts.exclude && opts.exclude.length) body.exclude = opts.exclude.slice();
      return post('/api/anime/onsrc/auto', body);
    }).then(function (r) {
      /* 只有本次请求确实显式发了正数 gen 才比较响应回显的 gen；旧式调用（不传 opts/gen=0）
         后端会原样回显 gen:0，不得据此误判 stale_gen。两种模式下后端明确 stale:true /
         code|error === 'stale_gen' 一律作废。 */
      if (r && (r.stale === true || r.error === 'stale_gen' || r.code === 'stale_gen'
        || (hasReqGen && r.gen != null && r.gen !== '' && isFinite(Number(r.gen)) && Number(r.gen) !== reqGen))) {
        var se = new Error('stale_gen'); se.code = 'stale_gen'; se.stale = true;
        throw se;
      }
      /* 自动转源失败的错误携带后端返回的尝试记录，起播接力据此排除已试源、避免原地打转。 */
      if (!r || r.ok === false) {
        var e = new Error((r && r.error) || (err && err.message) || '没有可用的备用源');
        if (r && (r.code || r.stale)) e.code = r.stale ? 'stale_gen' : r.code;
        if (r && r.stale) e.stale = true;
        if (r && r.source) e.source = r.source;
        if (r && r.tried && r.tried.length) {
          e.tried = r.tried;
          /* 后端 tried 元素是 {source,why,code,ms} 对象；兼容字符串或 {id/key} 形态，
             只提取源 key 字符串，绝不把对象塞进 exclude。 */
          e.exclude = r.tried.map(function (t) {
            var k = (t && typeof t === 'object') ? (t.source || t.id || t.key) : t;
            return (typeof k === 'string') ? k.trim() : '';
          }).filter(function (x) { return !!x; });
        }
        throw e;
      }
      if (st && st.swSeq !== seq) return r;
      /* 起播期接力：先用受控并行 probe 在候选线路里按实测 height 选最优（没传则用后端 cur）。 */
      var pickP = (opts.probe && opts.startup && !r.seeked) ? Promise.resolve().then(function () {
        return opts.probe(r.lines || [], r);
      }) : Promise.resolve(null);
      return pickP.then(function (win) {
        if (!win || win.line == null || Number(win.line) === Number(r.cur) || !r.sid) {
          return openToken(r, o, ep, r.label || srcLabelOf(r.source));
        }
        /* 选优线路不是后端 cur：先用正式 /play（probeOnly:false、带 gen）解析 winner 拿 token 再 open；
           失败则退回后端 cur 的 token，至少保证可看。 */
        return post('/api/anime/onsrc/play', {
          sid: r.sid, line: win.line, ep: ep, source: r.source || src,
          gen: opts.gen || 0, probeOnly: false
        }).then(function (pr) {
          if (pr && pr.ok !== false && pr.token) {
            var merged = Object.assign({}, r, {
              token: pr.token, url: pr.url || r.url, ads: pr.ads || null,
              cur: win.line, line: win.line
            });
            return openToken(merged, o, ep, r.label || srcLabelOf(r.source));
          }
          return openToken(r, o, ep, r.label || srcLabelOf(r.source));
        }, function () {
          return openToken(r, o, ep, r.label || srcLabelOf(r.source));
        });
      }).catch(function (e) {
        if (e && !e.source && r && r.source) e.source = r.source;
        throw e;
      });
    }).then(function (r) {
      if (!r || (st && st.swSeq !== seq)) return r;
      if (!ui || !ui.wrap || !ui.wrap.isConnected) return r;
      applySwitch(ui, o, st, r, ep);
      armFail(ui, o, ep, st, dock);
      return r;
    });
  }

  /** 换源成功后一次性提交 sid/source/lines/cur；失败路径不得调用。 */
  function applySwitch(ui, o, st, r, ep) {
    if (!r || !r.lines || !r.lines.length) throw new Error('换源没有拿到线路');
    var label = r.label || r.sourceLabel || srcLabelOf(r.source);
    var cur = Number(r.cur) || Number(r.line) || 0;
    if (!cur) throw new Error('换源没有拿到线路');
    var oldSrc = (st && st.src) || (o && o.source) || '';
    var oldSid = (o && o.sid) || '';
    if (o) {
      o.source = r.source || o.source;
      o.src = r.source || o.src;
      o.srcLabel = label;
      if (r.sid) o.sid = r.sid;
    }
    if (st) {
      st.src = r.source || st.src;
      st.lines = r.lines;
      st.cur = cur;
      if (ep) st.ep = Number(ep) || st.ep;
      st.picked = true;
      /* 旧源的体检结果原地丢掉；新源从它自己的历史开始（通常是空的 = 重新测），
         绝不把上一家的 ok/bad 当成这一家的线路状态。 */
      if (probeDrop) probeDrop(oldSrc, oldSid);
      st.probe = probeOf ? probeOf(st.src, (o && o.sid) || '') : {};
      rebuildEps(st, o);
    }
    if (ui && ui.wrap) {
      var se = ui.wrap.querySelector('.ossrc');
      if (se) se.textContent = label;
    }
    if (ui && ui.msgEl) {
      ui.msgEl.className = 'osmsgtxt ok';
      ui.msgEl.textContent = '正在播 · 在线源（' + label + '）';
      ui.msgEl.hidden = false;
    }
    if (ui && ui.epEl && st) paintLines(ui, st);
    if (ui && ui.epN && st) epN(ui, st.movie ? '1 部' : (st.eps.length + ' 集'));
    if (ui && ui.factsEl && st) {
      ui.factsEl.innerHTML = facts(o, st.lines.length, st.eps.length);
    }
    var dock = window.MHPLAYER;
    if (dock && dock.setSrcPending) dock.setSrcPending(null);
    if (dock && dock.setOnsrc) dock.setOnsrc(onsrcCtx(ui, o, ep || (st && st.ep) || 1, st));
    return r;
  }

  /** 手动指定源换源（播放器侧栏点源图标）：pending → 去重 → 原子提交。 */
  function switchToSource(ui, o, ep, st, id) {
    if (!id) return Promise.reject(new Error('没选源'));
    if (!st) return Promise.reject(new Error('播放器状态还没准备好'));
    if (String(id) === String(st.src || (o && o.source) || '')) {
      return Promise.resolve(null);
    }
    if (st.manualBusy) return Promise.reject(new Error('正在换源，请稍候'));
    if (st.failT) { clearTimeout(st.failT); st.failT = 0; }
    var dock = window.MHPLAYER;
    if (dock && dock.clearFail) dock.clearFail();
    st.manualBusy = true;
    var seq = (st.swSeq = (st.swSeq || 0) + 1);
    if (dock && dock.setSrcPending) dock.setSrcPending(id);
    /* 不在前端重复设超时：后端 run_switch 有总预算，成功立即返回。
       前端再套一层只会制造「界面说超时、后端还在跑」的假象。 */
    var curPos = (dock && dock.currentPos) ? dock.currentPos() : 0;
    return post('/api/anime/onsrc/pick', {
      title: (o && o.title) || '', ep: ep, year: (o && o.year) || '', source: id,
      subject: (o && o.subject) || '',
      pos: curPos > 0 ? curPos : 0
    }).then(function (r) {
      if (!r || r.ok === false) throw new Error((r && r.error) || '这个源没有这一集');
      if (!r.lines || !r.lines.length) throw new Error('这个源没有给出可用线路');
      if (st.swSeq !== seq) return null;
      return openToken(r, o, ep, r.label || srcLabelOf(r.source));
    }).then(function (r) {
      if (!r || st.swSeq !== seq) return null;
      if (!ui || !ui.wrap || !ui.wrap.isConnected) return null;
      st.manualBusy = false;
      applySwitch(ui, o, st, r, ep);
      armFail(ui, o, ep, st, dock);
      return r;
    }, function (e) {

      if (st.swSeq === seq) {
        st.manualBusy = false;
        if (dock && dock.setSrcPending) dock.setSrcPending(null);
        armFail(ui, o, ep, st, dock);
      }
      throw e;
    });
  }

  /** 播放器侧栏上下文：当前源 + 动态源清单 + 选择回调。 */
  function onsrcCtx(ui, o, ep, st) {
    var list = sources() || [];
    return {
      title: (o && o.title) || '',
      ep: ep,
      source: (st && st.src) || (o && o.source) || '',
      sid: (o && o.sid) || '',
      cover: (o && o.cover) || '',
      count: (st && st.eps && st.eps.length) || 0,
      year: (o && o.year) || '',
      subject: (o && o.subject) || '',
      kind: (o && o.kind) || '',
      status: (o && o.status) || '',
      desc: (o && o.desc) || '',
      dir: (o && o.dir) || '',
      sources: list.length ? list
        : ((st && st.src)
          ? [{ id: st.src, label: (o && o.srcLabel) || srcLabelOf(st.src), icon: '' }]
          : []),
      pick: function (id) {
        if (window.MHPLAYER && MHPLAYER.showErr) MHPLAYER.showErr('');
        return switchToSource(ui, o, ep, st, id).then(function (r) {
          if (r && ui && ui.msgEl) {
            ui.msgEl.className = 'osmsgtxt ok';
            ui.msgEl.textContent = '已换到 ' + (r.label || srcLabelOf(r.source));
            ui.msgEl.hidden = false;
          }
          return r;
        }, function (e) {
          var msg = '换源失败：' + ((e && e.message) || e);
          if (window.MHPLAYER && MHPLAYER.isOpen && MHPLAYER.isOpen() && MHPLAYER.showErr) {
            MHPLAYER.showErr(msg, 5000);
          } else {
            toast(msg, 4600);
            if (ui && ui.msgEl) {
              ui.msgEl.className = 'osmsgtxt bad';
              ui.msgEl.textContent = msg;
              ui.msgEl.hidden = false;
            }
          }
          throw e;
        });
      }
    };
  }

  return { armFail: armFail, onsrcCtx: onsrcCtx, autoSwitch: autoSwitch, applySwitch: applySwitch };
};