/** 下载弹层子模块（从 lib-actions/batch.js 拆出）：单本与批量共用同一个下载卡片。 */
'use strict';

function libOpenDownloadModal(all, mergeName) {
  all = all || [];
  var flat = [], seenBook = {};
  all.forEach(function (b) {
    if (!b) return;
    var list = (b._setMembers && b._setMembers.length) ? b._setMembers : [b];
    list.forEach(function (x) {
      if (!x) return;
      var k = String(x.id);
      if (seenBook[k]) return;
      seenBook[k] = 1;
      flat.push(x);
    });
  });
  all = flat;
  if (!all.length) return toast('先勾选要下载的书');
  mergeName = String(mergeName || '').trim();

  function pagesOf(b) {
    var m = libMeta(b);
    return m.pages || m.images || m.archImages || 0;
  }
  function kindOf(b) {
    var m = libMeta(b);
    if (!m.isArchive) return '图集';
    return String(m.archExt || '').toUpperCase() || '压缩包';
  }
  /** 这个格式下，这本书**真的能做**吗（不做就跳过，不是禁用入口）。 */
  function canDo(b, format) {
    var m = libMeta(b);
    /* folder 不再只认"频道里有" —— 本机有文件的书也能下成图集目录。 */
    if (format === 'folder') return m.canDownload || (m.localExists && !b.cloudOnly);
    return m.localExists && !b.cloudOnly;
  }
  function fmtIcon(f) {
    if (f === 'folder') return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
    if (f === 'zip') return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.5h13v15h-13z"/><path d="M12 4.5v3M12 9.5v2M12 13.5v2M12 17.5v1"/></svg>';
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3.5h6.8l4.2 4.2v12.8H7z"/><path d="M13.8 3.5v4.2H18"/><path d="M9.6 15.2h4.8M9.6 12h4.8"/></svg>';
  }
  function rowFor(b, i) {
    var n = pagesOf(b);
    var thumb = '';
    try { thumb = (typeof libCoverUrl === 'function') ? libCoverUrl(b, undefined, LIB_W_DLM) : ''; } catch (e) { thumb = ''; }
    /* 勾选框直接复用全站卡片多选的 .cellchk 资源，不再自画一套。 */
    return '<label class="dlm-vol on" data-i="' + i + '">'
      + '<span class="cellchk dlm-ck"><input type="checkbox" data-i="' + i + '" checked><span></span></span>'
      + '<span class="dlm-idx">' + (i + 1) + '</span>'
      + '<span class="dlm-thumb">' + (thumb ? ('<img src="' + escAttr(thumb) + '" alt="" loading="lazy" decoding="async">') : '') + '</span>'
      + '<span class="dlm-vol-t"><b>' + escAttr(b.title || '') + '</b>'
      + '<i>' + (n ? n + ' 页 · ' : '') + kindOf(b) + '</i></span></label>';
  }
  function fmtCard(f, title, desc) {
    return '<button type="button" class="dlm-fmt" data-f="' + f + '">'
      + '<span class="dlm-ico">' + fmtIcon(f) + '</span>'
      + '<span class="dlm-fmt-t"><b>' + title + '</b><i class="dlm-fmt-d">' + desc + '</i></span></button>';
  }

  /* 落点：弹层里明写出来，随时能换；「下次还用这个目录」决定是否写入设置。 */
  var cfgDest = ((get('downloadRoot') && get('downloadRoot').value) || '').trim();

  var wrap = document.createElement('div');
  wrap.className = 'modal dlm';
  wrap.innerHTML = '<div class="modalbox dlm-box" role="dialog" aria-modal="true" aria-label="下载">'
    + '<div class="mhead dlm-head">'
    + '<div class="dlm-title"><b>下载</b><span class="dlm-badge" id="dlmBadge"></span></div>'
    + '<button type="button" class="dlm-x" data-a="close" aria-label="关闭">'
    + '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
    + '</button></div>'
    + '<div class="mbody dlm-body">'
    + (all.length > 1
      ? '<div class="dlm-sectop"><span class="spgt">要下载哪几卷</span>'
        + '<span class="dlm-tools"><button type="button" data-a="all">全选</button>'
        + '<button type="button" data-a="none">清空</button></span></div>'
        + '<div class="dlm-vols" id="dlmVols">' + all.map(rowFor).join('') + '</div>'
      : '')
    + '<div class="dlm-destbox">'
    + '<div class="dlm-destrow"><span class="spgt dlm-lb">保存到</span>'
    + '<span class="dlm-path" id="dlDestPath"' + (cfgDest ? '' : ' class="unset"')
    + ' title="' + escAttr(cfgDest) + '">'
    + (cfgDest ? escAttr(cfgDest) : '还没选目录') + '</span>'
    + '<button type="button" class="ghost small dlm-mini" id="dlDestPick">更改…</button></div>'
    + '<label class="check dlm-rem"><sl-switch id="dlRemember" checked></sl-switch>'
    + '<span>下次还用这个目录</span></label>'
    + '</div>'
    + '<div class="dlm-modebox" id="dlModeBox">'
    + '<span class="spgt dlm-lb">多本怎么放</span>'
    + '<div class="seg" id="dlModeSeg"><span class="seg-thumb" aria-hidden="true"></span>'
    + '<button type="button" data-mode="split" class="on">每本单独</button>'
    + '<button type="button" data-mode="merge">合并成一个文件</button>'
    + '</div></div>'
    + '<div class="spgt dlm-fmt-label">下载方式</div>'
    + '<div class="dlm-fmts">'
    + fmtCard('folder', '图集目录', '每本一个文件夹')
    + fmtCard('zip', 'ZIP 压缩包', '每本一个 zip')
    + fmtCard('pdf', 'PDF 文档', '每本一个 PDF')
    + '</div>'
    + '<div class="dlm-hint" id="dlmHint"></div>'
    + '</div></div>';

  var done = false;
  var escPop = null;
  function closeModal() {
    if (done) return;
    done = true;
    if (escPop) { escPop(); escPop = null; }
    if (window.MHFOCUS) window.MHFOCUS.leave(wrap);
    if (typeof MHMOTION !== 'undefined' && MHMOTION.leave) MHMOTION.leave(wrap, function () { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); });
    else if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
  }
  wrap.onclick = function (ev) { if (ev.target === wrap) closeModal(); };
  document.body.appendChild(wrap);
  if (typeof MHMOTION !== 'undefined' && MHMOTION.enter) MHMOTION.enter(wrap);
  if (window.MHFOCUS) window.MHFOCUS.enter(wrap);
  escPop = window.MHESC ? window.MHESC.push(closeModal, { modal: true }) : null;
  wrap.querySelector('[data-a="close"]').onclick = closeModal;

  /* 勾选状态用弹层内的局部对象，不碰 SEL。 */
  var picked = {};
  all.forEach(function (b, i) { picked[String(i)] = true; });
  var mergeMode = 'split';
  var modeBox = wrap.querySelector('#dlModeBox');
  var modeSeg = wrap.querySelector('#dlModeSeg');
  var badgeEl = wrap.querySelector('#dlmBadge');
  var hintEl = wrap.querySelector('#dlmHint');
  var folderDesc = wrap.querySelector('[data-f="folder"] .dlm-fmt-d');
  var zipDesc = wrap.querySelector('[data-f="zip"] .dlm-fmt-d');
  var pdfDesc = wrap.querySelector('[data-f="pdf"] .dlm-fmt-d');
  function chosen() {
    return all.filter(function (b, i) { return picked[String(i)]; });
  }
  function syncModeUi() {
    var n = chosen().length;
    if (n < 2 && mergeMode === 'merge') mergeMode = 'split';
    if (modeSeg) {
      modeSeg.querySelectorAll('button[data-mode]').forEach(function (x) {
        x.classList.toggle('on', x.dataset.mode === mergeMode);
        if (x.dataset.mode === 'merge') x.disabled = n < 2;
      });
      setTimeout(function () { if (window.SEG) { try { SEG.sync(modeSeg); } catch (e) { } } }, 0);
    }
    var mg = mergeMode === 'merge' && n >= 2;
    if (folderDesc) folderDesc.textContent = mg ? '合并成一个文件夹' : '每本一个文件夹';
    if (zipDesc) zipDesc.textContent = mg ? '合并成一个 zip' : '每本一个 zip';
    if (pdfDesc) pdfDesc.textContent = mg ? '合并成一个 PDF' : '每本一个 PDF';
    if (hintEl) {
      if (!n) hintEl.textContent = '至少勾选一卷才能下载';
      else if (mg) hintEl.textContent = '按勾选顺序把所有卷的页面排进同一个文件（图集目录则连续编号进同一个文件夹）；重名会自动加 (2)';
      else if (n >= 2) hintEl.textContent = '每本单独生成一个文件；想合成一个就切到「合并成一个文件」';
      else hintEl.textContent = '点一种下载方式开始';
    }
  }
  function syncHead() {
    var n = chosen().length;
    if (badgeEl) badgeEl.textContent = (all.length > 1 ? ('已选 ' + n + ' / ' + all.length + ' 部') : '1 部');
    wrap.querySelectorAll('[data-f]').forEach(function (x) { x.disabled = !n; });
    syncModeUi();
  }
  wrap.querySelectorAll('.dlm-vol').forEach(function (row) {
    var i = row.dataset.i;
    var cb = row.querySelector('input[type="checkbox"]');
    if (!cb) return;
    cb.onchange = function () {
      picked[String(i)] = !!cb.checked;
      row.classList.toggle('on', !!cb.checked);
      syncHead();
    };
  });
  function setAllVolumes(on) {
    all.forEach(function (b, i) {
      picked[String(i)] = on;
      var row = wrap.querySelector('.dlm-vol[data-i="' + i + '"]');
      if (!row) return;
      var cb = row.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = on;
      row.classList.toggle('on', on);
    });
    syncHead();
  }
  var allBtn = wrap.querySelector('[data-a="all"]');
  if (allBtn) allBtn.onclick = function () { setAllVolumes(true); };
  var noneBtn = wrap.querySelector('[data-a="none"]');
  if (noneBtn) noneBtn.onclick = function () { setAllVolumes(false); };
  if (modeSeg) {
    modeSeg.querySelectorAll('button[data-mode]').forEach(function (b) {
      b.onclick = function () {
        if (b.dataset.mode === 'merge' && chosen().length < 2) return;
        mergeMode = b.dataset.mode === 'merge' ? 'merge' : 'split';
        syncModeUi();
      };
    });
  }

  var dest = cfgDest;
  var pathEl = wrap.querySelector('#dlDestPath');
  var remEl = wrap.querySelector('#dlRemember');
  function showDest(p) {
    if (!pathEl) return;
    pathEl.textContent = p || '还没选目录';
    pathEl.classList.toggle('unset', !p);
    pathEl.title = p || '';
  }
  var pickBtn = wrap.querySelector('#dlDestPick');
  if (pickBtn) {
    pickBtn.onclick = async function () {
      var mg = (get('mangaRoot') && get('mangaRoot').value || '').trim();
      var p = await pickFolder(dest || mg);
      if (!p) return;
      dest = p;
      showDest(p);
    };
  }

  wrap.querySelectorAll('[data-f]').forEach(function (btn) {
    btn.onclick = async function () {
      var f = btn.dataset.f;
      var sel = chosen();
      if (!sel.length) return toast('至少选一本');
      var ok = sel.filter(function (b) { return canDo(b, f); });
      if (!ok.length) {
        return toast(f === 'folder'
          ? '这些书既不在本机、频道里也没有记录，取不回来'
          : ('这些书本机都没有文件，' + (f === 'zip' ? '打不了包' : '导不了 PDF')), 6000);
      }
      if (!dest) {
        var mg2 = (get('mangaRoot') && get('mangaRoot').value || '').trim();
        dest = await pickFolder(mg2);
        if (!dest) return toast('还没有落点目录 —— 点「更改…」选一个再下载', 6000);
        showDest(dest);
      }
      var remember = !!(remEl && remEl.checked);
      var skip = sel.length - ok.length;
      var merge = mergeMode === 'merge' && ok.length >= 2;
      closeModal();
      if (skip) {
        toast('跳过 ' + skip + ' 本（' + (f === 'folder' ? '本机和频道都没有' : '本机没有文件') + '）', 5000);
      }
      callDep('libDownload', ok.map(function (b) { return b.id; }),
        { format: f, dest: dest, remember: remember, perBook: !merge,
          merge: merge, name: merge ? (mergeName || '合并下载') : '' });
    };
  });
  syncHead();
}
