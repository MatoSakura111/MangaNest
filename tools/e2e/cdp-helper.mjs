import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const activeSessions = new Set();
let hooksInstalled = false;

// msedge.exe launched via spawn() may re-launch itself and exit immediately,
// so proc.pid is often already dead. Match every process of the instance by the
// unique userDataDir token in its command line instead of relying on proc.pid.
function tokenPsFilter(token) {
  return `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${token}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
}

function killInstanceSync(token, pid) {
  if (pid) {
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { }
  }
  if (!token) return;
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', tokenPsFilter(token)], { stdio: 'ignore', timeout: 15000 });
  } catch { }
}

function killInstanceAsync(token, pid) {
  return new Promise((resolve) => {
    const args = pid ? ['/pid', String(pid), '/T', '/F'] : null;
    const finish = () => {
      if (!token) { resolve(); return; }
      const timer = setTimeout(resolve, 15000);
      timer.unref?.();
      try {
        const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', tokenPsFilter(token)], { stdio: 'ignore' });
        ps.once('exit', () => { clearTimeout(timer); resolve(); });
        ps.once('error', () => { clearTimeout(timer); resolve(); });
      } catch { clearTimeout(timer); resolve(); }
    };
    if (!args) { finish(); return; }
    try {
      const tk = spawn('taskkill', args, { stdio: 'ignore' });
      tk.once('exit', finish);
      tk.once('error', finish);
    } catch { finish(); }
  });
}

function cleanupSync(s) {
  killInstanceSync(s.token, s.proc?.pid);
  try { s.ws?.close(); } catch { }
  try { fs.rmSync(s.userDataDir, { recursive: true, force: true }); } catch { }
}

function installExitHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on('exit', () => {
    for (const s of activeSessions) {
      if (!s.closed) cleanupSync(s);
    }
  });
  const onSignal = (sig) => {
    const code = sig === 'SIGINT' ? 130 : sig === 'SIGTERM' ? 143 : 129;
    const timer = setTimeout(() => process.exit(code), 8000);
    timer.unref?.();
    Promise.allSettled([...activeSessions].map((s) => s.close())).finally(() => {
      process.exit(code);
    });
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => onSignal(sig));
  }
}

export function findEdge() {
  const candidates = [
    process.env.MANGANEST_EDGE_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function launchEdge({ headless = true, proxy = null, extraArgs = [] } = {}) {
  const edgePath = findEdge();
  if (!edgePath) throw new Error('Microsoft Edge executable not found');

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-e2e-edge-'));
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    `--user-data-dir=${userDataDir}`,
    ...extraArgs,
    'about:blank',
  ];

  installExitHooks();
  const proc = spawn(edgePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let ws = null;
  let closed = false;

  const token = path.basename(userDataDir);
  const close = async () => {
    if (closed) return;
    closed = true;
    activeSessions.delete(session);
    try { ws?.close(); } catch { }
    try { proc.kill(); } catch { }
    await killInstanceAsync(token, proc.pid);
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { }
  };

  const session = { proc, ws: null, userDataDir, token, close, get closed() { return closed; } };
  activeSessions.add(session);

  try {
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    let port = null;
    for (let i = 0; i < 60; i += 1) {
      if (fs.existsSync(portFile)) {
        const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (lines[0]) {
          port = Number(lines[0]);
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!port) throw new Error('Edge DevToolsActivePort timeout');

    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const pages = await res.json();
    const page = pages.find((p) => p.type === 'page') || pages[0];
    if (!page || !page.webSocketDebuggerUrl) throw new Error('No CDP page target found');

    ws = new WebSocket(page.webSocketDebuggerUrl);
    session.ws = ws;
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
  } catch (err) {
    await close();
    throw err;
  }

  let seq = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  });

  const cdp = (method, params = {}, timeoutMs = 60000) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method} (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });

  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(fn);
  };

  const screenshot = async (outPath) => {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  };

  return { proc, get ws() { return ws; }, cdp, on, screenshot, close };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

export async function startStaticServer(rootDir) {
  const absRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === '/api/site-defaults') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, defaults: null }));
      return;
    }

    let filePath = path.join(absRoot, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
    if (!filePath.startsWith(absRoot)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
