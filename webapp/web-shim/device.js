/**
 * Unified device classification shared across virtual-api.js and mobile/core.js.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var PHONE_UA_RE = /iPhone|iPod|Windows Phone|BlackBerry|Mobile Safari|Android.*Mobile|HarmonyOS.*Phone|\bMobile\b/i;
  var TABLET_UA_RE = /iPad|Tablet|PlayBook|Silk|Kindle|KFAPWI|SM-T|SM-P|SM-X|\bPad\b|Lenovo Tab|Mi Pad|Pixel Tablet|Android(?!.*Mobile)/i;

  function readEnv() {
    var nav = typeof navigator !== 'undefined' ? navigator : {};
    var win = typeof window !== 'undefined' ? window : {};
    var mm = typeof win.matchMedia === 'function' ? win.matchMedia.bind(win) : null;
    var coarse = false;
    var noHover = false;
    try {
      if (mm) {
        coarse = mm('(pointer: coarse)').matches;
        noHover = mm('(hover: none)').matches;
      }
    } catch (e) { }
    var uaMobile = false;
    try {
      if (nav.userAgentData && typeof nav.userAgentData.mobile === 'boolean') {
        uaMobile = nav.userAgentData.mobile;
      }
    } catch (e) { }
    var scr = (win && win.screen) ? win.screen : {};
    return {
      ua: nav.userAgent || '',
      platform: nav.platform || '',
      maxTouchPoints: Number(nav.maxTouchPoints) || 0,
      width: Number(win.innerWidth) || 0,
      height: Number(win.innerHeight) || 0,
      screenW: Number(scr.width) || 0,
      screenH: Number(scr.height) || 0,
      coarse: coarse,
      noHover: noHover,
      uaMobile: uaMobile,
    };
  }

  function detectDevice(env) {
    env = env || readEnv();
    var ua = String(env.ua || '');
    var platform = String(env.platform || '');
    var touchPts = Number(env.maxTouchPoints) || 0;
    var w = Number(env.width) || 0;
    var h = Number(env.height) || 0;
    var sw = Number(env.screenW) || 0;
    var sh = Number(env.screenH) || 0;
    var shortSide = (w > 0 && h > 0) ? Math.min(w, h) : w;
    var screenShort = (sw > 0 && sh > 0) ? Math.min(sw, sh) : 0;
    var screenLong = (sw > 0 && sh > 0) ? Math.max(sw, sh) : 0;

    var isPhoneUA = PHONE_UA_RE.test(ua);
    var isTabletUA = TABLET_UA_RE.test(ua);
    var isIPadDesktopUA = (/Macintosh/i.test(ua) || platform === 'MacIntel') && touchPts > 1;
    var isUAMobile = env.uaMobile === true;
    var isTouchPrimary = !!(env.coarse && env.noHover);
    var isNarrowViewport = w > 0 && w <= 768;
    var isLandscape = w > 0 && h > 0 && w > h;
    var isPortraitTall = w > 0 && h > 0 && !isLandscape && (h / w >= 1.55);

    var isMobile = isPhoneUA || isTabletUA || isIPadDesktopUA || isUAMobile || isTouchPrimary || isNarrowViewport;
    var isPhysicalPhone = isPhoneUA
      || (shortSide > 0 && shortSide < 600)
      || (screenShort > 0 && screenShort < 600)
      || (isTouchPrimary && !isTabletUA && !isIPadDesktopUA && isPortraitTall && w >= 820 && w <= 1120);

    var isTablet = false;
    if (isMobile) {
      if (isPhysicalPhone) isTablet = false;
      else if (isTabletUA || isIPadDesktopUA || shortSide >= 600) isTablet = true;
    }

    var phone = isMobile && !isTablet;
    var uiScale = 1;
    if (phone && w > 540) {
      if (!isLandscape) {
        var targetW = (screenShort >= 340 && screenShort <= 460) ? screenShort : 390;
        uiScale = Math.round(Math.min(2.65, Math.max(1, w / targetW)) * 100) / 100;
      } else if (screenLong > 0 && w > screenLong * 1.1) {
        var targetLand = Math.min(860, Math.max(640, screenLong));
        uiScale = Math.round(Math.min(1.6, Math.max(1, w / targetLand)) * 100) / 100;
      }
    }

    return {
      mobile: isMobile,
      tablet: isTablet,
      phone: phone,
      landscape: isLandscape,
      uiScale: uiScale,
      kind: !isMobile ? 'desktop' : (isTablet ? 'tablet' : 'phone'),
    };
  }

  MHWEB.device = {
    readEnv: readEnv,
    detectDevice: detectDevice,
    isMobile: function (env) { return !!detectDevice(env).mobile; },
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
