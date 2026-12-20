/* 离线库体检报告导出：JSON / Markdown 剪贴板复制，零磁盘写入。 */
(function () {
  'use strict';

  var LH = window.LIBHEALTH = window.LIBHEALTH || {};
  var _ = LH._ = LH._ || {};

  function say(msg, ms) {
    if (typeof window.toast === 'function') window.toast(msg, ms);
  }

  function buildJsonReport(audit) {
    return JSON.stringify({
      generatedAt: audit.generatedAt,
      summary: {
        total: audit.total,
        issueEntries: audit.issueEntries,
        suggestedSets: audit.setSuggestions.length,
        cleanPct: audit.cleanPct,
        counts: audit.counts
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
      })
    }, null, 2);
  }

  function buildMarkdownReport(audit) {
    var lines = [
      '# MangaNest 离线库体检报告',
      '',
      '- 生成时间：' + audit.generatedAt,
      '- 总条目：' + audit.total + ' 部',
      '- 待处理条目：' + audit.issueEntries + ' 部（健康度 ' + audit.cleanPct + '%）',
      '- 建议合集：' + audit.setSuggestions.length + ' 组',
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
    if (!audit.issues.length && !audit.setSuggestions.length) {
      lines.push('当前本地库未发现明显异常或待合并的多卷条目。');
    }
    return lines.join('\n');
  }

  function copyReport(text, label) {
    function done(ok) {
      say(ok ? ('已复制' + label) : ('复制' + label + '失败，请检查剪贴板权限'), 3200);
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () {
        if (typeof window.copyText === 'function') {
          window.copyText(text).then(done, function () { done(false); });
        } else {
          done(false);
        }
      });
      return;
    }
    if (typeof window.copyText === 'function') {
      window.copyText(text).then(done, function () { done(false); });
      return;
    }
    done(false);
  }

  _.say = say;
  _.buildJsonReport = buildJsonReport;
  _.buildMarkdownReport = buildMarkdownReport;
  _.copyReport = copyReport;
})();
