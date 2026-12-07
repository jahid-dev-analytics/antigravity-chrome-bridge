const DEFAULT_PORT = 9333;
const EXTENSION_VERSION = '1.0.0';

let ws = null;
let reconnectTimer = null;
let isPaused = false;
let showCursor = true;
let currentPort = DEFAULT_PORT;

async function loadSettings() {
  const data = await chrome.storage.local.get({ port: DEFAULT_PORT, paused: false, showCursor: true, logs: [] });
  currentPort = Number(data.port) || DEFAULT_PORT;
  isPaused = Boolean(data.paused);
  showCursor = data.showCursor !== false;
  return data;
}

async function appendLog(entry) {
  const { logs = [] } = await chrome.storage.local.get({ logs: [] });
  const next = [{ time: new Date().toLocaleTimeString(), text: entry }, ...logs].slice(0, 20);
  await chrome.storage.local.set({ logs: next });
}

function updateBadge(status) {
  if (status === 'paused') {
    chrome.action.setBadgeText({ text: 'II' });
    chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
  } else if (status === 'connected') {
    chrome.action.setBadgeText({ text: 'ON' });
    chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
  } else {
    chrome.action.setBadgeText({ text: 'OFF' });
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 3000);
}

async function connect() {
  await loadSettings();

  if (isPaused) {
    if (ws) {
      ws.close();
      ws = null;
    }
    updateBadge('paused');
    return;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    ws = new WebSocket(`ws://127.0.0.1:${currentPort}`);
  } catch {
    updateBadge('disconnected');
    scheduleReconnect();
    return;
  }

  ws.onopen = async () => {
    updateBadge('connected');
    ws.send(JSON.stringify({ type: 'hello', version: EXTENSION_VERSION }));
    await appendLog(`Connected to ws://127.0.0.1:${currentPort}`);
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg.id || !msg.action) return;

    if (isPaused) {
      ws.send(JSON.stringify({ id: msg.id, ok: false, error: 'Bridge is paused by user in Chrome extension popup.' }));
      return;
    }

    try {
      const result = await handleAction(msg.action, msg.params || {});
      ws.send(JSON.stringify({ id: msg.id, ok: true, result }));
    } catch (err) {
      ws.send(JSON.stringify({ id: msg.id, ok: false, error: err?.message || String(err) }));
    }
  };

  ws.onclose = () => {
    ws = null;
    updateBadge(isPaused ? 'paused' : 'disconnected');
    if (!isPaused) scheduleReconnect();
  };

  ws.onerror = () => {
    // onclose will fire and handle reconnect
  };
}

async function resolveTabId(tabId) {
  if (typeof tabId === 'number') return tabId;
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!activeTab?.id) throw new Error('No active tab found');
  return activeTab.id;
}

async function handleAction(action, params) {
  await appendLog(`Action: ${action}`);

  switch (action) {
    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        active: t.active,
        title: t.title,
        url: t.url,
      }));
    }

    case 'open_tab': {
      if (!params.url) throw new Error('Missing url');
      const tab = await chrome.tabs.create({
        url: params.url,
        active: params.active !== false,
      });
      return { id: tab.id, url: tab.url, title: tab.title };
    }

    case 'navigate': {
      if (!params.url) throw new Error('Missing url');
      const tabId = await resolveTabId(params.tabId);
      const tab = await chrome.tabs.update(tabId, { url: params.url, active: true });
      return { id: tab.id, url: tab.url, title: tab.title };
    }

    case 'activate_tab': {
      const tabId = await resolveTabId(params.tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { id: tab.id, title: tab.title, url: tab.url };
    }

    case 'close_tab': {
      const tabId = await resolveTabId(params.tabId);
      await chrome.tabs.remove(tabId);
      return { closed: tabId };
    }

    case 'screenshot': {
      const tabId = await resolveTabId(params.tabId);
      const tab = await chrome.tabs.get(tabId);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      return { tabId, title: tab.title, url: tab.url, dataUrl };
    }

    case 'get_dom': {
      const tabId = await resolveTabId(params.tabId);
      const mode = params.mode || 'interactive';
      const selector = params.selector || null;
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (m, sel) => {
          const root = sel ? document.querySelector(sel) : document.body;
          if (!root) return { error: `Selector not found: ${sel}` };

          if (m === 'html') {
            return { title: document.title, url: location.href, html: root.innerHTML.slice(0, 50000) };
          }
          if (m === 'text') {
            return { title: document.title, url: location.href, text: (root.innerText || '').slice(0, 50000) };
          }

          // 'interactive': list clickable & input elements with useful selectors
          const els = Array.from(root.querySelectorAll('a, button, input, textarea, select, [role="button"]'));
          const items = els.slice(0, 120).map((el, idx) => {
            const tag = el.tagName.toLowerCase();
            const id = el.id ? `#${el.id}` : '';
            const name = el.getAttribute('name') ? `[name="${el.getAttribute('name')}"]` : '';
            const type = el.getAttribute('type') || '';
            const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80);
            return { index: idx, tag, selector: id || `${tag}${name}`, type, text };
          });
          return { title: document.title, url: location.href, count: els.length, items };
        },
        args: [mode, selector],
      });
      return result;
    }

    case 'click': {
      const tabId = await resolveTabId(params.tabId);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (selector, textMatch, cursorEnabled) => {
          let el = selector ? document.querySelector(selector) : null;
          if (!el && textMatch) {
            const candidates = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="submit"], input[type="button"]'));
            el = candidates.find((c) => (c.innerText || c.value || '').trim().toLowerCase().includes(textMatch.toLowerCase()));
          }
          if (!el) return { clicked: false, error: 'Element not found' };
          el.scrollIntoView({ behavior: 'instant', block: 'center' });

          if (cursorEnabled) {
            const rect = el.getBoundingClientRect();
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            const label = 'Click: ' + ((el.innerText || el.value || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 28));
            let cursor = document.getElementById('__ag_visual_cursor__');
            if (!cursor) {
              cursor = document.createElement('div');
              cursor.id = '__ag_visual_cursor__';
              cursor.style.cssText = 'position:fixed;left:50vw;top:50vh;z-index:2147483647;pointer-events:none;transition:left 0.35s cubic-bezier(0.22,1,0.36,1),top 0.35s cubic-bezier(0.22,1,0.36,1),opacity 0.3s;transform:translate(-4px,-4px);';
              cursor.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24" style="filter:drop-shadow(0 2px 6px rgba(0,0,0,0.45));"><path d="M4 2l15 11-6.5 1.5L9 21z" fill="#2563eb" stroke="#fff" stroke-width="1.8"/></svg><div id="__ag_cursor_label__" style="margin-top:2px;margin-left:14px;background:#0f172a;color:#38bdf8;border:1px solid #2563eb;border-radius:6px;padding:2px 7px;font:600 11px/1.3 system-ui,sans-serif;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.35);"></div>';
              document.documentElement.appendChild(cursor);
            }
            const labelEl = document.getElementById('__ag_cursor_label__');
            if (labelEl) labelEl.textContent = label;
            cursor.style.opacity = '1';
            requestAnimationFrame(() => {
              cursor.style.left = x + 'px';
              cursor.style.top = y + 'px';
            });
            const ring = document.createElement('div');
            ring.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:28px;height:28px;border:3px solid #38bdf8;border-radius:50%;transform:translate(-50%,-50%) scale(0.5);opacity:1;z-index:2147483646;pointer-events:none;transition:transform 0.45s ease-out,opacity 0.45s ease-out;`;
            document.documentElement.appendChild(ring);
            requestAnimationFrame(() => {
              ring.style.transform = 'translate(-50%,-50%) scale(1.8)';
              ring.style.opacity = '0';
            });
            setTimeout(() => ring.remove(), 500);
            clearTimeout(window.__agCursorHideTimer);
            window.__agCursorHideTimer = setTimeout(() => {
              if (cursor) cursor.style.opacity = '0';
            }, 3000);
            await new Promise((r) => setTimeout(r, 320));
          }

          el.click();
          return { clicked: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 80) };
        },
        args: [params.selector || null, params.text || null, showCursor],
      });
      if (!result?.clicked) throw new Error(result?.error || 'Click failed');
      return result;
    }

    case 'fill': {
      if (!params.selector) throw new Error('Missing selector');
      const tabId = await resolveTabId(params.tabId);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (selector, value, cursorEnabled) => {
          const el = document.querySelector(selector);
          if (!el) return { filled: false, error: `Element not found: ${selector}` };
          el.scrollIntoView({ behavior: 'instant', block: 'center' });

          if (cursorEnabled) {
            const rect = el.getBoundingClientRect();
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            let cursor = document.getElementById('__ag_visual_cursor__');
            if (!cursor) {
              cursor = document.createElement('div');
              cursor.id = '__ag_visual_cursor__';
              cursor.style.cssText = 'position:fixed;left:50vw;top:50vh;z-index:2147483647;pointer-events:none;transition:left 0.35s cubic-bezier(0.22,1,0.36,1),top 0.35s cubic-bezier(0.22,1,0.36,1),opacity 0.3s;transform:translate(-4px,-4px);';
              cursor.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24" style="filter:drop-shadow(0 2px 6px rgba(0,0,0,0.45));"><path d="M4 2l15 11-6.5 1.5L9 21z" fill="#2563eb" stroke="#fff" stroke-width="1.8"/></svg><div id="__ag_cursor_label__" style="margin-top:2px;margin-left:14px;background:#0f172a;color:#38bdf8;border:1px solid #2563eb;border-radius:6px;padding:2px 7px;font:600 11px/1.3 system-ui,sans-serif;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.35);"></div>';
              document.documentElement.appendChild(cursor);
            }
            const labelEl = document.getElementById('__ag_cursor_label__');
            if (labelEl) labelEl.textContent = 'Typing: ' + selector.slice(0, 26);
            cursor.style.opacity = '1';
            requestAnimationFrame(() => {
              cursor.style.left = x + 'px';
              cursor.style.top = y + 'px';
            });
            clearTimeout(window.__agCursorHideTimer);
            window.__agCursorHideTimer = setTimeout(() => {
              if (cursor) cursor.style.opacity = '0';
            }, 3000);
            await new Promise((r) => setTimeout(r, 320));
          }

          el.focus();
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (nativeSetter) {
            nativeSetter.call(el, value);
          } else {
            el.value = value;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { filled: true, selector };
        },
        args: [params.selector, String(params.value ?? ''), showCursor],
      });
      if (!result?.filled) throw new Error(result?.error || 'Fill failed');
      return result;
    }

    case 'scroll': {
      const tabId = await resolveTabId(params.tabId);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (x, y, selector) => {
          if (selector) {
            const el = document.querySelector(selector);
            if (!el) return { scrolled: false, error: `Element not found: ${selector}` };
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return { scrolled: true, selector };
          }
          window.scrollBy(Number(x || 0), Number(y || 500));
          return { scrolled: true, scrollY: window.scrollY };
        },
        args: [params.x || 0, params.y ?? 500, params.selector || null],
      });
      return result;
    }

    case 'eval': {
      if (!params.code) throw new Error('Missing code');
      const tabId = await resolveTabId(params.tabId);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: (code) => {
          try {
            // eslint-disable-next-line no-eval
            const out = (0, eval)(code);
            return { ok: true, value: out === undefined ? null : JSON.parse(JSON.stringify(out)) };
          } catch (e) {
            return { ok: false, error: e?.message || String(e) };
          }
        },
        args: [params.code],
      });
      if (!result?.ok) throw new Error(result?.error || 'Eval failed');
      return result.value;
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'get_status') {
    sendResponse({
      connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      paused: isPaused,
      showCursor,
      port: currentPort,
    });
    return true;
  }
  if (msg.type === 'set_show_cursor') {
    showCursor = Boolean(msg.showCursor);
    chrome.storage.local.set({ showCursor }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'reconnect') {
    connect().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'set_paused') {
    isPaused = Boolean(msg.paused);
    chrome.storage.local.set({ paused: isPaused }).then(() => connect()).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'set_port') {
    currentPort = Number(msg.port) || DEFAULT_PORT;
    chrome.storage.local.set({ port: currentPort }).then(() => {
      if (ws) ws.close();
      return connect();
    }).then(() => sendResponse({ ok: true }));
    return true;
  }
});

chrome.alarms.create('bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bridge-keepalive') {
    connect();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  connect();
});

chrome.runtime.onStartup.addListener(() => {
  connect();
});

connect();
