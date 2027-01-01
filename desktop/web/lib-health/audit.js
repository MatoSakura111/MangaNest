/* 库体检与智能合集建议：纯函数分析内存书单与动画索引；写操作由 ui.js 确认后执行。 */
(function () {
  'use strict';

  var LH = window.LIBHEALTH = window.LIBHEALTH || {};
  var collator = null;
  try { collator = new Intl.Collator('zh-Hans-CN', { numeric: true }); } catch (e) { collator = null; }

  /* ---------------- 路径与标题归一工具 ---------------- */

  /* 路径归一统一走全站唯一实现 window.normPath（lib-dom.js），不再本地留副本。 */
  var normPath = window.normPath;

  function isHidden(b) {
    if (!b) return true;
    if (typeof window.LIBPURE !== 'undefined' && typeof window.LIBPURE.isHiddenEntry === 'function') {
      return window.LIBPURE.isHiddenEntry(b);
    }
    var segs = normPath(b.path || b.folder || b.title || '').split('/');
    for (var i = 0; i < segs.length; i++) {
      if (segs[i] === '.cloudpack') return true;
    }
    return false;
  }

  function isArchBook(b) {
    return !!(b && (b.archiveFile || b.archiveExt || b.rawArchive || b.archiveKind || b.archiveCount));
  }

  function bookKeyOf(b) {
    return window.DedupD2.bookKeyOf(b, normPath, function (x) { return isArchBook(x); }, true);
  }

  function cleanText(s) {
    return String(s == null ? '' : s).replace(/[\u200b-\u200d\ufeff]/g, '').trim();
  }

  function normExactTitle(title) {
    return cleanText(title).replace(/\s+/g, ' ').toLowerCase();
  }

  function normLooseTitle(title) {
    return cleanText(title)
      .toLowerCase()
      .replace(/[\s\u3000·・—_~～:：;；,.，。!！?？'"“”‘’()（）\[\]【】{}<>《》〈〉「」『』-]/g, '');
  }

  function cmpNatural(a, b) {
    var sa = String(a == null ? '' : a);
    var sb = String(b == null ? '' : b);
    return collator ? collator.compare(sa, sb) : sa.localeCompare(sb);
  }

  /* ---------------- 标题归一与卷号剥离 ---------------- */

  var TRAILING_TAG_RE = /(?:\s|\u3000)*(?:\[[^\]]*(?:汉化|漢化|翻译|翻譯|扫图|掃圖|个人|個人|嵌字|修图|修圖|校对|校對|无修|無修|高清|合集|完结|完結|中国|中國|中文|chinese|eng|english|jpn|digital|raw|dl|uncensored|decensored|c\d{2,3}|fhd|4k)[^\]]*\]|\([^)]*(?:汉化|漢化|翻译|翻譯|扫图|掃圖|无修|無修|高清|完结|完結|中文|chinese|eng|digital|raw|dl|c\d{2,3})[^)]*\)|【[^】]*(?:汉化|漢化|翻译|翻譯|中文|无修|無修|高清|合集|完结|完結)[^】]*】)$/iu;
  var EXPLICIT_VOL_RES = [
    /(?:\s|\u3000|-|_|·|・)*(?:第\s*)(\d{1,4})(?:\s*[卷巻话話回集篇部章冊册])(?:\s*(?:完|终|終|END))?$/iu,
    /(?:\s|\u3000|-|_|·|・)*(?:vol(?:ume)?\.?|ch(?:apter)?\.?|ep(?:isode)?\.?|part\.?|v|#)\s*(\d{1,4})(?:\s*(?:end|fin|完))?$/iu,
    /(?:\s|\u3000|-|_)+[（(【\[]\s*(\d{1,3})\s*[）)】\]]$/u,
    /(?:\s|\u3000)*(?:上|中|下|前[篇编]|后[篇编]|後[篇编]|最终[话話卷巻]?|最終[話话卷巻]?|终章|終章|完结篇|完結篇|番外[篇话話]?|特别篇|特別篇|extra|omake)$/iu
  ];
  var BARE_NUM_RE = /(?:\s|\u3000|-|_|·|・)+(\d{1,3})$/u;
  var TIGHT_NUM_RE = /([^\d\s~～-])(\d{1,3})$/u;
  var RANGE_OR_YEAR_RE = /(?:\d\s*[~\-～至到]\s*\d|(?:19|20)\d{2})$/;

  function meaningfulLen(s) {
    return String(s || '').replace(/[\s\u3000·・—_~～:：;；,.，。!！?？'"()（）\[\]【】<>《》「」『』-]/g, '').length;
  }

  /* 从标题提取系列公共名，区分显式卷号（高置信）与裸尾数字（中置信）。 */
  function extractSeriesStem(rawTitle) {
    var original = cleanText(rawTitle);
    if (!original) return { stem: '', key: '', kind: 'none', marker: '', num: null };

    var work = original;
    var guard = 0;
    while (guard < 3) {
      var trimmed = work.replace(TRAILING_TAG_RE, '').trim();
      if (trimmed === work || meaningfulLen(trimmed) < 2) break;
      work = trimmed;
      guard++;
    }

    var kind = 'none';
    var marker = '';
    var num = null;

    if (!RANGE_OR_YEAR_RE.test(work)) {
      for (var i = 0; i < EXPLICIT_VOL_RES.length; i++) {
        var re = EXPLICIT_VOL_RES[i];
        var m = re.exec(work);
        if (!m) continue;
        var next = work.slice(0, m.index).replace(/[\s\u3000·・\-—_:：]+$/u, '').trim();
        if (meaningfulLen(next) >= 2) {
          work = next;
          kind = 'explicit';
          marker = m[0].trim();
          num = m[1] ? Number(m[1]) : null;
          break;
        }
      }
      if (kind === 'none') {
        var bm = BARE_NUM_RE.exec(work);
        if (bm) {
          var bnext = work.slice(0, bm.index).replace(/[\s\u3000·・\-—_:：]+$/u, '').trim();
          if (meaningfulLen(bnext) >= 2) {
            work = bnext;
            kind = 'bare';
            marker = bm[0].trim();
            num = Number(bm[1]);
          }
        } else {
          var tm = TIGHT_NUM_RE.exec(work);
          if (tm) {
            var tnext = work.slice(0, tm.index + tm[1].length).trim();
            if (meaningfulLen(tnext) >= 2) {
              work = tnext;
              kind = 'bare';
              marker = tm[2];
              num = Number(tm[2]);
            }
          }
        }
      }
    }

    if (kind === 'none') {
      return { stem: original, key: '', kind: 'none', marker: '', num: null };
    }
    var key = normLooseTitle(work);
    if (key.length < 2) {
      return { stem: original, key: '', kind: 'none', marker: '', num: null };
    }
    return { stem: work, key: key, kind: kind, marker: marker, num: num };
  }

  function hasGarbledChars(s) {
    if (/[\uFFFD\x00-\x08\x0B\x0C\x0E-\x1F]/.test(s)) return true;
    if (/\?{3,}/.test(s)) return true;
    if (!/[\p{L}\p{N}]/u.test(s)) return true;
    return false;
  }

  /* ---------------- 单遍 O(N) 体检核心 ---------------- */

  function buildStrictAncestors(books) {
    var set = new Set();
    for (var i = 0; i < books.length; i++) {
      var o = books[i];
      if (!o || isArchBook(o)) continue;
      var dir = normPath(o.folder || o.path);
      if (!dir) continue;
      var idx = dir.lastIndexOf('/');
      while (idx > 0) {
        var parent = dir.slice(0, idx);
        if (set.has(parent)) {
          idx = parent.lastIndexOf('/');
          continue;
        }
        set.add(parent);
        idx = parent.lastIndexOf('/');
      }
    }
    return set;
  }

  function buildExistingSetMap() {
    var map = new Map();
    if (typeof window.LIBSET === 'undefined' || typeof window.LIBSET.all !== 'function') return map;
    var sets = window.LIBSET.all() || [];
    for (var i = 0; i < sets.length; i++) {
      var s = sets[i];
      var keys = (s && Array.isArray(s.keys)) ? s.keys : [];
      for (var j = 0; j < keys.length; j++) {
        var k = String(keys[j] || '');
        if (!k) continue;
        var list = map.get(k);
        if (!list) { list = []; map.set(k, list); }
        list.push(s.id);
      }
    }
    return map;
  }

  function allSameExistingSet(members, setMap) {
    if (!setMap.size || members.length < 2) return false;
    var firstKey = bookKeyOf(members[0]);
    var firstSets = firstKey ? setMap.get(firstKey) : null;
    if (!firstSets || !firstSets.length) return false;
    for (var s = 0; s < firstSets.length; s++) {
      var sid = firstSets[s];
      var ok = true;
      for (var m = 1; m < members.length; m++) {
        var mk = bookKeyOf(members[m]);
        var mSets = mk ? setMap.get(mk) : null;
        if (!mSets || mSets.indexOf(sid) < 0) { ok = false; break; }
      }
      if (ok) return true;
    }
    return false;
  }

  function countFieldsOf(b) {
    var hasAny = false;
    var best = 0;
    if (b.totalImages != null) { hasAny = true; best = Math.max(best, Number(b.totalImages) || 0); }
    if (b.images != null) { hasAny = true; best = Math.max(best, Number(b.images) || 0); }
    if (b.archiveImages != null) { hasAny = true; best = Math.max(best, Number(b.archiveImages) || 0); }
    if (b.archiveCount != null) { hasAny = true; best = Math.max(best, Number(b.archiveCount) || 0); }
    if (Array.isArray(b.pages)) { hasAny = true; best = Math.max(best, b.pages.length); }
    return { hasAny: hasAny, count: best };
  }

  function safeCoverUrl(b, isContainer) {
    if (typeof window.libCoverUrl === 'function') {
      try { return window.libCoverUrl(b, isContainer) || ''; } catch (e) { }
    }
    if (b.thumbSource === 'local' && b.id != null) return '/api/thumb/' + b.id;
    if (b.thumbSource === 'cloud' && b.thumb) return b.thumb;
    if (b.thumbSource === 'none') return '';
    return b.cover || b.thumb || '';
  }

  function runAudit(rawBooks, opts) {
    var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var all = Array.isArray(rawBooks) ? rawBooks : [];
    var books = [];
    for (var i = 0; i < all.length; i++) {
      if (all[i] && !isHidden(all[i])) books.push(all[i]);
    }

    var strictAncestors = buildStrictAncestors(books);
    var setMap = buildExistingSetMap();
    var dupMap = new Map();
    var volMap = new Map();
    var recByIdx = new Array(books.length);

    for (var idx = 0; idx < books.length; idx++) {
      var b = books[idx];
      var arch = isArchBook(b);
      var selfPath = normPath(b.path || b.folder);
      var isContainer = !arch && !!selfPath && strictAncestors.has(selfPath);
      var title = cleanText(b.title);
      var cat = cleanText(b.category);
      var pathStr = String(b.path || b.folder || '');
      var reasons = [];
      var flags = {
        missingCover: false,
        titleIssue: false,
        missingTags: false,
        metaIssue: false,
        missingPages: false
      };

      /* 缺封面 / 封面不可用 */
      var coverUrl = safeCoverUrl(b, isContainer);
      if (b._coverBroken === true) {
        flags.missingCover = true;
        reasons.push({ type: 'missingCover', sev: 'warn', text: '封面加载异常' });
      } else if (!coverUrl) {
        flags.missingCover = true;
        reasons.push({
          type: 'missingCover',
          sev: 'warn',
          text: b.localExists === false ? '本地缺失且无远端封面' : (b.thumbSource === 'none' ? '无封面来源' : '缺少封面')
        });
      }

      /* 未分类（仅基于内存中真实存在的 category / 内联 tags） */
      var hasInlineTags = Array.isArray(b.tags);
      var tagsEmpty = hasInlineTags && b.tags.length === 0;
      if (!cat || tagsEmpty) {
        flags.missingTags = true;
        reasons.push({
          type: 'missingTags',
          sev: 'info',
          text: (!cat && tagsEmpty) ? '未分类 · 无标签' : (!cat ? '未分类' : '无标签')
        });
      }

      /* 标题过短 / 乱码 */
      if (!title) {
        flags.titleIssue = true;
        reasons.push({ type: 'titleIssue', sev: 'danger', text: '缺少标题' });
      } else if (title.length <= 1) {
        flags.titleIssue = true;
        reasons.push({ type: 'titleIssue', sev: 'warn', text: '标题过短' });
      } else if (hasGarbledChars(title)) {
        flags.titleIssue = true;
        reasons.push({ type: 'titleIssue', sev: 'danger', text: '标题疑似乱码或纯符号' });
      }

      /* 空内容 / 零页数（仅当对象带有对应计数字段时判断） */
      var cf = countFieldsOf(b);
      if (cf.hasAny && cf.count <= 0 && !b.pending) {
        flags.metaIssue = true;
        reasons.push({ type: 'metaIssue', sev: 'warn', text: arch ? '归档页数/文件数为 0' : '图片/页数为 0' });
      }

      /* 容器 / 本地文件缺失 / 已上传但缺阅读页链接 */
      if (isContainer) {
        flags.metaIssue = true;
        reasons.push({ type: 'metaIssue', sev: 'danger', text: '疑似整库/容器目录' });
      }
      if (b.localExists === false) {
        flags.metaIssue = true;
        reasons.push({ type: 'metaIssue', sev: 'warn', text: '本地文件已不在' });
      }
      var firstPageUrl = (Array.isArray(b.pages) && b.pages[0] && b.pages[0].url) ? b.pages[0].url : '';
      if (!b.diskOnly && Number(b.uploaded) > 0 && !firstPageUrl && b.store !== 'r2') {
        flags.metaIssue = true;
        flags.missingPages = true;
        reasons.push({ type: 'missingPages', sev: 'info', text: '已上传但缺阅读页链接' });
      }

      /* 重复归一化标题索引 */
      var looseKey = normLooseTitle(title);
      if (looseKey) {
        var dList = dupMap.get(looseKey);
        if (!dList) { dList = []; dupMap.set(looseKey, dList); }
        dList.push(idx);
      }

      /* 多卷系列索引 */
      var stemInfo = extractSeriesStem(title);
      if (stemInfo.key) {
        var vList = volMap.get(stemInfo.key);
        if (!vList) { vList = []; volMap.set(stemInfo.key, vList); }
        vList.push({ idx: idx, info: stemInfo });
      }

      recByIdx[idx] = {
        book: b,
        title: title || '（未命名）',
        path: pathStr,
        cat: cat,
        arch: arch,
        exactKey: normExactTitle(title),
        looseKey: looseKey,
        flags: flags,
        reasons: reasons,
        searchText: (title + ' ' + pathStr + ' ' + cat).toLowerCase()
      };
    }

    /* 回填重复标题 */
    dupMap.forEach(function (indices) {
      if (indices.length < 2) return;
      var hasArch = false;
      var hasFolder = false;
      for (var i = 0; i < indices.length; i++) {
        if (recByIdx[indices[i]].arch) hasArch = true;
        else hasFolder = true;
      }
      var note = (hasArch && hasFolder)
        ? ('同名不同形态 ×' + indices.length)
        : ('标题重复 ×' + indices.length);
      for (var j = 0; j < indices.length; j++) {
        var rec = recByIdx[indices[j]];
        rec.flags.titleIssue = true;
        rec.reasons.push({ type: 'titleIssue', sev: (hasArch && hasFolder) ? 'info' : 'warn', text: note });
      }
    });

    /* 构建智能多卷合集建议 */
    var setSuggestions = [];
    volMap.forEach(function (entries, key) {
      if (entries.length < 2) return;
      var rawTitles = new Set();
      var members = [];
      var explicitCount = 0;
      var catSet = new Set();
      var numSet = new Set();
      var stemFreq = new Map();

      for (var i = 0; i < entries.length; i++) {
        var ent = entries[i];
        var rec = recByIdx[ent.idx];
        rawTitles.add(rec.exactKey);
        members.push({ rec: rec, marker: ent.info.marker, num: ent.info.num, kind: ent.info.kind });
        if (ent.info.kind === 'explicit') explicitCount++;
        if (rec.cat) catSet.add(rec.cat);
        if (ent.info.num !== null && isFinite(ent.info.num)) numSet.add(ent.info.num);
        var st = ent.info.stem;
        stemFreq.set(st, (stemFreq.get(st) || 0) + 1);
      }

      /* 完全相同的标题属于重复条目，不算多卷合集。 */
      if (rawTitles.size < 2) return;
      var rawMemberBooks = members.map(function (m) { return m.rec.book; });
      if (allSameExistingSet(rawMemberBooks, setMap)) return;

      var bestStem = entries[0].info.stem;
      var bestCount = 0;
      stemFreq.forEach(function (cnt, st) {
        if (cnt > bestCount || (cnt === bestCount && st.length < bestStem.length)) {
          bestStem = st;
          bestCount = cnt;
        }
      });

      var isSequential = false;
      if (numSet.size >= 2) {
        var nums = Array.from(numSet).sort(function (a, b) { return a - b; });
        var stepOne = true;
        for (var n = 1; n < nums.length; n++) {
          if (nums[n] - nums[n - 1] !== 1) { stepOne = false; break; }
        }
        isSequential = stepOne;
      }

      var confidence = (explicitCount >= 2 || (isSequential && catSet.size <= 1)) ? 'high' : 'mid';
      members.sort(function (a, b) { return cmpNatural(a.rec.title, b.rec.title); });

      var partiallyGrouped = false;
      for (var p = 0; p < rawMemberBooks.length; p++) {
        var pk = bookKeyOf(rawMemberBooks[p]);
        if (pk && setMap.has(pk)) { partiallyGrouped = true; break; }
      }

      setSuggestions.push({
        key: key,
        name: bestStem,
        confidence: confidence,
        confidenceLabel: confidence === 'high' ? '高' : '中',
        partiallyGrouped: partiallyGrouped,
        memberCount: members.length,
        members: members,
        searchText: (bestStem + ' ' + members.map(function (m) { return m.rec.searchText; }).join(' ')).toLowerCase()
      });
    });

    setSuggestions.sort(function (a, b) {
      if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
      if (b.memberCount !== a.memberCount) return b.memberCount - a.memberCount;
      return cmpNatural(a.name, b.name);
    });

    /* 汇总统计 */
    var issues = [];
    var counts = {
      all: 0,
      missingCover: 0,
      titleIssue: 0,
      missingTags: 0,
      metaIssue: 0,
      missingPages: 0,
      sets: setSuggestions.length
    };
    for (var r = 0; r < recByIdx.length; r++) {
      var item = recByIdx[r];
      if (!item.reasons.length) continue;
      issues.push(item);
      counts.all++;
      if (item.flags.missingCover) counts.missingCover++;
      if (item.flags.titleIssue) counts.titleIssue++;
      if (item.flags.missingTags) counts.missingTags++;
      if (item.flags.metaIssue) counts.metaIssue++;
      if (item.flags.missingPages) counts.missingPages++;
    }

    var total = books.length;
    var cleanPct = total ? Math.round(((total - issues.length) / total) * 1000) / 10 : 100;
    var t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var animeInfo = null;
    try {
      if (window.MHANIME && typeof window.MHANIME.info === 'function') {
        animeInfo = window.MHANIME.info();
      }
    } catch (e) { animeInfo = null; }
    var animeAudit = auditAnime(opts && opts.anime);
    var animeCount = animeAudit.hasData ? animeAudit.total : ((animeInfo && Number(animeInfo.series)) || 0);

    return {
      generatedAt: new Date().toISOString(),
      total: total,
      issueEntries: issues.length,
      cleanPct: cleanPct,
      counts: counts,
      issues: issues,
      setSuggestions: setSuggestions,
      elapsedMs: Math.max(0, Math.round((t1 - t0) * 10) / 10),
      animeCount: animeCount,
      anime: animeAudit
    };
  }

  /* ---------------- 动画库离线体检（纯函数） ---------------- */

  function animeEmptyResult() {
    return {
      hasData: false,
      total: 0,
      localCount: 0,
      onlineCount: 0,
      issueEntries: 0,
      counts: { all: 0, missingEpisodes: 0, brokenPath: 0, onlineCard: 0, duplicate: 0 },
      issues: []
    };
  }

  function uniqueNums(list) {
    var out = [], seen = {};
    (list || []).forEach(function (n) {
      var v = Number(n);
      if (!isFinite(v) || v <= 0) return;
      v = Math.floor(v);
      if (seen[v]) return;
      seen[v] = 1;
      out.push(v);
    });
    return out;
  }

  function normAnimeTitle(s) {
    return cleanText(s).replace(/\s+/g, ' ').toLowerCase();
  }

  function auditAnime(animeData) {
    var list = Array.isArray(animeData)
      ? animeData
      : (animeData && Array.isArray(animeData.series) ? animeData.series : null);
    if (!list) return animeEmptyResult();

    var counts = { all: 0, missingEpisodes: 0, brokenPath: 0, onlineCard: 0, duplicate: 0 };
    var recs = [];
    var titleMap = new Map();
    var pathMap = new Map();
    var localCount = 0, onlineCount = 0;

    for (var i = 0; i < list.length; i++) {
      var s = list[i] || {};
      var online = !!s.online;
      if (online) onlineCount++; else localCount++;
      var name = cleanText(s.name || s.displayTitle || s.folder || s.dir || s.path) || '（未命名）';
      var dir = cleanText(s.dir || s.path || '');
      var flags = { missingEpisodes: false, brokenPath: false, onlineCard: false, duplicate: false };
      var reasons = [];
      var missingNums = [];

      if (online) {
        flags.onlineCard = true;
        var src = cleanText(s.source || '');
        var sid = cleanText(s.sid || '');
        var cnt = Number(s.count) || 0;
        var bits = [];
        if (!src && !sid) bits.push('在线源信息缺失');
        else if (src) bits.push('来源 ' + src);
        if (cnt > 0) bits.push('记录 ' + cnt + ' 集');
        reasons.push({
          type: 'onlineCard',
          sev: (!src && !sid) ? 'warn' : 'info',
          text: '在线卡' + (bits.length ? (' · ' + bits.join(' · ')) : '（仅在线源）')
        });
      } else {
        var eps = Array.isArray(s.eps) ? s.eps : [];
        var brokenEp = 0;
        for (var ei = 0; ei < eps.length; ei++) {
          var ep = eps[ei] || {};
          if (ep.exists === false || ep.missing === true || ep.gone === true || ep.localExists === false) brokenEp++;
        }
        var pathGone = s.localExists === false || s.dirExists === false || s.pathMissing === true
          || s.broken === true || s.stale === true || s.dirGone === true;
        if (pathGone) {
          flags.brokenPath = true;
          reasons.push({ type: 'brokenPath', sev: 'danger', text: '目录或文件路径失效' });
        }
        if (brokenEp > 0) {
          flags.brokenPath = true;
          reasons.push({ type: 'brokenPath', sev: 'danger', text: '剧集文件失效 ×' + brokenEp });
        }
        if (!dir && !eps.length) {
          flags.brokenPath = true;
          reasons.push({ type: 'brokenPath', sev: 'warn', text: '缺少本地目录与剧集' });
        } else if (!eps.length && !s.pending) {
          flags.brokenPath = true;
          reasons.push({ type: 'brokenPath', sev: 'warn', text: '本地无可用剧集文件（目录可能已失效）' });
        }

        var nums = [];
        for (var ni = 0; ni < eps.length; ni++) {
          var epObj = eps[ni] || {};
          var ev = Number(epObj.e);
          if (!(ev > 0) && epObj.e == null) ev = ni + 1;
          if (ev > 0) nums.push(ev);
        }
        nums = uniqueNums(nums);
        var maxNum = nums.length ? Math.max.apply(null, nums) : 0;
        var expected = 0;
        var aired = Number(s.bgmAired) || 0;
        var totalEps = Number(s.bgmEps) || 0;
        if (aired > 0) expected = aired;
        else if (s.bgmFinished === true && totalEps > 0) expected = totalEps;
        else if (Number(s.count) > nums.length) expected = Number(s.count);
        if (expected > 0) {
          for (var n = 1; n <= expected; n++) {
            if (nums.indexOf(n) < 0) missingNums.push(n);
          }
        } else if (maxNum > nums.length) {
          for (var m = 1; m <= maxNum; m++) {
            if (nums.indexOf(m) < 0) missingNums.push(m);
          }
        }
        if (Array.isArray(s.missing)) {
          missingNums = uniqueNums(missingNums.concat(s.missing));
        }
        if (missingNums.length) {
          flags.missingEpisodes = true;
          var haveTxt = nums.length ? ('，本地已有 ' + nums.length + ' 集') : '';
          reasons.push({
            type: 'missingEpisodes',
            sev: 'warn',
            text: '缺 ' + missingNums.length + ' 集' + haveTxt
          });
        }
      }

      var rec = {
        kind: 'anime',
        title: name,
        name: name,
        dir: dir,
        path: dir,
        online: online,
        series: s,
        flags: flags,
        reasons: reasons,
        missingEpisodes: missingNums,
        searchText: (name + ' ' + dir + ' ' + cleanText(s.source || '') + ' ' + cleanText(s.tag || '')).toLowerCase()
      };
      recs.push(rec);
      var tk = normAnimeTitle(name);
      if (tk) {
        var tl = titleMap.get(tk);
        if (!tl) { tl = []; titleMap.set(tk, tl); }
        tl.push(rec);
      }
      var pk = normPath(dir);
      if (pk) {
        var pl = pathMap.get(pk);
        if (!pl) { pl = []; pathMap.set(pk, pl); }
        pl.push(rec);
      }
    }

    function markDup(map, label) {
      map.forEach(function (group) {
        if (group.length < 2) return;
        var text = label + '重复 ×' + group.length;
        for (var i = 0; i < group.length; i++) {
          var r = group[i];
          if (r.__dupLabels && r.__dupLabels[text]) continue;
          r.__dupLabels = r.__dupLabels || {};
          r.__dupLabels[text] = 1;
          r.flags.duplicate = true;
          r.reasons.push({ type: 'duplicate', sev: 'warn', text: text });
        }
      });
    }
    markDup(titleMap, '标题');
    markDup(pathMap, '路径');

    var issues = [];
    for (var r = 0; r < recs.length; r++) {
      var item = recs[r];
      delete item.__dupLabels;
      if (!item.reasons.length) continue;
      issues.push(item);
      counts.all++;
      if (item.flags.missingEpisodes) counts.missingEpisodes++;
      if (item.flags.brokenPath) counts.brokenPath++;
      if (item.flags.onlineCard) counts.onlineCard++;
      if (item.flags.duplicate) counts.duplicate++;
    }

    return {
      hasData: true,
      total: list.length,
      localCount: localCount,
      onlineCount: onlineCount,
      issueEntries: issues.length,
      counts: counts,
      issues: issues
    };
  }

  LH.audit = runAudit;
  LH.auditAnime = auditAnime;
  LH._ = LH._ || {};
  LH._.bookKeyOf = bookKeyOf;
})();
