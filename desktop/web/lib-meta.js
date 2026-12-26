/* ============================================================================
 详情卡的元数据
   ----------------------------------------------------------------------------
   从 lib-actions.js 抽出来的：那边本来 1900 多行，再塞 90 行就过 2000，
   而 2000 行是这个项目的硬线（lint_philosophy 的 huge_files）。
   这里只做三件事：拉一次 /api/book/meta、画作者/标签/简介、就地编辑。

   来源照实标：手填 > ComicInfo.xml > 文件名方括号。猜的就写"从文件名猜的"。
   ============================================================================ */
'use strict';

var LIBMETA = (function () {
  function attach(wrap, path, close) {
    if (!wrap || !path) return;
    var now = { author: '', tags: [], summary: '' };

    function fill(d) {
      now = { author: (d && d.meta && d.meta.author) || '',
              tags: (d && d.meta && d.meta.tags) || [],
              summary: (d && d.meta && d.meta.summary) || '' };
      var dl = wrap.querySelector('.infolist');
      if (!dl) return;
      var src = (d && d.source) || '';
      var note = src === 'comicinfo' ? '（来自 ComicInfo.xml）'
        : (src === 'filename' ? '（从文件名猜的）' : '');
      var add = '';
      if (now.author) {
        add += '<dt>作者</dt><dd>' + escText(now.author)
          + (note ? ' <i class="infosrc">' + escText(note) + '</i>' : '') + '</dd>';
      }
      if (now.tags.length) add += '<dt>标签</dt><dd>' + escText(now.tags.join(' · ')) + '</dd>';
      if (now.summary) add += '<dt>简介</dt><dd class="infosum">' + escText(now.summary) + '</dd>';

      /* 异步补进来的行打 data-metarow；重画先摘上一批，不然会出现第二份作者。 */
      Array.prototype.forEach.call(dl.querySelectorAll('[data-metarow]'), function (el) {
        el.parentNode.removeChild(el);
      });
      var tmp = document.createElement('div');
      tmp.innerHTML = add
        || '<dt>元数据</dt><dd class="infonone">还没填 —— 可以手填作者 / 标签 / 简介</dd>';
      var idDt = null;
      Array.prototype.forEach.call(dl.querySelectorAll('dt'), function (dt) {
        if (dt.textContent === '标识') idDt = dt;
      });
      Array.prototype.slice.call(tmp.children).forEach(function (el) {
        el.setAttribute('data-metarow', '1');
        if (idDt) dl.insertBefore(el, idDt);
        else dl.appendChild(el);
      });
    }

    api('/api/book/meta?path=' + encodeURIComponent(path)).then(fill).catch(function (e) {
      /* 读不到就按"没有元数据"画 —— 详情卡不该因为这一节整块空着。
         不伪装成"没填"以外的状态（下面那句会照常写"还没填"）。 */
      fill(null);
      if (window.DIAG && DIAG.add) DIAG.add('元数据读取失败：' + ((e && e.message) || e));
    });

    var btn = wrap.querySelector('[data-a="meta"]');
    if (!btn) return;
    btn.onclick = function () {
      var body = wrap.querySelector('.mbody');
      var foot = wrap.querySelector('.mfoot');
      body.innerHTML = '<div class="metaedit">'
        + '<label>作者<input id="metaAuthor" type="text" value="' + escAttr(now.author) + '"'
        + ' placeholder="留空 = 不写"></label>'
        + '<label>标签<input id="metaTags" type="text"'
        + ' value="' + escAttr(now.tags.join('，')) + '" placeholder="逗号分隔"></label>'
        + '<label>简介<textarea id="metaSummary" rows="4">'
        + escText(now.summary) + '</textarea></label>'
        + '<p class="hint">手填的会一直留着，压过 ComicInfo.xml 和文件名里的猜测。</p>'
        + '</div>';
      if (window.ANIM && ANIM.paneIn) ANIM.paneIn(body, { axis: 'x', dir: 1, dist: 10, ms: 170, from: .25 });
      foot.innerHTML = '<button class="ghost" type="button" data-a="cancel">取消</button>'
        + '<button class="primary" type="button" data-a="save">保存</button>';
      foot.querySelector('[data-a="cancel"]').onclick = function () { close(); };
      foot.querySelector('[data-a="save"]').onclick = function () {
        var payload = {
          author: (document.getElementById('metaAuthor') || {}).value || '',
          tags: (document.getElementById('metaTags') || {}).value || '',
          summary: (document.getElementById('metaSummary') || {}).value || ''
        };
        post('/api/book/meta', { path: path, meta: payload }).then(function (r) {
          if (!r || r.ok === false) {
            return toast('没存上：' + ((r && r.error) || '接口没回话'), 5000);
          }
          toast('作者 / 标签 / 简介已保存', 3500);
          close();
        }).catch(function (e) { toast('没存上：' + ((e && e.message) || e), 5000); });
      };
    };
  }

  return { attach: attach };
})();
