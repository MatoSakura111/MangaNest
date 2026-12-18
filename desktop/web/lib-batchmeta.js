/* ============================================================================
 批量元数据
   ----------------------------------------------------------------------------
   书架勾选多本之后，一次改作者 / 标签 / 简介，或者按「[作者] 书名」批量提取。
   以前只能一本一本打开详情卡改，200 本就是 200 轮。

   三条硬约束：
     1. **只提交勾选的字段**。没勾的键后端一个字都不动（见 bookmeta.put_many）。
     2. **提取是猜的，不许盖手填**。应用提取结果时 overwrite=false，
        后端会把已有手填的字段跳过，前端也把那些行标出来。
     3. **一次请求**。200 本 = 一个 POST，后端一次落盘；绝不在这里循环调单本接口。
   ============================================================================ */
'use strict';

var LIBBATCHMETA = (function () {
  /** 书对象 → 元数据键。分话书的 path 是 `<zip>#<子目录>`，后端认这个形状。 */
  function pathOf(b) { return (b && (b.path || b.vpath)) || ''; }

  function close(wrap) {
    if (typeof MHMOTION !== 'undefined') MHMOTION.leave(wrap);
    else if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
  }

  function open(books) {
    var seen = {};
    var paths = [];
    (books || []).forEach(function (b) {
      var p = pathOf(b);
      if (!p || seen[p]) return;
      seen[p] = 1;
      paths.push(p);
    });
    if (!paths.length) { toast('先勾选要改的书'); return; }

    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = '<div class="modalbox" style="width:min(700px,96vw)">'
      + '<div class="mhead"><b>批量元数据</b>'
      + '<span class="hint">已选 ' + paths.length + ' 本</span></div>'
      + '<div class="mbody">'
      + '<p class="hint">只改勾选的字段；没勾的一个字都不动。勾了但留空 = 清掉这一项。</p>'
      + '<div class="bmrow"><label class="bmcheck">'
      + '<input type="checkbox" data-f="author"> 作者</label>'
      + '<input type="text" data-in="author" placeholder="例如：藤本树" maxlength="200"></div>'
      + '<div class="bmrow"><label class="bmcheck">'
      + '<input type="checkbox" data-f="tags"> 标签</label>'
      + '<input type="text" data-in="tags" placeholder="逗号分隔，例如：纯爱，短篇" maxlength="600">'
      + '<select data-in="tagmode" title="追加 = 保留每本已有的标签">'
      + '<option value="add">追加</option><option value="replace">替换</option></select></div>'
      + '<div class="bmrow bmcol"><label class="bmcheck">'
      + '<input type="checkbox" data-f="summary"> 简介</label>'
      + '<textarea data-in="summary" rows="3" maxlength="4000"'
      + ' placeholder="会覆盖这 ' + paths.length + ' 本的简介"></textarea></div>'
      + '<div class="bmplan">'
      + '<button class="ghost small" type="button" data-a="scan">从文件名提取作者</button>'
      + '<span class="hint" data-a="scanmsg">只认书名开头的 [作者] 或 【作者】，猜不到的不编</span>'
      + '</div>'
      + '<div class="bmplanlist" hidden></div>'
      + '</div>'
      + '<div class="mfoot"><span class="hint" data-a="foot"></span>'
      + '<span class="bmfootbtns">'
      + '<button class="ghost" type="button" data-a="cancel">取消</button>'
      + '<button class="primary" type="button" data-a="save">保存</button>'
      + '</span></div></div>';
    document.body.appendChild(wrap);
    if (typeof MHMOTION !== 'undefined') MHMOTION.enter(wrap);

    function q(sel) { return wrap.querySelector(sel); }
    function qa(sel) { return Array.prototype.slice.call(wrap.querySelectorAll(sel)); }
    function checked(name) {
      var cb = q('[data-f="' + name + '"]');
      return !!(cb && cb.checked);
    }
    function val(name) {
      var el = q('[data-in="' + name + '"]');
      return el ? String(el.value || '') : '';
    }
    var foot = q('[data-a="foot"]');
    var listBox = q('.bmplanlist');

    function syncFoot() {
      var n = ['author', 'tags', 'summary'].filter(checked).length;
      foot.textContent = n ? ('将修改 ' + n + ' 个字段') : '还没勾选要改的字段';
    }
    qa('[data-f]').forEach(function (cb) { cb.onchange = syncFoot; });
    syncFoot();

    q('[data-a="cancel"]').onclick = function () { close(wrap); };
    wrap.addEventListener('click', function (ev) {
      if (ev.target === wrap) close(wrap);   // 点遮罩关掉，和项目其它弹层一致
    });

    /* ---------------- 统一填写 ---------------- */
    q('[data-a="save"]').onclick = async function () {
      var set = {};
      if (checked('author')) set.author = val('author');
      if (checked('tags')) {
        if (val('tagmode') === 'replace') set.tags = val('tags');
      }
      if (checked('summary')) set.summary = val('summary');
      if (!Object.keys(set).length && !(checked('tags') && val('tagmode') === 'add')) {
        return toast('先勾选要改的字段');
      }
      var clearing = (checked('author') && !set.author)
        || (checked('summary') && !set.summary)
        || (checked('tags') && val('tagmode') === 'replace' && !set.tags);
      if (clearing) {
        var okClear = await ask('有字段是空的，保存会**清掉**这 ' + paths.length
          + ' 本对应的内容。继续吗？');
        if (!okClear) return;
      }
      var body = { paths: paths, set: set, overwrite: true };
      if (checked('tags') && val('tagmode') === 'add' && val('tags')) {
        body.addTags = val('tags');
      }
      var btn = q('[data-a="save"]');
      btn.disabled = true;
      btn.textContent = '正在保存…';
      try {
        var r = await post('/api/book/meta/batch', body);
        if (!r || r.ok === false) throw new Error((r && r.error) || '接口没回话');
        toast('已更新 ' + (r.saved || 0) + ' 本'
          + (r.skipped ? ('，' + r.skipped + ' 本无需改动') : ''), 5000);
        close(wrap);
      } catch (e) {
        toast('没存上：' + ((e && e.message) || e), 6000);
        btn.disabled = false;
        btn.textContent = '保存';
      }
    };

    /* ---------------- 从文件名提取 ---------------- */
    var scanBtn = q('[data-a="scan"]');
    var scanMsg = q('[data-a="scanmsg"]');
    scanBtn.onclick = function () {
      scanBtn.disabled = true;
      scanMsg.textContent = '正在读文件名…';
      post('/api/book/meta/plan', { paths: paths }).then(function (r) {
        scanBtn.disabled = false;
        if (!r || r.ok === false) {
          scanMsg.textContent = '读取失败：' + ((r && r.error) || '接口没回话');
          return;
        }
        drawPlan(r);
      }).catch(function (e) {
        scanBtn.disabled = false;
        scanMsg.textContent = '读取失败：' + ((e && e.message) || e);
      });
    };

    function drawPlan(r) {
      var hit = (r.rows || []).filter(function (x) { return x.author; });
      listBox.innerHTML = '';
      listBox.hidden = false;
      if (!hit.length) {
        scanMsg.textContent = '这 ' + r.total + ' 本的书名里都没有 [作者] 或 【作者】';
        return;
      }
      scanMsg.textContent = '共 ' + r.total + ' 本，能认出 ' + r.matched + ' 本'
        + (r.blocked ? ('；其中 ' + r.blocked + ' 本已有手填作者，不会被覆盖') : '');

      var head = document.createElement('div');
      head.className = 'bmplanhead';
      head.innerHTML = '<span>提取结果</span>'
        + '<button class="primary small" type="button" data-a="apply">应用</button>';
      listBox.appendChild(head);

      var shown = hit.slice(0, 200);
      shown.forEach(function (row) {
        var line = document.createElement('label');
        line.className = 'bmplanrow' + (row.blocked ? ' blocked' : '');
        line.innerHTML = '<input type="checkbox"'
          + (row.blocked ? ' disabled' : ' checked')
          + ' data-path="' + escAttr(row.path) + '">'
          + '<b>' + escText(row.author) + '</b>'
          + '<span class="bmtitle">' + escText(row.title) + '</span>'
          + (row.blocked
            ? '<i class="hint">已有手填：' + escText(row.current) + '</i>' : '');
        listBox.appendChild(line);
      });
      if (hit.length > shown.length) {
        var more = document.createElement('p');
        more.className = 'hint';
        more.textContent = '列表只显示前 200 本；应用时会写入全部 '
          + hit.length + ' 本（已有手填的仍会跳过）。';
        listBox.appendChild(more);
      }

      var apply = head.querySelector('[data-a="apply"]');
      apply.onclick = async function () {
        var rows = Array.prototype.slice.call(listBox.querySelectorAll('[data-path]'))
          .filter(function (cb) { return cb.checked && !cb.disabled; })
          .map(function (cb) { return cb.getAttribute('data-path'); });
        if (!rows.length) return toast('没有勾选要应用的书');
        // 只显示前 200 本时，未显示的部分也要一起写（人已经确认了"应用"）
        if (hit.length > shown.length) {
          hit.slice(shown.length).forEach(function (row) {
            if (!row.blocked) rows.push(row.path);
          });
        }
        var ok = await ask('把提取到的作者写入 ' + rows.length
          + ' 本？已经手填过的不会被覆盖。');
        if (!ok) return;
        apply.disabled = true;
        apply.textContent = '正在写入…';
        var byPath = {};
        hit.forEach(function (x) { byPath[x.path] = x; });
        try {
          var res = await post('/api/book/meta/batch', {
            items: rows.map(function (p) {
              return { path: p, meta: { author: (byPath[p] || {}).author || '' } };
            }),
            overwrite: false
          });
          if (!res || res.ok === false) throw new Error((res && res.error) || '接口没回话');
          toast('已写入 ' + (res.saved || 0) + ' 本的作者', 5000);
          close(wrap);
        } catch (e) {
          toast('没写成：' + ((e && e.message) || e), 6000);
          apply.disabled = false;
          apply.textContent = '应用';
        }
      };
    }
  }

  /* 按钮用的是 data-batchmeta（不是 data-libop）：批量条里那套 data-libop 由
     lib-controller 统一分发给 BATCH，这里不想再往 lib-actions.js 里塞代码 ——
     那个文件已经 2000 行了。 */
  function bind() {
    var btn = document.getElementById('libBatchMeta');
    if (btn) btn.onclick = function () { open(SEL.selectedBooks()); };
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }

  return { open: open };
})();
