const PORT = Number(process.env.BRIDGE_PORT || 9333);
const BASE_URL = `http://127.0.0.1:${PORT}`;

const [, , cmd, ...args] = process.argv;

async function request(method, pathname, body) {
  const res = await fetch(`${BASE_URL}${pathname}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function parseOptionalTabId(value) {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isInteger(n) ? n : undefined;
}

async function main() {
  switch (cmd) {
    case 'status': {
      console.log(JSON.stringify(await request('GET', '/status'), null, 2));
      break;
    }
    case 'tabs': {
      console.log(JSON.stringify(await request('GET', '/tabs'), null, 2));
      break;
    }
    case 'open': {
      const url = args[0];
      if (!url) throw new Error('Usage: cli.mjs open <url>');
      console.log(JSON.stringify(await request('POST', '/command', { action: 'open_tab', params: { url, active: true } }), null, 2));
      break;
    }
    case 'navigate': {
      const [url, tabId] = args;
      if (!url) throw new Error('Usage: cli.mjs navigate <url> [tabId]');
      console.log(JSON.stringify(await request('POST', '/command', { action: 'navigate', params: { url, tabId: parseOptionalTabId(tabId) } }), null, 2));
      break;
    }
    case 'click': {
      const [selector, tabId] = args;
      if (!selector) throw new Error('Usage: cli.mjs click <selector> [tabId]');
      console.log(JSON.stringify(await request('POST', '/command', { action: 'click', params: { selector, tabId: parseOptionalTabId(tabId) } }), null, 2));
      break;
    }
    case 'fill': {
      const [selector, value, tabId] = args;
      if (!selector || value === undefined) throw new Error('Usage: cli.mjs fill <selector> <value> [tabId]');
      console.log(JSON.stringify(await request('POST', '/command', { action: 'fill', params: { selector, value, tabId: parseOptionalTabId(tabId) } }), null, 2));
      break;
    }
    case 'dom': {
      const [mode = 'interactive', tabId] = args;
      console.log(JSON.stringify(await request('POST', '/command', { action: 'get_dom', params: { mode, tabId: parseOptionalTabId(tabId) } }), null, 2));
      break;
    }
    case 'eval': {
      const [code, tabId] = args;
      if (!code) throw new Error('Usage: cli.mjs eval <jsCode> [tabId]');
      console.log(JSON.stringify(await request('POST', '/command', { action: 'eval', params: { code, tabId: parseOptionalTabId(tabId) } }), null, 2));
      break;
    }
    case 'screenshot': {
      const [savePath = 'screenshot.png', tabId] = args;
      console.log(JSON.stringify(await request('POST', '/screenshot', { savePath, params: { tabId: parseOptionalTabId(tabId) } }), null, 2));
      break;
    }
    default: {
      console.log(`Antigravity Chrome Bridge CLI
Usage:
  node bridge/cli.mjs status
  node bridge/cli.mjs tabs
  node bridge/cli.mjs open <url>
  node bridge/cli.mjs navigate <url> [tabId]
  node bridge/cli.mjs click <cssSelector> [tabId]
  node bridge/cli.mjs fill <cssSelector> <value> [tabId]
  node bridge/cli.mjs dom [interactive|text|html] [tabId]
  node bridge/cli.mjs eval <jsCode> [tabId]
  node bridge/cli.mjs screenshot [savePath] [tabId]`);
      process.exit(cmd ? 1 : 0);
    }
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
