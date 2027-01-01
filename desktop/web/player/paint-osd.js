/** 播放器子模块：顶栏提示与中央 OSD（从 paint.js 拆分）。 */
window.MHPD_PAINT_OSD = function (C) {
  'use strict';
  var S = C.S, $ = C.$;

  /** 播放器自己的提示：写在顶栏状态位。
   *
   *  为什么不另起一条浮层 —— 视频是原生子窗，永远盖在网页上面；任何压在视频区
   *  的提示条都看不见（上一版就是这样， 第 6 条）。
   *  顶栏 34px 和底栏 52px 是唯一"露在外面"的两块 HTML，提示就住顶栏。 */
  function say(text, ms) {
    var el = $('pdSub');
    var str = String(text || '');
    var dur = ms || 3200;
    if (el) {
      S.sayText = str;
      S.sayUntil = Date.now() + dur;
      el.textContent = S.sayText;
      el.classList.add('say');
      clearTimeout(S.msgT);
      S.msgT = setTimeout(function () {
        S.sayText = '';
        S.sayUntil = 0;
        el.classList.remove('say');
      }, dur);
    }
    /* 顶栏只留持久状态；所有操作与错误统一走中央 OSD，栏收着也能看见。 */
    var err = /失败|错误|改不了|无法|不能|找不到/.test(str);
    osd('', str, false, err ? OSD_ERR_MS : OSD_TEXT_MS);
  }

  /* ------------------------------------------------------------ 中央 OSD
   *
   *  「任何单击、双击、右键、键盘操作，通通不允许调用出上下栏……
   *  那就要对应的比如 2x 加速与空格代表暂停的图标显示在视频中间
   *  （应当是不影响画面的），还有更多操作也一样」。
   *
   *  所以反馈**只走这里**，不再靠 C.showBars()：
   *    · 绝对定位在 .pdstage 里，不参与布局 —— 画面尺寸、视频窗矩形一个像素都不动；
   *    · pointer-events:none —— 不挡单击 / 双击；
   *    · 视频窗压在 WebView2 下面，这块 HTML 是浮在画面上的（不会被原生窗盖住）。
   */
  var OSD_ICON_MS = 620;
  var OSD_TEXT_MS = 1000;
  var OSD_ERR_MS = 1600;
  var OSD_MS = OSD_ICON_MS;

  function osd(icon, text, big, ms, place) {
    var el = $('pdOsd');
    if (!el) return;
    var i = el.querySelector('.pdosd-i');
    var t = el.querySelector('.pdosd-t');
    if (i) i.innerHTML = icon || '';
    if (t) { t.textContent = text || ''; t.hidden = !text; }
    el.classList.toggle('big', !!big && !icon);
    el.classList.toggle('icon-only', !!icon && !text);
    /* 长按加速的倍速牌放上面（不糊在画面正中），其余 OSD 仍居中。 */
    el.classList.toggle('up', place === 'up');
    el.classList.add('on');
    var dur = ms || (text ? OSD_TEXT_MS : OSD_ICON_MS);
    clearTimeout(S.osdT);
    S.osdT = setTimeout(function () {
      var x = $('pdOsd');
      if (x) x.classList.remove('on');
    }, dur);
  }

  function osdOff() {
    clearTimeout(S.osdT);
    S.osdT = 0;
    var el = $('pdOsd');
    if (el) el.classList.remove('on');
  }

  return {
    say: say,
    osd: osd,
    osdOff: osdOff
  };
};
