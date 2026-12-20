/** 子模块：online-onsrc.js（从 online-anime.js 拆分）：在线源站点配置 / 搜索与选集解析。 */
window.MHONLINE_ONSRC = function (C) {
  'use strict';
  var ONSRC_SITES = C.ONSRC_SITES, MHWEB = C.MHWEB, lruSet = C.lruSet;
  var DEFAULT_SOURCE = C.DEFAULT_ONSRC_SOURCE || (ONSRC_SITES[0] && ONSRC_SITES[0].id) || 'girigiri';
  function getOnsrcSources(cfg) {
    cfg = cfg || {};
    var cur = cfg.animeOnsrcSource || DEFAULT_SOURCE;
    var globalOff = cfg.animeOnsrcEnabled === false;
    var srcFlags = (cfg.animeOnsrcSources && typeof cfg.animeOnsrcSources === 'object') ? cfg.animeOnsrcSources : {};
    var disabled = new Set(Array.isArray(cfg.animeOnsrcDisabled) ? cfg.animeOnsrcDisabled : []);
    var order = Array.isArray(cfg.animeOnsrcOrder) && cfg.animeOnsrcOrder.length
      ? cfg.animeOnsrcOrder
      : ONSRC_SITES.map(function (s) { return s.id; });
    var list = ONSRC_SITES.map(function (s, idx) {
      var pos = order.indexOf(s.id);
      var en = !globalOff && !disabled.has(s.id) && srcFlags[s.id] !== false;
      return {
        id: s.id,
        label: s.label,
        icon: s.icon,
        enabled: en,
        order: pos >= 0 ? pos : (Number(s.order) >= 0 ? Number(s.order) : idx),
        tier: s.tier,
        base: s.base,
        api: s.api,
        quality: { ok: 0, fail: 0, score: 100 },
      };
    });
    var ranked = list.slice().sort(function (a, b) { return a.order - b.order; }).map(function (x) { return x.id; });
    return { ok: true, default: DEFAULT_SOURCE, current: cur, ranked: ranked, sources: list };
  }

  function firstInt(s) {
    var m = String(s || '').match(/\d+/);
    return m ? Number(m[0]) : 0;
  }

  function joinAbs(base, u) {
    var s = String(u || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (s.indexOf('//') === 0) return 'https:' + s;
    if (s[0] === '/') return base.replace(/\/+$/, '') + s;
    return base.replace(/\/+$/, '') + '/' + s.replace(/^\.\//, '');
  }

  function siteById(id) {
    for (var i = 0; i < ONSRC_SITES.length; i += 1) {
      if (ONSRC_SITES[i].id === id) return ONSRC_SITES[i];
    }
    return ONSRC_SITES[0];
  }

  var detailCache = new Map();
  var searchCache = new Map();

  function plainText(s) {
    return String(s || '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .trim();
  }

  function nameKey(q) {
    return String(q || '').trim().split(/\s+/).join(' ').toLowerCase();
  }

  function searchVariants(q) {
    var raw = String(q || '').trim();
    if (!raw) return [];
    var s = raw
      .replace(/[～~〜][^～~〜]*[～~〜]/g, ' ')
      .replace(/第[0-9一二三四五六七八九十]+[季期部作]/g, ' ')
      .replace(/\s+[1-9]\s*$/g, ' ')
      .replace(/(剧场版|劇場版|完结篇|完結篇|最终季|OVA|OAD|TV版|动画版)/g, ' ')
      .replace(/[（(][^）)]*[）)]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s\-·:：～~]+|[\s\-·:：～~]+$/g, '');
    var out = [raw];
    if (s && s !== raw) out.push(s);
    var head = s.split(/[ 　/·:：]/)[0].trim();
    if (head.length >= 2 && out.indexOf(head) < 0) out.push(head);
    return out.slice(0, 3);
  }

  function decodeA7PlayUrl(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) {
      if (/\.(?:m3u8|mp4)(?:[?#]|$)/i.test(s) || s.toLowerCase().indexOf('m3u8') >= 0) return s;
      return '';
    }
    try {
      var padded = s;
      while (padded.length % 4 !== 0) padded += '=';
      var bin = atob(padded);
      var got = decodeURIComponent(bin);
      if (/^https?:\/\//i.test(got) && (got.toLowerCase().indexOf('m3u8') >= 0 || /\.mp4(?:[?#]|$)/i.test(got))) return got;
    } catch (e) { }
    return '';
  }

  function parsePlayerAaaaUrl(html) {
    var m = String(html || '').match(/player_aa\w*\s*=\s*(\{[\s\S]*?\})\s*(?:<\/script>|;)/i);
    if (!m) return '';
    try {
      var obj = JSON.parse(m[1]);
      return decodeA7PlayUrl(obj.url || '');
    } catch (e) {
      return '';
    }
  }

  function enabledSites(cfg, exclude) {
    var info = getOnsrcSources(cfg || {});
    var ex = String(exclude || '').trim();
    var byId = {};
    info.sources.forEach(function (s) { byId[s.id] = s; });
    return info.ranked
      .map(function (id) { return byId[id]; })
      .filter(function (s) { return s && s.enabled && s.id !== ex; });
  }

  async function searchSiteOnce(site, kw) {
    var srcId = site.id;
    if (srcId === 'girigiri') {
      var api = site.api || site.base;
      var r = await MHWEB.onlineBridge.request({
        url: api + '/api.php/Vod/get_list?offset=0&limit=24&vod_name=' + encodeURIComponent(kw),
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (!r.ok || !r.text) return { ok: false, items: [], error: r.error || 'GiriGiri 搜索失败' };
      try {
        var doc = JSON.parse(r.text);
        var rows = (doc && doc.info && Array.isArray(doc.info.rows)) ? doc.info.rows : (Array.isArray(doc && doc.list) ? doc.list : []);
        var list = rows.map(function (v) {
          return {
            sid: String(v.vod_id || ''),
            title: String(v.vod_name || '').trim(),
            cover: joinAbs(site.base, v.vod_pic || ''),
            year: String(v.vod_year || ''),
            kind: String(v.vod_class || v.type_name || '动画'),
            status: String(v.vod_remarks || ''),
            eps: 0,
            desc: plainText(v.vod_blurb || v.vod_content || '').slice(0, 160),
            source: 'girigiri',
          };
        }).filter(function (x) { return !!x.sid; });
        return { ok: true, items: list };
      } catch (e) {
        return { ok: false, items: [], error: 'GiriGiri 返回格式异常' };
      }
    }

    if (srcId === 'akianime') {
      var rAki = await MHWEB.onlineBridge.request({
        url: site.base + '/bgmsearch/-------------.html?wd=' + encodeURIComponent(kw),
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (!rAki.ok || !rAki.text) return { ok: false, items: [], error: rAki.error || 'AkiAnime 搜索失败' };
      var cards = rAki.text.split('<div class="vod-detail style-detail').slice(1);
      var akiItems = [];
      for (var i = 0; i < cards.length; i += 1) {
        var c = cards[i].slice(0, 10000);
        var sm = c.match(/href="\/bgmdetail\/([A-Za-z0-9]+)\.html"/);
        if (!sm) continue;
        var tm = c.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
        var cm = c.match(/data-src="([^"]+)"/);
        akiItems.push({
          sid: sm[1],
          title: tm ? plainText(tm[1]) : sm[1],
          cover: cm ? joinAbs(site.base, cm[1].replace(/&amp;/g, '&')) : '',
          year: '',
          kind: '动画',
          status: '',
          eps: 0,
          desc: '',
          source: 'akianime',
        });
      }
      return { ok: true, items: akiItems };
    }

    if (srcId === 'anime7') {
      var rA7 = await MHWEB.onlineBridge.request({
        url: site.base + '/vod-search/?wd=' + encodeURIComponent(kw),
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (!rA7.ok || !rA7.text) return { ok: false, items: [], error: rA7.error || 'Anime7 搜索失败' };
      var a7Items = [];
      var a7Seen = {};
      var pushA7 = function (sid, title, cover) {
        if (!sid || a7Seen[sid]) return;
        a7Seen[sid] = 1;
        a7Items.push({
          sid: sid,
          title: plainText(title),
          cover: cover ? joinAbs(site.base, cover.replace(/&amp;/g, '&')) : '',
          year: '',
          kind: '动画',
          status: '',
          eps: 0,
          desc: '',
          source: 'anime7',
        });
      };
      var reA7a = /<a class="hl-item-thumb[^"]*"\s+href="\/vod-detail\/(\d+)\/"\s+title="([^"]*)"[^>]*data-original="([^"]*)"/gi;
      var m7;
      while ((m7 = reA7a.exec(rA7.text)) !== null) pushA7(m7[1], m7[2], m7[3]);
      var reA7b = /href="\/vod-detail\/(\d+)\/"\s+title="([^"]*)"[^>]*data-original="([^"]*)"/gi;
      while ((m7 = reA7b.exec(rA7.text)) !== null) pushA7(m7[1], m7[2], m7[3]);
      return { ok: true, items: a7Items };
    }

    if (srcId === 'mxdm') {
      var rMx = await MHWEB.onlineBridge.request({
        url: site.base + '/search/?wd=' + encodeURIComponent(kw),
        method: 'GET',
        headers: { Referer: site.base + '/' },
      });
      if (!rMx.ok || !rMx.text) return { ok: false, items: [], error: rMx.error || 'MX动漫 搜索失败' };
      var mxItems = [];
      var mxSeen = {};
      var reMx = /href="\/detail\/(\d+)\/"\s+title="([^"]*)"[^>]*>[\s\S]*?data-original="([^"]*)"/gi;
      var mm;
      while ((mm = reMx.exec(rMx.text)) !== null) {
        if (mxSeen[mm[1]]) continue;
        mxSeen[mm[1]] = 1;
        mxItems.push({
          sid: mm[1],
          title: plainText(mm[2]),
          cover: mm[3] ? joinAbs(site.base, mm[3].replace(/&amp;/g, '&')) : '',
          year: '',
          kind: '动画',
          status: '',
          eps: 0,
          desc: '',
          source: 'mxdm',
        });
      }
      return { ok: true, items: mxItems };
    }

    if (srcId === 'age') {
      var rAge = await MHWEB.onlineBridge.request({
        url: site.base + '/search?query=' + encodeURIComponent(kw),
        method: 'GET',
        headers: {},
      });
      if (!rAge.ok || !rAge.text) return { ok: false, items: [], error: rAge.error || 'AGE 搜索失败' };
      var ageCards = rAge.text.split('class="card cata_video_item').slice(1);
      var ageItems = [];
      for (var ai = 0; ai < ageCards.length; ai += 1) {
        var block = ageCards[ai].slice(0, 6000);
        var asid = block.match(/\/detail\/(\d+)/);
        var atitle = block.match(/<h5 class="card-title">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);
        if (!asid || !atitle) continue;
        var acov = block.match(/data-original="([^"]+)"/);
        var astat = block.match(/class="video_play_status[^"]*"[^>]*>([\s\S]*?)</i);
        var statusTxt = astat ? plainText(astat[1]) : '';
        var epsM = statusTxt.match(/第\s*(\d+)\s*[集话]/);
        ageItems.push({
          sid: asid[1],
          title: plainText(atitle[1]),
          cover: acov ? joinAbs(site.base, acov[1].replace(/&amp;/g, '&')) : '',
          year: '',
          kind: '动画',
          status: statusTxt,
          eps: epsM ? Number(epsM[1]) : 0,
          desc: '',
          source: 'age',
        });
      }
      return { ok: true, items: ageItems };
    }

    return { ok: false, items: [], error: '未知在线源：' + srcId };
  }

  async function searchOneSite(site, kw) {
    var ck = site.id + '|' + nameKey(kw);
    var hit = searchCache.get(ck);
    if (hit && (Date.now() - hit.ts) < 180000) return hit.val;

    var vars = searchVariants(kw);
    var lastErr = '';
    for (var i = 0; i < vars.length; i += 1) {
      var r = await searchSiteOnce(site, vars[i]);
      if (r.ok && r.items && r.items.length) {
        var okVal = { ok: true, source: site.id, items: r.items };
        lruSet(searchCache, ck, { ts: Date.now(), val: okVal });
        return okVal;
      }
      if (!r.ok && i === 0) {
        return { ok: false, source: site.id, items: [], error: r.error || (site.label + ' 没连上') };
      }
      if (r.error) lastErr = r.error;
    }
    var emptyVal = { ok: true, source: site.id, items: [], error: lastErr || undefined };
    lruSet(searchCache, ck, { ts: Date.now(), val: emptyVal });
    return emptyVal;
  }

  async function onsrcSearch(q, source, cfg) {
    var kw = String(q || '').trim();
    var want = String(source || '').trim();
    if (!kw) return { ok: true, source: want, items: [] };

    if (want) {
      return searchOneSite(siteById(want), kw);
    }

    var list = enabledSites(cfg);
    if (!list.length) return { ok: false, code: 'onsrc_closed', items: [], error: '在线源已关闭' };

    var results = await Promise.all(list.map(function (s) {
      return searchOneSite(siteById(s.id), kw).catch(function () {
        return { ok: false, source: s.id, items: [] };
      });
    }));

    var out = [];
    var seen = new Map();
    for (var i = 0; i < results.length; i += 1) {
      var r = results[i];
      if (!r || !Array.isArray(r.items)) continue;
      for (var j = 0; j < r.items.length; j += 1) {
        var it = r.items[j];
        var k = nameKey(it.title);
        if (!k) continue;
        if (!seen.has(k)) {
          var copy = Object.assign({}, it, { source: r.source, sources: [r.source] });
          seen.set(k, out.length);
          out.push(copy);
        } else {
          var existing = out[seen.get(k)];
          if (existing.sources.indexOf(r.source) < 0) existing.sources.push(r.source);
        }
      }
    }
    return { ok: true, source: '', items: out, total: out.length };
  }
  return { getOnsrcSources: getOnsrcSources, firstInt: firstInt, joinAbs: joinAbs, siteById: siteById, detailCache: detailCache, searchCache: searchCache, plainText: plainText, nameKey: nameKey, searchVariants: searchVariants, decodeA7PlayUrl: decodeA7PlayUrl, parsePlayerAaaaUrl: parsePlayerAaaaUrl, enabledSites: enabledSites, searchSiteOnce: searchSiteOnce, searchOneSite: searchOneSite, onsrcSearch: onsrcSearch };
};
