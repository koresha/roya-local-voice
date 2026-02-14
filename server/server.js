import { createServer, STATUS_CODES } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServerState } from './state.js';
import { applySecurityHeaders } from './security.js';
import { createUpdateService } from './update.js';

const state = createServerState({
  persistence: {
    enabled: process.env.ROYA_PERSISTENCE !== '0',
    dataDir: process.env.ROYA_DATA_DIR,
    filePath: process.env.ROYA_STATE_FILE,
    keyFilePath: process.env.ROYA_STORE_KEY_FILE,
    secret: process.env.ROYA_STORE_KEY
  }
});

const updateService = createUpdateService({
  currentVersion: process.env.ROYA_APP_VERSION,
  githubRepo: process.env.ROYA_UPDATE_REPO,
  feedUrl: process.env.ROYA_UPDATE_FEED_URL,
  ttlMs: process.env.ROYA_UPDATE_CACHE_TTL_MS,
  timeoutMs: process.env.ROYA_UPDATE_TIMEOUT_MS
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.join(__dirname, '..', 'app');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const MAX_BODY_BYTES = 1_000_000;
const DEFAULT_PORT = 4173;

function sendJson(res, statusCode, payload) {
  applySecurityHeaders(res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendError(res, statusCode, code) {
  sendJson(res, statusCode, {
    ok: false,
    error: {
      code,
      message: STATUS_CODES[statusCode] ?? 'Error'
    }
  });
}

async function readJsonBody(req) {
  const chunks = [];
  let totalLength = 0;

  for await (const chunk of req) {
    totalLength += chunk.length;
    if (totalLength > MAX_BODY_BYTES) {
      throw new Error('body_too_large');
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) {
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('body_invalid_json');
  }
}

async function serveStatic(req, res, url) {
  const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);

  if (pathname.includes('..')) {
    sendError(res, 400, 'path_invalid');
    return;
  }

  const filePath = path.join(appRoot, pathname);

  try {
    const content = await readFile(filePath);
    const extension = path.extname(filePath);
    const contentType = MIME_TYPES[extension] ?? 'application/octet-stream';

    applySecurityHeaders(res);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': extension === '.html' ? 'no-cache' : 'public, max-age=120'
    });
    res.end(content);
  } catch {
    if (pathname !== '/index.html') {
      sendError(res, 404, 'not_found');
      return;
    }

    sendError(res, 500, 'index_missing');
  }
}

function getSessionId(req) {
  const headerValue = req.headers['x-session-id'];
  if (!headerValue) {
    return null;
  }
  return Array.isArray(headerValue) ? headerValue[0] : headerValue;
}

const server = createServer(async (req, res) => {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  try {
    if (method === 'GET' && url.pathname === '/api/health') {
      sendJson(res, 200, { ok: true, now: new Date().toISOString() });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/public') {
      sendJson(res, 200, {
        ok: true,
        ...state.getPublicServerInfo(),
        update: updateService.getPublicConfig()
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/update') {
      const force = url.searchParams.get('force') === '1';
      const update = await updateService.checkLatest({ force });
      sendJson(res, 200, { ok: true, update });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/register') {
      const body = await readJsonBody(req);
      const registration = state.registerUser(body);
      sendJson(res, 200, { ok: true, ...registration });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/poll') {
      const sessionId = getSessionId(req);
      if (!sessionId) {
        sendError(res, 401, 'missing_session');
        return;
      }

      const timeoutMs = Number(url.searchParams.get('timeoutMs'));
      const events = await state.poll(sessionId, timeoutMs);
      sendJson(res, 200, { ok: true, events, now: new Date().toISOString() });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/action') {
      const sessionId = getSessionId(req);
      if (!sessionId) {
        sendError(res, 401, 'missing_session');
        return;
      }

      const body = await readJsonBody(req);
      const result = state.handleAction(sessionId, body);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/logout') {
      const sessionId = getSessionId(req);
      if (!sessionId) {
        sendError(res, 401, 'missing_session');
        return;
      }

      const result = state.logout(sessionId);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    await serveStatic(req, res, url);
  } catch (error) {
    const code = error instanceof Error ? error.message : 'internal_error';
    const status = code === 'unauthorized' ? 401 : code.includes('invalid') ? 400 : 500;
    sendError(res, status, code);
  }
});

const port = Number(process.env.PORT ?? DEFAULT_PORT);
server.listen(port, () => {
  process.stdout.write(`Roya local server running on http://localhost:${port}\n`);
});

function shutdown() {
  state.dispose();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
