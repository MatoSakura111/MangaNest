/** 在线源子模块：settings.js — 源界面状态持久化 / 账号登录 / 设置弹层 / 实例重载。 */
window.MHONLINE_SETTINGS = function (O) {
  'use strict';

  var UI_KEY = '__mh_ui';
  var uiRow = null;
  var uiLoading = null;

  function uiLoad() {
    if (uiRow) { O.uiRow = uiRow; return Promise.resolve(uiRow); }
    if (uiLoading) return uiLoading;
    uiLoading = api('/api/online/data?key=' + encodeURIComponent(UI_KEY)).then(function (r) {
      var d = (r && r.data) || {};
      uiRow = {
        cur: d.cur || '',
        def: d.def || '',
        order: Array.isArray(d.order) ? d.order : []
      };
      O.uiRow = uiRow;
      uiLoading = null;
      return uiRow;
    }).catch(function () {
      uiRow = { cur: '', def: '', order: [] };
      O.uiRow = uiRow;
      uiLoading = null;
      return uiRow;
    });
    return uiLoading;
  }

  function uiSave(patch) {
    var base = uiRow || { cur: '', def: '', order: [] };
    uiRow = { cur: base.cur || '', def: base.def || '', order: base.order || [] };
    Object.keys(patch || {}).forEach(function (k) { uiRow[k] = patch[k]; });
    O.uiRow = uiRow;
    post('/api/online/data', { key: UI_KEY, data: uiRow }).catch(function () {});
    return uiRow;
  }

  function uiOrdered(list) {
    var order = (uiRow && uiRow.order) || [];
    if (!order.length) return list;
    var idx = {};
    order.forEach(function (k, i) { idx[k] = i; });
    return list.slice().sort(function (a, b) {
      var ia = idx[a.key], ib = idx[b.key];
      if (ia == null && ib == null) return 0;
      if (ia == null) return 1;
      if (ib == null) return -1;
      return ia - ib;
    });
  }

  /* 内置源脚本来自 VeneraNext 上游，部分源（jm / ehentai / manga_dex / nhentai / picacg …）
     的设置标题、选项与按钮文案是英文。这里按原文做只读翻译；查不到的原样显示。 */
  var I18N = {
    'Refresh Domain List': '刷新域名列表',
    'Refresh Domain List on Startup': '启动时刷新域名列表',
    'Api Domain': 'API 域名',
    'Image Stream': '图片线路',
    'Favorite Order': '收藏排序',
    'Daily Check-in Task': '每日自动签到',
    'Manual Check-In': '手动签到',
    'domain': '站点域名',
    'ehevent': '触发黎明事件',
    'hvevent': '提示 HV 遭遇战',
    'Image Quality': '图片质量',
    'Image quality': '图片质量',
    'API Key (Optional)': 'API 密钥（可选）',
    'App channel': '客户端渠道',
    'Favorite sort': '收藏排序',
    'API': 'API 地址',
    'APIKEY': 'API 密钥',
    'Refresh': '刷新',
    'Check-In': '签到',
    'Original': '原图',
    'Compressed': '压缩图',
    'New to old': '新到旧',
    'Old to new': '旧到新',
    'Add Time': '按收藏时间',
    'Update Time': '按更新时间',
    'original': '原图',
    'medium': '中等',
    'low': '低清'
  };
  function tr(s) {
    var t = String(s == null ? '' : s);
    return Object.prototype.hasOwnProperty.call(I18N, t) ? I18N[t] : t;
  }

  function safeHttpUrl(u) {
    var s = String(u == null ? '' : u).trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  /* 打开某个源的账号与设置：非当前源只临时实例化用于读写设置，绝不切换当前源
     （以前走 pickSource 会把整个界面切到那个源并重新加载探索页）。 */
  function sourceMenu(targetKey) {
    var key = targetKey || O.S.cur;
    if (!key) { O.setErr('先选一个源'); return; }
    if (O.S.inst && String(key) === String(O.S.cur)) { openSourceMenuNow(O.S.inst, key); return; }
    toast('正在打开源设置…', 1200);
    O.loadInst(key).then(function (inst) {
      if (inst) openSourceMenuNow(inst, key);
      else toast('这个源暂时打不开', 2600);
    }).catch(function (e) {
      toast('打不开这个源的设置：' + ((e && e.message) || e), 3200);
    });
  }

  var CLOSE_SVG = '<svg class="ico" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">'
    + '<path d="M4 4l8 8M12 4l-8 8"/></svg>';

  function dismissModal(wrap) {
    if (window.MHMOTION && MHMOTION.leave) MHMOTION.leave(wrap);
    else if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
  }

  /* 当前源的改动要重载并重拉探索页；非当前源只落盘，不碰当前界面。 */
  function persistInst(inst) {
    var isCur = !!(inst && O.S.inst === inst);
    if (isCur) {
      return flushAndReload(inst).then(function () {
        O.S.cache = {};
        O.loadExplore(true);
      });
    }
    var p = null;
    try { p = (inst && inst.__flush) ? inst.__flush() : null; } catch (e) { p = null; }
    return Promise.resolve(p);
  }

  function openSourceMenuNow(inst, key) {
    var acc = inst.account || null;
    var schema = {};
    try { schema = inst.settings || {}; } catch (e) { schema = {}; }
    var keys = Object.keys(schema);
    var meta = O.S.sources.filter(function (s) { return String(s.key) === String(key); })[0];
    var srcName = meta ? meta.name : (O.curSource() ? O.curSource().name : '源');
    var wrap = document.createElement('div');
    wrap.className = 'modal onhub';

    function fieldHtml(k) {
      var d = schema[k] || {};
      var v = inst.loadSetting(k);
      var labelText = O.esc0(tr(d.title || k));
      var desc = d.description || d.desc || '';
      var descHtml = desc ? '<em>' + O.esc0(tr(desc)) + '</em>' : '';
      if (d.type === 'switch') {
        return '<label class="onset-row"><span class="onset-row-t"><b>' + labelText + '</b>' + descHtml + '</span>'
          + '<sl-switch data-set="' + O.esc0(k) + '"' + (v ? ' checked' : '') + '></sl-switch></label>';
      }
      if (d.type === 'callback') {
        return '<div class="onset-row static"><span class="onset-row-t"><b>' + labelText + '</b>' + descHtml + '</span>'
          + '<button class="ghost small" type="button" data-cb="' + O.esc0(k) + '">'
          + O.esc0(tr(d.buttonText || '执行')) + '</button></div>';
      }
      if (d.type === 'select') {
        return '<label class="onset-field"><b>' + labelText + '</b>'
          + (desc ? '<span class="onset-desc">' + O.esc0(tr(desc)) + '</span>' : '')
          + '<select data-set="' + O.esc0(k) + '">'
          + (d.options || []).map(function (o) {
            var val = (o && typeof o === 'object') ? o.value : o;
            var rawTxt = (o && typeof o === 'object') ? (o.title || o.text || o.value) : o;
            return '<option value="' + O.esc0(val) + '"'
              + (String(val) === String(v) ? ' selected' : '') + '>' + O.esc0(tr(rawTxt)) + '</option>';
          }).join('') + '</select></label>';
      }
      return '<label class="onset-field"><b>' + labelText + '</b>'
        + (desc ? '<span class="onset-desc">' + O.esc0(tr(desc)) + '</span>' : '')
        + '<input type="text" data-set="' + O.esc0(k) + '" value="' + O.esc0(v == null ? '' : v) + '"></label>';
    }

    var accHtml = '';
    if (acc) {
      var canPwd = typeof acc.login === 'function';
      var canCk = acc.loginWithCookies && Array.isArray(acc.loginWithCookies.fields) && acc.loginWithCookies.fields.length;
      var logged = !!inst.isLogged;
      var acts = '';
      if (logged) {
        acts += '<button class="ghost small" type="button" id="onLogout">退出登录</button>';
      } else {
        if (canPwd) acts += '<button class="primary small" type="button" id="onLogin">账号密码登录</button>';
        if (canCk) acts += '<button class="ghost small" type="button" id="onCookieLogin">Cookie 登录</button>';
        if (!canPwd && !canCk && acc.loginWithWebview) acts += '<span class="on-tip">该源仅支持在浏览器内验证登录。</span>';
      }
      var regUrl = safeHttpUrl(acc.registerWebsite);
      var wvSafeUrl = acc.loginWithWebview ? safeHttpUrl(acc.loginWithWebview.url) : '';
      if (regUrl) acts += '<button class="ghost small" type="button" id="onReg">打开源站</button>';
      else if (wvSafeUrl) {
        acts += '<button class="ghost small" type="button" id="onWvUrl">打开源站</button>';
      }
      accHtml = '<section class="onset-sec"><div class="onset-h">账号</div>'
        + '<div class="onset-acc">'
        + '<span class="onset-state' + (logged ? ' on' : '') + '">' + (logged ? '已登录' : '未登录') + '</span>'
        + (acts ? '<div class="onset-acts">' + acts + '</div>' : '')
        + '</div></section>';
    }

    var setHtml = keys.length
      ? '<section class="onset-sec"><div class="onset-h">设置</div><div class="onset-list">'
        + keys.map(fieldHtml).join('') + '</div></section>'
      : '<p class="on-tip">这个源没有额外设置项。</p>';

    wrap.innerHTML = '<div class="modalbox onhub-box onhub-sm onset-box">'
      + '<div class="mhead"><b>' + O.esc0(srcName) + ' · 账号与设置</b>'
      + '<button class="ghost iconbtn" type="button" data-v="no" aria-label="关闭">' + CLOSE_SVG + '</button></div>'
      + '<div class="mbody onset-body">' + accHtml + setHtml + '</div>'
      + (keys.length
        ? '<div class="mfoot"><button class="ghost small" type="button" id="onCancelSet">取消</button>'
          + '<button class="primary small" type="button" id="onSaveSet">保存并重载</button></div>'
        : '')
      + '</div>';
    document.body.appendChild(wrap);

    var escPop = null;
    function close() {
      if (escPop) { escPop(); escPop = null; }
      dismissModal(wrap);
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = close;
    var cancelBtn = wrap.querySelector('#onCancelSet');
    if (cancelBtn) cancelBtn.onclick = close;
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };

    var reg = wrap.querySelector('#onReg');
    if (reg) reg.onclick = function () { openExternal(regUrl); };
    var wvUrl = wrap.querySelector('#onWvUrl');
    if (wvUrl) wvUrl.onclick = function () { openExternal(wvSafeUrl); };
    var lo = wrap.querySelector('#onLogout');
    if (lo) lo.onclick = function () {
      try { if (typeof acc.logout === 'function') acc.logout(); } catch (e) {}
      inst.deleteData('token');
      inst.deleteData('__loggedIn');
      inst.deleteData('__cookies');
      post('/api/online/cookies/clear', { key: key }).catch(function () {});
      close();
      persistInst(inst).then(function () { toast('已退出登录', 2400); });
    };
    var li = wrap.querySelector('#onLogin');
    if (li) li.onclick = function () { close(); loginDialog(acc, inst); };
    var cli = wrap.querySelector('#onCookieLogin');
    if (cli) cli.onclick = function () { close(); cookieLoginDialog(acc.loginWithCookies, inst); };

    wrap.querySelectorAll('[data-cb]').forEach(function (btn) {
      btn.onclick = function () {
        var k = btn.getAttribute('data-cb');
        var d = schema[k] || {};
        if (typeof d.callback !== 'function') return;
        var old = btn.textContent;
        btn.disabled = true;
        btn.textContent = '执行中…';
        Promise.resolve().then(function () { return d.callback(); }).then(function (r) {
          btn.disabled = false;
          btn.textContent = old;
          try { if (inst.__flush) inst.__flush(); } catch (e) {}
          toast(typeof r === 'string' && r ? r : '已执行', 2400);
        }).catch(function (e) {
          btn.disabled = false;
          btn.textContent = old;
          toast('执行失败：' + ((e && e.message) || e), 3200);
        });
      };
    });

    var save = wrap.querySelector('#onSaveSet');
    if (save) save.onclick = function () {
      var isCur = inst === O.S.inst;
      wrap.querySelectorAll('[data-set]').forEach(function (el) {
        var k = el.getAttribute('data-set');
        inst.saveSetting(k, (el.tagName === 'SL-SWITCH' || el.type === 'checkbox') ? el.checked : el.value);
      });
      close();
      persistInst(inst).then(function () {
        toast(isCur ? '设置已保存，源已重载' : '设置已保存', 2400);
      });
    };
  }

  function loginDialog(acc, inst) {
    var target = inst || O.S.inst;
    var wrap = document.createElement('div');
    wrap.className = 'modal onhub';
    wrap.innerHTML = '<div class="modalbox onhub-box onhub-sm onset-box">'
      + '<div class="mhead"><b>账号登录</b>'
      + '<button class="ghost iconbtn" type="button" data-v="no" aria-label="取消">' + CLOSE_SVG + '</button></div>'
      + '<div class="mbody onset-body">'
      + '<label class="onfield"><b>账号 / 邮箱</b><input class="onhub-input" type="text" id="onUser" autocomplete="username"></label>'
      + '<label class="onfield"><b>密码</b><input class="onhub-input" type="password" id="onPwd" autocomplete="current-password"></label>'
      + '<p class="on-tip" id="onLoginTip">凭据仅发给源站，本机只保存返回的 token。</p>'
      + '<div class="onhub-acts"><button class="primary small" type="button" id="onLoginGo">登录</button></div>'
      + '</div></div>';
    document.body.appendChild(wrap);
    var escPop = null;
    function close() {
      if (escPop) { escPop(); escPop = null; }
      dismissModal(wrap);
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = close;
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
    var tip = wrap.querySelector('#onLoginTip');
    var submitLogin = function () {
      var u = wrap.querySelector('#onUser').value.trim();
      var p = wrap.querySelector('#onPwd').value;
      if (!u) { tip.textContent = '请先填写账号'; return; }
      tip.textContent = '正在登录…';
      O.withTimeout(Promise.resolve(acc.login(u, p)), 15000, '登录').then(function () {
        try { if (target) target.saveData('__loggedIn', true); } catch (e) {}
        close();
        persistInst(target).then(function () { toast('登录成功', 2400); });
      }).catch(function (e) {
        tip.textContent = '登录失败：' + ((e && e.message) || e);
      });
    };
    wrap.querySelector('#onLoginGo').onclick = submitLogin;
    wrap.querySelector('#onPwd').onkeydown = function (e) { if (e.key === 'Enter' && !e.isComposing) submitLogin(); };
  }

  function cookieLoginDialog(spec, inst) {
    var target = inst || O.S.inst;
    var fields = (spec && spec.fields) || [];
    var wrap = document.createElement('div');
    wrap.className = 'modal onhub';
    wrap.innerHTML = '<div class="modalbox onhub-box onhub-sm onset-box">'
      + '<div class="mhead"><b>Cookie / Token 登录</b>'
      + '<button class="ghost iconbtn" type="button" data-v="no" aria-label="取消">' + CLOSE_SVG + '</button></div>'
      + '<div class="mbody onset-body">'
      + fields.map(function (f, i) {
        return '<label class="onfield"><b>' + O.esc0(tr(f)) + '</b>'
          + '<input class="onhub-input" type="text" data-ckf="' + i + '" autocomplete="off"></label>';
      }).join('')
      + '<p class="on-tip" id="onCkTip">从浏览器复制对应字段填入，校验通过后会自动保存。</p>'
      + '<div class="onhub-acts"><button class="primary small" type="button" id="onCkGo">校验并保存</button></div>'
      + '</div></div>';
    document.body.appendChild(wrap);
    var escPop = null;
    function close() {
      if (escPop) { escPop(); escPop = null; }
      dismissModal(wrap);
    }
    escPop = window.MHESC ? window.MHESC.push(close, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = close;
    wrap.onclick = function (ev) { if (ev.target === wrap) close(); };
    var tip = wrap.querySelector('#onCkTip');
    wrap.querySelector('#onCkGo').onclick = function () {
      var vals = fields.map(function (_, i) {
        var el = wrap.querySelector('[data-ckf="' + i + '"]');
        return el ? el.value.trim() : '';
      });
      tip.textContent = '正在校验…';
      Promise.resolve(spec.validate(vals)).then(function (ok) {
        if (!ok) { tip.textContent = '校验未通过，请检查填写的值是否完整。'; return; }
        try { if (target) target.saveData('__loggedIn', true); } catch (e) {}
        close();
        persistInst(target).then(function () { toast('登录态已保存', 2400); });
      }).catch(function (e) {
        tip.textContent = '校验失败：' + ((e && e.message) || e);
      });
    };
  }

  function flushAndReload(inst) {
    var p = null;
    try { p = (inst && inst.__flush) ? inst.__flush() : null; } catch (e) { p = null; }
    return Promise.resolve(p).then(reloadInst, reloadInst);
  }

  function reloadInst() {
    O.S.inst = null;
    O.S.view = null;
    return O.loadInst(O.S.cur);
  }

  function sectionsFromArray(arr) {
    return (arr || []).map(function (x) {
      return { title: x && x.title, comics: (x && x.comics) || [] };
    }).filter(function (s) { return s.comics.length; });
  }

  function sectionsFromObject(obj) {
    return Object.keys(obj || {}).map(function (k) {
      return { title: k, comics: obj[k] || [] };
    }).filter(function (s) { return s.comics.length; });
  }

  return {
    UI_KEY: UI_KEY,
    cookieLoginDialog: cookieLoginDialog,
    flushAndReload: flushAndReload,
    loginDialog: loginDialog,
    reloadInst: reloadInst,
    sectionsFromArray: sectionsFromArray,
    sectionsFromObject: sectionsFromObject,
    sourceMenu: sourceMenu,
    uiLoad: uiLoad,
    uiOrdered: uiOrdered,
    uiRow: uiRow,
    uiSave: uiSave
  };
};
