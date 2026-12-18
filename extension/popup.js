function normalizeOrigin(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

async function render() {
  const { allowedOrigins } = await chrome.storage.local.get({ allowedOrigins: [] });
  const ul = document.getElementById('originList');
  ul.textContent = '';
  for (const origin of allowedOrigins) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = origin;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'del';
    btn.textContent = '移除';
    btn.addEventListener('click', async () => {
      const next = allowedOrigins.filter((o) => o !== origin);
      await chrome.storage.local.set({ allowedOrigins: next });
      try { await chrome.runtime.sendMessage({ type: 'MANGANEST_SYNC_ORIGINS' }); } catch { }
      render();
    });
    li.appendChild(span);
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

document.getElementById('addOriginBtn').addEventListener('click', async () => {
  const input = document.getElementById('originInput');
  const origin = normalizeOrigin(input.value);
  if (!origin) return;
  const { allowedOrigins } = await chrome.storage.local.get({ allowedOrigins: [] });
  if (!allowedOrigins.includes(origin)) {
    allowedOrigins.push(origin);
    await chrome.storage.local.set({ allowedOrigins });
    try { await chrome.runtime.sendMessage({ type: 'MANGANEST_SYNC_ORIGINS' }); } catch { }
  }
  input.value = '';
  render();
});

render();
