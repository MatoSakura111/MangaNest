'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'finder', 'home.js'), 'utf8');

function loadWarm(useIdle) {
  const start = source.indexOf('function warmTopicSoon()');
  const end = source.indexOf("if (document.readyState === 'loading')", start);
  assert.ok(start >= 0 && end > start);
  let warmed = 0;
  let idle;
  const sandbox = {
    WARMED: false,
    warmTopic() { warmed++; sandbox.WARMED = true; },
    window: {
      requestIdleCallback: useIdle ? function (fn) { idle = fn; } : undefined,
    },
    document: { body: { classList: { contains() { return false; } } } },
    setTimeout(fn) { idle = fn; },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox);
  return { sandbox, run() { idle(); }, count() { return warmed; } };
}

for (const useIdle of [true, false]) {
  test(`startup warms discovery independently of the selected tab (idle=${useIdle})`, () => {
    const fixture = loadWarm(useIdle);
    fixture.sandbox.document.body.dataset = { tab: 'lib' };
    fixture.sandbox.warmTopicSoon();
    assert.equal(fixture.count(), 0, 'does not fetch synchronously during first paint');
    fixture.run();
    assert.equal(fixture.count(), 1);
    fixture.sandbox.warmTopicSoon();
    fixture.run();
    assert.equal(fixture.count(), 1, 'only one idle warmup is installed');
  });
}
