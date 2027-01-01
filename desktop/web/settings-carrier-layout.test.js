'use strict';
/* 设置页分组载体布局：云端的多仓库收到底部，体检/备份/缓存/多仓库均为可收起 ws-fold。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

test('云端与上传：多仓库排在 Telegram 与上传策略之后', () => {
  const pane = html.slice(html.indexOf('data-ws-pane="cloud"'), html.indexOf('data-ws-pane="backup"'));
  const tg = pane.indexOf('Telegram · 代理 · Telegraph');
  const up = pane.indexOf('上传与分页策略');
  const repo = pane.indexOf('多仓库（Telegram / R2 / B2 / S3）');
  assert.ok(tg >= 0 && up > tg && repo > up, '顺序应为 Telegram → 上传策略 → 多仓库');
});

test('体检/备份/缓存/多仓库均收进 details.ws-fold 载体', () => {
  for (const id of ['chanList', 'dataFiles', 'dataBackups', 'cacheList']) {
    const at = html.indexOf('id="' + id + '"');
    assert.ok(at > 0, '应存在 ' + id);
    const open = html.lastIndexOf('<details class="ws-fold">', at);
    const close = html.indexOf('</details>', at);
    assert.ok(open >= 0 && close > at, id + ' 应位于 details.ws-fold 内');
    const segment = html.slice(open, at);
    assert.ok(segment.includes('<summary class="ws-fold-sum">'), id + ' 所在 fold 应有摘要头');
    assert.ok(segment.includes('ws-fold-list'), id + ' 应位于列表型 fold body');
  }
  const repo = html.slice(html.indexOf('多仓库（Telegram / R2 / B2 / S3）'), html.indexOf('id="chanList"'));
  assert.ok(repo.includes('仓库配置'), '多仓库应有可收起的仓库配置摘要');
});

test('区块标题统一 ws-ghead：封面右键选项块不再自造 .ws-ctxhead', () => {
  assert.equal(html.includes('ws-ctxhead'), false, '不得残留 .ws-ctxhead 自造标题行');
  assert.equal((html.match(/class="ws-gtitle">漫画卡片右键/g) || []).length, 1, '漫画卡片右键标题应为 .ws-gtitle');
  assert.equal((html.match(/class="ws-gtitle">动画卡片右键/g) || []).length, 1, '动画卡片右键标题应为 .ws-gtitle');
});

test('危险操作统一 danger 样式：#cachePurge 与 #resetLook', () => {
  assert.ok(/class="danger small" id="cachePurge"/.test(html), '#cachePurge 应为 danger small');
  assert.ok(/id="resetLook"[^>]*class="danger small push"/.test(html), '#resetLook 应与设置页重置按钮同为 danger small');
});

test('设置行控件高度统一 32px、选择控件宽度档统一', () => {
  const chrome = fs.readFileSync(path.join(__dirname, 'css', '05d-chrome.css'), 'utf8');
  assert.ok(/\.ws-row-ctl label\.check\{[^}]*min-height:32px;height:32px/.test(chrome), '.ws-row-ctl label.check 应为 32px');
  assert.ok(/\.ws-fold-acts label\.check\{[^}]*height:32px;min-height:32px/.test(chrome), '.ws-fold-acts label.check 应为 32px');
  assert.ok(/\.ws-row-ctl>\.csel>\.csel-face\{[^}]*min-height:32px/.test(chrome), '设置行 .csel face 应 min-height:32px');
  assert.ok(/\.ws-row-ctl>select\{[^}]*min-width:180px;max-width:320px;min-height:32px/.test(chrome), '设置行原生 select 应统一宽度档与 32px');
  assert.ok(/\.ws-row-ctl>\.csel\{[^}]*min-width:0;max-width:320px/.test(chrome), '设置行 .csel 保持紧凑宽度（min-width:0）且限宽 320px');
  assert.equal(/\.ws-ctxhead/.test(chrome), false, '05d 不得残留 .ws-ctxhead 规则');
});
