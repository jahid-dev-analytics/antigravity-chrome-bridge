import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HOST = '127.0.0.1';
const PORT = Number(process.env.BRIDGE_PORT || 9333);
const COMMAND_TIMEOUT_MS = 30000;

let activeSocket = null;
let extensionInfo = null;
const pendingRequests = new Map();
let nextRequestId = 1;

/**
 * Encode a UTF-8 string into an RFC 6455 WebSocket text frame.
 */
function encodeWsFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text opcode
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

/**
 * Encode a WebSocket pong frame.
 */
function encodePongFrame(payload) {
  const len = payload.length;
  const header = Buffer.alloc(2);
  header[0] = 0x8a; // FIN + pong
  header[1] = len;
  return Buffer.concat([header, payload]);
}

/**
 * Send a JSON message over the active WebSocket connection.
 */
function sendWsJson(obj) {
  if (!activeSocket || activeSocket.destroyed) {
    return false;
  }
  activeSocket.write(encodeWsFrame(JSON.stringify(obj)));
  return true;
}

/**
 * Attach RFC 6455 frame parser to a raw TCP socket.
 */
function attachWebSocketHandlers(socket) {
  let buffer = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 2) {
      const firstByte = buffer[0];
      const secondByte = buffer[1];
      const opcode = firstByte & 0x0f;
      const isMasked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = isMasked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) {
        return; // Wait for more bytes
      }

      let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (isMasked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i % 4];
        }
        payload = unmasked;
      }

      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        // Close frame
        socket.end();
        return;
      } else if (opcode === 0x9) {
        // Ping frame
        socket.write(encodePongFrame(payload));
        continue;
      } else if (opcode === 0x1 || opcode === 0x0) {
        handleWsMessage(payload.toString('utf8'));
      }
    }
  });

  socket.on('close', () => {
    if (activeSocket === socket) {
      activeSocket = null;
      extensionInfo = null;
      console.log('[bridge] Chrome extension disconnected');
      for (const [id, pending] of pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Chrome extension disconnected'));
        pendingRequests.delete(id);
      }
    }
  });

  socket.on('error', (err) => {
    console.error('[bridge] WebSocket error:', err.message);
  });
}

function handleWsMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  if (msg.type === 'hello') {
    extensionInfo = {
      version: msg.version || '1.0.0',
      connectedAt: new Date().toISOString(),
    };
    console.log(`[bridge] Chrome extension connected (v${extensionInfo.version})`);
    return;
  }

  if (msg.type === 'pong') {
    return;
  }

  if (msg.id && pendingRequests.has(msg.id)) {
    const pending = pendingRequests.get(msg.id);
    clearTimeout(pending.timer);
    pendingRequests.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      pending.reject(new Error(msg.error || 'Unknown extension error'));
    }
  }
}

/**
 * Send a command to the connected Chrome extension and await its response.
 */
function sendCommand(action, params = {}) {
  return new Promise((resolve, reject) => {
    if (!activeSocket || activeSocket.destroyed) {
      reject(new Error('Chrome extension is not connected. Open Chrome and check the Antigravity Chrome Bridge extension.'));
      return;
    }

    const id = String(nextRequestId++);
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Command "${action}" timed out after ${COMMAND_TIMEOUT_MS}ms`));
    }, COMMAND_TIMEOUT_MS);

    pendingRequests.set(id, { resolve, reject, timer });
    sendWsJson({ id, action, params });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  try {
    if (req.method === 'GET' && url.pathname === '/status') {
      sendJson(res, 200, {
        ok: true,
        connected: Boolean(activeSocket && !activeSocket.destroyed),
        extension: extensionInfo,
        port: PORT,
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/tabs') {
      const tabs = await sendCommand('list_tabs');
      sendJson(res, 200, { ok: true, tabs });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/command') {
      const body = await readBody(req);
      if (!body.action) {
        sendJson(res, 400, { ok: false, error: 'Missing "action" field' });
        return;
      }
      const result = await sendCommand(body.action, body.params || {});
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/screenshot') {
      const body = await readBody(req);
      const result = await sendCommand('screenshot', body.params || {});
      if (body.savePath && result?.dataUrl) {
        const base64 = result.dataUrl.replace(/^data:image\/\w+;base64,/, '');
        const resolved = path.resolve(body.savePath);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, Buffer.from(base64, 'base64'));
        sendJson(res, 200, { ok: true, savedTo: resolved });
        return;
      }
      sendJson(res, 200, { ok: true, result });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n')
  );

  if (activeSocket && !activeSocket.destroyed) {
    activeSocket.destroy();
  }
  activeSocket = socket;
  attachWebSocketHandlers(socket);
});

server.listen(PORT, HOST, () => {
  console.log(`[bridge] Listening on http://${HOST}:${PORT} (WebSocket + HTTP)`);
});
