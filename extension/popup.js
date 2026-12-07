const statusBadge = document.getElementById('statusBadge');
const portInput = document.getElementById('portInput');
const savePortBtn = document.getElementById('savePortBtn');
const reconnectBtn = document.getElementById('reconnectBtn');
const pauseBtn = document.getElementById('pauseBtn');
const cursorToggle = document.getElementById('cursorToggle');
const logsEl = document.getElementById('logs');

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'get_status' });
  portInput.value = status.port || 9333;
  cursorToggle.checked = status.showCursor !== false;

  if (status.paused) {
    statusBadge.textContent = 'Paused';
    statusBadge.className = 'badge paused';
    pauseBtn.textContent = 'Resume';
  } else if (status.connected) {
    statusBadge.textContent = 'Connected';
    statusBadge.className = 'badge connected';
    pauseBtn.textContent = 'Pause';
  } else {
    statusBadge.textContent = 'Disconnected';
    statusBadge.className = 'badge disconnected';
    pauseBtn.textContent = 'Pause';
  }

  const { logs = [] } = await chrome.storage.local.get({ logs: [] });
  if (logs.length === 0) {
    logsEl.textContent = 'No activity yet.';
  } else {
    logsEl.innerHTML = logs
      .map((l) => `<div class="log-item"><span class="time">${l.time}</span>${escapeHtml(l.text)}</div>`)
      .join('');
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

savePortBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'set_port', port: Number(portInput.value) });
  setTimeout(refresh, 300);
});

reconnectBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refresh, 300);
});

pauseBtn.addEventListener('click', async () => {
  const status = await chrome.runtime.sendMessage({ type: 'get_status' });
  await chrome.runtime.sendMessage({ type: 'set_paused', paused: !status.paused });
  setTimeout(refresh, 200);
});

cursorToggle.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({ type: 'set_show_cursor', showCursor: cursorToggle.checked });
});

refresh();
