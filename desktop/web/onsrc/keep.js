/** 在线看子模块：keep.js（从 anime-onsrc.js 拆分）：本地删除确认 / 整卡或仅删本地文件夹。 */
window.MH_ONSRC_KEEP = function (OS) {
  'use strict';
  var esc = OS.esc, post = OS.post, toast = OS.toast;
  var MHMOTION = OS.MHMOTION, escPush = OS.escPush, reloadList = OS.reloadList;

    function askLocalRemove(title, dir) {
      return new Promise(function (resolve) {
        var ic = function (k, s) { return window.ICON ? ICON.svg(k, s || 16) : ''; };
        var wrap = document.createElement('div');
        wrap.className = 'modal anidel';
        wrap.innerHTML = '<div class="modalbox" style="width:min(400px,92vw)">'
          + '<div class="mhead"><b>删除《' + esc(title || '') + '》</b>'
          + ICON.btn('close', '关闭（Esc）', 'data-a="cancel"')
          + '</div>'
          + '<div class="mbody anidel-body">'
          + (dir ? '<div class="anidel-path" title="' + esc(dir) + '">' + esc(dir) + '</div>' : '')
          + '<button class="anidel-opt" type="button" data-a="folder">' + ic('folder', 16)
          + '<span><b>仅删本地文件夹</b><i>视频目录进回收站并停任务，动画库保留在线卡</i></span></button>'
          + '<button class="rtpurge" type="button" data-a="all">' + ic('trash', 16)
          + '<span><b>整个卡全删</b><i>视频目录进回收站，并把整张卡从动画库移出</i></span></button>'
          + '</div></div>';
        var done = false;
        var escPop = null;
        function finish(val) {
          if (done) return;
          done = true;
          if (escPop) { escPop(); escPop = null; }
          MHMOTION.leave(wrap, function () {
            if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          });
          resolve(val);
        }
        wrap.onclick = function (ev) {
          if (ev.target === wrap) { finish(''); return; }
          var btn = ev.target.closest && ev.target.closest('[data-a]');
          if (!btn) return;
          var a = btn.getAttribute('data-a');
          finish(a === 'cancel' ? '' : a);
        };
        escPop = escPush(function () { finish(''); }, { modal: true });
        document.body.appendChild(wrap);
        MHMOTION.enter(wrap);
      });
    }
    function removeLocalAnime(info) {
      if (!info || !info.dir) return Promise.resolve(null);
      return askLocalRemove(info.title, info.dir).then(function (choice) {
        if (!choice) return null;
        return post('/api/anime/purge', { dir: info.dir }).then(function (r) {
          if (!r || !r.ok) {
            toast('没删干净：' + ((r && r.error) || '未知原因'), 5200);
            reloadList();
            return null;
          }
          var extra = Number(r.tasks) > 0 ? ('，停了 ' + r.tasks + ' 个任务') : '';
          if (choice === 'folder') {
            return post('/api/anime/online/keep', {
              name: info.title || '', sid: info.sid || '', source: info.source || '',
              cover: info.cover || '', year: info.year || '', kind: info.kind || '',
              status: info.status || '', desc: info.desc || '',
              eps: Number(info.eps || 0), on: true
            }).then(function (kr) {
              var keepOk = !!(kr && kr.ok);
              toast(keepOk
                ? ('已删本地文件夹' + extra + '（已进回收站），动画库保留在线卡')
                : ('已删本地文件夹' + extra + '，但保留在线卡失败：' + ((kr && kr.error) || '未知原因')), 5200);
              reloadList();
              return { mode: 'folder', kept: keepOk };
            }).catch(function () {
              toast('已删本地文件夹' + extra + '（已进回收站）', 4800);
              reloadList();
              return { mode: 'folder', kept: false };
            });
          }
          return post('/api/anime/online/keep', { name: info.title || '', on: false })
            .catch(function () { })
            .then(function () {
              toast('已删除整部：' + (info.title || '') + extra + '（目录在回收站，可还原）', 5200);
              reloadList();
              return { mode: 'all', kept: false };
            });
        }).catch(function (e) {
          toast('没删成：' + ((e && e.message) || e), 4800);
          return null;
        });
      });
    }

  return {
    removeLocalAnime: removeLocalAnime
  };
};
