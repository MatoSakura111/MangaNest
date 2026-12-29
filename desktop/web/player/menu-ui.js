/** 播放器子模块：menu-ui.js（从 player-dock.js 拆分）。 */
window.MHPD_MENU_UI = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$, ANIM_MS = C.ANIM_MS;

  /* --------------------------------------------------------------- 抽屉 */

  /** 抽屉内容签名：这些字段没变就不用重画。 */
  function tracksLoading() {
    var ph = S.st && S.st.phase;
    return !S.st || ph === 'opening' || ph === 'loading' || ph === 'idle';
  }

  function menuSig() {
    if (!S.menu) return '';
    if (!S.st) return (S.menu === 'sub' || S.menu === 'audio') ? [S.menu, 'loading'].join('|') : '';
    var s = S.st;
    var sig = function (type) {
      return C.tracks(type).map(function (t) { return t.id + (t.selected ? '*' : ''); }).join(',');
    };
    return [S.menu, s.phase || '', s.sid, s.aid, s.subDelay, s.subScale, s.subPos,
      s.frameMode, s.frameGen, s.frameActive, s.frameHeight,
      s.rifeBackend, s.rifeBackendReason, s.frameBad, s.slow, s.buffering, s.superRes, s.srActive, s.tier,
      S.dm ? [S.dm.cfg.enabled, S.dm.items.length, S.dm.source, S.dm.cfg.area, S.dm.cfg.shieldBottom,
        S.dm.cfg.antiOverlap, S.dmLoading, S.dmErr, (S.dm.meta && S.dm.meta.title) || ''].join(':') : '',
      sig('sub'), sig('audio')].join('|');
  }

  function closeMenu(instant) {
    var m = $('pdMenu');
    if (!m) return;
    if (!S.menu) return;
    S.menu = '';
    S.menuSig = '';
    S.menuRenderedKind = '';
    /* 媒体信息那 1s 的刷新要跟着停：面板都收了还每秒读一次 mpv，纯浪费。 */
    if (S.infoT) { clearInterval(S.infoT); S.infoT = 0; }
    /* 插帧包下载进度同理：面板关了就不轮询；重新打开面板会再查一次。 */
    C.stopEnhPoll();
    if (S.root) S.root.classList.remove('menu-on');

    setTimeout(function () {
      var el = $('pdMenu');
      /* ⚠ 只清**内容**，不能 `el.innerHTML = ''` —— 那会把 `#pdMenuIn` 这个容器
         一起删掉，下次打开抽屉就只剩一块空的黑面板（
         「原窗口无法调整超分与插帧」「悬浮到超分设置区域直接全黑」）。 */
      var inn = $('pdMenuIn');
      if (inn) inn.innerHTML = '';
      if (el && !S.menu) el.hidden = true;
    }, instant ? 0 : ANIM_MS + 20);
  }

  function openMenu(kind) {
    var m = $('pdMenu');
    if (!m) return;
    /* 单击还排着队时点开抽屉：这一下不是"切播放"，别让它 300ms 后自己落地 */
    C.clickDrop();
    if (S.menu === kind) { closeMenu(); return; }
    S.menu = kind;
    m.hidden = false;
    /* 强制一次样式计算再挂 menu-on：`hidden` 刚摘掉、class 同一帧加上，
       Chromium 会把两帧合并，width 的 transition 整段被跳过 ——
       界面看到的就是"这个界面出现毫无动画"。 */
    void m.offsetWidth;
    S.menuSig = menuSig();
    renderMenu();
    if (S.root) S.root.classList.add('menu-on');
    /* 抽屉是靠栏上的按钮打开的，栏此时可能正收着（bars-off）—— 不先把栏
       露出来，CSS 的 `.bars-off .pdmenu{width:0}` 会把抽屉压成 0 宽，
       界面看到的就是"点增强没反应"。
       ⚠ 但不能 C.showBars()：右键 →「媒体信息」也会走这里，而右键不许叫出上下栏。
       `.bars-off:not(.menu-on)` 已经把「栏收着但抽屉开着」排除掉了，
       所以只加 menu-on 就够；栏本来露着的重新计时。 */
    if (S.bars) C.scheduleHide();
    /* B1 之后抽屉是浮层，不再挤 stage —— 不用再发 layout。 */
    /* 媒体信息里码率/位置是活的。 第 2 条就是
       「其中数据并不实时更新」—— 这里每秒重读一次，面板收起立刻停。 */
    if (S.infoT) { clearInterval(S.infoT); S.infoT = 0; }
    if (kind === 'dm' && S.st && (S.st.title || S.st.media)) {
      if (!S.dm && window.MHDanmaku && $('pdDm')) S.dm = window.MHDanmaku.create($('pdDm'));
      if (S.dm && !S.dmLoading && (!S.dmKey || !S.dm.items.length)) C.loadDanmaku(false);
    }
    if (kind === 'info') {
      S.infoT = setInterval(function () {
        if (S.menu !== 'info') { clearInterval(S.infoT); S.infoT = 0; return; }
        /* ⚠ 重绘容器必须是 `.pdmscroll`，不是 `#pdMenuIn`。
           2026-11-25 真机：写成 #pdMenuIn 时，第二秒那句 `innerHTML=''` 会把
           `.pdmscroll` 整个删掉，内容直接挂到 flex 容器上 —— 12px 内边距没了、
           滚动没了、宽度被撑开，界面看到的就是「详细信息开一小会儿自己偏了」。 */
        var sc = document.querySelector('#pdMenuIn .pdmscroll');
        if (sc) renderInfo(sc);
      }, 1000);
    }
  }

  function drawerHeadMeta(kind) {
    if (kind === 'dm') {
      var st = S.dmLoading ? '匹配中…'
        : (S.dm && S.dm.items.length ? (S.dm.items.length + ' 条') : (S.dm && S.dm.cfg.enabled ? '已开' : '已关'));
      return { icon: ICON.dm, title: '弹幕', badge: st, on: !!(S.dm && S.dm.cfg.enabled) };
    }
    if (kind === 'sub') {
      var sn = C.tracks('sub').length;
      return { icon: ICON.subs, title: '字幕', badge: sn ? (sn + ' 轨') : (tracksLoading() ? '加载中' : '无'), on: false };
    }
    if (kind === 'audio') {
      var an = C.tracks('audio').length;
      return { icon: ICON.audio, title: '音轨', badge: an ? (an + ' 轨') : (tracksLoading() ? '加载中' : '0 轨'), on: false };
    }
    if (kind === 'enh') {
      if (window.MHWEB) return { icon: ICON.spark, title: '栏外观', badge: '', on: false };
      var m = C.frameMode();
      var sr = !!(S.st && S.st.superRes);
      var b = (m !== 'off' ? C.modeLabel(m) : '') + (m !== 'off' && sr ? ' + ' : '')
        + (sr ? String((S.st && S.st.tier) || 'm').toUpperCase() : '');
      return { icon: ICON.spark, title: '画质增强', badge: b, on: m !== 'off' || sr };
    }
    if (kind === 'queue') {
      var qb = C.queueHas() ? ((S.queue.index + 1) + ' / ' + S.queue.items.length) : '';
      return { icon: ICON.list, title: '选集', badge: qb, on: false };
    }
    if (kind === 'src') {
      var cn = (S.onsrc && S.onsrc.sources) ? S.onsrc.sources.length : 0;
      return { icon: ICON.globe, title: '在线源', badge: cn ? (cn + ' 站') : '', on: false };
    }
    if (kind === 'info') {
      return { icon: ICON.info, title: '媒体信息', badge: '', on: true };
    }
    return { icon: '', title: '', badge: '', on: false };
  }

  /** 抽屉内容：顶部固定标题条 + 分组卡片区（同抽屉重绘严格保滚动位，无内部关闭按钮）。 */
  function renderMenu() {
    var box = $('pdMenuIn');
    if (!box) return;
    var kind = S.menu;
    var prevScroll = box.querySelector('.pdmscroll');
    var sameKind = !!(kind && S.menuRenderedKind === kind);
    var prevKind = S.menuRenderedKind || '';
    var keepTop = (sameKind && prevScroll) ? prevScroll.scrollTop : 0;
    S.menuRenderedKind = kind || '';
    box.innerHTML = '';

    var hm = drawerHeadMeta(kind);
    if (hm.title) {
      var hd = document.createElement('div');
      hd.className = 'pdmh';
      var hi = document.createElement('span');
      hi.className = 'pdmh-i';
      hi.innerHTML = hm.icon;
      var ht = document.createElement('b');
      ht.className = 'pdmh-t';
      ht.textContent = hm.title;
      hd.append(hi, ht);
      if (hm.badge) {
        var hb = document.createElement('span');
        hb.className = 'pdmh-b' + (hm.on ? ' on' : '');
        hb.id = 'pdMenuBadge';
        hb.textContent = hm.badge;
        hd.appendChild(hb);
      }
      box.appendChild(hd);
    }

    var scroll = document.createElement('div');
    scroll.className = 'pdmscroll';
    box.appendChild(scroll);

    if (kind === 'enh') C.renderEnh(scroll);
    else if (kind === 'src') C.SRC.renderSrc(scroll);
    else if (kind === 'sub') renderTracks(scroll, 'sub');
    else if (kind === 'audio') renderTracks(scroll, 'audio');
    else if (kind === 'dm') C.renderDanmakuMenu(scroll);
    else if (kind === 'queue') renderQueue(scroll, sameKind);
    else if (kind === 'info') renderInfo(scroll);
    if (sameKind && keepTop > 0) {
      scroll.scrollTop = keepTop;
      requestAnimationFrame(function () { scroll.scrollTop = keepTop; });
    }
    /* 抽屉已开着切换类目：只让列表区轻落，不整块重播抽屉入场；同 kind 刷新（如媒体信息轮询）不播。 */
    if (prevKind && kind && prevKind !== kind && box.offsetParent && window.ANIM && ANIM.paneIn) {
      ANIM.paneIn(scroll, { axis: 'y', dir: 1 });
    }
    bindDrawerScrollMask(scroll);
  }

  function bindDrawerScrollMask(scroll) {
    if (!scroll) return;
    if (window.CSS && CSS.supports && CSS.supports('animation-timeline', 'scroll()')) return;
    var sync = function () {
      var top = scroll.scrollTop > 2;
      var bot = (scroll.scrollTop + scroll.clientHeight) < (scroll.scrollHeight - 2);
      scroll.classList.toggle('more-top', top);
      scroll.classList.toggle('more-bot', bot);
    };
    scroll.addEventListener('scroll', sync, { passive: true });
    requestAnimationFrame(sync);
  }

  function sec(parent, title, rightVal) {
    var d = document.createElement('div');
    d.className = 'pdsec';
    if (title || rightVal) {
      var h = document.createElement('div');
      h.className = 'pdsec-h';
      if (title) {
        var t = document.createElement('div');
        t.className = 'pdsec-t';
        t.textContent = title;
        h.appendChild(t);
      }
      if (rightVal) {
        var rv = document.createElement('span');
        rv.className = 'pdsec-v';
        rv.textContent = rightVal;
        h.appendChild(rv);
      }
      d.appendChild(h);
    }
    parent.appendChild(d);
    return d;
  }

  function card(parent, title, rightVal) {
    var s = sec(parent, title, rightVal);
    var c = document.createElement('div');
    c.className = 'pdcard';
    s.appendChild(c);
    return c;
  }

  function opt(parent, label, hint, on, act, extra) {
    extra = extra || {};
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'pdopt' + (on ? ' on' : '') + (extra.risky ? ' risky' : '');
    if (extra.icon) {
      var ic = document.createElement('span');
      ic.className = 'pdopt-i';
      ic.innerHTML = extra.icon;
      b.appendChild(ic);
    }
    var main = document.createElement('span');
    main.className = 'pdopt-m';
    var t = document.createElement('span');
    t.className = 'pdopt-l';
    t.textContent = label;
    main.appendChild(t);
    if (extra.sub) {
      var sub = document.createElement('em');
      sub.className = 'pdopt-s';
      sub.textContent = extra.sub;
      main.appendChild(sub);
    }
    b.appendChild(main);
    if (Array.isArray(extra.badges) && extra.badges.length) {
      var bg = document.createElement('span');
      bg.className = 'pdbadges';
      extra.badges.forEach(function (txt) {
        if (!txt) return;
        var chip = document.createElement('i');
        chip.className = 'pdbadge';
        chip.textContent = txt;
        bg.appendChild(chip);
      });
      b.appendChild(bg);
    } else if (hint) {
      var i = document.createElement('small');
      i.textContent = hint;
      b.appendChild(i);
    }
    if (on) {
      var ck = document.createElement('span');
      ck.className = 'pdchk';
      ck.innerHTML = ICON.check;
      b.appendChild(ck);
    } else if (extra.nav) {
      var ch = document.createElement('span');
      ch.className = 'pdnav';
      ch.innerHTML = ICON.chev;
      b.appendChild(ch);
    } else {
      /* 选中态勾号占一个恒定尾槽（不可见占位），避免选中行把格式徽章向左挤偏。 */
      var ph = document.createElement('span');
      ph.className = 'pdchk pdchk-ph';
      ph.setAttribute('aria-hidden', 'true');
      ph.innerHTML = ICON.check;
      b.appendChild(ph);
    }
    b.onclick = function () { try { act && act(); } catch (e) { } };
    parent.appendChild(b);
    return b;
  }

  function switchRow(parent, label, subText, checked, onChange, extra) {
    extra = extra || {};
    var row = document.createElement('label');
    row.className = 'pdsw-row';
    var txt = document.createElement('span');
    txt.className = 'pdsw-t';
    var b = document.createElement('b');
    b.textContent = label;
    txt.appendChild(b);
    if (subText || extra.subId) {
      var em = document.createElement('em');
      if (extra.subId) em.id = extra.subId;
      em.textContent = subText || '';
      if (extra.subTone) em.className = extra.subTone;
      txt.appendChild(em);
    }
    var inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.className = 'pdsw';
    if (extra.inputId) inp.id = extra.inputId;
    inp.setAttribute('switch', '');
    inp.setAttribute('role', 'switch');
    inp.checked = !!checked;
    inp.addEventListener('change', function () {
      try { onChange && onChange(!!inp.checked); } catch (e) { }
    });
    row.append(txt, inp);
    parent.appendChild(row);
    return row;
  }

  function sliderRow(parent, label, val, min, max, step, fmtVal, onChg, extra) {
    extra = extra || {};
    var r = document.createElement('div');
    r.className = 'pdg-row';
    var lb = document.createElement('label');
    lb.textContent = label;
    if (extra.id) lb.setAttribute('for', extra.id);
    var rg = document.createElement('input');
    rg.className = 'pdrange pdrange-sm';
    rg.type = 'range';
    if (extra.id) rg.id = extra.id;
    rg.min = String(min); rg.max = String(max); rg.step = String(step);
    rg.value = String(val);
    if (extra.aria) rg.setAttribute('aria-label', extra.aria);
    var vv = document.createElement('span');
    vv.className = 'pdg-v';
    if (extra.valId) vv.id = extra.valId;
    vv.textContent = fmtVal(val);
    C.fill(rg);
    rg.addEventListener('input', function () {
      var n = Number(rg.value);
      C.fill(rg);
      vv.textContent = fmtVal(n);
      if (onChg) onChg(n);
    });
    r.append(lb, rg, vv);
    parent.appendChild(r);
    return r;
  }

  /* 插帧档位：关 / CPU / GPU。
     CPU 档 = CPU 上的 mvtools 块匹配（VapourSynth C 核直接驱动 mv 插件，
     纯 C 实现、不碰显卡）；GPU 档 = RIFE 神经网络（原生 vf_rife）。 */
  function renderInfo(box) {
    /* 每秒重绘一次（见 openMenu 的 infoT），不保滚动位置的话用户
       往下翻到"音频码率"，一秒后就被弹回顶部了。 */
    var keep = box.scrollTop;
    C.host('mh_player_media').then(function (d) {
      box.innerHTML = '';
      if (!d || d.ok === false) {
        var e = document.createElement('div');
        e.className = 'pdnote';
        e.textContent = '读不到媒体信息';
        box.appendChild(e);
        box.scrollTop = keep;
        return;
      }
      function makeGroup(title) {
        var c = card(box, title);
        var g = document.createElement('div');
        g.className = 'pdkv';
        c.appendChild(g);
        return function kv(k, v) {
          if (v === undefined || v === null || v === '') return;
          var r = document.createElement('div');
          r.className = 'pdkv-r';
          var a = document.createElement('i');
          a.textContent = k;
          var b = document.createElement('b');
          b.textContent = String(v);
          r.append(a, b);
          g.appendChild(r);
        };
      }
      var kvBase = makeGroup('基本信息');
      kvBase('标题', d.title);
      kvBase('来源', d.kind === 'url' ? '在线' : '本地');
      if (d.kind === 'url') kvBase('地址', d.media);
      else kvBase('文件', d.media);
      kvBase('容器', d.container);
      kvBase('时长', d.duration ? C.fmt(Math.round(d.duration)) : '');

      var kvVid = makeGroup('视频与增强');
      kvVid('画面', d.width && d.height ? d.width + '×' + d.height : '');
      var srcFps = d.fps ? Number(d.fps).toFixed(3) : '';
      var outFps = Number(S.st && S.st.vfFps) || 0;
      kvVid('帧率', srcFps
        ? srcFps + ' fps' + (outFps > 1 ? ' → ' + outFps.toFixed(1) + ' fps' : '')
        : '');
      if (!window.MHWEB) {
        var em = String((S.st && S.st.frameMode) || 'off');
        var enh = em === 'off' ? '关'
          : (em === 'cpu' ? 'CPU'
            : ('GPU·' + ((S.st && S.st.rife && S.st.rife.engine === 'ov') ? 'OV'
              : (S.st && S.st.rife && S.st.rife.engine === 'rs') ? 'Rust' : 'Vulkan')));
        if (em !== 'off') {
          var enhFps = Number(S.st && S.st.vfFps) || 0;
          if (enhFps > 1) enh += ' · ' + enhFps.toFixed(1) + 'fps';
        }
        if (S.st && S.st.superRes) enh += ' · 超分 ' + String(S.st.tier || 'm').toUpperCase();
        kvVid('增强', enh);
      }
      kvVid('编码', d.videoCodec);
      kvVid('码率', d.videoBitrate ? Math.round(d.videoBitrate / 1000) + ' kbps' : '');
      kvVid('硬解', d.hwdec);

      var kvAud = makeGroup('音频与轨道');
      kvAud('编码', d.audioCodec);
      kvAud('声道', d.channels ? d.channels + ' ch' : '');
      kvAud('码率', d.audioBitrate ? Math.round(d.audioBitrate / 1000) + ' kbps' : '');
      var tr = (d.tracks || []);
      kvAud('字幕轨', tr.filter(function (t) { return t.type === 'sub'; }).length + ' 条');
      kvAud('音轨', tr.filter(function (t) { return t.type === 'audio'; }).length + ' 条');

      var tip = document.createElement('div');
      tip.className = 'pdnote';
      tip.textContent = window.MHWEB
        ? '实时媒体信息（浏览器原生解码）。'
        : '每秒刷新 · 数值来自 mpv 实时属性。';
      box.appendChild(tip);
      box.scrollTop = keep;
    }).catch(function () { });
  }

  function renderQueue(box, keepScroll) {
    if (!S.queue || !S.queue.items.length) {
      var n = document.createElement('div');
      n.className = 'pdnote';
      n.textContent = '这一集是单独打开的，没有剧集列表。';
      box.appendChild(n);
      return;
    }
    var list = document.createElement('div');
    list.className = 'pdqlist';
    S.queue.items.forEach(function (it, i) {
      var isCur = i === S.queue.index;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'pdq' + (isCur ? ' on' : '') + (it.seen ? ' seen' : '');
      /* 标签本身已经带集号（S03E06 / 第 6 集）就别再叠一个序号，
         否则抽屉里会显示成 "6S03E06"。 */
      var lab = String(it.label || '');
      var hasNo = /^S\d+E\d+$/i.test(lab) || /^第\s*\d+\s*集$/.test(lab);
      if (!hasNo) {
        var num = document.createElement('em');
        num.textContent = String(i + 1);
        b.appendChild(num);
      }
      var t = document.createElement('span');
      t.textContent = lab || ('第 ' + (i + 1) + ' 集');
      if (it.full) b.title = it.full;
      b.append(t);
      if (isCur) {
        var now = document.createElement('i');
        now.className = 'pdq-tag on';
        now.textContent = '播放中';
        b.appendChild(now);
      } else if (it.seen) {
        var st = document.createElement('i');
        st.className = 'pdq-tag';
        st.textContent = '已看';
        b.appendChild(st);
      }
      b.onclick = function () { C.goQueue(i); };
      list.appendChild(b);
    });
    box.appendChild(list);
    // 仅首次打开抽屉时把当前集滚进视野，同抽屉重绘不抢用户滚动位置
    if (!keepScroll) {
      setTimeout(function () {
        var cur = list.querySelector('.pdq.on');
        if (cur) cur.scrollIntoView({ block: 'center' });
      }, 30);
    }
  }

  function renderTracks(box, type) {
    var isSub = type === 'sub';
    var curRaw = isSub ? (S.st && S.st.sid) : (S.st && S.st.aid);
    var cur = curRaw === null || curRaw === undefined ? '' : String(curRaw);
    var list = C.tracks(type);

    if (!list.length) {
      var emptyCard = card(box, isSub ? '内嵌字幕' : '音轨列表');
      var e = document.createElement('div');
      e.className = 'pdnote';
      e.textContent = tracksLoading() ? '轨道加载中…'
        : (isSub ? '当前视频没有内嵌字幕，可在下方加载外挂字幕。' : '当前视频只有一条默认音轨。');
      emptyCard.appendChild(e);
    } else {
      var c1 = card(box, isSub ? '字幕轨' : '音轨', list.length + ' 轨');
      list.forEach(function (t, i) {
        var label = t.title || t.lang || ((isSub ? '字幕 ' : '音轨 ') + (i + 1));
        var badges = [];
        if (t.lang && String(t.lang) !== String(label)) badges.push(String(t.lang).toUpperCase());
        if (t.external) badges.push('外挂');
        if (t.codec) badges.push(String(t.codec).toUpperCase());
        var on = String(t.id) === cur || (!cur && t.selected);
        opt(c1, String(label), '', on, function () {
          C.host('mh_player_cmd', isSub ? 'sid' : 'aid', t.id)
            .then(function () {
              C.rememberTrackChoice(isSub ? 'sub' : 'audio', { title: t.title || '', lang: t.lang || '', off: false });
              return C.tick();
            })
            .catch(function (err) { C.say('切不了这一轨：' + ((err && err.message) || err), 4200); });
        }, { badges: badges });
      });
      if (isSub) {
        opt(c1, '不显示字幕', '', cur === 'no' || cur === '', function () {
          C.host('mh_player_cmd', 'sid', 'no').then(function () {
            C.rememberTrackChoice('sub', { off: true });
            return C.tick();
          }).catch(function (err) { C.say('切换字幕失败：' + ((err && err.message) || err), 4200); });
        }, { icon: ICON.off });
      }
    }

    if (isSub) {
      C.renderSubTuning(box);
      var c3 = card(box, '外挂字幕');
      opt(c3, '加载本地字幕…', '', false, function () {
        C.host('mh_pick_sub').then(function (r) {
          if (!r || !r.path) return;          // 取消 = 空路径
          return C.host('mh_player_cmd', 'sub_add', r.path).then(function () {
            C.say('字幕已加载', 2600);
            S.menuSig = '';
            renderMenu();
            setTimeout(function () { C.tick(); }, 260);
          });
        }).catch(function (err) {
          C.say('字幕加载失败：' + ((err && err.message) || err), 5200);
        });
      }, { icon: ICON.upload, badges: ['ASS', 'SRT'], nav: true });
    }
  }


  return {
    menuSig: menuSig,
    closeMenu: closeMenu,
    openMenu: openMenu,
    renderMenu: renderMenu,
    sec: sec,
    card: card,
    opt: opt,
    switchRow: switchRow,
    sliderRow: sliderRow,
    renderInfo: renderInfo,
    renderQueue: renderQueue,
    renderTracks: renderTracks
  };
};
