'use strict';

/* FE-18：render.js 的框选句柄生命周期 —— 每次重渲染前先 detach 旧句柄，再 attach 新句柄。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');

function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced function ' + name);
}

function load() {
  const box = { id: 'libContent' };
  const detached = [];
  let seq = 0;
  const ctx = {
    mustGet() { return box; },
    MARQUEE: {
      attach(b, sel, hooks) {
        seq++;
        const handle = { id: seq, box: b, sel: sel, hooks: hooks, detach() { detached.push(handle.id); } };
        return handle;
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(
    'var _libMarqueeHandle = null;\n' +
    extractFunction(SRC, 'detachLibMarquee') + '\n' +
    extractFunction(SRC, 'wireLibMarquee'),
    ctx
  );
  return { ctx, box, detached };
}

test('FE-18 重渲染先 detach 上一句柄再 attach，随后接管新句柄', () => {
  const s = load();
  s.ctx.wireLibMarquee();
  assert.equal(s.ctx._libMarqueeHandle.id, 1);
  s.ctx.wireLibMarquee();
  assert.deepEqual(s.detached, [1], '上一轮句柄必须先 detach');
  assert.equal(s.ctx._libMarqueeHandle.id, 2, '新句柄接管');
  s.ctx.detachLibMarquee();
  assert.deepEqual(s.detached, [1, 2]);
  assert.equal(s.ctx._libMarqueeHandle, null);
});
