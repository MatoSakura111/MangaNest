/** 设置页频道子模块：channels-state.js — 频道/分类规则编辑态、待删除名单与整理观察定时器。 */
/* ============================================================================
   P1 多仓库：设置页的「频道列表 + 分类规则」
   依赖 core.js（esc / api / post / toast / appConfirm / showSaveNote）。

   三条约定（与后端 app/api_channels.py 对齐，动这里之前先看那边的注释）：
   1. GET /api/channels 给的 botToken 是**打码值**（前 8 位 + … + 末 4 位）——
      界面拿它当"已保存"的凭据，绝不显示真值。
   2. 输入框留空 = 不改动：保存时把 /api/channels 给回来的打码值**原样**放进
      botToken 字段；后端凭 "…" 认出"这是打码值"，保留磁盘上的真 token。
      ★ 前端不许截断 / 重排 / 重新打码这个字符串。
   3. 频道 key 是主键：已保存的通道 key 不许改（改了等于新建一条，会留下一条
      指向旧 key 的规则）。只有还没保存过的新通道可以改。
   ============================================================================ */

let chanChannels = [];        // 编辑中的通道（botToken 是打码值）
let chanRules = [];           // [{cat, key}] 分类 → 通道
let chanDefaultKey = 'main';  // 兜底通道（后端 defaultKey）
let chanDirty = false;        // 频道区有未保存改动 → loadConfig 不覆盖它
let chanPendingDel = [];      // 待删除的通道 key（保存时 POST delete）
let chanTidyTimer = 0;        // 整理 TG 旧仓库的轮询定时器
let chanTidyToken = 0;        // 防止旧 tick 在清理后继续跑

/** 关掉设置页 / 页面销毁时清掉整理观察定时器，别让 setTimeout 在后台挂着。 */
function chanTidyStopWatch() {
  chanTidyToken++;
  if (chanTidyTimer) { clearTimeout(chanTidyTimer); chanTidyTimer = 0; }
}
window.addEventListener('mh:tableave', function (ev) {
  if (ev && ev.detail && ev.detail.from === 'set') chanTidyStopWatch();
});
window.addEventListener('pagehide', chanTidyStopWatch);
window.addEventListener('beforeunload', chanTidyStopWatch);
window.chanTidyStopWatch = chanTidyStopWatch;
