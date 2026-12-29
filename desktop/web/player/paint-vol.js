/** 播放器子模块：音量推送节流与滑块反馈（从 paint.js 拆分）。 */
window.MHPD_PAINT_VOL = function (C) {
  'use strict';
  var S = C.S, $ = C.$, VOL_SCALE = C.VOL_SCALE;

  /* 音量推送：40ms 节流（不是防抖）—— 拖滑块、滚轮、方向键都要「边动边响」，
     中间的值合并，只发最后一次。参数是 mpv 的实际音量（0..100 × VOL_SCALE）。 */
  var volAt = 0, volT = 0, volWant = -1;
  /* UI-03：定时器唯一所有者在模块内统一取消（关窗/销毁由 C.cancelVol 调）。 */
  function cancelVol() {
    if (volT) { clearTimeout(volT); volT = 0; }
    volWant = -1;
  }
  function sendVolNow() {
    if (!S.open) { cancelVol(); return; }
    if (volWant < 0) return;
    var v = volWant;
    volWant = -1;
    volAt = Date.now();
    C.host('mh_player_cmd', 'volume', v).catch(function (e) {
      if (window.console && console.warn) console.warn('[player] 调音量失败：' + ((e && e.message) || e));
    });
  }
  function pushVol(actual) {
    var clamped = Math.max(0, Math.min(100 * VOL_SCALE, Number(actual) || 0));
    volWant = clamped;
    S.lastVol = clamped;
    if (!S.open) { cancelVol(); return; }
    var wait = 40 - (Date.now() - volAt);
    if (wait <= 0) { sendVolNow(); return; }
    if (!volT) {
      volT = setTimeout(function () { volT = 0; sendVolNow(); }, wait);
    }
  }
  /** 键盘调音量时把滑块先挪到位（状态回来前也有反馈）。 */
  function volUI(actual) {
    var el = $('pdVol');
    if (!el) return;
    el.value = String(Math.max(0, Math.min(100, (Number(actual) || 0) / VOL_SCALE)));
    C.fill(el);
    el.__pdFilled = true;
  }

  return {
    sendVolNow: sendVolNow,
    pushVol: pushVol,
    volUI: volUI,
    cancelVol: cancelVol
  };
};
