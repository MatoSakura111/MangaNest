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

  var cloudSyncToggle = document.getElementById('cloudSyncToggle');
  var cloudSyncBtn = document.getElementById('dtCloudSyncBtn');
  var cloudSyncNote = document.getElementById('dtCloudSyncNote');
  var cloudSyncClearBtn = document.getElementById('dtCloudSyncClearBtn');
  var cloudSyncEnabled = false;
  var cloudSyncBusy = false;
  var cloudSyncClearBusy = false;
  var CLOUD_SYNC_TITLE_OFF = '先在设置中开启云端同步备份';
  var CLOUD_SYNC_CLEAR_CONFIRM = '**清除云端同步数据？**\n\n'
    + '将删除云端的同步备份：\n'
    + '· S3/R2/WebDAV：MangaNest-云同步备份.json，以及旧版 manganest-sync/snapshot.json、history/*；\n'
    + '· Telegram：当前置顶备份消息（MangaNest-云同步备份.zip）及可定位的旧置顶消息。\n\n'
    + '注意：Telegram 频道里旧版遗留的未置顶封面包消息无法自动删除，需在频道中手动删一次。\n\n'
    + '本地「云端同步备份」开关配置会保留；清空后下次有改动并开启同步时会重新生成一份。';
  var CLOUD_SYNC_CONFIRM = '**开启云端同步备份？**\n\n'
    + '开启后，MangaNest 会把「阅读进度·追番·收藏·设置」打包成**云端唯一一个文件**'
    + '（S3/R2/WebDAV 为「MangaNest-云同步备份.json」，Telegram 为「MangaNest-云同步备份.zip」），'
    + '每次更新自动覆盖并**删除上一份**，不保留历史。\n\n'
    + '文件会传到你已配置的云端仓库（WebDAV、S3/R2 或 Telegram）。你随时可以关闭，关闭后不再上传。';

  function cloudTimeText(ts) {
    var n = Number(ts) || 0;
    if (!n) return '尚未同步';
    var d = new Date(n);
    if (isNaN(d.getTime())) return '尚未同步';
    function p(v) { return (v < 10 ? '0' : '') + v; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function cloudTargetLabel(st) {
    var targets = (st && Array.isArray(st.targets)) ? st.targets : [];
    var active = st && st.activeTarget ? String(st.activeTarget) : '';
    var hit = null;
    if (active) {
      for (var i = 0; i < targets.length; i++) {
        if (targets[i] && (targets[i].id === active || targets[i].label === active)) { hit = targets[i]; break; }
      }
    }
    if (!hit && targets.length) hit = targets[0];
    if (hit) return String(hit.label || hit.id || '');
    return active;
  }

  function paintCloudSyncState() {
    if (cloudSyncToggle) cloudSyncToggle.checked = !!cloudSyncEnabled;
    if (cloudSyncBtn) {
      cloudSyncBtn.disabled = !cloudSyncEnabled;
      cloudSyncBtn.title = cloudSyncEnabled ? '' : CLOUD_SYNC_TITLE_OFF;
    }
    if (window.MHSYNC && typeof window.MHSYNC.setEnabled === 'function') {
      window.MHSYNC.setEnabled(!!cloudSyncEnabled);
    }
  }

  function refreshCloudSyncStatus(extraNote) {
    if (!cloudSyncNote) return;
    var suffix = extraNote ? ' · ' + extraNote : '';
    if (!cloudSyncEnabled) {
      cloudSyncNote.textContent = '未开启云端同步备份：不会自动上传或检查云端（复用已挂载的 WebDAV / S3/R2 / Telegram 仓库）' + suffix;
      return;
    }
    if (typeof api !== 'function') return;
    api('/api/sync/status').then(function (st) {
      if (!cloudSyncEnabled) return;
      if (!st || st.ok === false) {
        cloudSyncNote.textContent = '云端同步已开启（复用已挂载的 WebDAV / S3/R2 / Telegram 仓库）' + suffix;
        return;
      }
      var parts = ['云端同步已开启'];
      var label = cloudTargetLabel(st);
      if (label) parts.push('目标：' + label);
      parts.push('上次同步：' + cloudTimeText(st.lastSyncAt));
      if (st.status === 'auth_invalid') parts.push('状态：云端凭据失效，请重新配置');
      else if (st.lastError) parts.push('状态：上次失败（' + st.lastError + '）');
      else parts.push('状态：正常');
      cloudSyncNote.textContent = parts.join(' · ') + suffix;
    }).catch(function () {
      if (!cloudSyncEnabled) return;
      cloudSyncNote.textContent = '云端同步已开启（复用已挂载的 WebDAV / S3/R2 / Telegram 仓库）' + suffix;
    });
  }

  function applyCloudConfig(c) {
    cloudSyncEnabled = !!(c && c.cloudSyncEnabled === true);
    paintCloudSyncState();
    refreshCloudSyncStatus();
  }

  window.MHCLOUDOPTIN = {
    applyConfig: applyCloudConfig,
    refreshStatus: refreshCloudSyncStatus,
  };

  function readCloudConfig() {
    var p = (window.MHCFG && typeof window.MHCFG.get === 'function')
      ? window.MHCFG.get()
      : (typeof api === 'function' ? api('/api/config') : Promise.resolve({}));
    return Promise.resolve(p).then(function (r) {
      applyCloudConfig((r && r.config) || {});
    }).catch(function () { });
  }

  function saveCloudEnabled(next) {
    if (cloudSyncBusy) return Promise.resolve(false);
    var prev = cloudSyncEnabled;
    cloudSyncBusy = true;
    if (cloudSyncToggle) cloudSyncToggle.disabled = true;
    return Promise.resolve().then(function () {
      return post('/api/config', { cloudSyncEnabled: !!next });
    }).then(function (r) {
      if (r && r.ok === false) throw new Error(r.error || '保存失败');
      cloudSyncEnabled = !!next;
      paintCloudSyncState();
      refreshCloudSyncStatus();
      toast(next ? '已开启云端同步备份' : '已关闭云端同步备份', 2600);
      return true;
    }).catch(function (e) {
      cloudSyncEnabled = prev;
      paintCloudSyncState();
      toast('保存云端同步开关失败：' + ((e && e.message) || e), 4500, true);
      return false;
    }).finally(function () {
      cloudSyncBusy = false;
      if (cloudSyncToggle) cloudSyncToggle.disabled = false;
    });
  }

  if (cloudSyncToggle) {
    cloudSyncToggle.onchange = function () {
      if (cloudSyncBusy) { cloudSyncToggle.checked = !!cloudSyncEnabled; return; }
      var want = !!cloudSyncToggle.checked;
      if (!want) { saveCloudEnabled(false); return; }
      cloudSyncToggle.checked = false;
      cloudSyncBusy = true;
      cloudSyncToggle.disabled = true;
      var ask = (typeof window.appConfirm === 'function')
        ? window.appConfirm(CLOUD_SYNC_CONFIRM)
        : Promise.resolve(false);
      Promise.resolve(ask).then(function (yes) {
        cloudSyncBusy = false;
        cloudSyncToggle.disabled = false;
        if (!yes) {
          cloudSyncToggle.checked = false;
          paintCloudSyncState();
          return;
        }
        cloudSyncToggle.checked = true;
        return saveCloudEnabled(true);
      }).catch(function () {
        cloudSyncBusy = false;
        cloudSyncToggle.disabled = false;
        cloudSyncToggle.checked = false;
        paintCloudSyncState();
      });
    };
  }

  if (cloudSyncBtn) {
    cloudSyncBtn.onclick = function () {
      if (!cloudSyncEnabled) {
        if (cloudSyncNote) cloudSyncNote.textContent = '请先在设置中开启云端同步备份';
        return;
      }
      var restore = window.DedupD4.busyBtn(cloudSyncBtn, '同步中…');
      var syncCall = (window.MHSYNC && typeof window.MHSYNC.connectSync === 'function')
        ? window.MHSYNC.connectSync({ mode: 'auto', force: true, quiet: true })
        : post('/api/sync/cloud', {});
      syncCall.then(function (r) {
        if (r && r.disabled) {
          if (cloudSyncNote) cloudSyncNote.textContent = '请先在设置中开启云端同步备份';
          return;
        }
        if (!r || r.ok === false) throw new Error((r && r.error) || '同步失败');
        var msg = '已与 ' + (r.backend || '云端') + ' 双向同步（漫画 '
          + (r.mangaCount || 0) + ' 本，番剧 ' + (r.animeCount || 0) + ' 条）';
        if (cloudSyncNote) cloudSyncNote.textContent = msg;
        if (window.MHRESUME && typeof window.MHRESUME.reload === 'function') window.MHRESUME.reload();
        if (window.MHANIME && typeof window.MHANIME.reload === 'function') window.MHANIME.reload();
      }).catch(function (e) {
        toast('同步失败：' + ((e && e.message) || e), 5000, true);
      }).finally(restore);
    };
  }

  if (cloudSyncClearBtn) {
    cloudSyncClearBtn.onclick = function () {
      if (cloudSyncClearBusy) return;
      cloudSyncClearBusy = true;
      var ask = (typeof window.appConfirm === 'function')
        ? window.appConfirm(CLOUD_SYNC_CLEAR_CONFIRM, { danger: true })
        : Promise.resolve(false);
      Promise.resolve(ask).catch(function () { return false; }).then(function (yes) {
        if (!yes) {
          cloudSyncClearBusy = false;
          return;
        }
        var oldText = cloudSyncClearBtn.textContent || '清除云端同步数据';
        cloudSyncClearBtn.disabled = true;
        cloudSyncClearBtn.textContent = '正在清除…';
        return Promise.resolve().then(function () {
          return post('/api/sync/clear', {});
        }).then(function (r) {
          if (!r || r.ok === false) throw new Error((r && r.error) || '清除失败');
          var warnings = (Array.isArray(r.warnings) ? r.warnings : []).filter(Boolean).map(String);
          var warnText = warnings.join('；');
          if (warnText) {
            toast('已清除云端同步数据（' + warnText + '）', 8000);
          } else {
            toast('已清除云端同步数据', 3200);
          }
          refreshCloudSyncStatus(warnText);
        }).catch(function (e) {
          toast('清除失败：' + ((e && e.message) || e), 5000, true);
          refreshCloudSyncStatus();
        }).finally(function () {
          cloudSyncClearBusy = false;
          cloudSyncClearBtn.disabled = false;
          cloudSyncClearBtn.textContent = oldText;
        });
      });
    };
  }

  readCloudConfig();
})();
