/** 播放停靠态（.pd-split）左边缘左页抽屉共享交互。
 *
 *  详情页（.modal.anidetail.dl-c）与搜索页（.modal.anifinder）共用同一套实现：
 *  - 右侧 24px 切换键（.pd-peek-handle，button）在收起与展开两态均可点击切换当前状态；
 *  - 头部 [data-a="peektog"] 同样是切换键，只切换当前展开/收起；
 *  - 左页默认态（pdPeekDefault）只由外观设置 #pdPeekSw 写入配置，进入页面按 defaultPeek() 读取；
 *    切换键绝不写配置接口、也不回写 #pdPeekSw；
 *  - 支持水平触控板/滚轮左滑收起。 */
window.MHPEEK = (function () {
  /* 与 14b-detail-d.css 的收起态留白/露出宽度/展开间隙同源；改 CSS 时同步改这里。 */
  var PEEK_PAD = 24, PEEK_EXPOSED = 12, PEEK_GAP = 24;
  /* 每次进入详情/播放时的左页默认态（pdPeekDefault），只由设置 #pdPeekSw / 配置决定。 */
  var defaultOn = true;

  function syncTog(wrap) {
    var btn = wrap && wrap.querySelector && wrap.querySelector('[data-a="peektog"]');
    if (!btn) return;
    var label = wrap.classList.contains('pd-peek') ? '展开左页' : '收起左页';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  function syncHandle(wrap) {
    var h = wrap && wrap.querySelector && wrap.querySelector('.pd-peek-handle');
    if (!h) return;
    var label = wrap.classList.contains('pd-peek') ? '展开左页' : '收起左页';
    h.title = label;
    h.setAttribute('aria-label', label);
  }

  if (document && document.addEventListener) {
    document.addEventListener('mh-pd-peek', function (ev) {
      defaultOn = !(ev && ev.detail && ev.detail.on === false);
    });
  }
  if (window.MHCFG && MHCFG.get) {
    MHCFG.get().then(function (r) {
      var c = (r && r.config) || {};
      defaultOn = c.pdPeekDefault !== false;
    }).catch(function () { });
  }

  /** 头部「收起/展开」切换键：只切换宿主当前 pd-peek 并同步视频窗矩形，不写默认配置。 */
  function toggle(wrap) {
    if (!wrap || !wrap.classList.contains('pd-split') || wrap.classList.contains('pd-full')) return;
    var on = !wrap.classList.contains('pd-peek');
    wrap.classList.toggle('pd-peek', on);
    syncHandle(wrap);
    syncTog(wrap);
    if (window.MHPLAYER && MHPLAYER.watchLayout) MHPLAYER.watchLayout();
  }

  function attach(wrap) {
    var cardBox = wrap && wrap.querySelector && wrap.querySelector('.modalbox');
    if (!cardBox) return null;
    var handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'pd-peek-handle';
    handle.title = '收起左页';
    handle.setAttribute('aria-label', '收起左页');
    cardBox.appendChild(handle);
    syncHandle(wrap);

    function setPeek(on) {
      if (!wrap.classList.contains('pd-split')) return;
      var want = !!on;
      var cur = wrap.classList.contains('pd-peek');
      if (want === cur) return;
      wrap.classList.toggle('pd-peek', want);
      syncHandle(wrap);
      syncTog(wrap);
      if (window.MHPLAYER && MHPLAYER.relayout) MHPLAYER.relayout();
      else if (window.MHPLAYER && MHPLAYER.watchLayout) MHPLAYER.watchLayout();
    }

    handle.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      if (!wrap.classList.contains('pd-split') || wrap.classList.contains('pd-full')) return;
      setPeek(!wrap.classList.contains('pd-peek'));
    });

    cardBox.addEventListener('click', function (ev) {
      if (wrap.classList.contains('pd-split') && wrap.classList.contains('pd-peek')
          && !wrap.classList.contains('pd-full')) {
        ev.stopPropagation();
        ev.preventDefault();
        setPeek(false);
      }
    }, true);

    var wheelSum = 0, wheelAt = 0;
    cardBox.addEventListener('wheel', function (ev) {
      if (!wrap.classList.contains('pd-split') || wrap.classList.contains('pd-peek')
          || wrap.classList.contains('pd-full')) return;
      if (Math.abs(ev.deltaX) <= Math.abs(ev.deltaY) * 1.5 || ev.deltaX <= 0) return;
      var now = Date.now();
      if (now - wheelAt > 260) wheelSum = 0;
      wheelAt = now;
      wheelSum += ev.deltaX;
      if (wheelSum >= 80) {
        wheelSum = 0;
        ev.preventDefault();
        setPeek(true);
      }
    }, { passive: false });

    return function unbind() {};
  }

  return { attach: attach, toggle: toggle, syncTog: syncTog, defaultPeek: function () { return defaultOn; } };
})();
