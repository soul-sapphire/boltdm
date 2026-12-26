import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DownloadManager } from './engine/manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.BOLTDM_PORT || 6809);
const HOST = '127.0.0.1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function revealInFileExplorer(targetPath) {
  if (!targetPath) return;
  if (process.platform === 'win32') {
    execFile('explorer.exe', ['/select,', targetPath], () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', ['-R', targetPath], () => {});
  } else {
    execFile('xdg-open', [path.dirname(targetPath)], () => {});
  }
}

export async function startServer(port = PORT) {
  const manager = new DownloadManager();
  await manager.init();

  /** @type {Set<http.ServerResponse>} */
  const sseClients = new Set();

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  manager.on('task_update', (summary) => {
    broadcast('task_update', { task: summary, stats: manager.getStats() });
  });
  manager.on('task_complete', (summary) => {
    broadcast('task_complete', { task: summary, stats: manager.getStats() });
  });
  manager.on('task_removed', ({ id }) => {
    broadcast('task_removed', { id, stats: manager.getStats() });
  });
  manager.on('settings_update', (settings) => {
    broadcast('settings_update', { settings, stats: manager.getStats() });
  });

  const server = http.createServer(async (req, res) => {
    // Handle CORS preflight (needed for Browser Extension)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${HOST}:${port}`);
    const pathname = urlObj.pathname;

    try {
      // --- Health check (used by browser extension) ---
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          app: 'BoltDM',
          version: '1.0.0',
          stats: manager.getStats(),
        });
      }

      // --- Real-time SSE Stream ---
      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        res.write(`event: init\ndata: ${JSON.stringify({
          tasks: manager.getAllSummaries(),
          settings: manager.settings,
          stats: manager.getStats(),
        })}\n\n`);

        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // --- List downloads ---
      if (pathname === '/api/downloads' && req.method === 'GET') {
        return sendJson(res, 200, {
          tasks: manager.getAllSummaries(),
          stats: manager.getStats(),
        });
      }

      // --- Add download(s) ---
      if (pathname === '/api/downloads' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (Array.isArray(body.urls)) {
          const added = [];
          for (const u of body.urls) {
            if (u && typeof u === 'string' && u.trim()) {
              added.push(await manager.addDownload({ ...body, url: u.trim() }));
            }
          }
          return sendJson(res, 201, { tasks: added });
        }
        const task = await manager.addDownload(body);
        return sendJson(res, 201, { task });
      }

      // --- Clear completed ---
      if (pathname === '/api/downloads/clear-completed' && req.method === 'POST') {
        const removed = await manager.clearCompleted();
        return sendJson(res, 200, { removed });
      }

      // --- Task actions: /api/downloads/:id/:action ---
      const taskMatch = pathname.match(/^\/api\/downloads\/([a-f0-9]+)(?:\/([a-z-]+))?$/i);
      if (taskMatch) {
        const [, id, action] = taskMatch;

        if (!action && req.method === 'DELETE') {
          const deleteFiles = urlObj.searchParams.get('deleteFiles') === 'true';
          await manager.removeTask(id, deleteFiles);
          return sendJson(res, 200, { ok: true, id });
        }

        if (action === 'pause' && req.method === 'POST') {
          const task = await manager.pauseTask(id);
          return sendJson(res, 200, { task });
        }

        if (action === 'resume' && req.method === 'POST') {
          const task = await manager.resumeTask(id);
          return sendJson(res, 200, { task });
        }

        if (action === 'refresh-url' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const task = await manager.refreshTaskUrl(id, body.url, body.headers);
          return sendJson(res, 200, { task });
        }

        if (action === 'reveal' && req.method === 'POST') {
          const t = manager.tasks.get(id);
          if (!t) return sendJson(res, 404, { error: 'Download not found' });
          revealInFileExplorer(t.filePath || t.downloadDir);
          return sendJson(res, 200, { ok: true });
        }
      }

      // --- Settings ---
      if (pathname === '/api/settings' && req.method === 'GET') {
        return sendJson(res, 200, { settings: manager.settings });
      }

      if (pathname === '/api/settings' && (req.method === 'PATCH' || req.method === 'POST')) {
        const body = await readJsonBody(req);
        const settings = await manager.updateSettings(body);
        return sendJson(res, 200, { settings, stats: manager.getStats() });
      }

      // --- Static UI files ---
      const safeRelPath = pathname === '/' ? '/index.html' : pathname;
      const fullPath = path.normalize(path.join(PUBLIC_DIR, safeRelPath));
      if (!fullPath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      try {
        const content = await fs.readFile(fullPath);
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Bad Request' });
    }
  });

  await new Promise((resolve) => server.listen(port, HOST, resolve));

  const shutdown = async () => {
    await manager.shutdown();
    server.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return { server, manager, url: `http://${HOST}:${port}` };
}

// Start directly when executed as main module
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer(PORT).then(({ url }) => {
    console.log(`\n  ⚡ BoltDM is running at ${url}`);
    console.log(`  Zero-merge adaptive engine ready. Press Ctrl+C to stop.\n`);
  });
}
