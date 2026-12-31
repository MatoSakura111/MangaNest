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
