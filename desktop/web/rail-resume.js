/* 左栏「继续阅读 / 继续观看」：漫画与动画各自渲染到固定原生容器
   （#railResume / #aniResume），数据源与点击行为不变；海报 3:4 竖版展示进度。
   书名/番名是磁盘目录名，必须转义再拼 HTML —— 用 core.js 那份全局 esc / escAttr。 */
(function () {
  var libBox = document.getElementById('railResume');
  var aniBox = document.getElementById('aniResume');
  var box = libBox;
  if (!libBox && !aniBox) return;

  var MAX = 50;                 // 横向滚动最多展示 50 张竖版海报
  var seqM = 0;                 // 漫画请求序号（防乱序）
  var seqA = 0;                 // 动画请求序号（防乱序）
  var ANI_ITEMS = [];           // 最近一次渲染的继续观看列表（供在线续播与右键操作回查）

  /* ---------------- 漫画：继续阅读 ---------------- */
  function cardOf(it, i) {
    var pct = it.total > 0 ? Math.round(it.page / it.total * 100) : 0;
    if (pct < 1) pct = 1;
    return '<button class="rrcard" type="button" data-id="' + esc(it.id) + '"'
      + ' title="' + esc(it.title) + '">'
      + '<span class="rrpic">'
      + coverImgHtml('/api/thumb/' + encodeURIComponent(it.id), {
        cls: 'rrcov skel', width: 300, height: 400, w: 320, alt: '',
        loading: 'lazy', decoding: 'async',
        order: ['class', 'width', 'height', 'src', 'alt', 'loading', 'decoding'],
      })
      + '<span class="rrbar"><span style="width:' + pct + '%"></span></span>'
      + '</span>'
      + '<span class="rrbody">'
      + '<b>' + esc(it.title) + '</b>'
      + '<i>' + (it.page || 0) + ' / ' + (it.total || 0) + ' 页</i>'
      + '</span></button>';
  }

  function fmtClock(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var mm = (h && m < 10 ? '0' : '') + m;
    var ss = (s < 10 ? '0' : '') + s;
    return h ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
  }

  /* ---------------- 动画：继续观看 ---------------- */
  function aniCardOf(it, i) {
    var cnt = Number(it.count) || 0;
    var epNo = Number(it.ep) || 0;
    var pct = cnt > 0 && epNo > 0
      ? Math.round((epNo / cnt) * 100)
      : (Number(it.duration) > 0 && Number(it.pos) > 0
        ? Math.round((Number(it.pos) / Number(it.duration)) * 100)
        : 0);
    if (it.done && cnt > 0 && epNo >= cnt) pct = 100;
    if (pct > 100) pct = 100;
    if (pct < 1) pct = 1;
    var subText = (it.nextUp || it.done)
      ? (it.label || '')
      : (it.pos > 5 ? ((it.label || '') + ' · ' + fmtClock(it.pos)) : (it.label || ''));
    var tipText = it.done
      ? ((it.name || '') + ' · 已看完 ' + (it.label || ''))
      : ((it.name || '') + ' · ' + subText);
    var startSec = (it.nextUp || it.done) ? 0 : Math.floor(Number(it.pos) || 0);
    var src = it.online
      ? (it.cover
        ? mhAnimeCoverSrc(it.cover, 320)
        : (it.dir ? ('/api/anime/cover?dir=' + encodeURIComponent(it.dir) + '&w=320') : ''))
      : ('/api/anime/cover?dir=' + encodeURIComponent(it.dir || '')
        + '&path=' + encodeURIComponent(it.path || '') + '&w=320');
    var covHtml = src
      ? coverImgHtml(src, {
        cls: 'rrcov skel', width: 300, height: 400, alt: '',
        loading: 'lazy', decoding: 'async',
        order: ['class', 'width', 'height', 'src', 'alt', 'loading', 'decoding'],
      })
      : '<span class="rrcov"></span>';
    var info = cnt > 0 ? (subText + ' · 共' + cnt + ' 集') : subText;
    if (info.length > 24) info = info.slice(0, 23) + '…';
    var pinHtml = it.pinned ? '<span class="rr-pin" aria-label="已置顶"></span>' : '';
    return '<button class="rrcard anircard' + (it.pinned ? ' is-pinned' : '') + '" type="button" data-ridx="' + i + '"'
      + ' data-path="' + escAttr(it.path || '') + '"'
      + ' data-start="' + startSec + '"'
      + ' title="' + escAttr(tipText) + '">'
      + '<span class="rrpic">' + covHtml
      + '<span class="rrbar"><span style="width:' + pct + '%"></span></span>'
      + '</span>'
      + '<span class="rrbody">'
      + '<b>' + pinHtml + esc(it.name) + '</b>'
      + '<i>' + esc(info) + '</i>'
      + '</span></button>';
  }

  /* ---------------- 横向海报条：滚轮横滑 + 鼠标拖拽 ---------------- */
  var railBound = (typeof WeakSet === 'function') ? new WeakSet() : null;
  var suppressClickUntil = 0;

  function nowMs() {
    return (typeof performance === 'object' && performance && typeof performance.now === 'function')
      ? performance.now() : Date.now();
  }

  function railScrollOf(target) {
    return (target && typeof target.querySelector === 'function')
      ? target.querySelector('.rrscroll') : null;
  }

  function bindRailScroll(sc) {
    if (!sc || typeof sc.addEventListener !== 'function') return;
    if (railBound) {
      if (railBound.has(sc)) return;
      railBound.add(sc);
    }
    var drag = null;
    var wheelTarget = null;
    var wheelRaf = 0;
    var wheelLastT = 0;
    var xFlashTimer = 0;

    function flashX(ms) {
      if (!sc.classList || typeof sc.classList.add !== 'function') return;
      sc.classList.add('is-scrolling-x');
      if (xFlashTimer && typeof clearTimeout === 'function') clearTimeout(xFlashTimer);
      if (typeof setTimeout === 'function') {
        xFlashTimer = setTimeout(function () {
          xFlashTimer = 0;
          if (sc.classList && typeof sc.classList.remove === 'function') sc.classList.remove('is-scrolling-x');
        }, ms);
      }
    }

    function reportXProgress() {
      try {
        var sw = Number(sc.scrollWidth) || 0;
        var cw = Number(sc.clientWidth) || 0;
        var max = sw - cw;
        if (!sc.style || typeof sc.style.setProperty !== 'function') return;
        if (max > 4 && sw > 0) {
          var pct = Math.max(18, Math.min(100, Math.round(cw / sw * 100)));
          var ratio = Math.max(0, Math.min(1, (Number(sc.scrollLeft) || 0) / max));
          var pos = ratio * 100;
          sc.style.setProperty('--rr-pct', pct + '%');
          sc.style.setProperty('--rr-w', pct + '%');
          sc.style.setProperty('--rr-track', '100%');
          sc.style.setProperty('--rr-pos', pos.toFixed(2) + '%');
        } else {
          /* 未铺满也保留一整条贯通底轨，视觉与溢出态同源 */
          sc.style.setProperty('--rr-pct', '100%');
          sc.style.setProperty('--rr-w', '100%');
          sc.style.setProperty('--rr-track', '100%');
          sc.style.setProperty('--rr-pos', '0%');
        }
      } catch (err) { }
    }

    function cancelWheelAnim() {
      if (wheelRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(wheelRaf);
      wheelRaf = 0;
      wheelTarget = null;
      wheelLastT = 0;
    }

    sc.addEventListener('dragstart', function (e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
    });

    sc.addEventListener('wheel', function (e) {
      var dx = Number(e.deltaX) || 0;
      var dy = Number(e.deltaY) || 0;
      if (Math.abs(dx) > Math.abs(dy)) {
        if (Math.abs(dx) > 4) flashX(450);       /* 触控板原生横滑：走默认 + 视觉提示 */
        return;
      }
      if (!(Math.abs(dy) > 0 && Math.abs(dx) < 10)) return;
      /* 纵轮在横条内一律拦截，到头也不冒泡成页面纵向滚动 */
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (Math.abs(dx) > 4) flashX(450);
      var left = Number(sc.scrollLeft) || 0;
      var maxScroll = Math.max(0, (Number(sc.scrollWidth) || 0) - (Number(sc.clientWidth) || 0));
      var base = (wheelTarget !== null) ? wheelTarget : left;
      var raw = Math.abs(dy);
      var step = (raw >= 50) ? 110 : Math.min(110, raw);
      var delta = (dy > 0 ? 1 : -1) * step;
      var nextTarget = Math.max(0, Math.min(maxScroll, base + delta));
      if (dy < 0) {
        if (left <= 0 && nextTarget === 0) return;
      } else if (left >= maxScroll - 1 && nextTarget >= maxScroll - 1) {
        return;
      }
      flashX(450);
      wheelTarget = nextTarget;
      if (typeof requestAnimationFrame !== 'function') {
        sc.scrollLeft = wheelTarget;
        wheelTarget = null;
        return;
      }
      if (wheelRaf) return;
      wheelLastT = 0;
      var loop = function (now) {
        wheelRaf = 0;
        if (wheelTarget === null) return;
        now = now || ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
        var dt = wheelLastT ? Math.min(64, now - wheelLastT) : 16;
        wheelLastT = now;
        var cur = sc.scrollLeft;
        /* 两端边界直接落位：亚像素写入在 DPR>1 下会被浏览器吃掉，导致停在 4px 收不干净 */
        if (Math.abs(wheelTarget - cur) <= 8) {
          sc.scrollLeft = wheelTarget;
          wheelTarget = null;
          wheelLastT = 0;
          return;
        }
        var k = 1 - Math.exp(-dt / 55);
        var next = cur + (wheelTarget - cur) * k;
        if (Math.abs(wheelTarget - next) < 0.4) {
          sc.scrollLeft = wheelTarget;
          wheelTarget = null;
          wheelLastT = 0;
          return;
        }
        sc.scrollLeft = next;
        wheelRaf = requestAnimationFrame(loop);
      };
      wheelRaf = requestAnimationFrame(loop);
    }, { passive: false });

    sc.addEventListener('pointerdown', function (e) {
      if (!e || e.button !== 0) return;
      cancelWheelAnim();
      var tgt = e.target;
      var card = tgt && tgt.closest ? tgt.closest('.rrcard') : null;
      if (card && sc.style) {
        sc.style.userSelect = 'none';
        sc.style.webkitUserSelect = 'none';
      }
      drag = {
        id: e.pointerId,
        startX: Number(e.clientX) || 0,
        startLeft: Number(sc.scrollLeft) || 0,
        downAt: nowMs(),
        maxDx: 0,
        moved: false,
        captured: false
      };
    });

    sc.addEventListener('pointermove', function (e) {
      if (!drag || !e || drag.id !== e.pointerId) return;
      var dx = (Number(e.clientX) || 0) - drag.startX;
      var adx = Math.abs(dx);
      if (adx > drag.maxDx) drag.maxDx = adx;
      if (!drag.moved) {
        if (adx <= 6) return;
        drag.moved = true;
        if (typeof sc.setPointerCapture === 'function') {
          try { sc.setPointerCapture(e.pointerId); drag.captured = true; } catch (err) { }
        }
        if (sc.style) {
          sc.style.cursor = 'grabbing';
          sc.style.userSelect = 'none';
          sc.style.webkitUserSelect = 'none';
        }
      }
      sc.scrollLeft = drag.startLeft - dx;
      if (typeof e.preventDefault === 'function') e.preventDefault();
    });

    function endDrag(e) {
      if (!drag || (e && drag.id !== e.pointerId)) return;
      var d = drag;
      drag = null;
      if (d.captured && typeof sc.releasePointerCapture === 'function') {
        try { sc.releasePointerCapture(d.id); } catch (err) { }
      }
      if (sc.style) {
        sc.style.cursor = '';
        sc.style.userSelect = '';
        sc.style.webkitUserSelect = '';
      }
      if (d.moved || (nowMs() - d.downAt >= 450 && d.maxDx > 3)) {
        suppressClickUntil = nowMs() + 120;
      }
    }
    sc.addEventListener('pointerup', endDrag);
    sc.addEventListener('pointercancel', endDrag);
    sc.addEventListener('scroll', function () {
      reportXProgress();
      flashX(380);
    }, { passive: true });
    reportXProgress();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', function () { reportXProgress(); }, { passive: true });
    }
  }

  function onGuardClick(ev) {
    if (suppressClickUntil && nowMs() < suppressClickUntil) {
      suppressClickUntil = 0;
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
    }
  }

  function paint(target, title, cards) {
    if (!target) return;
    if (!cards.length) { target.hidden = true; target.innerHTML = ''; return; }
    target.innerHTML = '<div class="rrtitle">' + esc(title) + '</div>'
      + '<div class="rrscroll">' + cards.join('') + '</div>';
    target.hidden = false;
    bindRailScroll(railScrollOf(target));
  }

  function playResumeItem(item, startOverride) {
    if (!item) return;
    var path = item.path || '';
    var start = (typeof startOverride === 'number')
      ? Math.max(0, Math.floor(startOverride))
      : ((item.nextUp || item.done) ? 0 : Math.floor(Number(item.pos) || 0));
    if (item.online || !path) {
      if (window.MHANIME && typeof MHANIME.resumeOnline === 'function') {
        MHANIME.resumeOnline(item, { start: start });
      }
      return;
    }
    var hasEmbedded = !!(window.MHPLAYER && window.manganest && window.manganest.api);
    if (window.MH_WEB && !hasEmbedded) {
      post('/api/anime/open', { path: path, start: start }).then(function (r) {
        if (!r || !r.ok || !r.url) return;
        window.open(r.url, '_blank');
        reload();
      }).catch(function () { });
      return;
    }
    var dock = window.MHPLAYER;
    (dock ? dock.ensure() : Promise.resolve())
      .then(function () { return post('/api/anime/open', { path: path, start: start }); })
      .then(function (r) {
        if (!r || !r.ok) return;
        reload();
      }).catch(function () { });
  }

  function manageProgress(item, payload, okMsg) {
    var body = Object.assign({
      name: item.name || '',
      dir: item.dir || '',
      count: Number(item.count) || 0,
      cover: item.cover || '',
      sid: item.sid || '',
      source: item.source || '',
      year: item.year || '',
      subject: item.subject || '',
      kind: item.kind || '',
      status: item.status || '',
      desc: item.desc || ''
    }, payload || {});
    return post('/api/anime/progress/manage', body).then(function (r) {
      if (!r || r.ok === false) {
        if (window.toast) toast('操作失败：' + ((r && r.error) || '未知原因'), 3600);
        return r;
      }
      if (body.action === 'hide' && window.MHUNDO) {
        MHUNDO.push({
          label: '已从继续观看移出《' + (item.name || '') + '》',
          group: 'resume-hide',
          mergeLabel: function (c) { return '已从继续观看移出 ' + c + ' 部'; },
          undo: function () { return manage(item, { action: 'unhide' }, '已恢复到继续观看'); }
        });
      } else if (body.action === 'pin' && window.MHUNDO) {
        MHUNDO.push({
          label: r.pinned ? ('已置顶《' + (item.name || '') + '》') : ('已取消置顶《' + (item.name || '') + '》'),
          undo: function () { return manage(item, { action: 'pin' }, ''); }
        });
      } else if (okMsg && window.toast) {
        toast(okMsg, 2600);
      }
      reload();
      try { window.dispatchEvent(new CustomEvent('mh:anime-progress', { detail: Object.assign({}, body, r) })); } catch (e) { }
      if (window.MHANIME && typeof MHANIME.reload === 'function') MHANIME.reload();
      return r;
    }).catch(function (e) {
      if (window.toast) toast('操作失败：' + ((e && e.message) || e), 3600);
    });
  }

  function copyTitle(text) {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          if (window.toast) toast('已复制番名：' + text, 2200);
        }, function () {
          if (window.toast) toast('复制失败', 2200);
        });
        return;
      }
    } catch (e) { }
    if (window.toast) toast('复制失败', 2200);
  }

  /* ---------------- 自定义已看到第几集弹层 ---------------- */
  function openSetEpModal(item) {
    if (!item) return;
    var old = document.getElementById('rrEpModal');
    if (old && old.parentNode) old.parentNode.removeChild(old);

    var localSer = (window.MHANIME && typeof MHANIME.findSeries === 'function')
      ? MHANIME.findSeries(item) : null;
    var epsArr = (localSer && Array.isArray(localSer.eps) && localSer.eps.length)
      ? localSer.eps : null;
    var total = Math.max(
      Number(item.count) || 0,
      epsArr ? epsArr.length : 0,
      Number(item.ep) || 0
    );
    var curEp = Number(item.ep) || 1;
    var defEp = item.nextUp ? Math.max(1, curEp - 1) : curEp;
    var defDone = !!(item.nextUp || item.done);

    var wrap = document.createElement('div');
    wrap.className = 'modal rrepmodal';
    wrap.id = 'rrEpModal';

    var chipCount = total > 0 ? Math.min(total, 120) : 0;
    var chipsHtml = '';
    if (chipCount > 0) {
      var list = [];
      for (var n = 1; n <= chipCount; n += 1) {
        var lbl = (epsArr && epsArr[n - 1] && epsArr[n - 1].e)
          ? Number(epsArr[n - 1].e) : n;
        list.push('<button class="rrep-chip' + (lbl === defEp ? ' on' : '') + '" type="button" data-epv="' + lbl + '">' + lbl + '</button>');
      }
      chipsHtml = '<div class="rrep-grid">' + list.join('') + '</div>';
    }

    wrap.innerHTML = '<div class="modalbox rrepbox">'
      + '<div class="mhead"><b>自定义观看进度 · ' + esc(item.name || '') + '</b>'
      + (window.ICON ? ICON.btn('close', '关闭（Esc）', 'data-rrep="close"') : '<button type="button" data-rrep="close">×</button>')
      + '</div><div class="mbody">'
      + '<div class="rrep-row">'
      + '<label for="rrEpInput">已看到第</label>'
      + '<input id="rrEpInput" class="rrep-in" type="number" min="0" max="9999" value="' + defEp + '">'
      + '<span>集' + (total > 0 ? (' / 共 ' + total + ' 集') : '') + '（填 0 重置）</span>'
      + '</div>'
      + '<label class="rrep-chk"><input type="checkbox" id="rrEpDone"' + (defDone ? ' checked' : '') + '>'
      + '<span>该集已看完（继续观看自动推进到下一集）</span></label>'
      + chipsHtml
      + '<div class="rrep-acts">'
      + (total > 0 ? '<button class="ghost small" type="button" data-rrep="all">全部已看</button>' : '')
      + '<span class="rrep-sp"></span>'
      + '<button class="ghost small" type="button" data-rrep="close">取消</button>'
      + '<button class="primary small" type="button" data-rrep="save">保存进度</button>'
      + '</div></div></div>';
    document.body.appendChild(wrap);

    var inp = wrap.querySelector('#rrEpInput');
    var chk = wrap.querySelector('#rrEpDone');
    var escPop = (typeof escPush === 'function') ? escPush(close, { modal: true }) : null;
    function close() {
      if (escPop) { escPop(); escPop = null; }
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    wrap.addEventListener('click', function (ev) {
      if (ev.target === wrap) { close(); return; }
      var chip = ev.target.closest && ev.target.closest('[data-epv]');
      if (chip) {
        var v = Number(chip.getAttribute('data-epv')) || 1;
        if (inp) inp.value = String(v);
        Array.prototype.forEach.call(wrap.querySelectorAll('.rrep-chip'), function (c) {
          c.classList.toggle('on', c === chip);
        });
        return;
      }
      var act = ev.target.closest && ev.target.closest('[data-rrep]');
      if (!act) return;
      var k = act.getAttribute('data-rrep');
      if (k === 'close') { close(); return; }
      if (k === 'all') {
        close();
        manageProgress(item, { action: 'mark_all' }, '已将「' + item.name + '」标为全部已看');
        return;
      }
      if (k === 'save') {
        var epVal = Math.max(0, Math.floor(Number(inp && inp.value) || 0));
        var isDone = !!(chk && chk.checked);
        close();
        if (epVal === 0) {
          manageProgress(item, { action: 'reset' }, '已重置「' + item.name + '」的观看进度');
        } else {
          manageProgress(item, { action: 'set_ep', ep: epVal, done: isDone },
            '已更新进度：' + item.name + ' · 第 ' + epVal + ' 集' + (isDone ? '（已看完）' : ''));
        }
      }
    });
    if (inp) {
      inp.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          var saveB = wrap.querySelector('[data-rrep="save"]');
          if (saveB) saveB.click();
        }
      });
      setTimeout(function () { try { inp.focus(); inp.select(); } catch (e) { } }, 20);
    }
  }

  /* ---------------- 继续观看右键菜单（复用主界面 .ctxmenu 规范） ---------------- */
  var rrCtx = null;
  var rrCtxItem = null;
  var rrCtxEscPop = null;

  function hideRrCtx() {
    if (rrCtxEscPop) { rrCtxEscPop(); rrCtxEscPop = null; }
    if (rrCtx) {
      if (window.MHMOTION) MHMOTION.hideMenu(rrCtx);
      else rrCtx.classList.remove('show');
    }
    rrCtxItem = null;
  }

  function ensureRrCtx() {
    if (rrCtx) return rrCtx;
    rrCtx = document.createElement('div');
    rrCtx.className = 'ctxmenu';
    rrCtx.id = 'rrCtx';
    document.body.appendChild(rrCtx);
    rrCtx.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('button[data-rract]') : null;
      if (!b || b.disabled) return;
      var act = b.getAttribute('data-rract');
      var it = rrCtxItem;
      hideRrCtx();
      if (!it) return;

      if (act === 'play') {
        playResumeItem(it);
      } else if (act === 'restart_ep') {
        playResumeItem(it, 0);
      } else if (act === 'detail') {
        if (window.MHANIME && typeof MHANIME.openSeries === 'function') MHANIME.openSeries(it);
      } else if (act === 'mark_done') {
        var epNo = Number(it.ep) || 1;
        manageProgress(it, { action: 'set_ep', ep: epNo, done: true },
          '已标记「' + (it.label || ('第 ' + epNo + ' 集')) + '」看完');
      } else if (act === 'set_ep') {
        openSetEpModal(it);
      } else if (act === 'mark_all') {
        manageProgress(it, { action: 'mark_all' }, '已将「' + it.name + '」标为全部已看');
      } else if (act === 'pin') {
        manageProgress(it, { action: 'pin' }, it.pinned ? '已取消置顶' : '已置顶到继续观看最前');
      } else if (act === 'fill') {
        if (window.MHANIME && typeof MHANIME.checkAndFill === 'function') MHANIME.checkAndFill(it);
      } else if (act === 'reveal') {
        if (window.MHANIME && typeof MHANIME.revealDir === 'function') MHANIME.revealDir(it.dir, it.online);
        else post('/api/reveal', { path: it.dir, ensure: !!it.online }).catch(function () { });
      } else if (act === 'bgm') {
        if (window.MHANIME && typeof MHANIME.openBangumi === 'function') MHANIME.openBangumi(it);
      } else if (act === 'copy') {
        copyTitle(it.name || '');
      } else if (act === 'hide') {
        manageProgress(it, { action: 'hide' }, '已从继续观看移出（再次播放时自动恢复）');
      } else if (act === 'reset') {
        var doReset = function () {
          manageProgress(it, { action: 'reset' }, '已重置「' + it.name + '」的全部观看进度');
        };
        /* appConfirm 内部会 htmlEsc（fmtMsg），这里传原文，避免番名里的 & / < 被二次转义。 */
        if (typeof appConfirm === 'function') {
          appConfirm('确定重置「' + (it.name || '') + '」的全部观看进度？').then(function (ok) {
            if (ok) doReset();
          });
        } else {
          doReset();
        }
      }
    });
    return rrCtx;
  }

  function showRrCtx(x, y, item, ctxId) {
    var m = ensureRrCtx();
    if (!item) return;
    var ico = function (n) { return window.ICON ? ICON.svg(n, 15) : ''; };
    var hasLocalDir = !!(item.dir && !item.online);
    var rows = [
      { id: 'play', icon: 'play', label: item.nextUp ? ('播放 ' + (item.label || '下一集')) : '继续播放' }
    ];
    if (!item.nextUp && !item.done && Number(item.pos) > 5) {
      rows.push({ id: 'restart_ep', icon: 'refresh', label: '从本集开头播放' });
    }
    rows.push({ id: 'detail', icon: 'eye', label: '打开详情页' });
    rows.push({ sep: true });
    if (!item.done) {
      rows.push({ id: 'mark_done', icon: 'check', label: '标记当前集已看完' });
    }
    rows.push({ id: 'set_ep', icon: 'edit', label: '自定义已看到第几集…' });
    if (Number(item.count) > 0 && !(item.done && Number(item.ep) >= Number(item.count))) {
      rows.push({ id: 'mark_all', icon: 'check', label: '标为全部已看完' });
    }
    rows.push({ sep: true });
    rows.push({ id: 'pin', icon: 'pin', label: item.pinned ? '取消置顶' : '置顶此番' });
    if (hasLocalDir && !window.MHWEB) {
      rows.push({ id: 'fill', icon: 'download', label: '检查并补缺集' });
      rows.push({ id: 'reveal', icon: 'folder', label: '打开所在文件夹' });
    }
    rows.push({ id: 'bgm', icon: 'link', label: '去 Bangumi 查看' });
    rows.push({ id: 'copy', icon: 'copy', label: '复制番剧名' });
    rows.push({ sep: true });
    rows.push({ id: 'hide', icon: 'close', label: '移出继续观看' });
    rows.push({ id: 'reset', icon: 'trash', label: '重置全部进度', danger: true });

    var openMenu = function () {
      rrCtxItem = item;
      m.innerHTML = rows.map(function (r) {
        if (r.sep) return '<div class="sep"></div>';
        return '<button data-rract="' + r.id + '" type="button"'
          + (r.danger ? ' class="danger"' : '') + '>'
          + ico(r.icon) + '<span>' + esc(r.label) + '</span></button>';
      }).join('');

      m.style.left = '0px';
      m.style.top = '0px';
      if (window.MHMOTION) MHMOTION.showMenu(m);
      else m.classList.add('show');
      var w = m.offsetWidth || 210, h = m.offsetHeight || 320;
      var left = Math.min(x, window.innerWidth - w - 8);
      var top = Math.min(y, window.innerHeight - h - 8);
      m.style.left = Math.max(6, left) + 'px';
      m.style.top = Math.max(6, top) + 'px';
      m.__menuAnchor = { x: x, y: y };
      if (rrCtxEscPop) { rrCtxEscPop(); rrCtxEscPop = null; }
      if (typeof escPush === 'function') rrCtxEscPop = escPush(hideRrCtx, { modal: true });
    };
    var key = 'rr:' + String(ctxId || (item.dir || item.name || ''));
    if (window.MHMOTION && window.MHMOTION.menuRequest) {
      window.MHMOTION.menuRequest(m, key, openMenu, function () { hideRrCtx(); });
    } else {
      openMenu();
    }
  }

  window.addEventListener('click', function (ev) {
    if (!rrCtx || !rrCtx.classList.contains('show')) return;
    if (rrCtx.contains(ev.target)) return;
    hideRrCtx();
    ev.stopPropagation();
    ev.preventDefault();
  }, true);

  function onCtx(ev) {
    /* 漫画条目复用原生书库右键菜单（LIB.byId + showLibCtx / #ctxMenu），不走动画 #rrCtx */
    var mb = ev.target && ev.target.closest ? ev.target.closest('.rrcard[data-id]') : null;
    if (mb) {
      var mid = mb.getAttribute('data-id');
      var lib = (typeof LIB !== 'undefined' && LIB) || window.LIB;
      var book = (mid && lib && typeof lib.byId === 'function') ? lib.byId(mid) : null;
      var showCtx = (typeof showLibCtx === 'function') ? showLibCtx : window.showLibCtx;
      if (book && typeof showCtx === 'function') {
        ev.preventDefault();
        ev.stopPropagation();
        showCtx(ev.clientX, ev.clientY, book);
      }
      return;
    }
    var b = ev.target && ev.target.closest ? ev.target.closest('.anircard') : null;
    if (!b) return;
    var ridx = Number(b.getAttribute('data-ridx'));
    var item = (ridx >= 0 && ridx < ANI_ITEMS.length) ? ANI_ITEMS[ridx] : null;
    if (!item) return;
    ev.preventDefault();
    ev.stopPropagation();
    showRrCtx(ev.clientX, ev.clientY, item, 'idx:' + ridx);
  }

  function onClick(ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest('.rrcard') : null;
    if (!b) return;
    if (b.classList.contains('anircard')) {
      var ridx = Number(b.getAttribute('data-ridx'));
      var item = (ridx >= 0 && ridx < ANI_ITEMS.length) ? ANI_ITEMS[ridx] : null;
      if (item) playResumeItem(item);
      return;
    }
    var id = b.getAttribute('data-id');
    if (id && typeof readerOpen === 'function') readerOpen(id);
  }

  if (libBox) {
    libBox.addEventListener('contextmenu', onCtx);
    libBox.addEventListener('click', onClick);
    libBox.addEventListener('click', onGuardClick, true);
  }
  if (aniBox) {
    aniBox.addEventListener('contextmenu', onCtx);
    aniBox.addEventListener('click', onClick);
    aniBox.addEventListener('click', onGuardClick, true);
  }

  function loadManga() {
    if (!libBox) return;
    var seq = ++seqM;
    var p;
    try { p = api('/api/reading/resume'); }
    catch (e) { return; }
    p.then(function (d) {
      if (seq !== seqM) return;
      var items = (d && d.items) || [];
      paint(libBox, '继续阅读', items.slice(0, MAX).map(cardOf));
    }).catch(function () {
      if (seq !== seqM) return;
      libBox.hidden = true;
      libBox.innerHTML = '';
    });
  }

  function loadAnime() {
    if (!aniBox) return;
    var seq = ++seqA;
    var p;
    try { p = api('/api/anime/resume'); }
    catch (e) { return; }
    p.then(function (d) {
      if (seq !== seqA) return;
      var items = (d && d.items) || [];
      ANI_ITEMS = items.slice(0, MAX);
      paint(aniBox, '继续观看', ANI_ITEMS.map(aniCardOf));
    }).catch(function () {
      if (seq !== seqA) return;
      ANI_ITEMS = [];
      aniBox.hidden = true;
      aniBox.innerHTML = '';
    });
  }

  function reload() {
    if (document.hidden) return;
    loadManga();
    loadAnime();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', reload);
  } else { reload(); }

  if (document.body) {
    window.addEventListener('mh:tabchange', function () { reload(); });
    window.addEventListener('mh:anime-progress', function () { loadAnime(); });
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) reload();
  });

  window.MHRESUME = { reload: reload };
})();
