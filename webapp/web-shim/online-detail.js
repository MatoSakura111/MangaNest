/** 子模块：online-detail.js（从 online-anime.js 拆分）：在线源详情 / 播放 / 切换与预热。 */
window.MHONLINE_DETAIL = function (C) {
  'use strict';
  var MHWEB = C.MHWEB, lruSet = C.lruSet, playTokens = C.playTokens, getSeason = C.getSeason, getShelf = C.getShelf,
      detailCache = C.detailCache, enabledSites = C.enabledSites, joinAbs = C.joinAbs,
      nameKey = C.nameKey, parsePlayerAaaaUrl = C.parsePlayerAaaaUrl, plainText = C.plainText,
      searchOneSite = C.searchOneSite, siteById = C.siteById;
  var DEFAULT_SOURCE = C.DEFAULT_ONSRC_SOURCE || 'girigiri';
  /* 集号解析：先剔除 1080P / 720p / 4K / HD 等清晰度标记，
     否则纯清晰度标签（GiriGiri 剧场版常见 "1080P$url"）会被误读成第 1080 集。 */
  function episodeNoFromLabel(lab) {
    var s = String(lab || '').trim();
    if (!s) return 0;
    var compact = s.replace(/[\s_\-\[\]()（）【】]/g, '');
    if (/^(?:2160|1440|1080|720|576|540|480|360|240)[pPiI]?$/.test(compact)) return 0;
    if (/^(?:8K|4K|2K|UHD|FHD|HD|SD|HDR|SDR)$/i.test(compact)) return 0;
    var t = s
      .replace(/(?:^|[^0-9A-Za-z])(?:2160|1440|1080|720|576|540|480|360|240)\s*[pPiI](?![0-9A-Za-z])/gi, ' ')
      .replace(/(?:^|[^0-9A-Za-z])(?:8K|4K|2K|UHD|FHD|HD|SD|HDR|SDR)(?![0-9A-Za-z])/gi, ' ');
    var m = /第\s*0*(\d+)\s*[集话話期回]/.exec(t);
    if (m) return Number(m[1]) || 0;
    m = /(?:^|[^0-9A-Za-z])(?:EP?|Episode)?[\s._-]*0*(\d+)(?![0-9A-Za-z])/i.exec(t);
    if (m) {
      var n = Number(m[1]) || 0;
      if (n > 0 && n < 10000) return n;
    }
    return 0;
  }
  async function onsrcDetail(sid, source) {
    var srcId = String(source || DEFAULT_SOURCE);
    var site = siteById(srcId);
    var cacheKey = srcId + ':' + sid;
    var cached = detailCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < 120000) return cached.val;

    if (srcId === 'girigiri') {
      var api = site.api || site.base;
      var r = await MHWEB.onlineBridge.request({
        url: api + '/api.php/Vod/get_detail?vod_id=' + encodeURIComponent(sid),
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (r.ok && r.text) {
        try {
          var doc = JSON.parse(r.text);
          var v = (doc && doc.info) || (doc && doc.list && doc.list[0]) || null;
          if (v) {
            var froms = String(v.vod_play_from || '').split('$$$');
            var groups = String(v.vod_play_url || '').split('$$$');
            var lines = [];
            for (var i = 0; i < groups.length; i += 1) {
              var rawEps = groups[i].split('#').filter(Boolean);
              var eps = [];
              for (var j = 0; j < rawEps.length; j += 1) {
                var idx = rawEps[j].indexOf('$');
                if (idx < 0) continue;
                var lab = rawEps[j].slice(0, idx).trim();
                var url = rawEps[j].slice(idx + 1).trim();
                if (!url) continue;
                var parsedNo = episodeNoFromLabel(lab);
                var no = parsedNo || (eps.length + 1);
                eps.push({ no: no, label: (parsedNo && lab) ? lab : ('第 ' + no + ' 集'), url: url });
              }
              if (!eps.length) continue;
              var key = (froms[i] || '').trim();
              var label = key === 'chs' ? '简中' : (key === 'cht' ? '繁中' : (key || ('线路' + (i + 1))));
              lines.push({
                key: key || ('line' + (i + 1)),
                label: label,
                name: label,
                line: i + 1,
                count: eps.length,
                eps: eps,
                vip: false,
              });
            }
            if (lines.length) {
              var out = {
                ok: true,
                sid: String(v.vod_id || sid),
                source: 'girigiri',
                title: String(v.vod_name || '').trim(),
                cover: joinAbs(site.base, v.vod_pic || ''),
                lines: lines,
              };
              lruSet(detailCache, cacheKey, { ts: Date.now(), val: out });
              return out;
            }
          }
        } catch (e) { }
      }
      return { ok: false, source: srcId, error: r.error || 'GiriGiri 暂无该番剧播放线路' };
    }

    if (srcId === 'akianime') {
      var rAki = await MHWEB.onlineBridge.request({
        url: site.base + '/bgmdetail/' + encodeURIComponent(sid) + '.html',
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (rAki.ok && rAki.text) {
        var html = rAki.text;
        var re = new RegExp('href="/bgmplay/' + sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-(\\d+)-(\\d+)\\.html"[^>]*>([\\s\\S]*?)</a>', 'gi');
        var byLine = new Map();
        var m;
        while ((m = re.exec(html)) !== null) {
          var lno = Number(m[1]) || 1;
          var eno = Number(m[2]) || 1;
          var elab = plainText(m[3]);
          if (!elab || /^\d+$/.test(elab)) elab = '第 ' + eno + ' 集';
          if (!byLine.has(lno)) byLine.set(lno, new Map());
          if (!byLine.get(lno).has(eno)) byLine.get(lno).set(eno, { no: eno, label: elab });
        }
        var akiLines = [];
        Array.from(byLine.entries()).sort(function (a, b) { return a[0] - b[0]; }).forEach(function (kv) {
          var epsArr = Array.from(kv[1].values()).sort(function (a, b) { return a.no - b.no; });
          akiLines.push({
            key: String(kv[0]),
            label: '线路' + kv[0],
            name: '线路' + kv[0],
            line: kv[0],
            count: epsArr.length,
            eps: epsArr,
            vip: false,
          });
        });
        if (akiLines.length) {
          var tm2 = html.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
          var akiOut = {
            ok: true,
            sid: String(sid),
            source: 'akianime',
            title: tm2 ? plainText(tm2[1]) : '',
            cover: '',
            lines: akiLines,
          };
          lruSet(detailCache, cacheKey, { ts: Date.now(), val: akiOut });
          return akiOut;
        }
      }
      return { ok: false, source: srcId, error: rAki.error || 'AkiAnime 暂无播放线路' };
    }

    if (srcId === 'anime7') {
      var rA7 = await MHWEB.onlineBridge.request({
        url: site.base + '/vod-detail/' + encodeURIComponent(sid) + '/',
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (rA7.ok && rA7.text) {
        var h7 = rA7.text;
        var re7 = /href="\/vod-play\/(\d+)-(\d+)-(\d+)\/"[^>]*>\s*([^<]{0,24}?)\s*</gi;
        var by7 = new Map();
        var m7;
        while ((m7 = re7.exec(h7)) !== null) {
          if (m7[1] !== String(sid)) continue;
          var l7 = Number(m7[2]) || 1;
          var e7 = Number(m7[3]) || 1;
          var lab7 = plainText(m7[4]) || ('第 ' + e7 + ' 集');
          if (!by7.has(l7)) by7.set(l7, new Map());
          if (!by7.get(l7).has(e7)) by7.get(l7).set(e7, { no: e7, label: lab7 });
        }
        var a7Lines = [];
        Array.from(by7.entries()).sort(function (a, b) { return a[0] - b[0]; }).forEach(function (kv) {
          var epsArr = Array.from(kv[1].values()).sort(function (a, b) { return a.no - b.no; });
          a7Lines.push({
            key: String(kv[0]),
            label: '线路' + kv[0],
            name: '线路' + kv[0],
            line: kv[0],
            count: epsArr.length,
            eps: epsArr,
            vip: false,
          });
        });
        if (a7Lines.length) {
          var t7m = h7.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          var t7 = t7m ? plainText(t7m[1]).replace(/\s*[-—|]\s*详情页.*$/, '').replace(/\s*[-—|]\s*Anime7.*$/, '').replace(/^[《\s]+|[》\s]+$/g, '') : '';
          var a7Out = { ok: true, sid: String(sid), source: 'anime7', title: t7, cover: '', lines: a7Lines };
          lruSet(detailCache, cacheKey, { ts: Date.now(), val: a7Out });
          return a7Out;
        }
      }
      return { ok: false, source: srcId, error: rA7.error || 'Anime7 暂无播放线路' };
    }

    if (srcId === 'mxdm') {
      var rMx = await MHWEB.onlineBridge.request({
        url: site.base + '/detail/' + encodeURIComponent(sid) + '/',
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (rMx.ok && rMx.text) {
        var hMx = rMx.text;
        var reMx = new RegExp('href="/play/' + sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-(\\d+)-(\\d+)/"[^>]*>([\\s\\S]*?)</a>', 'gi');
        var byMx = new Map();
        var mMx;
        while ((mMx = reMx.exec(hMx)) !== null) {
          var lMx = Number(mMx[1]) || 1;
          var eMx = Number(mMx[2]) || 1;
          var labMx = plainText(mMx[3]);
          if (!labMx || /^\d+$/.test(labMx)) labMx = '第 ' + eMx + ' 集';
          if (!byMx.has(lMx)) byMx.set(lMx, new Map());
          if (!byMx.get(lMx).has(eMx)) byMx.get(lMx).set(eMx, { no: eMx, label: labMx });
        }
        var mxLines = [];
        Array.from(byMx.entries()).sort(function (a, b) { return a[0] - b[0]; }).forEach(function (kv) {
          var epsArr = Array.from(kv[1].values()).sort(function (a, b) { return a.no - b.no; });
          mxLines.push({
            key: String(kv[0]),
            label: '线路' + kv[0],
            name: '线路' + kv[0],
            line: kv[0],
            count: epsArr.length,
            eps: epsArr,
            vip: false,
          });
        });
        if (mxLines.length) {
          var tMxM = hMx.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || hMx.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          var tMx = tMxM ? plainText(tMxM[1]).replace(/\s*[-—|]\s*MX动漫.*$/, '') : '';
          var mxOut = { ok: true, sid: String(sid), source: 'mxdm', title: tMx, cover: '', lines: mxLines };
          lruSet(detailCache, cacheKey, { ts: Date.now(), val: mxOut });
          return mxOut;
        }
      }
      return { ok: false, source: srcId, error: rMx.error || 'MX动漫 暂无播放线路' };
    }

    if (srcId === 'age') {
      var rAge = await MHWEB.onlineBridge.request({
        url: site.base + '/detail/' + encodeURIComponent(sid),
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (rAge.ok && rAge.text) {
        var hAge = rAge.text;
        var labels = {};
        var reNav = /data-bs-target="#playlist-source-([a-z0-9]+)"[^>]*>([^<]*)</gi;
        var mn;
        while ((mn = reNav.exec(hAge)) !== null) {
          if (!labels[mn[1]]) labels[mn[1]] = plainText(mn[2]);
        }
        var panes = [];
        var rePane = /id="playlist-source-([a-z0-9]+)"/gi;
        var mp;
        while ((mp = rePane.exec(hAge)) !== null) {
          panes.push({ pos: mp.index, key: mp[1] });
        }
        var vipSet = {};
        var vipList = Array.isArray(site && site.vip_lines) ? site.vip_lines : [];
        for (var vi = 0; vi < vipList.length; vi += 1) vipSet[vipList[vi]] = 1;
        var ageLines = [];
        for (var pi = 0; pi < panes.length; pi += 1) {
          var end = pi + 1 < panes.length ? panes[pi + 1].pos : hAge.length;
          var blk = hAge.slice(panes[pi].pos, end);
          var reEp = /href="(\/play\/(\d+)\/(\d+)\/(\d+))"[^>]*>([^<]*)</gi;
          var epsAge = [];
          var lineNo = 0;
          var me;
          while ((me = reEp.exec(blk)) !== null) {
            if (!lineNo) lineNo = Number(me[3]) || 0;
            var enoAge = Number(me[4]) || 0;
            var labAge = plainText(me[5]) || ('第 ' + enoAge + ' 集');
            epsAge.push({ no: enoAge, label: labAge });
          }
          if (!epsAge.length) continue;
          var pkey = panes[pi].key;
          var plab = labels[pkey] || pkey;
          ageLines.push({
            key: pkey,
            label: plab,
            name: plab,
            line: lineNo,
            count: epsAge.length,
            eps: epsAge,
            vip: !!vipSet[pkey],
          });
        }
        if (ageLines.length) {
          var tAgeM = hAge.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          var tAge = tAgeM ? plainText(tAgeM[1]).replace(/\s*-\s*AGE动漫\s*$/, '') : '';
          var ageOut = { ok: true, sid: String(sid), source: 'age', title: tAge, cover: '', lines: ageLines };
          lruSet(detailCache, cacheKey, { ts: Date.now(), val: ageOut });
          return ageOut;
        }
      }
      return { ok: false, source: srcId, error: rAge.error || 'AGE 暂无播放线路' };
    }

    return { ok: false, source: srcId, error: '未知在线源：' + srcId };
  }

  async function onsrcPlay(sid, line, ep, source) {
    var srcId = String(source || DEFAULT_SOURCE);
    var site = siteById(srcId);
    var det = await onsrcDetail(sid, srcId);
    if (!det.ok) return det;
    var ln = (det.lines || []).find(function (x) { return Number(x.line) === Number(line); })
      || (det.lines || []).find(function (x) { return !x.vip; })
      || (det.lines && det.lines[0]);
    if (!ln) return { ok: false, source: srcId, error: '没有可用播放线路' };
    var epObj = (ln.eps || []).find(function (x) { return Number(x.no) === Number(ep); }) || (ln.eps && ln.eps[0]);
    if (!epObj) return { ok: false, source: srcId, error: '找不到该集播放地址' };

    var streamUrl = epObj.url || '';
    var referer = site.base + '/';
    if (!streamUrl && srcId === 'akianime') {
      var prAki = await MHWEB.onlineBridge.request({
        url: site.base + '/bgmplay/' + encodeURIComponent(sid) + '-' + ln.line + '-' + epObj.no + '.html',
        method: 'GET',
        cache: false,
        headers: { Referer: site.base + '/bgmdetail/' + encodeURIComponent(sid) + '.html' },
      });
      if (prAki.ok && prAki.text) streamUrl = parsePlayerAaaaUrl(prAki.text);
    } else if (!streamUrl && srcId === 'anime7') {
      var prA7 = await MHWEB.onlineBridge.request({
        url: site.base + '/vod-play/' + encodeURIComponent(sid) + '-' + ln.line + '-' + epObj.no + '/',
        method: 'GET',
        cache: false,
        headers: { Referer: site.base + '/' },
      });
      if (prA7.ok && prA7.text) streamUrl = parsePlayerAaaaUrl(prA7.text);
    } else if (!streamUrl && srcId === 'mxdm') {
      var prMx = await MHWEB.onlineBridge.request({
        url: site.base + '/play/' + encodeURIComponent(sid) + '-' + ln.line + '-' + epObj.no + '/',
        method: 'GET',
        cache: false,
        headers: { Referer: site.base + '/' },
      });
      if (prMx.ok && prMx.text) {
        var mxUnesc = prMx.text.replace(/\\\//g, '/');
        var mmx = mxUnesc.match(/https?:\/\/[^"'<>\\ ]+\.m3u8[^"'<>\\ ]*/i);
        if (mmx) streamUrl = mmx[0].replace(/&amp;/g, '&');
      }
    } else if (!streamUrl && srcId === 'age') {
      var prAge = await MHWEB.onlineBridge.request({
        url: site.base + '/play/' + encodeURIComponent(sid) + '/' + ln.line + '/' + epObj.no,
        method: 'GET',
        cache: false,
        headers: { Referer: site.base + '/' },
      });
      if (prAge.ok && prAge.text) {
        var ifm = prAge.text.match(/<iframe[^>]+id="iframeForVideo"[^>]+src="([^"]+)"/i);
        if (ifm) {
          var jxUrl = joinAbs(site.base, ifm[1].replace(/&amp;/g, '&'));
          var jx = await MHWEB.onlineBridge.request({
            url: jxUrl,
            method: 'GET',
            cache: false,
            headers: { Referer: site.base + '/' },
          });
          if (jx.ok && jx.text) {
            var vm = jx.text.match(/var\s+Vurl\s*=\s*['"]([^'"]+)['"]/i);
            if (vm && /^https?:\/\//i.test(vm[1].trim())) streamUrl = vm[1].trim();
          }
        }
      }
    }

    if (!streamUrl) return { ok: false, source: srcId, error: '该集播放地址解析失败' };

    var token = 'tok_' + (C.tokenSeq++) + '_' + Date.now();
    var epLab = epObj.label || ('第' + ep + '集');
    lruSet(playTokens, token, {
      url: streamUrl,
      referer: referer,
      animeName: det.title || '',
      epLabel: epLab,
      title: (det.title || '在线播放') + ' · ' + epLab,
      source: srcId,
    });
    return {
      ok: true,
      token: token,
      url: streamUrl,
      referer: referer,
      source: srcId,
      sid: String(sid),
      line: ln.line,
      ep: epObj.no,
    };
  }

  function scoreCandidate(item, targetTitle) {
    var a = nameKey(item && item.title);
    var b = nameKey(targetTitle);
    if (!a || !b) return 0;
    if (a === b) return 100;
    if (a.indexOf(b) >= 0 || b.indexOf(a) >= 0) return 75;
    var norm = function (x) { return x.replace(/[\s\-·:：～~（()）《》「」]/g, ''); };
    var na = norm(a), nb = norm(b);
    if (na && nb && (na === nb || na.indexOf(nb) >= 0 || nb.indexOf(na) >= 0)) return 65;
    /* 词序/后缀差异也算命中：「电锯人 蕾塞篇」vs「剧场版 链锯人 蕾塞篇」、
       「链锯人 剧场版：蕾塞篇」——只认逐字包含的话，这些源会被 score<=0 直接踢出比赛，
       只剩标题恰好一字不差的那一家（实测只剩 AGE，它播放线路又不稳）。 */
    if (na && nb) {
      var set = {}, n = 0;
      for (var i = 0; i < na.length; i++) if (!set[na[i]]) { set[na[i]] = 1; n += 1; }
      var hit = 0, m = 0;
      for (var j = 0; j < nb.length; j++) {
        if (set[nb[j]]) { hit += 1; set[nb[j]] = 0; m += 1; }
        else if (nb[j] in set) { /* 重复字符不再计 */ }
      }
      /* m = b 的去重字符数；hit = 两标题共有的去重字符数 */
      if (n >= 2 && m >= 2 && hit / Math.min(n, m) >= 0.7) return 55;
    }
    return 0;
  }

  async function onsrcPrepare(req, cfg) {
    req = req || {};
    var q = String(req.q || '').trim();
    var hintSrc = String(req.source || '').trim();
    var hintSid = String(req.sid || '').trim();
    var exclude = String(req.exclude || '').trim();

    if (hintSrc && hintSid && hintSrc !== exclude) {
      var hdet = await onsrcDetail(hintSid, hintSrc);
      if (hdet && hdet.ok && hdet.lines && hdet.lines.length) {
        return Object.assign({}, hdet, { cover: req.cover || hdet.cover || '' });
      }
    }
    if (!q) return { ok: false, error: '没给要搜的番名' };

    var candidates = enabledSites(cfg, exclude);
    if (!candidates.length) return { ok: false, code: 'onsrc_closed', error: '没有可用的在线源' };

    /* 并发比赛，但不是「谁先回谁赢」：先确认第一集真能解析出播放地址，再按站点优先级
       收胜者（GiriGiri 最高）。AGE 的详情回得快，但它的线路不稳/播放页加密 —— 以前
       首个有效详情就直接选它，用户看到的就是「一上来先连 AGE，手动换 GiriGiri 才播得动」。
       拿到 GiriGiri 立刻收工；拿到低优先级源则多等一小会儿让高优先级源赶上来。 */
    return new Promise(function (resolve) {
      var settled = false;
      var remaining = candidates.length;
      var best = null;
      var settleT = 0;
      var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      function finish() {
        if (settled) return;
        settled = true;
        if (settleT) { clearTimeout(settleT); settleT = 0; }
        if (ac) { try { ac.abort(); } catch (e) { } }
        resolve(best ? best.res : { ok: false, error: '所有在线源都没找到该番剧的可用线路' });
      }
      function consider(tier, res) {
        if (settled || !res) return;
        if (!best || tier < best.tier) best = { tier: tier, res: res };
        if (tier === 0) { finish(); return; }
        if (!settleT) settleT = setTimeout(finish, 1200);
      }
      candidates.forEach(function (c) {
        var s = siteById(c.id);
        var tier = Number(c.tier);
        if (!isFinite(tier)) tier = 9;
        searchOneSite(s, q)
          .then(function (sr) {
            if (settled || !sr || !sr.ok || !sr.items || !sr.items.length) return null;
            var bestItem = sr.items.slice().sort(function (a, b) {
              return scoreCandidate(b, q) - scoreCandidate(a, q);
            })[0];
            if (!bestItem || !bestItem.sid || scoreCandidate(bestItem, q) <= 0) return null;
            return onsrcDetail(bestItem.sid, s.id).then(function (det) {
              if (!det || !det.ok || !det.lines || !det.lines.length) return null;
              var ln = det.lines.filter(function (x) { return !x.vip; })[0] || det.lines[0];
              var ep0 = (ln && ln.eps && ln.eps.length && ln.eps[0].no) ? ln.eps[0].no : 1;
              return onsrcPlay(bestItem.sid, ln ? ln.line : 1, ep0, s.id).then(function (pl) {
                if (!pl || !pl.ok) return null;
                return Object.assign({}, det, {
                  cover: req.cover || det.cover || bestItem.cover || '',
                  year: bestItem.year || req.year || '',
                  kind: bestItem.kind || '',
                  status: bestItem.status || '',
                  desc: bestItem.desc || '',
                });
              }).catch(function () { return null; });
            });
          })
          .catch(function () { return null; })
          .then(function (res) {
            consider(tier, res);
            remaining -= 1;
            if (remaining <= 0 && !settled) finish();
          });
      });
    });
  }

  async function onsrcSwitch(req, cfg, manual) {
    req = req || {};
    var ep = Number(req.ep) || 1;
    var q = String(req.title || req.q || '').trim();
    var wantSrc = String(req.source || '').trim();
    var fromSrc = String(req.from || (!manual ? req.source : '') || '').trim();
    var candidates = manual && wantSrc
      ? [siteById(wantSrc)]
      : enabledSites(cfg, fromSrc).map(function (x) { return siteById(x.id); });
    for (var i = 0; i < candidates.length; i += 1) {
      var s = candidates[i];
      var sid = (req.sid && s.id === wantSrc) ? String(req.sid) : '';
      if (!sid && q) {
        var sr = await searchOneSite(s, q);
        if (!sr.ok || !sr.items || !sr.items.length) continue;
        var best = sr.items.slice().sort(function (a, b) {
          return scoreCandidate(b, q) - scoreCandidate(a, q);
        })[0];
        sid = best && best.sid ? best.sid : '';
      }
      if (!sid) continue;
      var det = await onsrcDetail(sid, s.id);
      if (!det || !det.ok || !det.lines || !det.lines.length) continue;
      var pl = await onsrcPlay(sid, req.line || 0, ep, s.id);
      if (pl && pl.ok) {
        return Object.assign({}, pl, {
          lines: det.lines,
          cur: pl.line,
          label: s.label,
          title: det.title || q,
        }, manual ? { manual: true } : { auto: true });
      }
    }
    return { ok: false, error: manual ? '该源暂无可播线路' : '所有在线源都没找到能播的线路' };
  }

  async function onsrcOpen(token, title, start) {
    var rec = playTokens.get(String(token || ''));
    if (!rec) return { ok: false, error: '播放令牌已过期，请重新点击剧集' };
    var res = await MHWEB.playerSurface.open({
      url: rec.url,
      referer: rec.referer || '',
      title: title || rec.title,
      start: Number(start) || 0,
      kind: 'url',
    });
    if (res && res.ok && rec.animeName && rec.epLabel) {
      try {
        var ao = await MHWEB.idb.get('kv', 'anime_online');
        if (ao && ao.items && typeof ao.items === 'object') {
          var k = String(rec.animeName).replace(/\s*\[bgm-\d+\]\s*$/i, '').trim().toLowerCase()
            .replace(/[\s！!·・:：\-—_~～]+$/, '');
          if (ao.items[k]) {
            ao.items[k].seen = rec.epLabel;
            ao.items[k].ts = Math.floor(Date.now() / 1000);
            await MHWEB.idb.set('kv', 'anime_online', ao);
          }
        }
      } catch (e) { }
    }
    return Object.assign({}, res || { ok: false }, { embedded: true, used: '内嵌播放器' });
  }

  function prewarm() {
    getSeason(false).catch(function () { });
    getShelf(false).catch(function () { });
  }
  return { onsrcDetail: onsrcDetail, onsrcPlay: onsrcPlay, scoreCandidate: scoreCandidate, onsrcPrepare: onsrcPrepare, onsrcSwitch: onsrcSwitch, onsrcOpen: onsrcOpen, prewarm: prewarm };
};
