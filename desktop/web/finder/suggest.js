/** 动画库子模块：finder/suggest.js（从 anime-finder.js 拆分）：搜索联想（本地池 / 拼音 / 远端 / 键盘）。 */
window.MHFINDER_SUGGEST = function (C) {
  'use strict';

  var S = C.S;
  var esc = C.esc, escAttr = C.escAttr || esc, api = C.api, post = C.post;
  function safeImgUrl(u) {
    var s = String(u || '').trim();
    return /^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(s) ? s : '';
  }
  var input = C.input, sugBox = C.sugBox, goBtn = C.goBtn;

      /* ---------------- 搜索联想 ----------------
         「搜索没有任何提示词…就像浏览器的搜索功能那样」，
         以及「看正在输入的拼音…按漫画那套来…加快速度」。

         三层：
           1) 本地标题池（/api/anime/onsrc/titles：源站映射缓存 + 当季番表 +
              库里的在线番），用 pinyin.js 算拼音 —— 打拼音时**零延迟**出候选；
           2) 输入法组合态（compositionstart..end）只查本地，绝不把拼音发给
              源站（源站按标题文字匹配，`baiquan` 必然 0 条）；
           3) 上屏（compositionend）立刻打远端，不再等 250ms 的 debounce。
         远端回来前先摆一行「正在找…」，别让下拉看起来没反应。 */
      var SUG = [], SUG_I = -1, SUG_T = 0, SUG_SEQ = 0;
      var SUG_LOCAL = [], SUG_REMOTE = [], SUG_LOADING = false;
      var SUG_POOL = [], SUG_POOL_P = null, SUG_CACHE = {};
      var SUG_LAST = '', SUG_LAST_AT = 0;
      var SUG_POOL_KEY = 'mn_sug_pool_v1', SUG_POOL_TTL = 864e5;
      var COMPOSING = false;
      /* 程序化搜索抑制：详情「去搜索挑一个源」/ 追更跳转 / 点搜索按钮等程序填词时，
         不弹联想下拉；用户随后真实敲键（input / compositionend）即解除并恢复正常。
         复用顶层 SUG_SEQ 作请求代数：suppress 时递增，让所有在途 suggest 回调作废。 */
      var SUPPRESS_AUTO = false;

      function sugCacheRead() {
        try {
          var raw = localStorage.getItem(SUG_POOL_KEY);
          if (!raw) return null;
          var o = JSON.parse(raw);
          if (!o || !o.items || !o.items.length) return null;
          if (Date.now() - Number(o.at || 0) > SUG_POOL_TTL) return null;
          return o.items;
        } catch (e) { return null; }
      }
      function sugCacheWrite() {
        try {
          localStorage.setItem(SUG_POOL_KEY,
            JSON.stringify({ at: Date.now(), items: SUG_POOL.slice(0, 2500) }));
        } catch (e) { /* 隐私模式 / 配额满：不影响功能 */ }
      }
      /** 一个条目的拼音（缓存在条目上）。日文假名不参与 —— 与漫画库同一口径。
         PY 尚未懒加载完成时不写 `_p`，避免把整池永久标成“无拼音”。 */
      function sugPy(it) {
        if (it._p !== undefined) return it._p;
        if (typeof PY === 'undefined' || !PY || typeof PY.ofText !== 'function') return null;
        var cn = String(it.name_cn || '');
        var jp = String(it.name || '');
        var src = /[\u3040-\u30ff]/.test(cn) ? '' : cn;
        if (!src) src = /[\u3040-\u30ff]/.test(jp) ? '' : jp;
        it._p = src ? PY.ofText(src) : null;
        return it._p;
      }
      var PINYIN_P = null;
      function ensurePinyin() {
        if (typeof PY !== 'undefined' && PY && typeof PY.ofText === 'function') return Promise.resolve(PY);
        if (!window.MHLOAD || !window.MHLOAD.pinyin) return Promise.resolve(null);
        if (!PINYIN_P) {
          PINYIN_P = window.MHLOAD.pinyin().then(function (py) {
            sugWarm();
            if (!SUPPRESS_AUTO && input && typeof input.value === 'string') {
              var q = input.value.trim();
              if (q && !COMPOSING) sugRun(q, false);
            }
            return py;
          }).catch(function () { PINYIN_P = null; return null; });
        }
        return PINYIN_P;
      }
      /** 空闲时分批把池子的拼音算好，别等用户按键时才卡一下。 */
      function sugWarm() {
        var i = 0;
        function step() {
          var end = Math.min(SUG_POOL.length, i + 120);
          for (; i < end; i++) sugPy(SUG_POOL[i]);
          if (i < SUG_POOL.length) setTimeout(step, 0);
        }
        setTimeout(step, 0);
      }
      function sugPoolLoad() {
        if (SUG_POOL_P) return SUG_POOL_P;
        var cached = sugCacheRead();
        if (cached) { SUG_POOL = cached; sugWarm(); }
        SUG_POOL_P = api('/api/anime/onsrc/titles').then(function (r) {
          var items = (r && r.items) || [];
          if (items.length) {
            SUG_POOL = items;
            sugWarm();
            sugCacheWrite();
          }
          return SUG_POOL;
        }).catch(function () { return SUG_POOL; });
        return SUG_POOL_P;
      }
      /** 拼音查询归一化。
       *
       *  输入法会在音节之间插分隔符：`dao j`、`dao'jian`、`dao’jian` 都是常见写法。
       *  以前只认 `^[a-z]+$`，一出现空格/撇号就当成中文词去比，候选瞬间消失。
       *  这里统一去掉空格、`'`、`’`、`·`，并把 `ü` 归成 `v`（和 pinyin.js 一致）。
       */
      function sugPinyinQ(q) {
        var low = String(q || '').toLowerCase().replace(/[üǖǘǚǜ]/g, 'v');
        if (!/^[a-z'’\s·]+$/.test(low)) return '';
        return low.replace(/['’\s·]+/g, '');
      }

      /** 本地池里的副内容标记：外传/剧场版/进击篇/周年纪念这些不该压正季。
          本地池没有 Bangumi 热度字段，先用同一套「副内容降权」把正季顶上来，
          等远端权重回来后再统一排序，避免先闪出一串外传。 */
      var SUG_SIDE = ['外传', '外伝', '剧场版', '劇場版', '电影', '映画', '总集篇',
        '總集篇', '総集編', 'ova', 'oad', '特别篇', '特別篇', '番外', '进击篇',
        '進撃篇', 'extra', '周年', '纪念', '真人', '舞台', '游戏'];
      function sugSide(it) {
        var s = (String(it.name_cn || '') + ' ' + String(it.name || '')).toLowerCase();
        for (var i = 0; i < SUG_SIDE.length; i++) if (s.indexOf(SUG_SIDE[i]) >= 0) return true;
        return false;
      }

      /** 本地匹配：纯字母/带分隔符的拼音按全拼 + 首字母认，中文按词子串认。
          返回带 `_w` 的浅拷贝：远端候选现在有热度权重，本地候选也要能进同一张
          排序表，不能再靠「本地永远排前面」硬压。 */
      function sugMatch(q) {
        var raw = String(q || '').trim();
        if (!raw) return [];
        var low = raw.toLowerCase();
        var pyq = sugPinyinQ(raw);
        var terms = pyq ? [] : low.split(/\s+/).filter(Boolean);
        var hits = [];
        for (var i = 0; i < SUG_POOL.length; i++) {
          var it = SUG_POOL[i];
          var cn = String(it.name_cn || '').toLowerCase();
          var jp = String(it.name || '').toLowerCase();
          var sc = -1;
          if (pyq) {
            var p = sugPy(it);
            if (p) {
              if (p.full.indexOf(pyq) === 0 || p.ini.indexOf(pyq) === 0) sc = 120;
              else if (p.full.indexOf(pyq) > 0 || p.ini.indexOf(pyq) > 0) sc = 70;
            }
          } else {
            var all = terms.every(function (t) {
              return cn.indexOf(t) >= 0 || jp.indexOf(t) >= 0;
            });
            if (!all) sc = -1;
            else if (cn === low || jp === low) sc = 180;
            else if (cn.indexOf(terms[0]) === 0 || jp.indexOf(terms[0]) === 0) sc = 110;
            else sc = 70;
          }
          if (sc > 0 && sugSide(it)) sc -= 40;
          if (sc >= 0) hits.push({ sc: sc, at: i, it: it });
        }
        hits.sort(function (a, b) { return b.sc - a.sc || a.at - b.at; });
        return hits.slice(0, 12).map(function (x) {
          var o = {};
          for (var k in x.it) if (Object.prototype.hasOwnProperty.call(x.it, k)) o[k] = x.it[k];
          o._w = x.sc;
          return o;
        });
      }
      function sugKeyOf(it) {
        return String(it && (it.name_cn || it.name) || '').toLowerCase().replace(/\s+/g, '');
      }
      function sugMerge() {
        var seen = {}, out = [];
        function put(it, at) {
          var k = sugKeyOf(it);
          if (!k) return;
          var w = Number(it && it._w);
          if (!isFinite(w)) w = Number(it && it.w) || 0;
          var copy = {};
          for (var p in it) if (Object.prototype.hasOwnProperty.call(it, p)) copy[p] = it[p];
          copy._w = w;
          copy._at = at;
          if (seen[k] != null) {
            var keep = out[seen[k]];
            if (w > (keep._w || 0)) out[seen[k]] = copy;
            /* 本地池先到、远端后到且权重相同：把 BGM id 补给本地那条，
               否则点它时又只能拿标题去源站猜。 */
            else if ((copy.id || copy.subject) && !(keep.id || keep.subject)) {
              keep.id = copy.id || copy.subject;
              keep.subject = copy.subject || copy.id;
            }
            return;
          }
          seen[k] = out.length;
          out.push(copy);
        }
        SUG_LOCAL.forEach(function (it, i) { put(it, i); });
        SUG_REMOTE.forEach(function (it, i) { put(it, 1000 + i); });
        out.sort(function (a, b) {
          return (b._w || 0) - (a._w || 0) || (a._at || 0) - (b._at || 0);
        });
        return out.slice(0, 14);
      }
      function sugHide() {
        /* 收下拉时把还在飞的请求一起作废：否则 160ms 后到的 debounce /
           远端回调会把「正在找…」重新画出来，人已经点完搜索了它还挂着。 */
        clearTimeout(SUG_T);
        SUG_SEQ++;
        SUG = []; SUG_LOCAL = []; SUG_REMOTE = [];
        SUG_I = -1; SUG_LOADING = false;
        if (sugBox) { sugBox.hidden = true; sugBox.innerHTML = ''; }
      }
      /** 程序化搜索时调用：抑制自动联想，直到用户真实输入。
          递增 SUG_SEQ 让当前所有在途 suggest 回调（sugRemote 的 then/catch）因代数不匹配直接丢弃，
          绝不重开下拉；再 sugHide() 清空并保持 hidden=true。 */
      function suppress() {
        SUPPRESS_AUTO = true;
        SUG_SEQ++;                    /* 在途远端回调 my !== SUG_SEQ → 丢弃 */
        sugHide();                    /* 再 ++SUG_SEQ 并清空、hidden=true */
      }
      function sugPaint() {
        if (!sugBox) return;
        SUG = sugMerge();
        if (!SUG.length && !SUG_LOADING) { sugHide(); return; }
        sugBox.innerHTML = SUG.map(function (it, i) {
          var cn = it.name_cn || it.name || '';
          var sub = [it.name && it.name !== cn ? it.name : '', it.year || '']
            .filter(Boolean).join(' · ');
          var thumbUrl = safeImgUrl(it.thumb);
          var sugCoverW = (typeof LIB_W_ROW === 'number' && LIB_W_ROW > 0) ? LIB_W_ROW : 96;
          var coverUrl = !thumbUrl && it.cover ? safeImgUrl(mhAnimeCoverSrc(it.cover, sugCoverW)) : '';
          return '<div class="afsg' + (i === SUG_I ? ' on' : '') + '" data-si="' + i + '">'
            /* 池子里带 `thumb`（服务端压好的 60px data URL）就直接内联 —— 下拉是
               本地即时出现的，等 6 条 HTTP 连接排队会一直露白底。没有 thumb 的
               （预热还没轮到）才回落到图片代理。 */
            + (thumbUrl ? '<img src="' + escAttr(thumbUrl) + '" alt="" decoding="async">'
              : coverUrl ? '<img src="' + escAttr(coverUrl) + '" alt="" loading="lazy" decoding="async">' : '<span class="afsgph"></span>')
            + '<span class="afsg-t"><b>' + esc(cn) + '</b>'
            + (sub ? '<em>' + esc(sub) + '</em>' : '') + '</span></div>';
        }).join('') + (SUG_LOADING
          ? '<div class="afsg afsgload"><span class="afsgph"></span>'
            + '<span class="afsg-t"><b>正在找…</b><em>联想来自 Bangumi</em></span></div>'
          : '');
        sugBox.hidden = false;
      }
      function sugPick(i) {
        var it = SUG[i];
        if (!it) return;
        var q = it.name_cn || it.name || '';
        sugHide();
        try { input.blur(); } catch (e) { }
        if (q) C.search.startSearch(q, S.AFMODE, {
          year: it.year || '',
          kind: it.kind || '',
          subject: it.id || it.subject || '',
          jp: it.name || ''
        });
      }
      /** 远端：只对含中文的词发；纯拼音打过去必然 0 条，白等两秒。 */
      function sugRemote(q) {
        var low = String(q || '').toLowerCase();
        if (!low) { SUG_LOADING = false; sugPaint(); return; }
        /* compositionend 已经发过一次，紧跟其后的 input 事件（同一个词）
           别再发第二次 —— 两次请求会互相作废，反而更慢。 */
        var nowMs = Date.now();
        if (q === SUG_LAST && nowMs - SUG_LAST_AT < 500) return;
        SUG_LAST = q;
        SUG_LAST_AT = nowMs;
        /* 纯字母：本地有候选就当成拼音，不打远端（`baiquan` / `dao j` 过去必然
           0 条）；本地一个都没有才让远端试一次 —— 英文 / 罗马音标题还能搜到。 */
        if (sugPinyinQ(q) && SUG_LOCAL.length) {
          SUG_LOADING = false;
          sugPaint();
          return;
        }
        var ck = low;
        if (SUG_CACHE[ck]) {
          SUG_REMOTE = SUG_CACHE[ck];
          SUG_LOADING = false;
          sugPaint();
          return;
        }
        var my = ++SUG_SEQ;
        SUG_REMOTE = [];
        SUG_LOADING = true;
        sugPaint();
        post('/api/anime/onsrc/suggest', { q: q }).then(function (r) {
          if (my !== SUG_SEQ) return;                  // 晚到的旧结果不许盖新的
          if (input.value.trim() !== q) return;        // 用户已经改了词
          var items = (r && r.items) || [];
          SUG_CACHE[ck] = items;
          SUG_REMOTE = items;
          SUG_LOADING = false;
          sugPaint();
        }).catch(function () {
          if (my !== SUG_SEQ) return;
          SUG_LOADING = false;
          sugPaint();
        });
      }
      function sugRun(q, now) {
        if (SUPPRESS_AUTO) return;    /* 程序填词/搜索时抑制：保持下拉 hidden，不做自动联想 */
        q = String(q || '').trim();
        clearTimeout(SUG_T);
        if (!q) { sugHide(); return; }
        SUG_LOCAL = sugMatch(q);
        SUG_I = -1;
        sugPaint();
        if (now) { sugRemote(q); return; }
        SUG_T = setTimeout(function () { sugRemote(q); }, 160);
      }

  function bind() {
      if (sugBox) {
        /* 鼠标 pointerdown 只防 blur；选词统一在 click 执行——
           若触屏 pointerdown 就收起下拉，随后合成的 click 会穿透到下层「在线看/资源下载」切换键。 */
        sugBox.addEventListener('pointerdown', function (ev) {
          if (ev.pointerType !== 'touch') ev.preventDefault();
        });
        sugBox.addEventListener('click', function (ev) {
          var row = ev.target.closest && ev.target.closest('[data-si]');
          if (!row) return;
          ev.preventDefault();
          if (S && typeof S === 'object') S.AF_SUG_PICKED_AT = Date.now();
          sugPick(Number(row.getAttribute('data-si')));
        });
      }
      input.addEventListener('compositionstart', function () { COMPOSING = true; });
      input.addEventListener('compositionend', function () {
        COMPOSING = false;
        SUPPRESS_AUTO = false;                          /* 上屏是真实输入：恢复联想 */
        sugRun(input.value, true);                      // 上屏即查，不等 debounce
      });
      input.addEventListener('input', function (ev) {
        SUPPRESS_AUTO = false;                          /* 真实敲键：解除程序化抑制 */
        var q = input.value.trim();
        if (COMPOSING || (ev && ev.isComposing)) {
          /* 拼音阶段：只看本地池。打 `baiquan` 时远端一定 0 条，
             发过去只会拖慢两秒，还把下拉卡在「正在找…」。 */
          clearTimeout(SUG_T);
          SUG_REMOTE = []; SUG_LOADING = false; SUG_I = -1;
          if (!q) { sugHide(); return; }
          SUG_LOCAL = sugMatch(q);
          sugPaint();
          return;
        }
        sugRun(q, false);
      });
      input.addEventListener('focus', function () {
        ensurePinyin();
        sugPoolLoad();
        if (SUPPRESS_AUTO) return;                      /* 程序填词后聚焦不联想 */
        var q = input.value.trim();
        if (q) sugRun(q, false);
      });
      input.addEventListener('pointerenter', function () { ensurePinyin(); });
      input.addEventListener('blur', function () {
        setTimeout(sugHide, 120);                       // 让 mousedown 先落地
      });
      /** 联想框开着时的按键：返回 true = 已经吃掉，不许再当普通搜索。 */
      function sugKey(ev) {
        /* 输入法组合中：回车是「上屏」、Esc 是「取消候选」，都不能当成
           搜索 / 关下拉。少了这一条，用户打拼音按空格上屏就会直接搜拼音。 */
        if (ev.isComposing || COMPOSING) return false;
        if (!SUG.length || !sugBox || sugBox.hidden) return false;
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
          ev.preventDefault();
          SUG_I = (SUG_I + (ev.key === 'ArrowDown' ? 1 : -1) + SUG.length) % SUG.length;
          sugPaint();
          return true;
        }
        if (ev.key === 'Enter' && SUG_I >= 0) {
          ev.preventDefault(); ev.stopPropagation();
          sugPick(SUG_I);
          return true;
        }
        if (ev.key === 'Escape') { sugHide(); return true; }
        return false;
      }

      input.addEventListener('keydown', function (ev) {
        if (!ev.key) return;
        if (sugKey(ev)) return;
        if (ev.key !== 'Enter') return;
        if (ev.isComposing || COMPOSING) return;        // 上屏的回车不许触发搜索
        ev.preventDefault();
        ev.stopPropagation();
        sugHide();
        C.search.startSearch(input.value.trim(), 'os');
      });
      /* 输入框一出现在页面上就开始备池子（本地接口，几十毫秒）；拼音表留到空闲期预取。 */
      sugPoolLoad();
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(function () { ensurePinyin(); }, { timeout: 2500 });
      } else {
        setTimeout(function () { ensurePinyin(); }, 0);
      }
      goBtn.onclick = function () { sugHide(); C.search.startSearch(input.value.trim(), 'os'); };
  }

  return { bind: bind, hide: sugHide, suppress: suppress };
};
