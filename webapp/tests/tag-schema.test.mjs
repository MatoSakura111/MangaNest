import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = fs.readFileSync(path.join(ROOT, 'webapp/web-shim/online-search.js'), 'utf8');
globalThis.window = globalThis;
vm.runInThisContext(src, { filename: 'online-search.js' });

test('online-search tag items align with prebaked schema and heat sort', async () => {
  let sortSeen = '';
  const preDoc = {
    ok: true, tag: '测试', offset: 0, total: 123, hasMore: false,
    items: [{
      id: 1, title: 'A', cover: '/prebaked/covers/a.jpg', year: '2024', score: 7.5,
      platform: 'TV', kind: 'TV', desc: 'd', tags: ['x'], eps: 12,
    }],
  };
  const C = {
    MHWEB: {},
    bgmJson: async (url, init) => {
      sortSeen = JSON.parse(init.body).sort;
      return {
        total: 123,
        data: [{
          id: 2, name: 'B', name_cn: 'B', images: { large: 'https://x/b.jpg' },
          date: '2024-01-01', rating: { score: 6 }, platform: 'TV', summary: 's',
          tags: [{ name: 'y' }], eps: 12,
        }],
      };
    },
    loadPrebakedJson: async (p) => (p.endsWith('index.json')
      ? { tags: [{ tag: '测试', key: 'k1' }] }
      : preDoc),
    subjectCache: new Map(), lruSet: () => {}, pickImg: () => '',
  };
  const api = window.MHONLINE_SEARCH(C);
  const pre = await api.searchTag('测试', 0);
  assert.equal(pre.hasMore, false);
  assert.equal(pre.total, 123);
  const live = await api.searchTag('另一个标签', 0);
  assert.equal(sortSeen, 'heat');
  assert.deepEqual(Object.keys(live.items[0]).sort(), Object.keys(pre.items[0]).sort());
});
