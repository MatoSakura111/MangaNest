/* ============================ 配置快照导出/导入 + WebDAV / Alist 远程库（双端共用） ============================ */
(function () {
  on('snapExportBtn', function () {
    var expBtn = this;
    expBtn.disabled = true;
    var stamp = new Date().toISOString().slice(0, 10);
    var fileName = 'manganest-snapshot-' + stamp + '.json';
    function downloadFallback(snap) {
      var blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
      if (window.ANIM && typeof window.ANIM.buttonLoading === 'function') window.ANIM.buttonLoading(expBtn, 'done');
    }
    /* 桌面壳优先走服务端原生保存框 + 直接落盘；网页版/旧宿主失败则回退浏览器下载。 */
    post('/api/snapshot/export_to', { filename: fileName }).then(function (r) {
      if (!r || typeof r !== 'object') throw new Error('响应无效');
      if (r.canceled) { toast('已取消导出', 2200); return; }
      if (!r.saved) throw new Error(r.error || '导出失败');
      if (window.ANIM && typeof window.ANIM.buttonLoading === 'function') window.ANIM.buttonLoading(expBtn, 'done');
    }).catch(function () {
      return api('/api/snapshot/export').then(function (snap) {
        if (!snap || snap.ok === false) throw new Error((snap && snap.error) || '导出失败');
        downloadFallback(snap);
      });
    }).catch(function (e) {
      toast('导出失败：' + ((e && e.message) || e), 4500, true);
    }).finally(function () { expBtn.disabled = false; });
  });

  on('snapImportBtn', function () {
    var inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      f.text().then(function (txt) {
        var doc = JSON.parse(txt);
        return post('/api/snapshot/import', doc);
      }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '导入失败');
        toast('快照已导入（已自动备份原数据），正在刷新…', 2500);
        setTimeout(function () { location.reload(); }, 800);
      }).catch(function (e) {
        toast('导入失败：' + ((e && e.message) || e), 5000, true);
      });
    };
    inp.click();
  });

  var wdList = document.getElementById('dtWdList');
  var wdAdd = document.getElementById('dtWdAddBtn');
  function paintWebDav() {
    if (!wdList) return;
    api('/api/webdav/list').then(function (r) {
      var mounts = (r && Array.isArray(r.mounts)) ? r.mounts : [];
      if (!mounts.length) {
        wdList.innerHTML = '<p class="hint">尚未挂载任何远程库。</p>';
        return;
      }
      wdList.innerHTML = mounts.map(function (m) {
        return '<div class="cacherow">'
          + '<span><b>' + esc(m.name) + '</b> · ' + (m.kind === 'anime' ? '动画' : '漫画')
          + ' · ' + esc(m.url) + '</span>'
          + '<button class="ghost small" type="button" data-dtwd-del="' + esc(m.id) + '">移除</button>'
          + '</div>';
      }).join('');
      wdList.querySelectorAll('[data-dtwd-del]').forEach(function (btn) {
        btn.onclick = function () {
          var id = btn.getAttribute('data-dtwd-del');
          var row = btn.closest ? btn.closest('.cacherow') : null;
          var rowName = (row && row.querySelector('b') && row.querySelector('b').textContent) || '远程库';
          var runRemove = function () {
            btn.disabled = true;
            return post('/api/webdav/remove', { id: id }).then(function (res) {
              if (!res || res.ok === false) throw new Error((res && res.error) || '移除失败');
              paintWebDav();
              if (typeof loadLibrary === 'function') loadLibrary(true);
              if (window.MHANIME && typeof window.MHANIME.reload === 'function') window.MHANIME.reload();
            }).catch(function (e) {
              btn.disabled = false;
              toast('移除失败：' + ((e && e.message) || e), 4500, true);
              paintWebDav();
            });
          };
          if (window.DedupD4.undoDefer('已移除远程库「' + rowName + '」', runRemove, function () { paintWebDav(); })) {
            if (row && row.parentNode) row.parentNode.removeChild(row);
            return;
          }
          runRemove();
        };
      });
    }).catch(function () { });
  }

  if (wdAdd) {
    wdAdd.onclick = function () {
      var name = (document.getElementById('dtWdName').value || '').trim() || 'WebDAV';
      var url = (document.getElementById('dtWdUrl').value || '').trim();
      var username = (document.getElementById('dtWdUser').value || '').trim();
      var password = document.getElementById('dtWdPass').value || '';
      var kind = document.getElementById('dtWdKind').value || 'manga';
      if (!url) { toast('请填写 WebDAV 地址', 3000, true); return; }
      wdAdd.disabled = true;
      post('/api/webdav/add', {
        name: name, url: url, username: username, password: password, kind: kind
      }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '挂载失败');
        document.getElementById('dtWdName').value = '';
        document.getElementById('dtWdUrl').value = '';
        document.getElementById('dtWdUser').value = '';
        document.getElementById('dtWdPass').value = '';
        if (window.ANIM && typeof window.ANIM.buttonLoading === 'function') window.ANIM.buttonLoading(wdAdd, 'done');
        paintWebDav();
        if (kind === 'manga' && typeof loadLibrary === 'function') loadLibrary(true);
        if (kind === 'anime' && window.MHANIME && typeof window.MHANIME.reload === 'function') window.MHANIME.reload();
        if (window.MHSYNC && typeof MHSYNC.connectSync === 'function') {
          MHSYNC.connectSync({ mode: 'auto', quiet: true });
        }
      }).catch(function (e) {
        toast('WebDAV 挂载失败：' + ((e && e.message) || e), 5000, true);
      }).finally(function () { wdAdd.disabled = false; });
    };
    window.MH_PAINT_WEBDAV = paintWebDav;
  }

  var cloudSyncBtn = document.getElementById('dtCloudSyncBtn');
  var cloudSyncNote = document.getElementById('dtCloudSyncNote');
  if (cloudSyncBtn) {
    cloudSyncBtn.onclick = function () {
      var restore = window.DedupD4.busyBtn(cloudSyncBtn, '同步中…');
      var syncCall = (window.MHSYNC && typeof MHSYNC.connectSync === 'function')
        ? MHSYNC.connectSync({ mode: 'auto', force: true, quiet: true })
        : post('/api/sync/cloud', {});
      syncCall.then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '同步失败');
        var msg = '已与 ' + (r.backend || '云端') + ' 双向同步（漫画 '
          + (r.mangaCount || 0) + ' 本，番剧 ' + (r.animeCount || 0) + ' 条）';
        if (cloudSyncNote) cloudSyncNote.textContent = msg;
        if (window.MHRESUME && typeof MHRESUME.reload === 'function') MHRESUME.reload();
        if (window.MHANIME && typeof window.MHANIME.reload === 'function') window.MHANIME.reload();
      }).catch(function (e) {
        toast('同步失败：' + ((e && e.message) || e), 5000, true);
      }).finally(restore);
    };
  }
})();
