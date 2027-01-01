/* 库体检报告导出：JSON / Markdown 剪贴板复制，零磁盘写入。 */
(function () {
  'use strict';

  var LH = window.LIBHEALTH = window.LIBHEALTH || {};
  var _ = LH._ = LH._ || {};

  function say(msg, ms) {
    if (typeof window.toast === 'function') window.toast(msg, ms);
  }

  function animeOf(audit) {
    return (audit && audit.anime) || {
      hasData: false, total: 0, localCount: 0, onlineCount: 0, issueEntries: 0,
      counts: { all: 0, missingEpisodes: 0, brokenPath: 0, onlineCard: 0, duplicate: 0 },
      issues: []
    };
  }

  function buildJsonReport(audit) {
    var an = animeOf(audit);
    return JSON.stringify({
      generatedAt: audit.generatedAt,
      summary: {
        total: audit.total,
        issueEntries: audit.issueEntries,
        suggestedSets: audit.setSuggestions.length,
        cleanPct: audit.cleanPct,
        counts: audit.counts,
        animeTotal: an.total,
        animeIssueEntries: an.issueEntries
      },
      issues: audit.issues.map(function (it) {
        return {
          title: it.title,
          path: it.path,
          category: it.cat,
          reasons: it.reasons.map(function (r) { return r.text; })
        };
      }),
      suggestedSets: audit.setSuggestions.map(function (g) {
        return {
          suggestedName: g.name,
          confidence: g.confidenceLabel,
          partiallyGrouped: g.partiallyGrouped,
          members: g.members.map(function (m) {
            return { title: m.rec.title, path: m.rec.path, marker: m.marker };
          })
        };
      }),
      anime: {
        hasData: !!an.hasData,
        total: an.total,
        localCount: an.localCount || 0,
        onlineCount: an.onlineCount || 0,
        issueEntries: an.issueEntries,
        counts: an.counts,
        issues: (an.issues || []).map(function (it) {
          return {
            title: it.title,
            dir: it.dir || it.path || '',
            online: !!it.online,
            reasons: (it.reasons || []).map(function (r) { return r.text; })
          };
        })
      }
    }, null, 2);
  }

  function buildMarkdownReport(audit) {
    var an = animeOf(audit);
    var lines = [
      '# MangaNest 库体检报告',
      '',
      '- 生成时间：' + audit.generatedAt,
      '- 总条目：' + audit.total + ' 部',
      '- 待处理条目：' + audit.issueEntries + ' 部（健康度 ' + audit.cleanPct + '%）',
      '- 建议合集：' + audit.setSuggestions.length + ' 组',
      '- 动画库：' + (an.hasData ? (an.total + ' 部（问题 ' + an.issueEntries + ' 部）') : '未获取数据'),
      ''
    ];
    if (audit.issues.length) {
      lines.push('## 问题清单');
      lines.push('');
      for (var i = 0; i < audit.issues.length; i++) {
        var it = audit.issues[i];
        var rs = it.reasons.map(function (r) { return r.text; }).join('、');
        lines.push('- [ ] **' + it.title + '** — ' + rs + (it.path ? (' (`' + it.path + '`)') : ''));
      }
      lines.push('');
    }
    if (audit.setSuggestions.length) {
      lines.push('## 智能合集建议');
      lines.push('');
      for (var g = 0; g < audit.setSuggestions.length; g++) {
        var grp = audit.setSuggestions[g];
        lines.push('### ' + grp.name + '（置信度：' + grp.confidenceLabel + ' · ' + grp.memberCount + ' 卷）');
        for (var m = 0; m < grp.members.length; m++) {
          var mem = grp.members[m];
          lines.push('- [ ] ' + mem.rec.title + (mem.marker ? (' `' + mem.marker + '`') : ''));
        }
        lines.push('');
      }
    }
    if (an.hasData) {
      lines.push('## 动画库体检');
      lines.push('');
      lines.push('- 条目：' + an.total + ' 部（本地 ' + (an.localCount || 0) + ' · 在线卡 ' + (an.onlineCount || 0) + '）');
      lines.push('- 问题条目：' + an.issueEntries + ' 部');
      lines.push('');
      if ((an.issues || []).length) {
        for (var ai = 0; ai < an.issues.length; ai++) {
          var ae = an.issues[ai];
          var ars = (ae.reasons || []).map(function (r) { return r.text; }).join('、');
          lines.push('- [ ] **' + ae.title + '** — ' + ars + ((ae.dir || ae.path) ? (' (`' + (ae.dir || ae.path) + '`)') : ''));
        }
        lines.push('');
      }
    }
    if (!audit.issues.length && !audit.setSuggestions.length && !(an.hasData && an.issues && an.issues.length)) {
      lines.push('当前本地库未发现明显异常或待合并的多卷条目。');
    }
    return lines.join('\n');
  }

  function copyReport(text, label) {
    function done(ok) {
      say(ok ? ('已复制' + label) : ('复制' + label + '失败，请检查剪贴板权限'), 3200);
    }
    if (typeof window.copyText === 'function') {
      window.copyText(text).then(done, function () { done(false); });
    } else {
      done(false);
    }
  }

  _.say = say;
  _.buildJsonReport = buildJsonReport;
  _.buildMarkdownReport = buildMarkdownReport;
  _.copyReport = copyReport;
})();
