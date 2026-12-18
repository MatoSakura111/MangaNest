/**
 * Content-script message bridge between MangaNest Web page and extension service worker.
 */

const EXT_PING_TYPE = 'MANGANEST_EXT_PING';
const EXT_PONG_TYPE = 'MANGANEST_EXT_PONG';
const EXT_FETCH_REQ = 'MANGANEST_EXT_FETCH_REQ';
const EXT_FETCH_RES = 'MANGANEST_EXT_FETCH_RES';

function announceReady() {
  const version = chrome.runtime.getManifest().version || '1.0.0';
  window.postMessage({ type: EXT_PONG_TYPE, version }, window.location.origin);
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === EXT_PING_TYPE) {
    announceReady();
    return;
  }

  if (msg.type === EXT_FETCH_REQ && msg.id && msg.request) {
    chrome.runtime.sendMessage(
      { type: 'MANGANEST_BG_FETCH', request: msg.request },
      (resp) => {
        if (chrome.runtime.lastError) {
          window.postMessage(
            { type: EXT_FETCH_RES, id: msg.id, error: chrome.runtime.lastError.message },
            window.location.origin,
          );
          return;
        }
        window.postMessage(
          {
            type: EXT_FETCH_RES,
            id: msg.id,
            payload: resp ? resp.payload : null,
            error: resp ? resp.error : 'Empty extension response',
          },
          window.location.origin,
        );
      },
    );
  }
});

announceReady();
