/** 子模块：mhvapi_routes_g4.js（从 virtual-api.js 拆分）：动画弹幕/封面/发现/在线源/增强/资源。 */
window.MHVAPI_ROUTES_G4 = function (C) {
  'use strict';
  var root = C.root, MHWEB = C.MHWEB, saveConfig = C.saveConfig, jsonResp = C.jsonResp, blobResp = C.blobResp, parseJsonBody = C.parseJsonBody, animeNameKey = C.animeNameKey, animePathKey = C.animePathKey, loadAnimeOnline = C.loadAnimeOnline, saveAnimeOnline = C.saveAnimeOnline, animeOnlineCard = C.animeOnlineCard, isWebPath = C.isWebPath, animeHideKey = C.animeHideKey, loadAnimeHideMap = C.loadAnimeHideMap, saveAnimeHideMap = C.saveAnimeHideMap, sortedHideNums = C.sortedHideNums;
  return async function (m, pathname, q, rawBody, cfg) {
    if (pathname === '/api/anime/danmaku') {
      var dmTitle = String(q.get('title') || '').replace(/\s*[·\-–]\s*(?:S\d+E\d+|第\s*\d+\s*[话話集]|EP?\s*\d+).*$/i, '').replace(/\s*\[bgm-\d+\]\s*$/i, '').trim();
      var dmEp = Math.max(1, Number(q.get('ep')) || 1);
      var dmPrefer = String(q.get('prefer') || 'auto').trim().toLowerCase();
      var dmSid = Math.max(0, Number(q.get('sid')) || 0);
      var dmSrc = String(q.get('source') || '').trim().toLowerCase();
      if (!dmTitle) return jsonResp({ ok: false, error: '缺少番名参数' });
      if (!MHWEB._dmCache) MHWEB._dmCache = new Map();
      /* 缓存键必须带「记住的源/sid」：同一番同一集，带 sid 直达与不带 sid 的聚合结果不同，
         只按 title#ep#prefer 缓存会让先到的聚合结果把后面带 sid 的直达请求挡住。 */
      var dmCacheKey = dmTitle.toLowerCase() + '#' + dmEp + '#' + dmPrefer + '#' + dmSrc + ':' + dmSid;
      if (q.get('force') !== '1' && MHWEB._dmCache.has(dmCacheKey)) {
        return jsonResp(MHWEB._dmCache.get(dmCacheKey));
      }
      var allDm = [];
      var dmSrcs = [];
      var proxyFetchText = async function (u, ref) {
        var qs = '/api/proxy?u=' + encodeURIComponent(u) + (ref ? ('&r=' + encodeURIComponent(ref)) : '');
        var r = await fetch(qs);
        if (!r.ok) return '';
        return r.text();
      };
      var dmNorm = function (s) {
        return String(s || '').toLowerCase().replace(/[\s!！?？:：·\-～~,，.。「」《》【】()（）]/g, '');
      };
      var dmStripSeason = function (s) {
        return String(s || '').replace(/\s*(?:第\s*[一二三四五六七八九十\d]+\s*[季期部]|season\s*\d+|\(第\d+期\)|[ⅡⅢ]).*$/i, '').trim();
      };
      var dmBase = dmStripSeason(dmTitle) || dmTitle;
      /* 静态预烤弹幕优先：/prebaked/danmaku/ 是 Pages 静态文件（不限量、CDN、0 函数调用）。
         构建时在本机（B站不封）烤好，网页端直接取；桌面端读同一份本地文件。 */
      var dmStaticLookup = async function (title) {
        try {
          if (!MHWEB._dmStaticIdx) {
            MHWEB._dmStaticIdx = fetch('/prebaked/danmaku/index.json')
              .then(function (r) { return r.ok ? r.json() : null; })
              .catch(function () { return null; });
          }
          var idx = await MHWEB._dmStaticIdx;
          if (!idx || !idx.alias) return null;
          var file = idx.alias[dmNorm(title)] || idx.alias[dmNorm(dmStripSeason(title))];
          if (!file) return null;
          if (!MHWEB._dmStaticFiles) MHWEB._dmStaticFiles = new Map();
          var fp = MHWEB._dmStaticFiles.get(file);
          if (!fp) {
            fp = fetch('/prebaked/danmaku/' + encodeURIComponent(file))
              .then(function (r) { return r.ok ? r.json() : null; })
              .catch(function () { return null; });
            MHWEB._dmStaticFiles.set(file, fp);
          }
          var doc = await fp;
          if (!doc) return null;
          /* v3 起每个番带 `pools`（按源分桶）：默认源=auto 用合并池，指定某家源就取那家的池；
             旧版只有合并池，来源与偏好不一致时只能回退网络。 */
          var useEps = doc.eps, rawSrc = String(doc.src || ''), useSid = doc.sid;
          if (doc.pools && typeof doc.pools === 'object') {
            if (dmPrefer !== 'auto' && dmPrefer) {
              var pool = doc.pools[dmPrefer];
              if (!pool || !pool.eps) return null;
              useEps = pool.eps; rawSrc = dmPrefer; useSid = pool.sid;
            } else {
              /* v3 不再存合并 eps：auto 按优先级取第一个有该集的源池。 */
              var prio = ['dandan', 'bili', 'gamer', 'animeko'];
              var picked = null;
              for (var pi = 0; pi < prio.length; pi += 1) {
                var pp = doc.pools[prio[pi]];
                if (pp && pp.eps && pp.eps[String(dmEp)] && pp.eps[String(dmEp)].length) { picked = prio[pi]; break; }
              }
              if (!picked) return null;
              useEps = doc.pools[picked].eps; rawSrc = picked; useSid = doc.pools[picked].sid;
            }
          } else if (dmPrefer !== 'auto' && dmPrefer) {
            if (rawSrc !== dmPrefer) return null;
          }
          if (!useEps) return null;
          var items = useEps[String(dmEp)];
          if (!items || !items.length) return null;
          var srcLabel = rawSrc === 'gamer' ? '巴哈(预置)' : rawSrc === 'dandan' ? '弹弹play(预置)'
            : rawSrc === 'animeko' ? 'Animeko(预置)' : 'B站(预置)';
          var srcId = rawSrc === 'gamer' ? 'gamer' : rawSrc === 'dandan' ? 'dandan'
            : rawSrc === 'animeko' ? 'animeko' : 'bili';
          return {
            ok: true,
            source: srcLabel,
            count: items.length,
            ep: dmEp,
            title: dmTitle,
            sid: Number(useSid) || 0,
            sidSource: srcId,
            items: items,
          };
        } catch (e) { return null; }
      };
      var dmStatic = await dmStaticLookup(dmTitle);
      if (dmStatic) {
        MHWEB._dmCache.set(dmCacheKey, dmStatic);
        return jsonResp(dmStatic);
      }
      var dmWantSpecial = /剧场版|劇場版|总集篇|總集篇|ova|oad|movie|中配|粤配/i.test(dmTitle);
      var dmSpecPen = function (t) {
        if (dmWantSpecial) return 0;
        var p = 0;
        if (/中配|粤配|粵配|国配/i.test(t)) p -= 45;
        if (/剧场版|劇場版|总集篇|總集篇|ova|oad|特别篇|特別篇|movie/i.test(t)) p -= 40;
        return p;
      };
      // 1. 拉取 bangumi-data 映射（内存缓存）以拿繁体名 / bili / gamer ID
      var bgmHit = null;
      try {
        if (!MHWEB._bgmDmIndex) {
          var bgmTxt = await proxyFetchText('https://cdn.jsdelivr.net/npm/bangumi-data@0.3/dist/data.json');
          if (bgmTxt) {
            var bgmDoc = JSON.parse(bgmTxt);
            MHWEB._bgmDmIndex = Array.isArray(bgmDoc && bgmDoc.items) ? bgmDoc.items : [];
          }
        }
        var qFull = dmNorm(dmTitle);
        var qBase = dmNorm(dmBase);
        var bestBgm = null, bestSc = 0;
        (MHWEB._bgmDmIndex || []).forEach(function (it) {
          var names = [it.title || '']
            .concat((it.titleTranslate && it.titleTranslate['zh-Hans']) || [])
            .concat((it.titleTranslate && it.titleTranslate['zh-Hant']) || []);
          var sc = 0;
          for (var i = 0; i < names.length; i += 1) {
            var kn = dmNorm(names[i]);
            if (!kn) continue;
            if (kn === qFull) sc = Math.max(sc, 120);
            else if (dmNorm(dmStripSeason(names[i])) === qBase) sc = Math.max(sc, 100);
            else if ((kn.indexOf(qBase) >= 0 || qBase.indexOf(kn) >= 0) && Math.min(kn.length, qBase.length) >= 3) sc = Math.max(sc, 55);
          }
          if (sc > 0) {
            sc += dmSpecPen(it.title || '');
            if (sc > bestSc) { bestSc = sc; bestBgm = it; }
          }
        });
        if (bestSc >= 55) bgmHit = bestBgm;
      } catch (e) { }

      var biliMid = '', gamerId = '';
      var bahaKws = [];
      if (bgmHit) {
        (bgmHit.sites || []).forEach(function (s) {
          if ((s.site === 'bilibili' || s.site === 'bilibili_hk_mo_tw') && !biliMid) biliMid = String(s.id || '');
          if ((s.site === 'gamer' || s.site === 'gamer_hk') && !gamerId) gamerId = String(s.id || '');
        });
        ((bgmHit.titleTranslate && bgmHit.titleTranslate['zh-Hant']) || []).forEach(function (w) { bahaKws.push(w); });
        if (bgmHit.title) bahaKws.push(bgmHit.title);
      }
      bahaKws.push(dmTitle);
      if (dmBase !== dmTitle) bahaKws.push(dmBase);

      /* 建议 4：记住的 sid 直达（bili = season_id）。没记住、或直达取不到该集
         （集号越界 / sid 失效）时回退按标题搜索，不报硬错误。 */
      var usedSid = '';
      var biliBySeason = async function (sid) {
        var svTxt = await proxyFetchText('https://api.bilibili.com/pgc/view/web/season?season_id=' + encodeURIComponent(sid), 'https://www.bilibili.com/');
        var sv = svTxt ? JSON.parse(svTxt) : null;
        var eps = (sv && sv.result && sv.result.episodes) || [];
        var epObj = eps.find(function (x) { return Number(String(x.title || '').replace(/[^\d]/g, '')) === dmEp; }) || eps[dmEp - 1];
        if (!epObj || !epObj.cid) return [];
        /* comment.bilibili.com 在部分网络连不上；api 的 list.so 同源且更稳，失败再退回旧域名。 */
        var xmlTxt = await proxyFetchText('https://api.bilibili.com/x/v1/dm/list.so?oid=' + epObj.cid, 'https://www.bilibili.com/');
        if (!xmlTxt) xmlTxt = await proxyFetchText('https://comment.bilibili.com/' + epObj.cid + '.xml', 'https://www.bilibili.com/');
        return (xmlTxt && root.MHDanmaku && root.MHDanmaku.parseDanmakuText) ? root.MHDanmaku.parseDanmakuText(xmlTxt) : [];
      };
      var biliSearchSid = async function () {
        if (biliMid) {
          var rvTxt = await proxyFetchText('https://api.bilibili.com/pgc/review/user?media_id=' + encodeURIComponent(biliMid), 'https://www.bilibili.com/');
          var rv = rvTxt ? JSON.parse(rvTxt) : null;
          if (rv && rv.result && rv.result.media && rv.result.media.season_id) return String(rv.result.media.season_id);
        }
        var bsTxt = await proxyFetchText('https://api.bilibili.com/x/web-interface/search/type?search_type=media_bangumi&keyword=' + encodeURIComponent(dmTitle), 'https://www.bilibili.com/');
        var bs = bsTxt ? JSON.parse(bsTxt) : null;
        var arr = (bs && bs.data && bs.data.result) || [];
        var bestS = '', bestSc = -999;
        arr.slice(0, 10).forEach(function (it) {
          var t = String(it.title || '').replace(/<[^>]+>/g, '');
          var sc = (dmNorm(t).indexOf(dmNorm(dmBase)) >= 0 ? 50 : 0) + dmSpecPen(t);
          if (it.season_id && sc > bestSc) { bestSc = sc; bestS = String(it.season_id); }
        });
        return bestS;
      };

      var fetchBili = async function () {
        try {
          var sid = (dmSrc === 'bili' && dmSid > 0) ? String(dmSid) : '';
          var items = sid ? await biliBySeason(sid) : [];
          if (!items.length) {
            sid = await biliSearchSid();
            if (!sid) return [];
            items = await biliBySeason(sid);
          }
          if (items.length) usedSid = sid;
          return items;
        } catch (e) { return []; }
      };

      var fetchBaha = async function () {
        try {
          var hit = null;
          var tried = {};
          for (var i = 0; i < bahaKws.length; i += 1) {
            var kw = String(bahaKws[i] || '').trim();
            if (!kw || tried[kw]) continue;
            tried[kw] = true;
            var gsTxt = await proxyFetchText('https://api.gamer.com.tw/mobile_app/anime/v1/search.php?kw=' + encodeURIComponent(kw));
            var gs = gsTxt ? JSON.parse(gsTxt) : null;
            var arr = (gs && Array.isArray(gs.anime)) ? gs.anime : [];
            if (!arr.length) continue;
            var best = null, bestSc = -999;
            arr.slice(0, 10).forEach(function (a) {
              var sc = (gamerId && String(a.acg_sn) === gamerId ? 140 : 0) + dmSpecPen(a.title || '');
              if (a.video_sn && sc > bestSc) { bestSc = sc; best = a; }
            });
            if (best) { hit = best; break; }
          }
          if (!hit || !hit.video_sn) return [];
          var gvTxt = await proxyFetchText('https://api.gamer.com.tw/anime/v1/video.php?videoSn=' + hit.video_sn);
          var gv = gvTxt ? JSON.parse(gvTxt) : null;
          var eps = (gv && gv.data && gv.data.anime && gv.data.anime.episodes && gv.data.anime.episodes['0']) || [];
          var epObj = eps.find(function (x) { return Number(x.episode) === dmEp; }) || eps[dmEp - 1];
          var epSn = (epObj && epObj.videoSn) || hit.video_sn;
          var gdTxt = await proxyFetchText('https://api.gamer.com.tw/anime/v1/danmu.php?videoSn=' + epSn + '&geo=TW,HK');
          return (gdTxt && root.MHDanmaku && root.MHDanmaku.parseDanmakuText) ? root.MHDanmaku.parseDanmakuText(gdTxt) : [];
        } catch (e) { return []; }
      };

      /* 弹弹play 公开镜像：按标题搜番 → 剧集 → 合并弹幕池（网页版网络兜底）。 */
      var fetchDandan = async function () {
        try {
          var mirror = 'https://api.danmaku.weeblify.app/ddp/v1?path=';
          var srTxt = await proxyFetchText(mirror + encodeURIComponent('/v2/search/anime?keyword=' + dmTitle));
          var sr = srTxt ? JSON.parse(srTxt) : null;
          var arr = (sr && sr.animes) || [];
          /* 与桌面 Rust pick_dandan_anime / 预烤脚本同口径：先归一化全名相等，再前缀包含，最后才退回第一条。 */
          var tgt = dmNorm(dmTitle);
          var anime = arr.find(function (a) { return dmNorm(a && a.animeTitle) === tgt; })
            || arr.find(function (a) {
              var k = dmNorm(a && a.animeTitle);
              return k && tgt && (k.indexOf(tgt) === 0 || tgt.indexOf(k) === 0);
            })
            || arr[0] || null;
          if (!anime || !anime.animeId) return [];
          var dtTxt = await proxyFetchText(mirror + encodeURIComponent('/v2/bangumi/' + anime.animeId));
          var dt = dtTxt ? JSON.parse(dtTxt) : null;
          var eps = (dt && dt.bangumi && dt.bangumi.episodes) || [];
          var main = eps.filter(function (e) { return !/PV|预告|預告/i.test(String(e.episodeTitle || '')); });
          var epObj = main[dmEp - 1] || main[0];
          if (!epObj) return [];
          var cmTxt = await proxyFetchText(mirror + encodeURIComponent('/v2/comment/' + epObj.episodeId + '?from=0&withRelated=true&chConvert=0'));
          return (cmTxt && root.MHDanmaku && root.MHDanmaku.parseDanmakuText) ? root.MHDanmaku.parseDanmakuText(cmTxt) : [];
        } catch (e) { return []; }
      };
      /* Animeko 公益弹幕服务器：Bangumi 条目 id 直取。 */
      var fetchAnimeko = async function () {
        var id = (bgmHit && bgmHit.id) ? String(bgmHit.id) : '';
        if (!id) return [];
        /* 与桌面 Rust fetch_animeko 的四个主机保持一致，前两个失败再试海外/备用节点。 */
        var hosts = ['https://danmaku-cn.myani.org', 'https://api.animeko.org',
          'https://danmaku-global.myani.org', 'https://s1.animeko.openani.org'];
        for (var hi = 0; hi < hosts.length; hi += 1) {
          try {
            var sTxt = await proxyFetchText(hosts[hi] + '/v2/subjects/' + encodeURIComponent(id));
            var sj = sTxt ? JSON.parse(sTxt) : null;
            var eps = (sj && sj.episodes) || [];
            var main = eps.filter(function (e) { return !e.type || e.type === 'MAIN'; });
            var epObj = main[dmEp - 1] || main[0];
            if (!epObj || !epObj.episodeId) continue;
            var dTxt = await proxyFetchText(hosts[hi] + '/v1/danmaku/' + encodeURIComponent(epObj.episodeId));
            var dj = dTxt ? JSON.parse(dTxt) : null;
            var list = (dj && dj.danmakuList) || [];
            if (!list.length) continue;
            var rows = [];
            for (var k = 0; k < list.length; k += 1) {
              var info = list[k] && list[k].danmakuInfo;
              if (!info || !info.text) continue;
              var mode = info.location === 'TOP' ? 5 : (info.location === 'BOTTOM' ? 4 : 1);
              var color = Number(info.color) === -1 ? 0xffffff : (Number(info.color) || 0xffffff);
              rows.push([(Number(info.playTime) || 0) / 1000, mode, color, String(info.text).replace(/[\r\n]+/g, ' ').trim()]);
            }
            return (root.MHDanmaku && root.MHDanmaku.parseDanmakuText) ? root.MHDanmaku.parseDanmakuText(JSON.stringify(rows)) : [];
          } catch (e) { }
        }
        return [];
      };

      /* B站接口在 Cloudflare 出口必被 412 风控（实测换 UA/Referer/Cookie 无效），
         自动匹配不再浪费时间试它；只有用户明确记住了 B 站 sid（source=bili）时才保留直取。 */
      var srcRuns = [
        { id: 'dandan', label: '弹弹play', p: fetchDandan() },
        { id: 'gamer', label: '巴哈', p: fetchBaha() },
        { id: 'animeko', label: 'Animeko', p: fetchAnimeko() },
      ];
      if (dmSrc === 'bili' && dmSid > 0) srcRuns.unshift({ id: 'bili', label: 'B站', p: fetchBili() });
      /* 用户显式把默认源设为 B站：即使没记住 sid 也尝试一次（风控/失败会自然回退聚合）。 */
      else if (dmPrefer === 'bili') srcRuns.unshift({ id: 'bili', label: 'B站', p: fetchBili() });
      var runRes = await Promise.all(srcRuns.map(function (x) { return x.p; }));
      var pickIdx = -1;
      if (dmPrefer && dmPrefer !== 'auto') {
        for (var pi = 0; pi < srcRuns.length; pi += 1) {
          if (srcRuns[pi].id === dmPrefer && runRes[pi] && runRes[pi].length) { pickIdx = pi; break; }
        }
      }
      var useIdx = pickIdx >= 0 ? [pickIdx] : srcRuns.map(function (_, i) { return i; });
      for (var ui = 0; ui < useIdx.length; ui += 1) {
        var ri = useIdx[ui];
        var arr = runRes[ri] || [];
        if (arr.length) { allDm = allDm.concat(arr); dmSrcs.push(srcRuns[ri].label + '(' + arr.length + ')'); }
      }
      allDm.sort(function (a, b) { return a[0] - b[0]; });
      var dmRes = {
        ok: true,
        source: dmSrcs.length ? dmSrcs.join(' + ') : '未匹配到弹幕',
        count: allDm.length,
        ep: dmEp,
        title: dmTitle,
        sid: usedSid ? (Number(usedSid) || 0) : 0,
        sidSource: usedSid ? 'bili' : '',
        items: allDm.slice(0, 6000)
      };
      if (allDm.length) MHWEB._dmCache.set(dmCacheKey, dmRes);
      return jsonResp(dmRes);
    }

    if (pathname === '/api/anime/cover') {
      var cname = q.get('name') || '';
      var cdir = q.get('dir') || '';
      var sub = await MHWEB.onlineAnime.getSubject({ dir: cdir, name: cname || cdir.split('/').pop() });
      if (sub && sub.ok && sub.cover) {
        try {
          var cBlob = await MHWEB.onlineBridge.fetchBlob(sub.cover);
          return blobResp(cBlob);
        } catch (e) { }
      }
      return jsonResp({ ok: false, error: '无封面' }, 404);
    }

    if (pathname === '/api/anime/pic') {
      var picUrl = q.get('u') || q.get('url') || '';
      if (!picUrl) return jsonResp({ ok: false }, 404);
      try {
        var pBlob = await MHWEB.onlineBridge.fetchBlob(picUrl);
        return blobResp(pBlob);
      } catch (e) {
        return jsonResp({ ok: false }, 404);
      }
    }

    if (pathname === '/api/anime/season') {
      return jsonResp(await MHWEB.onlineAnime.getSeason(q.get('refresh') === '1'));
    }

    if (pathname === '/api/anime/shelf') {
      return jsonResp(await MHWEB.onlineAnime.getShelf(q.get('refresh') === '1'));
    }

    if (pathname === '/api/anime/updates') {
      return jsonResp({ ok: true, day: new Date().toISOString().slice(0, 10), fresh: true, pending: false, items: [] });
    }

    if (pathname === '/api/anime/updates/dismiss') {
      return jsonResp({ ok: true, day: new Date().toISOString().slice(0, 10) });
    }

    if (pathname === '/api/anime/subject') {
      var sb = m === 'POST' ? await parseJsonBody(rawBody) : { id: q.get('id'), dir: q.get('dir'), name: q.get('name') || q.get('q') };
      return jsonResp(await MHWEB.onlineAnime.getSubject(sb));
    }

    if (pathname === '/api/anime/tag') {
      var tbBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.searchTag(tbBody.tag || '', Number(tbBody.offset) || 0));
    }

    if (pathname === '/api/anime/aired') {
      var airName = q.get('q') || q.get('name') || '';
      var airSub = await MHWEB.onlineAnime.getSubject({ name: airName });
      return jsonResp({
        ok: true,
        aired: (airSub && (airSub.bgmAired || airSub.bgmEps || airSub.eps)) || 0,
        total: (airSub && (airSub.bgmEps || airSub.eps)) || 0,
        finished: !!(airSub && airSub.bgmFinished),
        id: (airSub && airSub.id) || 0,
        url: (airSub && airSub.url) || '',
      });
    }

    if (pathname === '/api/anime/site') {
      var stBody = await parseJsonBody(rawBody);
      var site = String(stBody.site || 'bgm');
      var kw = encodeURIComponent(String(stBody.name || stBody.q || ''));
      var urls = {
        bgm: 'https://bgm.tv/subject_search/' + kw + '?cat=2',
        imdb: 'https://www.imdb.com/find/?q=' + kw,
        moegirl: 'https://zh.moegirl.org.cn/index.php?search=' + kw,
      };
      return jsonResp({ ok: true, url: urls[site] || urls.bgm });
    }

    if (pathname === '/api/anime/block') {
      var blBody = await parseJsonBody(rawBody);
      var blDir = String(blBody.dir || '').trim();
      var blOn = blBody.on !== false;
      var blCur = Array.isArray(cfg.animeBlocked) ? cfg.animeBlocked : [];
      if (!blDir) return jsonResp({ ok: false, error: '需要一个目录' }, 400);
      var blKey = animePathKey(blDir);
      var blNext = blCur.filter(function (x) { return animePathKey(x) !== blKey; });
      var blKs = await loadAnimeOnline();
      var blTombs = (await MHWEB.idb.get('kv', 'anime_online_tombstones')) || {};
      var blTombsDirty = false;
      var blOnlineDirty = false;
      if (blOn) {
        blNext.push(blDir);
        MHWEB.animeOnlineMatchKeys(blKs.items, blDir).forEach(function (k) {
          blTombs[k] = { deleted_at: Date.now(), rec: blKs.items[k] };
          delete blKs.items[k];
          blTombsDirty = true;
          blOnlineDirty = true;
        });
      } else {
        MHWEB.animeOnlineMatchKeys(blTombs, blDir).forEach(function (k) {
          var tb = blTombs[k];
          if (!tb || !tb.rec) return;
          if (!blKs.items[k]) { blKs.items[k] = tb.rec; blOnlineDirty = true; }
          delete blTombs[k];
          blTombsDirty = true;
        });
      }
      await saveConfig({ animeBlocked: blNext });
      if (blTombsDirty) await MHWEB.idb.set('kv', 'anime_online_tombstones', blTombs);
      if (blOnlineDirty) await saveAnimeOnline(blKs);
      return jsonResp({ ok: true, blocked: blNext, count: blNext.length });
    }

    // 浏览器不能把磁盘文件放进系统回收站：本地番只如实拒绝，在线登记卡则整条摘掉。
    if (pathname === '/api/anime/delete') {
      return jsonResp({ ok: false, error: '浏览器无法删除磁盘上的视频文件，请在资源管理器里删除' }, 400);
    }

    if (pathname === '/api/anime/purge') {
      var pgBody = await parseJsonBody(rawBody);
      var pgDir = String(pgBody.dir || '').trim();
      if (!pgDir) return jsonResp({ ok: false, error: '需要一个目录' }, 400);
      var pgKeyDir = animePathKey(pgDir);
      var pgOnline = await loadAnimeOnline();
      var pgKey = Object.keys(pgOnline.items).filter(function (k) {
        return animePathKey(animeOnlineCard(pgOnline.items[k]).dir) === pgKeyDir;
      })[0];
      var idxSeries = (MHWEB.vfs.animeIndex && MHWEB.vfs.animeIndex.series) || [];
      var inLocalIdx = idxSeries.some(function (s) { return animePathKey(s.dir) === pgKeyDir; });
      var pgTombs = (await MHWEB.idb.get('kv', 'anime_online_tombstones')) || {};
      var pgTombsDirty = false;
      if (!pgKey && isWebPath(pgDir) && inLocalIdx) {
        // 网页版无回收站：用屏蔽键让本地/WebDAV 卡从可见列表消失，并摘掉同名在线登记。
        var pgWebKeys = MHWEB.animeOnlineMatchKeys(pgOnline.items, pgDir);
        if (pgWebKeys.length) {
          pgWebKeys.forEach(function (k) {
            pgTombs[k] = { deleted_at: Date.now(), rec: pgOnline.items[k] };
            delete pgOnline.items[k];
            pgTombsDirty = true;
          });
          await saveAnimeOnline(pgOnline);
        }
        var pgWebBlocked = (Array.isArray(cfg.animeBlocked) ? cfg.animeBlocked : [])
          .filter(function (x) { return animePathKey(x) !== pgKeyDir; });
        pgWebBlocked.push(pgDir);
        await saveConfig({ animeBlocked: pgWebBlocked });
        if (pgTombsDirty) await MHWEB.idb.set('kv', 'anime_online_tombstones', pgTombs);
        return jsonResp({ ok: true, dir: pgDir, files: 'none', tasks: 0 });
      }
      if (pgKey) {
        var pgRec = pgOnline.items[pgKey];
        delete pgOnline.items[pgKey];
        await saveAnimeOnline(pgOnline);
        // 写删除墓碑（带原记录体）：跨端同步时远端旧快照不会把已删卡片复活。
        pgTombs[pgKey] = { deleted_at: Date.now(), rec: pgRec };
        await MHWEB.idb.set('kv', 'anime_online_tombstones', pgTombs);
      }
      var pgBlocked = (Array.isArray(cfg.animeBlocked) ? cfg.animeBlocked : [])
        .filter(function (x) { return animePathKey(x) !== pgKeyDir; });
      await saveConfig({ animeBlocked: pgBlocked });
      return jsonResp({ ok: true, dir: pgDir, files: 'none', tasks: 0 });
    }

    if (pathname === '/api/anime/online/keep' || pathname === '/api/anime/online/state') {
      var kb = await parseJsonBody(rawBody);
      var kName = String(kb.name || '').trim();
      var kKey = animeNameKey(kName);
      if (!kKey) return jsonResp({ ok: false, error: '没有番名' });
      var ks = await loadAnimeOnline();
      if (pathname === '/api/anime/online/state') {
        var kRec = ks.items[kKey] || {};
        return jsonResp({ ok: true, kept: !!ks.items[kKey], rec: kRec });
      }
      var kOn = kb.on !== false;
      if (kOn) {
        var row = Object.assign({}, ks.items[kKey] || {}, { name: kName });
        ['sid', 'cover', 'year', 'kind', 'status', 'source'].forEach(function (f) {
          if (kb[f]) row[f] = String(kb[f]);
        });
        if (Number(kb.eps) > 0) row.eps = Number(kb.eps);
        row.ts = Math.floor(Date.now() / 1000);
        ks.items[kKey] = row;
        var kTombsOn = (await MHWEB.idb.get('kv', 'anime_online_tombstones')) || {};
        if (kTombsOn[kKey]) {
          delete kTombsOn[kKey];
          await MHWEB.idb.set('kv', 'anime_online_tombstones', kTombsOn);
        }
        // 重新入库要让它回到库里：旧的屏蔽记录不能继续压着它。
        var kDirKey = animePathKey('online:/' + kName);
        var kBlocked = (Array.isArray(cfg.animeBlocked) ? cfg.animeBlocked : [])
          .filter(function (x) { return animePathKey(x) !== kDirKey; });
        if (kBlocked.length !== (cfg.animeBlocked || []).length) await saveConfig({ animeBlocked: kBlocked });
      } else {
        var kRecOff = ks.items[kKey];
        delete ks.items[kKey];
        var kTombsOff = (await MHWEB.idb.get('kv', 'anime_online_tombstones')) || {};
        var kTombOff = { deleted_at: Date.now() };
        if (kRecOff) kTombOff.rec = kRecOff;
        else if (kTombsOff[kKey] && kTombsOff[kKey].rec) kTombOff.rec = kTombsOff[kKey].rec;
        kTombsOff[kKey] = kTombOff;
        await MHWEB.idb.set('kv', 'anime_online_tombstones', kTombsOff);
      }
      await saveAnimeOnline(ks);
      return jsonResp({ ok: true, kept: kOn, count: Object.keys(ks.items).length, name: kName });
    }

    if (pathname === '/api/anime/online/hidden') {
      var hk = animeHideKey(q.get('sid') || '', q.get('name') || '');
      if (!hk) return jsonResp({ ok: true, eps: [] });
      var hmap = await loadAnimeHideMap();
      return jsonResp({ ok: true, eps: sortedHideNums(hmap[hk]) });
    }

    if (pathname === '/api/anime/online/hide') {
      var hb = await parseJsonBody(rawBody);
      var hkey = animeHideKey(hb.sid || '', hb.name || '');
      if (!hkey) return jsonResp({ ok: false, error: '没有番名或 sid' });
      var hEps = (Array.isArray(hb.eps) ? hb.eps : [])
        .map(function (x) { return Number(x); })
        .filter(function (n) { return Number.isFinite(n) && n > 0; });
      var hAll = await loadAnimeHideMap();
      var hRow = Object.assign({}, hAll[hkey] || {});
      var hOn = hb.on !== false;
      var hTs = Math.floor(Date.now() / 1000);
      for (var hi = 0; hi < hEps.length; hi += 1) {
        if (hOn) hRow[String(hEps[hi])] = hTs;
        else delete hRow[String(hEps[hi])];
      }
      if (Object.keys(hRow).length === 0) delete hAll[hkey];
      else hAll[hkey] = hRow;
      await saveAnimeHideMap(hAll);
      return jsonResp({ ok: true, eps: sortedHideNums(hAll[hkey]), hidden: hOn });
    }

    if (pathname === '/api/anime/onsrc/sources') {
      return jsonResp(MHWEB.onlineAnime.getOnsrcSources(cfg));
    }

    if (pathname === '/api/anime/onsrc/search') {
      var sBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.onsrcSearch(sBody.q || '', sBody.source || '', cfg));
    }

    if (pathname === '/api/anime/onsrc/detail') {
      var dBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.onsrcDetail(dBody.sid || '', dBody.source || cfg.animeOnsrcSource));
    }

    if (pathname === '/api/anime/onsrc/prepare') {
      var prBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.onsrcPrepare(prBody, cfg));
    }

    if (pathname === '/api/anime/onsrc/play') {
      var plBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.onsrcPlay(plBody.sid, plBody.line, plBody.ep, plBody.source || cfg.animeOnsrcSource));
    }

    if (pathname === '/api/anime/onsrc/open') {
      var ooBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.onsrcOpen(ooBody.token, ooBody.title, ooBody.start));
    }

    if (pathname === '/api/anime/onsrc/titles') {
      return jsonResp(await MHWEB.onlineAnime.getTitlePool());
    }

    if (pathname === '/api/anime/onsrc/suggest') {
      var sq = m === 'POST' ? (await parseJsonBody(rawBody)).q : (q.get('q') || '');
      return jsonResp(await MHWEB.onlineAnime.suggestTitles(sq));
    }

    if (pathname === '/api/anime/onsrc/playing' || pathname === '/api/anime/onsrc/warm'
      || pathname === '/api/anime/onsrc/probe') {
      return jsonResp({ ok: true });
    }

    if (pathname === '/api/anime/onsrc/auto' || pathname === '/api/anime/onsrc/pick') {
      var swBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.onsrcSwitch(swBody, cfg, pathname === '/api/anime/onsrc/pick'));
    }

    if (pathname === '/api/anime/onsrc/switch') {
      var swBody2 = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.onlineAnime.onsrcPlay(swBody2.sid, swBody2.line || 1, swBody2.ep || 1, swBody2.source || cfg.animeOnsrcSource));
    }

    if (pathname === '/api/anime/onsrc/subscription/status') {
      return jsonResp({ ok: true, count: 0, updatedAt: '' });
    }

    if (pathname === '/api/anime/enhance') {
      return jsonResp({
        ok: true,
        supported: false,
        installed: false,
        frameMode: 'off',
        frameGen: false,
        superRes: false,
        tier: 'm',
        note: '网页版不支持 GPU 超分与插帧（请使用桌面端）',
      });
    }

    if (pathname === '/api/anime/plugins') {
      return jsonResp({
        ok: true,
        superres: { installed: false, enabled: false, supported: false, note: '网页版不支持 Anime4K 超分' },
        gpuVendor: 0,
      });
    }

    if (pathname === '/api/anime/enhance/install' || pathname === '/api/anime/plugins/superres/install'
      || pathname === '/api/anime/plugins/toggle'
      || pathname === '/api/anime/enhance/remove' || pathname === '/api/anime/plugins/superres/remove') {
      return jsonResp({ ok: false, error: '超分与插帧仅支持 MangaNest 桌面端' });
    }

    if (pathname === '/api/anime/torrent/peek' || pathname === '/api/anime/dl' || pathname === '/api/anime/fill') {
      return jsonResp({ ok: false, error: '纯网页版不支持内置 BT 下载（请使用桌面端或「在线看」）' });
    }

    if (pathname === '/api/anime/resources') {
      return jsonResp({
        ok: true,
        items: [],
        note: '纯网页版没有内置 BT 资源搜索；请切到「在线看」直接搜番名播放。',
      });
    }

    if (pathname === '/api/anime/qbt' || pathname === '/api/anime/dl/list' || pathname === '/api/anime/bt/cache') {
      return jsonResp({ ok: true, available: false, items: [], bytes: 0, limitGB: cfg.animeBtCacheGB || 10 });
    }
  };
};
