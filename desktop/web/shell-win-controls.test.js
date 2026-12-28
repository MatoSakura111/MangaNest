'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const shellCss = fs.readFileSync(path.join(__dirname, 'css', '10-shell.css'), 'utf8');
const controlsCss = fs.readFileSync(path.join(__dirname, 'css', '05c-controls.css'), 'utf8');
const chromeCss = fs.readFileSync(path.join(__dirname, 'css', '05d-chrome.css'), 'utf8');
const playerCss = fs.readFileSync(path.join(__dirname, 'css', '12-player-dock.css'), 'utf8');
const playerMenuCss = fs.readFileSync(path.join(__dirname, 'css', '12b-player-menu.css'), 'utf8');
const shellJs = fs.readFileSync(path.join(__dirname, 'shell.js'), 'utf8');

function makeNode(id) {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  const node = {
    id: id || '',
    parentNode: null,
    children: [],
    hidden: false,
    title: '',
    textContent: '',
    style: {
      cssText: '',
      display: '',
      setProperty() {},
      removeProperty() {},
    },
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c);
        else classes.delete(c);
        return on;
      },
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode.children) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = node;
      node.children.push(child);
      return child;
    },
    setAttribute(name, value) {
      attrs[name] = String(value);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners[type];
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    querySelector() {
      return null;
    },
    closest() {
      return null;
    },
    _attrs: attrs,
    _classes: classes,
  };
  return node;
}

function loadShell() {
  const nodes = {};
  const railWin = makeNode('railWin');
  const rail = makeNode('rail');
  const shActs = makeNode('shActs');
  const shellBar = makeNode('shell');
  const body = makeNode('body');
  const docEl = makeNode('html');

  // #shActs starts outside .rail-win so mountTopbar must actually move it there;
  // #shell starts visible to prove mountTopbar hides it.
  rail.appendChild(railWin);
  body.appendChild(rail);
  body.appendChild(shActs);
  shellBar.hidden = false;
  body.appendChild(shellBar);

  nodes.railWin = railWin;
  nodes.shActs = shActs;
  nodes.shell = shellBar;

  const documentStub = {
    hidden: false,
    body,
    documentElement: docEl,
    getElementById(id) {
      if (!nodes[id]) nodes[id] = makeNode(id);
      return nodes[id];
    },
    querySelector(sel) {
      if (sel === '.rail .rail-win') return railWin;
      return null;
    },
    createElement(tag) {
      return makeNode(tag);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const windowStub = {
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1200,
    innerHeight: 800,
  };

  const sandbox = {
    window: windowStub,
    document: documentStub,
    setTimeout() {
      return 0;
    },
    clearTimeout() {},
    setInterval() {
      return 0;
    },
    clearInterval() {},
    api() {
      return Promise.resolve({ config: {} });
    },
    post() {
      return Promise.resolve({});
    },
    toast() {},
  };

  vm.runInNewContext(shellJs, sandbox, { filename: 'desktop/web/shell.js' });
  assert.ok(sandbox.SHELL && typeof sandbox.SHELL.init === 'function', 'SHELL global must be exposed');
  sandbox.SHELL.init();

  return { nodes, sandbox };
}

test('mountTopbar moves #shActs into .rail .rail-win and hides #shell (no winDock)', () => {
  const { nodes } = loadShell();
  const { shActs, railWin, shell } = nodes;

  assert.equal(shActs.parentNode, railWin, '#shActs parent must be .rail .rail-win');
  assert.ok(railWin.children.includes(shActs), '.rail-win must contain #shActs');

  assert.equal(shell.hidden, true, '#shell.hidden must be true');
  assert.equal(shell.getAttribute('hidden'), '', '#shell must carry hidden attribute');

  assert.ok(!shellJs.includes('winDock'), 'shell.js must not reference winDock');
  assert.ok(!shellJs.includes('win-dock'), 'shell.js must not reference win-dock');
});

test('index.html has .rail-win with aria-label "窗口控制" and no winDock', () => {
  assert.ok(html.includes('class="rail-win" aria-label="窗口控制"'),
    'index.html missing <div class="rail-win" aria-label="窗口控制">');
  assert.ok(!html.includes('id="winDock"'), 'index.html must not contain id="winDock"');
  assert.ok(!html.includes('win-dock'), 'index.html must not contain win-dock');
});

test('10-shell.css has --rail-h token, .rail fixed height, .rail-win flex rules, no win-dock/shell-h/!important', () => {
  assert.ok(shellCss.includes(':root{--rail-h:50px}'), 'missing :root{--rail-h:50px}');
  assert.ok(shellCss.includes('height:var(--rail-h);min-height:var(--rail-h);max-height:var(--rail-h)'),
    '.rail must pin height/min-height/max-height to var(--rail-h)');
  assert.ok(shellCss.includes('.rail-win{display:flex;align-items:center;flex:none;flex-shrink:0;margin:0 0 0 4px}'),
    'missing expected .rail-win rule');
  assert.ok(shellCss.includes('body:not(.shelled) .rail-win{display:none}'),
    'missing body:not(.shelled) .rail-win{display:none}');
  assert.ok(!shellCss.includes('.win-dock'), '10-shell.css must not contain .win-dock');
  assert.ok(!shellCss.includes('--shell-h'), '10-shell.css must not contain --shell-h');
  assert.ok(!shellCss.includes('!important'), '10-shell.css must not use !important');
});

test('05c-controls.css hides only main/statusbar in has-page and keeps .rail interactive', () => {
  assert.ok(controlsCss.includes('body.has-page .wrap{pointer-events:none}'),
    'missing body.has-page .wrap{pointer-events:none}');
  assert.ok(!controlsCss.includes('body.has-page .wrap{opacity:0'),
    'body.has-page .wrap must not be opacity:0');
  assert.ok(controlsCss.includes('body.has-page .stage > main'),
    'missing body.has-page .stage > main rule');
  assert.ok(controlsCss.includes('body.has-page .stage > .statusbar{visibility:hidden;pointer-events:none}'),
    'missing body.has-page .stage > .statusbar hide rule');
  assert.ok(controlsCss.includes('body.has-page .rail{pointer-events:auto}'),
    'missing body.has-page .rail{pointer-events:auto}');
  assert.ok(!controlsCss.includes('--shell-h'), '05c-controls.css must not contain --shell-h');
  assert.ok(!controlsCss.includes('.win-dock'), '05c-controls.css must not contain .win-dock');
});

test('12-player-dock.css hides only main/statusbar in pd-vid, keeps .rail, fullscreen pd-full spans top:0 and hides rail', () => {
  assert.ok(playerCss.includes('body.pd-vid .wrap{pointer-events:none}'),
    'missing body.pd-vid .wrap{pointer-events:none}');
  assert.ok(!/body\.pd-vid \.wrap\s*,[^}]*visibility\s*:\s*hidden/.test(playerCss),
    'body.pd-vid .wrap must not be grouped with visibility:hidden');
  assert.ok(playerCss.includes('body.pd-vid .stage > main'),
    'missing body.pd-vid .stage > main rule');
  assert.ok(playerCss.includes('body.pd-vid .stage > .statusbar{visibility:hidden;pointer-events:none}'),
    'missing body.pd-vid .stage > .statusbar hide rule');
  assert.ok(playerCss.includes('body.pd-vid .rail{pointer-events:auto}'),
    'missing body.pd-vid .rail{pointer-events:auto}');
  assert.ok(/\.modal\.pd-full,\s*\n?\.modal\.anidetail\.pd-full,\s*\n?\.modal\.anifinder\.pd-full,\s*\n?\.modal\.tagpick\.pd-full\{top:0\}/.test(playerCss),
    'missing fullscreen .modal.pd-full{top:0} rule');
  assert.ok(!/\.modal\.pd-full\{top:var\(--rail-h/.test(playerCss),
    'fullscreen .modal.pd-full must not be offset by --rail-h');
  assert.ok(shellCss.includes('body.pd-open.pd-full .rail{transform:translateY(-100%);opacity:0;pointer-events:none;visibility:hidden}'),
    'missing fullscreen rail hide rule');
  const standaloneTop = playerCss.indexOf('.modal.pdstandalone{top:var(--rail-h,50px)}');
  const fullTop = playerCss.indexOf('.modal.pd-full,');
  assert.ok(standaloneTop >= 0 && fullTop > standaloneTop,
    '.modal.pdstandalone top must precede .modal.pd-full{top:0} so fullscreen overrides it');
  assert.ok(!playerCss.includes('--shell-h'), '12-player-dock.css must not contain --shell-h');
  assert.ok(!playerCss.includes('.win-dock'), '12-player-dock.css must not contain .win-dock');
});

test('05d-chrome.css .modal.page uses top:var(--rail-h) and 12b-player-menu.css pd-full pdock is 100% height', () => {
  assert.ok(chromeCss.includes('.modal.page{') && /\.modal\.page\{[^}]*top:var\(--rail-h/.test(chromeCss),
    '.modal.page must set top:var(--rail-h,...)');
  assert.ok(/\.modal\.pd-full \.pdock,\s*\n?\.modal\.pdstandalone\.pd-full \.pdock\{[^}]*height:100%/.test(playerMenuCss),
    '12b player-menu pd-full pdock rule must contain height:100%');
});

test('all css files contain no --shell-h / .win-dock / #winDock', () => {
  const cssDir = path.join(__dirname, 'css');
  const files = fs.readdirSync(cssDir).filter((f) => f.endsWith('.css'));
  assert.ok(files.length > 0, 'no css files found');
  for (const file of files) {
    const css = fs.readFileSync(path.join(cssDir, file), 'utf8');
    assert.ok(!css.includes('--shell-h'), `${file} must not contain --shell-h`);
    assert.ok(!css.includes('.win-dock'), `${file} must not contain .win-dock`);
    assert.ok(!css.includes('#winDock'), `${file} must not contain #winDock`);
  }
});
