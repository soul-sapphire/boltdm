import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DownloadTask, BandwidthLimiter } from '../src/engine/downloader.js';
import { computeFileHash, formatBytes } from '../src/engine/utils.js';
import { startServer } from '../src/server.js';

const FILE_SIZE = 12 * 1024 * 1024; // 12 MB deterministic test payload
const payload = crypto.randomBytes(FILE_SIZE);
const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');

/**
 * Helper: Creates a local HTTP server that simulates real-world behavior:
 * - /fast.bin: full speed Range-capable server
 * - /throttled.bin: throttled per-connection (3 MB/s per conn) to benchmark parallel speedup
 * - /mirror1.bin & /mirror2.bin: multi-mirror endpoints
 * - /expiring.bin: returns 403 once `expireFlag` is set
 * - /fresh.bin: replacement URL after expiry
 * - /no-range.bin: ignores Range header (single-stream fallback)
 */
function createMockServer() {
  const state = { expireFlag: false, mirror1Hits: 0, mirror2Hits: 0, active429Conns: 0, hit429Count: 0 };

  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url, 'http://127.0.0.1').pathname;

    if (urlPath === '/expiring.bin' && state.expireFlag) {
      res.writeHead(403);
      res.end('Signed URL Expired');
      return;
    }

    // Strict rate-limited endpoint: allows at most 2 concurrent GETs, otherwise HTTP 429
    if (urlPath === '/ratelimited.bin' && req.method === 'GET') {
      if (state.active429Conns >= 2) {
        state.hit429Count++;
        res.writeHead(429, { 'Retry-After': '1' });
        res.end('Too Many Requests');
        return;
      }
      state.active429Conns++;
      let decremented = false;
      const done = () => {
        if (!decremented) {
          decremented = true;
          state.active429Conns = Math.max(0, state.active429Conns - 1);
        }
      };
      res.once('close', done);
      res.once('finish', done);
    }

    if (urlPath === '/mirror1.bin') state.mirror1Hits++;
    if (urlPath === '/mirror2.bin') state.mirror2Hits++;

    const supportsRange = urlPath !== '/no-range.bin';
    const isThrottled = urlPath === '/throttled.bin' || urlPath === '/expiring.bin' || urlPath === '/ratelimited.bin';

    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': FILE_SIZE,
        'Accept-Ranges': supportsRange ? 'bytes' : 'none',
        ETag: '"test-etag-v1"',
        'Content-Disposition': `attachment; filename="${path.basename(urlPath)}"`,
      });
      res.end();
      return;
    }

    let start = 0;
    let end = FILE_SIZE - 1;
    let status = 200;

    if (supportsRange && req.headers.range) {
      const m = req.headers.range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        start = parseInt(m[1], 10);
        end = m[2] ? Math.min(FILE_SIZE - 1, parseInt(m[2], 10)) : FILE_SIZE - 1;
        status = 206;
      }
    }

    const len = end - start + 1;
    const headers = {
      'Content-Length': len,
      ETag: '"test-etag-v1"',
      'Accept-Ranges': supportsRange ? 'bytes' : 'none',
    };
    if (status === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${FILE_SIZE}`;
    }

    res.writeHead(status, headers);

    if (!isThrottled) {
      res.end(payload.subarray(start, end + 1));
      return;
    }

    // Stream at ~2.5 MB/s per connection (64 KB every 25ms) to simulate per-connection server cap
    let cursor = start;
    const chunkStep = 64 * 1024;
    const timer = setInterval(() => {
      if (res.destroyed || cursor > end) {
        clearInterval(timer);
        if (!res.destroyed) res.end();
        return;
      }
      const sliceEnd = Math.min(end + 1, cursor + chunkStep);
      const ok = res.write(payload.subarray(cursor, sliceEnd));
      cursor = sliceEnd;
      if (cursor > end) {
        clearInterval(timer);
        res.end();
      } else if (!ok) {
        // backpressure handled cleanly
      }
    }, 25);

    req.on('close', () => clearInterval(timer));
  });

  return { server, state };
}

async function runTests() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'boltdm-test-'));
  const { server, state } = createMockServer();

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  console.log(`\n  Running BoltDM Test Suite & Benchmark (12 MB payload)...\n`);

  try {
    // --- TEST 1: Benchmark Single-Stream vs BoltDM Adaptive Multi-Connection ---
    const tSingleStart = Date.now();
    const singleTask = new DownloadTask({
      url: `${baseUrl}/throttled.bin`,
      downloadDir: tmpDir,
      filename: 'single-stream.bin',
      maxConnections: 1,
      initialConnections: 1,
      expectedHash: expectedSha256,
    });
    await singleTask.start();
    const singleMs = Date.now() - tSingleStart;
    assert.equal(singleTask.state, 'completed');
    assert.equal(singleTask.hashStatus, 'valid');

    const tMultiStart = Date.now();
    const multiTask = new DownloadTask({
      url: `${baseUrl}/throttled.bin`,
      downloadDir: tmpDir,
      filename: 'adaptive-multi.bin',
      maxConnections: 12,
      initialConnections: 6,
      expectedHash: expectedSha256,
    });
    await multiTask.start();
    const multiMs = Date.now() - tMultiStart;
    assert.equal(multiTask.state, 'completed');
    assert.equal(multiTask.hashStatus, 'valid');

    const speedup = (singleMs / multiMs).toFixed(2);
    console.log(`  [PASS] 1. Zero-Merge Speed Benchmark (Per-connection capped server):`);
    console.log(`         Single connection : ${singleMs} ms (${formatBytes(FILE_SIZE / (singleMs / 1000))}/s)`);
    console.log(`         BoltDM Adaptive   : ${multiMs} ms (${formatBytes(FILE_SIZE / (multiMs / 1000))}/s) -> ${speedup}x faster!`);
    assert.ok(multiMs < singleMs * 0.45, `Expected significant speedup, got ${speedup}x`);

    // --- TEST 2: Pause & Byte-Exact Resume ---
    const resumeTask = new DownloadTask({
      url: `${baseUrl}/throttled.bin`,
      downloadDir: tmpDir,
      filename: 'pause-resume.bin',
      maxConnections: 6,
      initialConnections: 4,
      expectedHash: expectedSha256,
    });

    const startPromise = resumeTask.start();
    await new Promise((r) => setTimeout(r, 450));
    await resumeTask.pause();
    await startPromise;

    const savedBytes = resumeTask.downloadedBytes;
    assert.equal(resumeTask.state, 'paused');
    assert.ok(savedBytes > 0 && savedBytes < FILE_SIZE, `Expected partial progress, got ${savedBytes}`);

    // Simulate full app restart by deserializing into a brand-new DownloadTask
    const restored = new DownloadTask(resumeTask.serialize());
    await restored.start();
    assert.equal(restored.state, 'completed');
    assert.equal(restored.hashStatus, 'valid');
    console.log(`  [PASS] 2. Crash-Safe Pause & Resume (paused at ${formatBytes(savedBytes)}, resumed to 100% SHA-256 match)`);

    // --- TEST 3: Expired Signed URL Refresh ---
    state.expireFlag = false;
    const expireTask = new DownloadTask({
      url: `${baseUrl}/expiring.bin`,
      downloadDir: tmpDir,
      filename: 'expired-refresh.bin',
      maxConnections: 6,
      initialConnections: 4,
      expectedHash: expectedSha256,
    });

    const expPromise = expireTask.start();
    await new Promise((r) => setTimeout(r, 350));
    await expireTask.pause();
    await expPromise;

    const bytesBeforeRefresh = expireTask.downloadedBytes;
    assert.ok(bytesBeforeRefresh > 0, 'Should retain downloaded bytes before expiry');

    // Simulate S3/Drive signed link expiring while paused, then attempting to resume
    state.expireFlag = true;
    await expireTask.start();

    assert.equal(expireTask.state, 'error');
    assert.match(expireTask.error, /403/);

    // Refresh URL and finish seamlessly
    await expireTask.refreshUrl(`${baseUrl}/fast.bin`);
    assert.equal(expireTask.state, 'completed');
    assert.equal(expireTask.hashStatus, 'valid');
    console.log(`  [PASS] 3. Expired URL Recovery (403 on resume at ${formatBytes(bytesBeforeRefresh)} -> refreshed & verified SHA-256)`);

    // --- TEST 4: Multi-Mirror Simultaneous Download ---
    const mirrorTask = new DownloadTask({
      url: `${baseUrl}/mirror1.bin`,
      mirrors: [`${baseUrl}/mirror2.bin`],
      downloadDir: tmpDir,
      filename: 'multi-mirror.bin',
      maxConnections: 6,
      initialConnections: 6,
      expectedHash: expectedSha256,
    });
    await mirrorTask.start();
    assert.equal(mirrorTask.state, 'completed');
    assert.equal(mirrorTask.hashStatus, 'valid');
    assert.ok(state.mirror1Hits > 0 && state.mirror2Hits > 0, 'Both mirrors should serve chunks');
    console.log(`  [PASS] 4. Multi-Mirror Download (mirror1: ${state.mirror1Hits} reqs, mirror2: ${state.mirror2Hits} reqs, SHA-256 valid)`);

    // --- TEST 5: Non-Range Single-Stream Fallback ---
    const noRangeTask = new DownloadTask({
      url: `${baseUrl}/no-range.bin`,
      downloadDir: tmpDir,
      filename: 'no-range.bin',
      expectedHash: expectedSha256,
    });
    await noRangeTask.start();
    assert.equal(noRangeTask.state, 'completed');
    assert.equal(noRangeTask.supportsRanges, false);
    assert.equal(noRangeTask.hashStatus, 'valid');
    console.log(`  [PASS] 5. Single-Stream Fallback (no Range header -> SHA-256 valid)`);

    // --- TEST 6: Bandwidth Limiter (Eco Mode) ---
    const limiter = new BandwidthLimiter(4 * 1024 * 1024); // 4 MB/s cap
    const tLimStart = Date.now();
    const limitedTask = new DownloadTask(
      {
        url: `${baseUrl}/fast.bin`,
        downloadDir: tmpDir,
        filename: 'limited.bin',
        maxConnections: 4,
        initialConnections: 4,
      },
      limiter
    );
    await limitedTask.start();
    const limMs = Date.now() - tLimStart;
    const actualHash = await computeFileHash(limitedTask.filePath, 'sha256');
    assert.equal(actualHash, expectedSha256);
    assert.ok(limMs >= 1500, `Expected throttled duration >= 1500ms, got ${limMs}ms`);
    console.log(`  [PASS] 6. Global Token-Bucket Speed Limiter (capped 12 MB at 4 MB/s -> ${limMs} ms, SHA-256 valid)`);

    // --- TEST 7: HTTP 429 Strict Rate-Limit Auto-Recovery ---
    const rlTask = new DownloadTask({
      url: `${baseUrl}/ratelimited.bin`,
      downloadDir: tmpDir,
      filename: 'rate-limited.bin',
      maxConnections: 8,
      initialConnections: 6, // Intentionally exceeds server's 2-conn cap to trigger 429s
      expectedHash: expectedSha256,
    });
    await rlTask.start();
    assert.equal(rlTask.state, 'completed');
    assert.equal(rlTask.hashStatus, 'valid');
    assert.ok(state.hit429Count > 0, 'Should have encountered and recovered from HTTP 429');
    console.log(`  [PASS] 7. HTTP 429 Auto-Recovery (hit ${state.hit429Count}x 429s -> auto-backed off & verified SHA-256)`);

    // --- TEST 8: Daemon HTTP Server & API Smoke Test ---
    const daemon = await startServer(0);
    const daemonPort = daemon.server.address().port;
    const healthRes = await fetch(`http://127.0.0.1:${daemonPort}/api/health`);
    const healthJson = await healthRes.json();
    assert.equal(healthRes.status, 200);
    assert.equal(healthJson.ok, true);

    const uiRes = await fetch(`http://127.0.0.1:${daemonPort}/`);
    const uiHtml = await uiRes.text();
    assert.equal(uiRes.status, 200);
    assert.match(uiHtml, /BoltDM/);
    daemon.server.close();
    console.log(`  [PASS] 8. Daemon Server, REST API & Dashboard UI smoke test`);

    console.log(`\n  ⚡ ALL 8 TESTS PASSED!\n`);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

runTests().catch((err) => {
  console.error('\n  ✕ TEST FAILED:', err);
  process.exit(1);
});
