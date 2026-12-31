'use strict';
/* 设置 → 维护 → 关于：GitHub 仓库按钮点击走 openExternal 打开仓库主页。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DIR = __dirname;
const read = (rel) => fs.readFileSync(path.join(DIR, rel), 'utf8');

test('GitHub 仓库按钮点击通过 openExternal 打开 MangaNest 仓库', () => {
  const opened = [];
  const githubBtn = { onclick: null };
  const tabSet = {
    dataset: {},
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const sandbox = {
    console,
    document: {
      body: { classList: { contains: () => false } },
      getElementById: (id) => {
        if (id === 'tab-set') return tabSet;
        if (id === 'openGithubRepo') return githubBtn;
        return null;
      },
    },
    openExternal: (url) => opened.push(url),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('settings-redesign.js'), sandbox, { filename: 'settings-redesign.js' });
  sandbox.MHSET_REDESIGN();
  assert.equal(typeof githubBtn.onclick, 'function', '设置页脚本应绑定 GitHub 按钮点击');
  githubBtn.onclick();
  assert.deepEqual(opened, ['https://github.com/MatoSakura111/MangaNest']);
});

test('设置页维护标签的关于分组包含 GitHub 入口', () => {
  const html = read('index.html');
  const start = html.indexOf('data-ws-pane="maint"');
  const end = html.indexOf('class="ws-stash"', start);
  assert.ok(start >= 0 && end > start, '应存在维护面板');
  const maint = html.slice(start, end);
  assert.ok(maint.includes('id="openGithubRepo"'), 'GitHub 入口应在维护面板内');
  assert.ok(maint.includes('MatoSakura111/MangaNest'), '入口应展示仓库地址');
});
