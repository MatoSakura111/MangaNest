/** 契约：浏览器忽略 webkitdirectory（iOS Safari）时，兜底选择器拿到散文件不得伪装成目录挂载，须提示走单文件导入。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHIM_DIR = path.resolve(__dirname, '../web-shim');

function loadVfsMounts({ toast } = {}) {
  const toasts = [];
  const inputs = [];
  function makeInput() {
    const inp = {
      type: '',
      multiple: false,
      style: {},
      files: [],
      handlers: {},
      setAttribute() {},
      addEventListener(type, fn) { this.handlers[type] = fn; },
      click() {},
    };
    inputs.push(inp);
    return inp;
  }
  const ctx = {
    console,
    Promise,
    Map,
    Set,
    Date,
    Math,
    Object,
    Array,
    String,
    RegExp,
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    document: {
      createElement() { return makeInput(); },
      body: {
        appendChild() {},
        removeChild() {},
      },
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  if (toast) ctx.toast = (...args) => toasts.push(args);
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'vfs-mounts.js'), 'utf8'), ctx, { filename: 'vfs-mounts.js' });
  class VFS {
    constructor() {
      this.fallbackTrees = new Map();
      this.localHandles = new Map();
    }
  }
  ctx.MHVFS_MOUNTS({ VFS: VFS, MHWEB: {}, ANIME_RULES_VER: 1 });
  return { vfs: new VFS(), toasts, inputs };
}

test('fallback picker: loose files (no webkitdirectory support) must not fake-mount a directory and must toast', async () => {
  const { vfs, toasts, inputs } = loadVfsMounts({ toast: true });
  const p = vfs.pickDirectoryFallbackInput();
  const inp = inputs[inputs.length - 1];
  inp.files = [
    { name: 'vol1.cbz', webkitRelativePath: '' },
    { name: 'vol2.cbz', webkitRelativePath: '' },
  ];
  inp.onchange();
  const mp = await p;
  assert.equal(mp, '', 'loose files must resolve empty (no fake mount)');
  assert.equal(vfs.fallbackTrees.size, 0, 'fallbackTrees must stay empty');
  assert.equal(toasts.length, 1, 'toast must fire exactly once');
  assert.ok(String(toasts[0][0]).includes('不支持选择文件夹'), 'toast copy must point user to single-file import');
});

test('fallback picker: real directory structure still mounts normally without toast', async () => {
  const { vfs, toasts, inputs } = loadVfsMounts();
  const p = vfs.pickDirectoryFallbackInput();
  const inp = inputs[inputs.length - 1];
  inp.files = [
    { name: 'vol1.cbz', webkitRelativePath: 'MyManga/vol1.cbz' },
    { name: 'vol2.cbz', webkitRelativePath: 'MyManga/vol2.cbz' },
  ];
  inp.onchange();
  const mp = await p;
  assert.equal(mp, 'local:/MyManga');
  const tree = vfs.fallbackTrees.get('local:/MyManga');
  assert.ok(tree instanceof Map, 'fallbackTrees must contain the mounted tree');
  assert.ok(tree.has('vol1.cbz') && tree.has('vol2.cbz'));
  assert.equal(toasts.length, 0, 'no toast for a real directory pick');
});
