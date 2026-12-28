/** 在线源子模块：picker.js — 原生风格在线源弹层生命周期、网络探测与事件绑定。 */
window.MHONLINE_PICKER = function (O) {
  'use strict';
  var T = window.MHONLINE_PICKER_TABS(O);

  function isMobileBody() {
    return !!(document.body && document.body.classList.contains('mh-mobile'));
  }

  function nameOf(k) {
    var row = O.S.sources.filter(function (x) { return x.key === k; })[0];
    return row ? row.name : k;
  }

  function openSourceHub(initialTab, initialSub) {
    O.S.probe = O.S.probe || {};
    var tab0 = initialTab || (O.S.sources.length ? 'installed' : 'store');
    if (tab0 === 'store' && initialSub === 'import') tab0 = 'import';

    var st = {
      tab: tab0,
      q: '',
      cat: 'all',
      manage: false,
      del: {},
      focusIdx: -1,
      probing: false,
      seedItems: null,
      seedCat: 'rec',
      seedQ: '',
      seedBusy: false,
      seedErr: '',
      repo: null,
      repoQ: '',
      repoBusy: false,
      repoErr: '',
      impUrl: '',
      impBusy: false,
      impErr: '',
      installing: {}
    };

    var wrap = document.createElement('div');
    wrap.className = 'modal onhub';
    var escPop = null, sortable = null, dragY = null, rafScroll = 0, dragEndAt = 0;
    var sortableGen = 0;
    var scrollHost = null, changedSources = false;
    document.body.appendChild(wrap);

    function stopAutoScroll() {
      dragY = null;
      if (rafScroll) { cancelAnimationFrame(rafScroll); rafScroll = 0; }
    }

    function autoScrollTick() {
      rafScroll = 0;
      if (dragY == null || !scrollHost) return;
      var r = scrollHost.getBoundingClientRect();
      var EDGE = 84, STEP = 18, dy = 0;
      if (dragY < r.top + EDGE) dy = -STEP * Math.min(1, (r.top + EDGE - dragY) / EDGE);
      else if (dragY > r.bottom - EDGE) dy = STEP * Math.min(1, (dragY - r.bottom + EDGE) / EDGE);
      if (dy) scrollHost.scrollTop += dy;
      rafScroll = requestAnimationFrame(autoScrollTick);
    }

    function destroySortable() {
      sortableGen++;
      stopAutoScroll();
      if (sortable && typeof sortable.destroy === 'function') {
        try { sortable.destroy(); } catch (e) {}
      }
      sortable = null;
    }

    function close() {
      destroySortable();
      if (escPop) { escPop(); escPop = null; }
      if (window.MHMOTION && MHMOTION.leave) MHMOTION.leave(wrap);
      else if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      if (changedSources && !O.S.cur && O.S.sources.length) O.pickSource(O.S.sources[0].key);
      else if (changedSources) O.renderHome();
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;

    function runProbe() {
      if (st.probing) return;
      var items = [];
      O.S.sources.forEach(function (s) {
        var meta = O.metaForSource(s);
        if (meta.probe) items.push({ key: s.key, url: meta.probe });
      });
      if (!items.length) { toast('没有可探测的公开源', 2200); return; }
      st.probing = true;
      paint();
      post('/api/online/probe', { items: items }).then(function (r) {
        st.probing = false;
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) { toast((r && r.error) || '连通性检测失败', 3200); paint(); return; }
        var res = r.results || {};
        var okN = 0;
        Object.keys(res).forEach(function (k) {
          O.S.probe[k] = res[k];
          if (res[k] && res[k].ok) okN++;
        });
        toast('检测完成：' + okN + ' / ' + items.length + ' 个源可直连', 2600);
        paint();
      }).catch(function (e) {
        st.probing = false;
        if (!wrap.parentNode) return;
        toast('连通性检测失败：' + ((e && e.message) || e), 3200);
        paint();
      });
    }

    function loadSeed(force) {
      if (st.seedBusy || (st.seedItems && !force)) return;
      st.seedBusy = true; st.seedErr = '';
      paint();
      api('/api/online/seed').then(function (r) {
        st.seedBusy = false;
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) st.seedErr = (r && r.error) || '读不到内置源库';
        else st.seedItems = r.items || [];
        paint();
      }).catch(function (e) {
        st.seedBusy = false;
        if (!wrap.parentNode) return;
        st.seedErr = '读不到内置源库：' + ((e && e.message) || e);
        paint();
      });
    }

    function installSeedKeys(keys, all) {
      var label = all ? 'all' : keys.join(',');
      if (st.installing[label]) return;
      st.installing[label] = 1;
      paint();
      post('/api/online/install_seed', { keys: keys, all: !!all }).then(function (r) {
        delete st.installing[label];
        if (!r || r.ok === false) { toast((r && r.error) || '安装失败', 3600); paint(); return; }
        changedSources = true;
        toast('已安装 ' + (r.installed || 0) + ' 个源', 2400);
        O.refresh().then(function () { if (!wrap.parentNode) return; st.seedItems = null; loadSeed(true); });
      }).catch(function (e) {
        delete st.installing[label];
        toast('安装失败：' + ((e && e.message) || e), 3600);
        if (wrap.parentNode) paint();
      });
    }

    function loadRepo(url) {
      if (!url || st.repoBusy) return;
      st.repoBusy = true; st.repoErr = '';
      paint();
      post('/api/online/install', { url: url }).then(function (r) {
        st.repoBusy = false;
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) { st.repoErr = (r && r.error) || '仓库拉取失败'; paint(); return; }
        if (r.repo) {
          st.repo = r; st.repoQ = '';
          if (url && !O.S.repos.some(function (x) { return x && x.url === url; })) {
            O.S.repos.push({ url: url, count: r.count || (r.items || []).length });
          }
          paint();
          return;
        }
        changedSources = true;
        toast('已安装：' + ((r.item && r.item.name) || ''), 2600);
        O.refresh().then(paint);
      }).catch(function (e) {
        st.repoBusy = false;
        if (!wrap.parentNode) return;
        st.repoErr = '仓库拉取失败：' + ((e && e.message) || e);
        paint();
      });
    }

    function installSingle(payload, tagKey) {
      if (st.installing[tagKey]) return;
      st.installing[tagKey] = 1;
      paint();
      post('/api/online/install', payload).then(function (r) {
        delete st.installing[tagKey];
        if (!wrap.parentNode) return;
        if (!r || r.ok === false) {
          st.impErr = (r && r.error) || '导入失败';
          toast(st.impErr, 3600); paint(); return;
        }
        if (r.repo) { st.tab = 'store'; st.repo = r; st.repoQ = ''; st.impErr = ''; paint(); return; }
        changedSources = true;
        st.impErr = ''; st.impUrl = '';
        toast('已安装：' + ((r.item && r.item.name) || ''), 2600);
        O.refresh().then(function () {
          if (!O.S.cur && r.item && r.item.key) { close(); O.pickSource(r.item.key); return; }
          paint();
        });
      }).catch(function (e) {
        delete st.installing[tagKey];
        st.impErr = '导入失败：' + ((e && e.message) || e);
        toast(st.impErr, 3600); paint();
      });
    }

    /* 外壳仅在打开时建一次，切换页签只替换 #onHubBody。 */
    var bodyEl = null;
    var pendingAnim = null;
    var TAB_ORDER = { installed: 0, store: 1, import: 2 };

    function ensureShell() {
      if (bodyEl) return;
      wrap.innerHTML = T.shellHtml(O.S.sources.length);
      bodyEl = wrap.querySelector('#onHubBody');
    }

    function paint() {
      ensureShell();
      destroySortable();
      /* 先消费过场意图，防止 loadSeed 同步递归 paint 吞掉动画。 */
      var anim = pendingAnim;
      pendingAnim = null;
      var bodyHtml = '';
      if (st.tab === 'installed') bodyHtml = T.installedHtml(st);
      else if (st.tab === 'store') {
        if (!st.seedItems && !st.seedBusy && !st.seedErr) loadSeed(false);
        bodyHtml = T.storeHtml(st);
      } else bodyHtml = T.importHtml(st);
      bodyEl.innerHTML = bodyHtml;
      var seg = wrap.querySelector('.onhub-seg');
      if (seg) {
        seg.querySelectorAll('[data-tab]').forEach(function (b) {
          b.classList.toggle('on', b.getAttribute('data-tab') === st.tab);
        });
        var em = seg.querySelector('[data-tab="installed"] em');
        if (em) em.textContent = String(O.S.sources.length);
      }
      scrollHost = wrap.querySelector('.onhub-scroll') || bodyEl;
      wire();
      if (window.SEG && window.SEG.syncIn) window.SEG.syncIn(wrap);
      else if (typeof O.syncSegs === 'function') O.syncSegs(wrap);
      if (anim && window.ANIM && ANIM.paneIn) ANIM.paneIn(bodyEl, anim);
    }

    function refocusSearch(sel, setter) {
      var el = wrap.querySelector(sel);
      if (!el) return;
      var p = el.selectionStart;
      setter(el.value);
      paint();
      var next = wrap.querySelector(sel);
      if (next) { next.focus(); try { next.setSelectionRange(p, p); } catch (e) {} }
    }

    function wire() {
      var no = wrap.querySelector('[data-v="no"]');
      if (no) no.onclick = close;
      wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
      wrap.querySelectorAll('[data-tab]').forEach(function (b) {
        b.onclick = function () {
          var next = b.getAttribute('data-tab');
          if (next === st.tab) return;
          var from = TAB_ORDER[st.tab] == null ? 0 : TAB_ORDER[st.tab];
          var to = TAB_ORDER[next] == null ? 0 : TAB_ORDER[next];
          pendingAnim = { axis: 'x', dir: to >= from ? 1 : -1};
          st.tab = next;
          st.manage = false; st.focusIdx = -1;
          paint();
        };
      });
      var goTab = wrap.querySelector('[data-go-tab]');
      if (goTab) goTab.onclick = function () {
        pendingAnim = { axis: 'x', dir: 1};
        st.tab = goTab.getAttribute('data-go-tab') || 'store';
        paint();
      };

      var qInp = wrap.querySelector('#onHubQ');
      if (qInp) {
        qInp.oninput = function () { refocusSearch('#onHubQ', function (v) { st.q = v; st.focusIdx = -1; }); };
        qInp.onkeydown = function (e) {
          if (e.isComposing) return;
          var list = T.filteredInstalled(st);
          if (e.key === 'ArrowDown' && list.length) { e.preventDefault(); st.focusIdx = (st.focusIdx + 1) % list.length; paintFocus(); }
          else if (e.key === 'ArrowUp' && list.length) { e.preventDefault(); st.focusIdx = st.focusIdx <= 0 ? list.length - 1 : st.focusIdx - 1; paintFocus(); }
          else if (e.key === 'Enter' && list.length && !st.manage) {
            e.preventDefault();
            var pick = list[st.focusIdx >= 0 ? st.focusIdx : 0];
            if (pick) { close(); if (pick.key !== O.S.cur) O.pickSource(pick.key); }
          }
        };
        if (!isMobileBody() && !st.q && !st.manage) {
          setTimeout(function () { if (wrap.parentNode && document.activeElement !== qInp) qInp.focus(); }, 20);
        }
      }

      var prBtn = wrap.querySelector('#onHubProbe');
      if (prBtn) prBtn.onclick = runProbe;
      var mgBtn = wrap.querySelector('#onHubManage');
      if (mgBtn) mgBtn.onclick = function () {
        st.manage = !st.manage; st.del = {};
        pendingAnim = { axis: 'y', dir: st.manage ? 1 : -1};
        paint();
      };
      wrap.querySelectorAll('[data-icat]').forEach(function (b) {
        b.onclick = function () { st.cat = b.getAttribute('data-icat'); st.focusIdx = -1; paint(); };
      });
      var selAll = wrap.querySelector('#onSelAll');
      if (selAll) selAll.onclick = function () { O.S.sources.forEach(function (s) { st.del[s.key] = true; }); paint(); };
      var selNone = wrap.querySelector('#onSelNone');
      if (selNone) selNone.onclick = function () { st.del = {}; paint(); };
      var delGo = wrap.querySelector('#onDelGo');
      if (delGo) delGo.onclick = function () {
        var keys = Object.keys(st.del).filter(function (k) { return st.del[k]; });
        if (!keys.length) return;
        var runRemove = function () {
          return post('/api/online/remove_many', { keys: keys }).then(function (r) {
            if (!r || r.ok === false) {
              toast((r && r.error) || '删除失败', 3200);
              return O.refresh().then(function () { if (wrap.parentNode) paint(); });
            }
            changedSources = true; st.del = {};
            O.refresh().then(function () {
              if (O.S.cur && !O.S.sources.some(function (x) { return x.key === O.S.cur; })) {
                O.S.cur = O.S.sources[0] ? O.S.sources[0].key : null;
                O.S.inst = null; O.S.view = null; O.S.cache = {};
              }
              toast('已删除 ' + (r.removed || 0) + ' 个源', 2600);
              if (wrap.parentNode) paint();
              if (O.S.cur && !O.S.view) O.loadInst(O.S.cur).then(function () { O.loadExplore(true); });
            });
          }).catch(function (e) {
            toast('删除失败：' + e.message, 3200);
            return O.refresh().then(function () { if (wrap.parentNode) paint(); });
          });
        };
        if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
          var snapSources = O.S.sources.slice();
          var names = keys.map(nameOf).filter(Boolean);
          O.S.sources = O.S.sources.filter(function (s) { return keys.indexOf(s.key) < 0; });
          st.del = {};
          paint();
          window.MHUNDO.defer({
            msg: keys.length === 1
              ? ('已删除在线源「' + (names[0] || keys[0]) + '」')
              : ('已删除 ' + keys.length + ' 个在线源'),
            run: runRemove,
            cancel: function () {
              O.S.sources = snapSources;
              if (wrap.parentNode) paint(); else O.renderHome();
            }
          });
          return;
        }
        appConfirm('确定删除选中的 ' + keys.length + ' 个源？\n删除后仍可在「源库」随时重新安装。', {
          title: '删除在线源', okText: '确认删除', danger: true
        }).then(function (ok) {
          if (!ok) return;
          runRemove();
        });
      };

      wrap.querySelectorAll('[data-ck]').forEach(function (cb) {
        cb.onclick = function (ev) {
          ev.stopPropagation();
          st.del[cb.getAttribute('data-ck')] = cb.checked;
          var n = Object.keys(st.del).filter(function (k) { return st.del[k]; }).length;
          var db = wrap.querySelector('#onDelGo');
          if (db) { db.disabled = !n; db.textContent = n ? ('删除选中 ' + n) : '删除选中'; }
        };
      });
      wrap.querySelectorAll('[data-def]').forEach(function (b) {
        b.onclick = function (ev) {
          ev.stopPropagation();
          var k = b.getAttribute('data-def');
          O.uiSave({ def: k }); toast('默认源已设为：' + nameOf(k), 2400); paint();
        };
      });
      wrap.querySelectorAll('[data-set-k]').forEach(function (b) {
        b.onclick = function (ev) { ev.stopPropagation(); var k = b.getAttribute('data-set-k'); close(); O.sourceMenu(k); };
      });
      wrap.querySelectorAll('.onhub-card[data-k]').forEach(function (card) {
        var choose = function () {
          if (st.manage || Date.now() - dragEndAt < 250) return;
          var k = card.getAttribute('data-k');
          close();
          if (k !== O.S.cur) O.pickSource(k);
        };
        card.onclick = choose;
        card.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); } };
      });

      if (st.tab === 'installed' && st.manage && window.MHLOAD && window.MHLOAD.sortable) {
        var listEl = wrap.querySelector('#onHubList');
        if (listEl) {
          var sortGen = sortableGen;
          window.MHLOAD.sortable().then(function (Sortable) {
            if (sortGen !== sortableGen || !wrap.parentNode || !listEl.isConnected
                || listEl !== wrap.querySelector('#onHubList')) return;
            sortable = Sortable.create(listEl, {
              animation: 140, handle: '.onhub-grip', draggable: '.onhub-mrow[data-k]',
              ghostClass: 'onhub-ghost', forceFallback: true, fallbackClass: 'onhub-drag',
              fallbackOnBody: true, scroll: false,
              onStart: function (evt) {
                dragEndAt = Date.now();
                dragY = evt && typeof evt.clientY === 'number' ? evt.clientY : null;
                if (!rafScroll) rafScroll = requestAnimationFrame(autoScrollTick);
              },
              onMove: function (evt) { if (evt && typeof evt.clientY === 'number') dragY = evt.clientY; },
              onEnd: function () {
                dragEndAt = Date.now(); stopAutoScroll();
                var order = Array.prototype.map.call(
                  listEl.querySelectorAll('.onhub-mrow[data-k]'),
                  function (el) { return el.getAttribute('data-k'); }
                );
                O.uiSave({ order: order });
                O.S.sources = O.uiOrdered(O.S.sources);
              }
            });
          }).catch(function () { /* 排序库加载失败时保留静态列表 */ });
        }
      }

      var sq = wrap.querySelector('#onSeedQ');
      if (sq) sq.oninput = function () { refocusSearch('#onSeedQ', function (v) { st.seedQ = v; }); };
      wrap.querySelectorAll('[data-scat]').forEach(function (b) { b.onclick = function () { st.seedCat = b.getAttribute('data-scat'); paint(); }; });
      var recBtn = wrap.querySelector('#onSeedRecBtn');
      if (recBtn) recBtn.onclick = function () { installSeedKeys(O.RECOMMENDED_KEYS, false); };
      var allBtn = wrap.querySelector('#onSeedAllBtn');
      if (allBtn) allBtn.onclick = function () { installSeedKeys([], true); };
      wrap.querySelectorAll('[data-sinst]').forEach(function (b) { b.onclick = function () { installSeedKeys([b.getAttribute('data-sinst')], false); }; });

      var rBack = wrap.querySelector('#onRepoBack');
      if (rBack) rBack.onclick = function () {
        st.repo = null; st.repoQ = '';
        pendingAnim = { axis: 'x', dir: -1};
        paint();
      };
      var rq = wrap.querySelector('#onRepoQ');
      if (rq) rq.oninput = function () { refocusSearch('#onRepoQ', function (v) { st.repoQ = v; }); };
      wrap.querySelectorAll('[data-rpull]').forEach(function (b) { b.onclick = function () { loadRepo(b.getAttribute('data-rpull')); }; });
      wrap.querySelectorAll('[data-rinst]').forEach(function (b) {
        b.onclick = function () { var u = b.getAttribute('data-rinst'); installSingle({ url: u }, u); };
      });

      var impInp = wrap.querySelector('#onImpUrl');
      if (impInp) {
        impInp.oninput = function () { st.impUrl = impInp.value; };
        impInp.onkeydown = function (e) {
          if (e.key !== 'Enter' || e.isComposing) return;
          var u = impInp.value.trim();
          if (!u) { st.impErr = '先粘贴一个地址'; paint(); return; }
          installSingle({ url: u }, 'url');
        };
      }
      var impGo = wrap.querySelector('#onImpGo');
      if (impGo) impGo.onclick = function () {
        var u = (st.impUrl || '').trim();
        if (!u) { st.impErr = '先粘贴一个地址'; paint(); return; }
        installSingle({ url: u }, 'url');
      };
      var impFile = wrap.querySelector('#onImpFile');
      if (impFile) impFile.onchange = function () {
        var f = impFile.files && impFile.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function () { installSingle({ text: String(reader.result || '') }, 'file'); };
        reader.onerror = function () { st.impErr = '文件读取失败'; paint(); };
        reader.readAsText(f, 'utf-8');
      };
    }

    function paintFocus() {
      wrap.querySelectorAll('.onhub-card[data-k]').forEach(function (r, idx) {
        var on = idx === st.focusIdx;
        r.classList.toggle('focus', on);
        if (on && typeof r.scrollIntoView === 'function') r.scrollIntoView({ block: 'nearest' });
      });
    }

    paint();
  }

  function pickSourceModal() { openSourceHub('installed'); }
  function showAdd(sub) { openSourceHub(sub === 'import' ? 'import' : 'store', sub); }

  return { openSourceHub: openSourceHub, pickSourceModal: pickSourceModal, showAdd: showAdd };
};
