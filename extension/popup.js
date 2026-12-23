// Matches default allowlist in background.js without modifying service worker guards.
const DEFAULT_ORIGINS = new Set(['https://manganest-web.pages.dev']);
const DEFAULT_LOOPBACK_ORIGINS = new Set(['http://127.0.0.1:8790', 'http://localhost:8790']);

let currentTabUrl = '';
let currentTabOrigin = '';
let feedbackTimer = 0;

function normalizeOrigin(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

function isDefaultAllowedOrigin(origin) {
  return DEFAULT_ORIGINS.has(origin) || DEFAULT_LOOPBACK_ORIGINS.has(origin);
}

function showError(message) {
  const input = document.getElementById('originInput');
  const errorEl = document.getElementById('originError');
  errorEl.textContent = message;
  errorEl.hidden = false;
  input.setAttribute('aria-invalid', 'true');
}

function clearError() {
  const input = document.getElementById('originInput');
  const errorEl = document.getElementById('originError');
  if (errorEl.hidden && input.getAttribute('aria-invalid') === 'false') return;
  errorEl.textContent = '';
  errorEl.hidden = true;
  input.setAttribute('aria-invalid', 'false');
}

function showFeedback(message, isError = false) {
  const el = document.getElementById('actionFeedback');
  window.clearTimeout(feedbackTimer);
  el.textContent = message;
  el.classList.toggle('is-error', isError);
  el.hidden = false;
  feedbackTimer = window.setTimeout(() => {
    el.hidden = true;
    el.textContent = '';
  }, 2400);
}

// Single validated path for adding origins from both the form and the current-tab button.
async function addAllowedOrigin(raw) {
  const origin = normalizeOrigin(raw);
  if (!origin) {
    return {
      ok: false,
      origin: '',
      added: false,
      error: '请输入有效的 http:// 或 https:// 地址，例如 https://manga.example.com',
    };
  }
  const { allowedOrigins } = await chrome.storage.local.get({ allowedOrigins: [] });
  const list = Array.isArray(allowedOrigins) ? allowedOrigins : [];
  if (list.includes(origin)) {
    return { ok: true, origin, added: false, error: '' };
  }
  list.push(origin);
  await chrome.storage.local.set({ allowedOrigins: list });
  try { await chrome.runtime.sendMessage({ type: 'MANGANEST_SYNC_ORIGINS' }); } catch { }
  return { ok: true, origin, added: true, error: '' };
}

function setStatusPill(text, variant) {
  const pill = document.getElementById('tabStatusPill');
  pill.textContent = text;
  pill.className = `pill pill-${variant}`;
}

async function refreshCurrentTab(allowedOrigins) {
  const originText = document.getElementById('tabOriginText');
  const allowBtn = document.getElementById('allowCurrentBtn');
  const copyBtn = document.getElementById('copyUrlBtn');

  currentTabUrl = '';
  currentTabOrigin = '';
  allowBtn.disabled = true;
  copyBtn.disabled = true;

  if (!chrome.tabs || !chrome.tabs.query) {
    setStatusPill('不支持', 'muted');
    originText.textContent = '无法读取当前标签页';
    return;
  }

  let tab = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs && tabs[0] ? tabs[0] : null;
  } catch {
    tab = null;
  }

  const rawUrl = tab && typeof tab.url === 'string' ? tab.url : '';
  const origin = normalizeOrigin(rawUrl);
  if (!origin) {
    setStatusPill('不支持', 'muted');
    originText.textContent = rawUrl ? '不支持的页面协议' : '系统页面或受限地址';
    return;
  }

  currentTabUrl = rawUrl;
  currentTabOrigin = origin;
  originText.textContent = origin;
  originText.title = rawUrl;
  copyBtn.disabled = false;

  const isAllowed = isDefaultAllowedOrigin(origin) || allowedOrigins.includes(origin);
  if (isAllowed) {
    setStatusPill('已授权', 'ok');
    allowBtn.textContent = '已授权当前站点';
    allowBtn.disabled = true;
  } else {
    setStatusPill('未授权', 'warn');
    allowBtn.textContent = '允许当前站点';
    allowBtn.disabled = false;
  }
}

async function render() {
  const { allowedOrigins } = await chrome.storage.local.get({ allowedOrigins: [] });
  const list = Array.isArray(allowedOrigins) ? allowedOrigins : [];
  const ul = document.getElementById('originList');
  const emptyHint = document.getElementById('emptyHint');
  ul.textContent = '';
  emptyHint.hidden = list.length > 0;

  for (const origin of list) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = origin;
    span.title = origin;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'del';
    btn.textContent = '移除';
    btn.addEventListener('click', async () => {
      const next = list.filter((o) => o !== origin);
      await chrome.storage.local.set({ allowedOrigins: next });
      try { await chrome.runtime.sendMessage({ type: 'MANGANEST_SYNC_ORIGINS' }); } catch { }
      render();
    });
    li.appendChild(span);
    li.appendChild(btn);
    ul.appendChild(li);
  }

  await renderTargetHosts();

  await refreshCurrentTab(list);
}

async function renderTargetHosts() {
  const { allowedTargetHosts } = await chrome.storage.local.get({ allowedTargetHosts: [] });
  const list = Array.isArray(allowedTargetHosts) ? allowedTargetHosts : [];
  const ul = document.getElementById('targetList');
  const emptyHint = document.getElementById('targetEmptyHint');
  ul.textContent = '';
  emptyHint.hidden = list.length > 0;
  for (const host of list) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = host;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'del';
    btn.textContent = '移除';
    btn.addEventListener('click', async () => {
      const next = list.filter((h) => h !== host);
      await chrome.storage.local.set({ allowedTargetHosts: next });
      renderTargetHosts();
    });
    li.appendChild(span);
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

function normalizeTargetHost(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[\/:?]/)[0].replace(/\.+$/, '');
  if (!s || !s.includes('.') || /\s/.test(s) || !/^[a-z0-9.-]+$/.test(s)) return '';
  return s;
}

document.getElementById('targetInput').addEventListener('input', () => {
  const input = document.getElementById('targetInput');
  const err = document.getElementById('targetError');
  input.setAttribute('aria-invalid', 'false');
  err.hidden = true;
});

document.getElementById('targetForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('targetInput');
  const err = document.getElementById('targetError');
  const host = normalizeTargetHost(input.value);
  if (!host) {
    err.textContent = '请输入有效域名（如 my-source.example.com），不要带端口或路径';
    err.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    return;
  }
  const { allowedTargetHosts } = await chrome.storage.local.get({ allowedTargetHosts: [] });
  const list = Array.isArray(allowedTargetHosts) ? allowedTargetHosts : [];
  if (!list.includes(host)) {
    list.push(host);
    await chrome.storage.local.set({ allowedTargetHosts: list });
  }
  input.value = '';
  err.hidden = true;
  await renderTargetHosts();
});

document.getElementById('originInput').addEventListener('input', clearError);

document.getElementById('originForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('originInput');
  const result = await addAllowedOrigin(input.value);
  if (!result.ok) {
    showError(result.error);
    input.focus();
    return;
  }
  clearError();
  input.value = '';
  showFeedback(result.added ? `已添加 ${result.origin}` : `${result.origin} 已在允许列表中`);
  await render();
});

document.getElementById('allowCurrentBtn').addEventListener('click', async () => {
  if (!currentTabOrigin) return;
  const result = await addAllowedOrigin(currentTabOrigin);
  if (!result.ok) {
    showFeedback(result.error, true);
    return;
  }
  showFeedback(result.added ? '已允许当前站点' : '当前站点已在允许列表中');
  await render();
});

document.getElementById('copyUrlBtn').addEventListener('click', async () => {
  if (!currentTabUrl) return;
  try {
    await navigator.clipboard.writeText(currentTabUrl);
    showFeedback('已复制当前页链接');
  } catch {
    showFeedback('复制失败，请手动复制地址栏链接', true);
  }
});

render();
