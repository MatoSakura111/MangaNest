/* ============================================================================
   UI-POLISH_247 —— 动效与便利性
   ----------------------------------------------------------------------------
   这个文件只管两件事，不碰阅读逻辑本身。

   ① 封面长开（growFromCover）—— 只在**非全屏**阅读时用
      点「阅读」时让 `#readerLayer` 从封面矩形长出来：建出来那一刻先
      translate+scale 摆到卡片封面的位置，再 380ms 还原。里面的图 / 顶栏 /
      底栏一起长，中间不插第二种材质。

      默认全屏时**这里什么都不做**：全屏过场由宿主负责
      （`src-tauri/src/win_curtain.rs` —— 一块覆盖整个屏幕的幕，颜色跟阅读器
      当前底色：压满 → 改窗口尺寸 → 淡回）。
      网页里的遮罩永远只能盖住自己的窗口，窗口外那圈桌面盖不住，
      所以"进阅读器直接全屏"这件事只能在宿主做。

   ② 设置页折叠记忆（settings-pages）
      每个 `<details>` 的展开状态，下次进来还是那样。
      ⚠ **不记滚动位置**：明确要"回到初始位置"，
 那套「滚到哪记到哪」已撤（详见 rememberFolds 末尾的说明）。

   约束：零主代码改动（只监听一次点击 / 读一次 localStorage）。
   ========================================================================== */
'use strict';

(function () {
  if (window.__UIPOLISH) return;
  window.__UIPOLISH = 1;

  var $ = function (id) { return document.getElementById(id); };

  /* （阅读器入场统一由 reader.js 处理，避免与外部缩放补间冲突） */

  /* ------------------------------------------------------- 设置折叠记忆 */
  function rememberFolds() {
    var box = $('tab-set');
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('details.exp'), function (d) {
      var sm = d.querySelector('summary');
      var name = ((sm && sm.textContent) || d.id || '').trim().slice(0, 40);
      if (!name) return;
      var key = 'ui.fold.' + name;
      var saved = null;
      try { saved = localStorage.getItem(key); } catch (e) { }
      if (saved === '1') d.open = true;
      else if (saved === '0') d.open = false;
      d.addEventListener('toggle', function () {
        try { localStorage.setItem(key, d.open ? '1' : '0'); } catch (e) { }
      });
    });

    /* ★ 「设置页使用完毕后不回归原位，去别的页面再回来，
       一开始是初始页然后极快跳到原来的位置 —— 但我用过的软件都是默认回到初始位置」。
 那套 `ui.setScroll`（滚到哪记到哪、切回来还原）就此撤掉：
       切页 = 从页首看起，这是绝大多数桌面软件的默认，也省掉"先画顶部再跳"的那一闪。
       折叠面板的展开状态（上面的 ui.fold.*）仍然记，那是**内容状态**不是位置。
       顺手把老版本留下的键删掉，免得它一直躺在 localStorage 里没人认。 */
    try { localStorage.removeItem('ui.setScroll'); } catch (e) { }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', rememberFolds);
  } else {
    rememberFolds();
  }

})();
