'use strict';
/* 回收站顶栏窄窗排版（R-B）：
 * 1) 960~1240px 保持单行：标题+搜索在左，计数+筛选(+清理失效)靠右；
 * 2) 仅在 <=820px 才换行且第二行整组靠右；
 * 3) 消除复用 .anisum 带来的 border-left 竖线（07b 通用 .anisum 规则不越界改，本模块覆盖中和）；
 * 4) 空态相关规则与结构保持不动。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = __dirname;
const css8b = fs.readFileSync(path.join(WEB, 'css', '08b-interactions2.css'), 'utf8');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');

function ruleOf(css, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(esc + '\\s*\\{([^}]*)\\}'));
  return m ? m[1] : '';
}
function mediaBlock(css, query) {
  const start = css.indexOf(query);
  if (start < 0) return '';
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return '';
}

test('① 窄窗 960~1240：回收站顶栏保持单行，右侧整组靠右对齐', () => {
  const baseHead = ruleOf(css8b, '#tab-recycle .libhead');
  assert.ok(/flex-wrap:nowrap/.test(baseHead), '基类 #tab-recycle .libhead 单行不换行');
  assert.ok(/align-items:center/.test(baseHead), '基类顶栏垂直居中');

  const baseBar = ruleOf(css8b, '#tab-recycle .libbar');
  assert.ok(/margin-left:auto/.test(baseBar), '基类 .libbar 推到右侧');
  assert.ok(/justify-content:flex-end/.test(baseBar), '基类 .libbar 内容靠右');

  const mq1240 = mediaBlock(css8b, '@media (max-width:1240px)');
  assert.ok(mq1240.length > 0, '存在 1240 媒体块');
  const head1240 = ruleOf(mq1240, '#tab-recycle .libhead');
  assert.ok(/flex-wrap:nowrap/.test(head1240), '1240 断点仍单行');
  assert.equal(/flex-wrap:wrap/.test(head1240), false, '1240 断点不再把顶栏拆成两行');
  const bar1240 = ruleOf(mq1240, '#tab-recycle .libbar');
  assert.ok(/justify-content:flex-end/.test(bar1240), '1240 断点右侧整组靠右');
  assert.ok(/margin-left:auto/.test(bar1240), '1240 断点 .libbar 仍贴右');
  assert.equal(/flex:1 1 100%/.test(bar1240), false, '1240 断点不再强制 .libbar 占满第二行');
  assert.ok(/#tab-recycle \.rtsearch\.rc-search\{[^}]*flex:0 1 200px/.test(mq1240), '1240 断点搜索框 200px 可收缩不溢出');
});

test('② 仅 <=820px 极窄窗才允许换行，且第二行整组靠右、间距自然', () => {
  const mq820 = mediaBlock(css8b, '@media (max-width:820px)');
  assert.ok(mq820.length > 0, '存在 820 媒体块');
  assert.ok(/#tab-recycle \.libhead\{[^}]*flex-wrap:wrap/.test(mq820), '<=820 才允许顶栏换行');
  assert.ok(/#tab-recycle \.libhead\{[^}]*row-gap:8px/.test(mq820), '换行后行间距 8px');
  assert.ok(/#tab-recycle \.libbar\{[^}]*flex:1 1 100%/.test(mq820), '<=820 .libbar 独占第二行');
  assert.ok(/#tab-recycle \.libbar\{[^}]*justify-content:flex-end/.test(mq820), '换行后第二行整组靠右而非悬空');
  assert.equal(mq820.includes('space-between'), false, '换行态不使用 space-between');
  assert.ok(mq820.includes('#tab-recycle .rtsearch.rc-search'), '窄窗仅限定回收站搜索框');
  const sels = mq820.split('}').map((c) => c.split('{')[0].trim()).filter(Boolean);
  assert.ok(sels.length > 0, '820 媒体块含规则');
  sels.forEach((s) => assert.ok(s.includes('#tab-recycle'), '820 规则仅限定 #tab-recycle: ' + s));
});

test('③ 消除多余竖线：中和 .anisum 通用分隔线，回收站内无竖线伪元素', () => {
  assert.ok(/<span class="anisum" id="rcCount">/.test(html), '#rcCount 复用 .anisum 类（竖线根因）');
  const count = ruleOf(css8b, '#tab-recycle #rcCount');
  assert.ok(/border-left:0/.test(count), '#rcCount 清掉 .anisum 的 border-left 竖线');
  assert.ok(/padding-left:0/.test(count), '#rcCount 清掉 .anisum 的左内边距');
  assert.ok(/margin-left:0/.test(count), '#rcCount 清掉 .anisum 的左外边距');
  assert.ok(/text-align:right/.test(count), '#rcCount 仍右对齐');
  assert.ok(/flex:0 0 10\.5em/.test(count), '#rcCount 保持固定占位不推挤');

  // 08b 中所有 #tab-recycle 选择器不得挂 ::before/::after 生成竖线
  const recycleRules = css8b.split('}').filter((chunk) => chunk.split('{')[0].includes('#tab-recycle'));
  assert.ok(recycleRules.length > 0, '存在 #tab-recycle 规则');
  recycleRules.forEach((chunk) => {
    const sel = chunk.split('{')[0];
    assert.equal(sel.includes('::before') || sel.includes('::after'), false, '#tab-recycle 规则不挂伪元素: ' + sel.trim());
    assert.equal(/border-left\s*:\s*[1-9]/.test(chunk.split('{')[1] || ''), false, '#tab-recycle 规则不画左边框竖线: ' + sel.trim());
  });
});

test('④ 空态与结构保持：标题+搜索在左、计数+筛选+清理失效在右，空态规则仍在', () => {
  const headStart = html.indexOf('<div class="libhead" id="rcHead">');
  const headEnd = html.indexOf('<div class="librows" id="rcList">', headStart);
  assert.ok(headStart > 0 && headEnd > headStart, '定位 #rcHead 与 #rcList');
  const head = html.slice(headStart, headEnd);
  const titleIdx = head.indexOf('class="rc-title"');
  const searchIdx = head.indexOf('id="rcSearch"');
  const barIdx = head.indexOf('<div class="libbar">');
  const countIdx = head.indexOf('id="rcCount"');
  const filtersIdx = head.indexOf('id="rcFilters"');
  const clearIdx = head.indexOf('id="rcClearLost"');
  assert.ok(titleIdx >= 0 && searchIdx > titleIdx && barIdx > searchIdx, '左侧标题+搜索，右侧 .libbar 独立成组');
  assert.ok(countIdx > barIdx && countIdx < filtersIdx && clearIdx > filtersIdx, '.libbar 内顺序：计数 → 筛选 seg → 清理失效');

  assert.ok(/#tab-recycle #rcEmpty\{[^}]*padding:0/.test(css8b), '空态容器清内边距规则保留');
  assert.ok(/#tab-recycle #rcEmpty \.mh-empty\{[^}]*margin-top:8px/.test(css8b), '空态统一组件间距规则保留');
  assert.ok(/#tab-recycle \.libicons\.is-empty\{display:none;\}/.test(css8b), '无失效时清理失效槽隐藏规则保留');
  assert.ok(/<div class="aniempty" id="rcEmpty" hidden>/.test(html), '空态节点仍为隐藏骨架');
});
