/** 播放器首次启动可选画质增强引导弹层（从 player-dock.js 拆分）。 */
window.MHPD_ENH_PROMPT = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON;

  /** 初次使用播放器前：提示用户可选定超分 / 插帧模块（已提示过则 0ms 直通，不拖慢冷启动）。 */
  function maybePromptEnhanceOnce() {
    if (window.MHWEB) { S.promptChecked = true; return Promise.resolve(); }
    if (S.promptChecked) return Promise.resolve();
    var cfgP = (window.MHCFG ? MHCFG.get() : C.getJSON('/api/config')).catch(function () { return null; });
    return cfgP.then(function (cfgRes) {
      var cfg = (cfgRes && cfgRes.config) || {};
      if (cfg.animeEnhancePrompted && !cfg.animeEnhancePromptAlways) {
        S.promptChecked = true;
        return;
      }
      return Promise.all([
        C.getJSON('/api/anime/plugins').catch(function () { return null; }),
        C.getJSON('/api/anime/enhance').catch(function () { return null; })
      ]).then(function (rs) {
        var pl = rs[0] || {};
        var enh = rs[1] || {};
        S.promptChecked = true;
      return new Promise(function (resolve) {
        var srDone = !!pl.superResInstalled;
        var enhDone = !!enh.installed;
        var rec = null;
        var wrap = document.createElement('div');
        wrap.className = 'modal pd-enh-onboard';
        wrap.innerHTML = '<div class="modalbox">'
          + '<div class="mhead"><b>可选画质增强</b>'
          + '<button class="ghost small iconbtn" type="button" data-ob="close"'
          + ' aria-label="关闭（Esc）" title="关闭（Esc）">' + ICON.close + '</button>'
          + '</div>'
          + '<div class="mbody">'
          + '<p class="pdobsub">按需启用；检测会按显卡给一套搭配。</p>'
          + '<label class="pdobrow"><input type="checkbox" id="pdObSr"'
          + (srDone ? ' checked disabled' : ' checked') + '><span>Anime4K 超分</span>'
          + (srDone ? '<em class="tagpill">已安装</em>' : '') + '</label>'
          + '<label class="pdobrow"><input type="checkbox" id="pdObEnh"'
          + (enhDone ? ' checked disabled' : ' disabled') + '><span>RIFE 插帧</span>'
          + (enhDone ? '<em class="tagpill">已安装</em>'
            : '<button class="ghost small" type="button" data-ob="enhdl">下载插帧包 28 MB</button>')
          + '</label>'
          + (enhDone ? '' : '<p class="pdobhint">不装也能正常播放；装了把 24/30fps 补到 60fps，动作更顺。</p>')
          + '<div class="pdobdetect">'
          + '<div class="pdobdrow">'
          + '<button class="ghost small" type="button" data-ob="detect">重新检测</button>'
          + '<span class="pdobdmsg" data-ob="dmsg"></span>'
          + '</div>'
          + '<div class="pdobresult" data-ob="result"></div>'
          + '</div>'
          + '<div class="pdobacts">'
          + '<button class="primary small" type="button" data-ob="apply">应用并播放</button>'
          + '<button class="ghost small" type="button" data-ob="skip">直接播放</button>'
          + '</div></div></div>';
        document.body.appendChild(wrap);

        var result = wrap.querySelector('[data-ob="result"]');
        var dmsg = wrap.querySelector('[data-ob="dmsg"]');
        /* 一行 = 圆点 + 左标签 + 右值（和连接自检同一套读法，
           不再把"标签：值"揉成一串灰字）。 */
        function row(it) {
          var d = document.createElement('div');
          d.className = 'pdobrow2'
            + (it.state === 'bad' ? ' err' : (it.state === 'ok' ? ' ok' : ''));
          var dot = document.createElement('i'); dot.className = 'dot';
          var k = document.createElement('span'); k.className = 'k';
          k.textContent = it.label || '';
          var v = document.createElement('span'); v.className = 'v';
          v.textContent = it.detail || '';
          v.title = it.detail || '';
          d.appendChild(dot); d.appendChild(k); d.appendChild(v);
          result.appendChild(d);
        }
        function note(text, cls) {
          var d = document.createElement('div');
          d.className = 'pdobrec' + (cls ? ' ' + cls : '');
          d.textContent = text;
          result.appendChild(d);
        }
        /* go=false 表示用户放弃了这次播放：调用方要直接收手，不许继续开播放器。 */
        function finish(go) {
          if (enhPoll) { clearInterval(enhPoll); enhPoll = 0; }
          if (packPoll) { clearInterval(packPoll); packPoll = 0; }
          window.removeEventListener('keydown', onKey, true);
          if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          resolve(go);
        }
        function markPrompted() {
          C.postJSON('/api/config', { animeEnhancePrompted: true }).catch(function () { });
        }
        /* 「跳过」= 这次什么都不加。
           不能走 setEnh：它拿 S.st 判"同档就跳过"，而此刻播放器还没建、S.st 是空，
           会误判成"已经是关的"直接返回，结果还是按旧配置开插帧。
           也不能走 mh_player_enhance：它先 apply 再存配置，播放器不在时 apply 失败，
           配置根本没写进去。所以这里直接改配置项，mount 读到的就是关闭状态。 */
        function skip() {
          markPrompted();
          C.postJSON('/api/config', { animeFrameMode: 'off', animeSuperRes: false })
            .catch(function () { })
            .then(function () { finish(true); });
        }
        /* × 和 Esc = 取消这次播放；不写「已提示过」，下次打开还会问 */
        function cancel() {
          finish(false);
        }
        function onKey(e) {
          if (e.key === 'Escape' || e.key === 'Esc' || e.key === '27') {
            /* 这一层在最上面：先吃掉，别让页面栈/播放器先把下面的关掉。
               window 捕获阶段是所有 DOM 监听里最早的一档。 */
            e.preventDefault();
            e.stopImmediatePropagation();
            cancel();
          }
        }
        window.addEventListener('keydown', onKey, true);
        wrap.querySelector('[data-ob="close"]').onclick = cancel;
        wrap.querySelector('[data-ob="skip"]').onclick = skip;

        /* 插帧包的下载入口就摆在 RIFE 那一行：不装也能播，所以给的是选择，
           不是一句"未安装"。装完勾选自动打开，再点「应用并播放」即可生效。 */
        var enhDl = wrap.querySelector('[data-ob="enhdl"]');
        var enhChk = wrap.querySelector('#pdObEnh');
        var enhPoll = 0;
        var packPoll = 0;
        var enhHint = wrap.querySelector('.pdobhint');
        function bindEnhanceJob(opts) {
          var timer = 0;
          function stop() {
            if (timer) { clearInterval(timer); timer = 0; }
            if (opts.onTimer) opts.onTimer(0);
          }
          function paint(r) {
            var j = (r && r.job) || {};
            if (j.running) {
              opts.onRunning(j);
              if (!timer) {
                timer = setInterval(check, 1000);
                if (opts.onTimer) opts.onTimer(timer);
              }
            } else if (j.error) {
              stop();
              opts.onError(j);
            } else if (opts.onOther && opts.onOther(r, j)) {
              /* handled */
            } else if (j.phase === 'done' && r && r.installed) {
              stop();
              opts.onDone(r, j);
            }
          }
          function check() {
            C.getJSON('/api/anime/enhance').then(paint).catch(function () { });
          }
          if (opts.btn) {
            opts.btn.onclick = function () {
              opts.onStart();
              C.postJSON('/api/anime/enhance/install', { backend: opts.backend || 'auto' })
                .then(function (r) {
                  if (!r || r.ok === false) throw new Error((r && r.error) || '下载没开始');
                  if (!timer) {
                    timer = setInterval(check, 1000);
                    if (opts.onTimer) opts.onTimer(timer);
                  }
                  check();
                })
                .catch(function (e) {
                  opts.onStartFail((e && e.message) || e);
                });
            };
          }
          check();
          return check;
        }
        window.__mhBindEnhJob = bindEnhanceJob;
        if (enhDl) {
          bindEnhanceJob({
            btn: enhDl,
            backend: 'auto',
            onTimer: function (t) { enhPoll = t; },
            onStart: function () { enhDl.disabled = true; enhDl.textContent = '正在开始…'; },
            onStartFail: function (msg) {
              enhDl.disabled = false; enhDl.textContent = '重新下载';
              if (enhHint) enhHint.textContent = '没开始下载：' + msg;
            },
            onRunning: function (j) {
              enhDl.disabled = true;
              enhDl.textContent = j.total
                ? '下载中 ' + Math.round(j.done / j.total * 100) + '%'
                : '下载中 ' + (j.done / 1048576).toFixed(1) + ' MB';
            },
            onError: function (j) {
              enhDl.disabled = false; enhDl.textContent = '重新下载';
              if (enhHint) enhHint.textContent = '下载失败：' + j.error;
            },
            onOther: function (r, j) {
              if (j.phase === 'unzip' || j.phase === 'verify') {
                enhDl.textContent = '正在校验…';
                return true;
              }
              return false;
            },
            onDone: function () {
              if (enhDl) enhDl.remove();
              if (enhChk) { enhChk.disabled = false; enhChk.checked = true; }
              if (enhHint) enhHint.textContent = '插帧包已安装，将按检测结果启用。';
              refreshPlugins().then(autoDetectIfReady);
            }
          });
        }

        /* 装完必须重拉一次插件状态：`pl` 是打开弹层时取的快照，
           不刷新的话 ov 已经装好，检测结果里还会继续挂「下载 Intel 加速包」。 */
        function refreshPlugins() {
          return C.getJSON('/api/anime/plugins')
            .then(function (next) {
              if (next && next.ok !== false) pl = next;
            })
            .catch(function () { });
        }

        /* 两项都选中（且插帧引擎已就位）才是可以检测的状态：自检要真跑 RIFE 推理，
           只有超分时没有必要跑。 */
        function autoDetectIfReady() {
          var sr = wrap.querySelector('#pdObSr');
          var en = wrap.querySelector('#pdObEnh');
          if (!sr || !en || !sr.checked || !en.checked) return;
          if (detectBtn && detectBtn.disabled) return;
          runDetect();
        }
        ['#pdObSr', '#pdObEnh'].forEach(function (sel) {
          var el = wrap.querySelector(sel);
          if (el) el.addEventListener('change', autoDetectIfReady);
        });

        var detectBtn = wrap.querySelector('[data-ob="detect"]');
        function runDetect() {
          detectBtn.disabled = true;
          detectBtn.textContent = '检测中…';
          result.innerHTML = '';
          var oldPack = wrap.querySelector('[data-ob="intelpack"]');
          if (oldPack) oldPack.remove();
          if (dmsg) dmsg.textContent = '正在加载引擎并跑合成帧（几秒）…';
          C.host('mh_player_selftest').then(function (r) {
            if (!r || r.ok === false) throw new Error((r && r.error) || '检测失败');
            if (dmsg) dmsg.textContent = '';
            result.innerHTML = '';
            (r.items || []).forEach(row);
            rec = r.recommend || null;
            if (rec) {
              var modeTxt = rec.mode === 'off' ? '关闭插帧'
                : (rec.mode === 'cpu' ? 'CPU' : 'GPU');
              note('推荐 ' + modeTxt
                + (rec.height ? ' · ' + rec.height + 'p' : ' · 原画')
                + ' · 超分 ' + String(rec.tier || 'm').toUpperCase(), 'rec');
              /* 只勾选，真正生效仍要点「确定并继续」。 */
              if (rec.mode !== 'off') {
                var en = wrap.querySelector('#pdObEnh');
                if (en && !en.disabled) en.checked = true;
                var sr = wrap.querySelector('#pdObSr');
                if (sr && !sr.disabled) sr.checked = true;
              }
            }
            /* Intel 独显缺 OpenVINO 时的下载入口就摆在这里 ——
               检测跑完才知道该不该给，平时不占菜单。核显不给（不值得那 100 MB）。 */
            var intelDgpu = Number(pl.gpuVendor) === 0x8086
              && /\b[AB]\d{3}\b/.test(String(pl.gpuName || ''));
            if (intelDgpu && pl.rifeBackendReason === 'ov-missing') {
              var prev = wrap.querySelector('[data-ob="intelpack"]');
              if (prev) prev.remove();
              var dl = document.createElement('button');
              dl.type = 'button';
              dl.dataset.ob = 'intelpack';
              dl.className = 'ghost small';
              dl.style.marginRight = 'auto';   /* 推到行首，确定/跳过仍在右侧 */
              dl.textContent = '下载 Intel 加速包（推荐）';
              var packPaint = function (r) {
                var j = (r && r.job) || {};
                if (j.running) {
                  dl.disabled = true;
                  dl.textContent = j.total
                    ? '下载中 ' + Math.round(j.done / j.total * 100) + '%'
                    : '下载中 ' + (j.done / 1048576).toFixed(1) + ' MB';
                } else if (j.error) {
                  dl.disabled = false;
                  dl.textContent = '下载 Intel 加速包（重试）';
                  if (packPoll) { clearInterval(packPoll); packPoll = 0; }
                } else if (j.phase === 'done') {
                  dl.disabled = true;
                  dl.textContent = '已安装';
                  if (packPoll) { clearInterval(packPoll); packPoll = 0; }
                  refreshPlugins().then(autoDetectIfReady);
                }
              };
              dl.onclick = function () {
                dl.disabled = true;
                dl.textContent = '正在开始…';
                C.postJSON('/api/anime/enhance/install', { backend: 'ov' })
                  .then(function (x) {
                    if (!x || x.ok === false) throw new Error((x && x.error) || '下载没开始');
                    if (!packPoll) {
                      packPoll = setInterval(function () {
                        C.getJSON('/api/anime/enhance').then(packPaint).catch(function () { });
                      }, 1000);
                    }
                    C.getJSON('/api/anime/enhance').then(packPaint).catch(function () { });
                  })
                  .catch(function (e) {
                    dl.disabled = false;
                    dl.textContent = '下载 Intel 加速包（重试）';
                    note((e && e.message) || '下载失败', 'err');
                  });
              };
              var acts = wrap.querySelector('.pdobacts');
              if (acts) acts.insertBefore(dl, acts.firstChild);
              else result.appendChild(dl);
            }
            detectBtn.disabled = false;
            detectBtn.textContent = '重新检测';
          }).catch(function (e) {
            if (dmsg) dmsg.textContent = '';
            result.innerHTML = '';
            note((e && e.message) || String(e), 'err');
            detectBtn.disabled = false;
            detectBtn.textContent = '重新检测';
          });
        }
        detectBtn.onclick = runDetect;
        /* 超分默认选中；插帧装好后自动选中，两项齐了才跑检测。 */
        autoDetectIfReady();

        wrap.querySelector('[data-ob="apply"]').onclick = function (ev) {
          var btn = ev.currentTarget;
          btn.disabled = true;
          markPrompted();
          var wantSr = !srDone && !!(wrap.querySelector('#pdObSr') || {}).checked;
          var enhChkEl = wrap.querySelector('#pdObEnh');
          var wantEnh = !enhDone && !!enhChkEl && enhChkEl.checked && !enhChkEl.disabled;
          var tasks = [];
          var togglePatch = {};
          if (wantSr) {
            togglePatch.superRes = true;
            togglePatch.tier = (rec && rec.tier) || 'm';
            tasks.push(C.postJSON('/api/anime/plugins/superres/install', { tier: (rec && rec.tier) || 'm' }).catch(function () { }));
          }
          if (wantEnh) {
            togglePatch.frameMode = (rec && rec.mode) || 'rife';
            togglePatch.frameHeight = rec && rec.height != null ? rec.height : 0;
          }
          /* 已安装也要允许直接应用推荐档位。 */
          if (enhDone && rec && rec.mode !== 'off') {
            togglePatch.frameMode = rec.mode;
            togglePatch.frameHeight = rec.height != null ? rec.height : 0;
          }
          if (Object.keys(togglePatch).length) {
            tasks.push(C.postJSON('/api/anime/plugins/toggle', togglePatch).catch(function () { }));
          }
          Promise.all(tasks).then(function () { finish(true); }, function () { finish(true); });
        };
      });
      });
    });
  }

  /** 打开播放器面板（只建壳，不播）。已开且宿主正常时直接复用。 */

  return { maybePromptEnhanceOnce: maybePromptEnhanceOnce };
};
