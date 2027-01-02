'use strict';
/* 设置页折叠控件：每次展开/收起都同步过渡高度与滚动位置；摘要内控件不误触折叠。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, 'settings-redesign.js'), 'utf8');

function mkClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
}

function harness() {
  const timers = [];
  let rafSeq = 0;
  let clock = 0;
  const raf = new Map();
  const main = {
    scrollTop: 300,
    getBoundingClientRect: () => ({ top: 50 }),
  };
  const content = {
    tagName: 'DIV',
    classList: mkClassList(),
    style: {},
    listeners: {},
    offsetHeight: 0,
    getBoundingClientRect() {
      const h = this.style.height;
      return { height: h === '' || h == null ? 70 : (parseFloat(h) || 0) };
    },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener(type, fn) { if (this.listeners[type] === fn) delete this.listeners[type]; },
  };
  const det = {
    open: false,
    classList: mkClassList(),
    listeners: {},
    getBoundingClientRect: () => ({ top: 100 }),
    matches: (sel) => sel === 'details.ws-fold' || sel === 'details.exp',
    closest: (sel) => (sel === 'main' ? main : null),
    querySelector: (sel) => (sel === ':scope > .ws-fold-body' ? content : null),
    children: [content],
    contains: () => true,
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener(type, fn) { if (this.listeners[type] === fn) delete this.listeners[type]; },
    hasAttribute(name) { return name === 'open' && this.open; },
    setAttribute(name) { if (name === 'open') this.open = true; },
    removeAttribute(name) { if (name === 'open') this.open = false; },
  };
  let clickHandler = null;
  const tabSet = {
    dataset: {},
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => true,
    addEventListener: (type, fn) => { if (type === 'click') clickHandler = fn; },
  };
  const sandbox = {
    console,
    document: {
      body: { classList: { contains: () => false } },
      getElementById: (id) => (id === 'tab-set' ? tabSet : null),
      querySelector: () => null,
    },
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ paddingTop: '12px', paddingBottom: '16px', borderTopWidth: '1px', borderBottomWidth: '0px' }),
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => { const id = ++rafSeq; raf.set(id, fn); return id; },
    cancelAnimationFrame: (id) => { raf.delete(id); },
    openExternal: () => {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'settings-redesign.js' });
  sandbox.MHSET_REDESIGN();
  function pump(ms) {
    for (let t = 0; t <= ms; t += 16) {
      if (!raf.size) break;
      clock += 16;
      const batch = Array.from(raf.values());
      raf.clear();
      batch.forEach((fn) => fn(clock));
    }
  }
  return { sandbox, det, content, main, timers, raf, tabSet, pump, click: (ev) => clickHandler(ev) };
}

function summaryClick(det, target) {
  const sum = {
    parentElement: det,
    contains: (el) => el === target,
  };
  const hit = { closest: (sel) => (sel === 'summary' ? sum : (target && target.closest ? target.closest(sel) : null)) };
  return {
    target: hit,
    preventDefault() { this.prevented = true; },
  };
}

test('折叠每次展开/收起都同步过渡高度和滚动，且反复多次仍生效', () => {
  const h = harness();
  for (let round = 0; round < 2; round++) {
    const ev1 = summaryClick(h.det, null);
    h.click(ev1);
    assert.equal(h.det.open, true, '点击摘要应展开');
    assert.equal(h.det._foldReturnScroll, 300, '记录展开前滚动位置');
    assert.equal(h.content.classList.contains('mh-fold-anim'), true, '第 ' + (round + 1) + ' 次展开也应进入高度过渡');
    assert.equal(h.content.style.height, '70px', '高度过渡目标为完整内容高度');
    h.pump(64);
    assert.ok(h.main.scrollTop > 300 && h.main.scrollTop < 338, '展开期间滚动应与高度动画同步前进');
    h.pump(200);
    assert.ok(Math.abs(h.main.scrollTop - 338) < 0.01, '展开结束滚到舒适位置 338');
    h.timers.shift()();
    assert.equal(h.content.classList.contains('mh-fold-anim'), false, '动画结束后清理过渡态');
    assert.equal(h.content.style.height, '', '动画结束后恢复 auto 高度');

    const ev2 = summaryClick(h.det, null);
    h.click(ev2);
    assert.equal(h.det.classList.contains('ws-fold-closing'), true, '收起进入过渡态');
    assert.equal(h.content.classList.contains('mh-fold-anim'), true, '收起也走高度过渡');
    h.pump(64);
    assert.ok(h.main.scrollTop < 338 && h.main.scrollTop > 300, '收起期间滚动应同步返回');
    h.pump(200);
    assert.ok(Math.abs(h.main.scrollTop - 300) < 0.01, '收起结束平滑回到原先滚动位置');
    h.timers.shift()();
    assert.equal(h.det.open, false, '高度收完后摘掉 open');
    assert.equal(h.det.classList.contains('ws-fold-closing'), false);
  }
});

test('摘要里的按钮/全选控件：点击先自动展开折叠体，再执行自身动作（全选仍切勾选并回调）', () => {
  const h = harness();
  const btn = { closest: (sel) => (sel.indexOf('button') >= 0 && sel.indexOf(',') >= 0 ? btn : null) };
  const evBtn = summaryClick(h.det, btn);
  h.click(evBtn);
  assert.equal(evBtn.prevented, true, '仍要挡住 summary 原生 toggle');
  assert.equal(h.det.open, true, '点摘要内的按钮应自动展开面板（控件本就是为下方内容服务）');

  const h2 = harness();
  const input = {
    tagName: 'INPUT',
    checked: false, disabled: false,
    onchange() { this.changed = true; },
    closest: (sel) => (sel.indexOf(',') >= 0 || sel === 'input' ? input : null),
  };
  const label = {
    querySelector: () => input,
    closest: (sel) => (sel.indexOf(',') >= 0 || sel === 'label.cacheall' ? label : null),
  };
  const evAll = summaryClick(h2.det, label);
  h2.click(evAll);
  assert.notEqual(evAll.prevented, true, '点全选标签不得 preventDefault（否则原生 label→input 切换被取消）');
  assert.equal(input.checked, false, '不手动改 checked（交给原生激活，避免与 preventDefault 互相抵消）');
  assert.equal(h2.det.open, true, '点全选控件也应自动展开面板');

  const h3 = harness();
  const evInput = summaryClick(h3.det, input);
  h3.click(evInput);
  assert.notEqual(evInput.prevented, true, '直接点全选开关本身不得 preventDefault（否则开关点不动）');
  assert.equal(input.checked, false, '不手动翻转 checked，原生行为负责切换');
  assert.equal(h3.det.open, true, '直接点开关也应自动展开面板');
});

test('折叠头控件点击：未展开时展开一次，已展开时保持展开不反向折叠', () => {
  const h = harness();
  const btn = { closest: (sel) => (sel.indexOf('button') >= 0 && sel.indexOf(',') >= 0 ? btn : null) };
  h.click(summaryClick(h.det, btn));
  assert.equal(h.det.open, true, '未展开时点控件应展开');
  h.det.open = true;
  h.click(summaryClick(h.det, btn));
  assert.equal(h.det.open, true, '已展开时再点控件仍保持展开（不重复切换）');
});
