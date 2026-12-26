import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ChunkManager } from './chunkManager.js';
import {
  parseFilenameFromHeaders,
  resolveUniqueFilePath,
  computeFileHash,
  detectCategory,
  generateId,
  fileExists,
} from './utils.js';

const WRITE_BUFFER_SIZE = 512 * 1024; // 512 KB coalesced disk writes -> low SSD wear & low IOPS
const MAX_REDIRECTS = 10;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES_PER_CHUNK = 5;
const MAX_RATE_LIMIT_RETRIES = 12;

/**
 * Global shared token-bucket bandwidth limiter.
 * Set bytesPerSec = 0 for unlimited speed.
 */
export class BandwidthLimiter {
  constructor(bytesPerSec = 0) {
    this.bytesPerSec = bytesPerSec;
    this.tokens = bytesPerSec;
    this.lastRefill = Date.now();
  }

  setLimit(bytesPerSec) {
    this.bytesPerSec = Math.max(0, Number(bytesPerSec) || 0);
    this.tokens = this.bytesPerSec;
    this.lastRefill = Date.now();
  }

  async consume(bytes) {
    if (this.bytesPerSec <= 0) return;

    while (true) {
      const now = Date.now();
      const elapsedSec = (now - this.lastRefill) / 1000;
      if (elapsedSec > 0) {
        this.tokens = Math.min(this.bytesPerSec, this.tokens + elapsedSec * this.bytesPerSec);
        this.lastRefill = now;
      }

      if (this.tokens >= bytes) {
        this.tokens -= bytes;
        return;
      }

      const needed = bytes - this.tokens;
      const waitMs = Math.max(5, Math.min(250, Math.ceil((needed / this.bytesPerSec) * 1000)));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/**
 * Low-level HTTP/HTTPS request helper with persistent Keep-Alive agents & redirect following.
 */
function makeRequest(urlStr, options = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(new Error(`Invalid URL: ${urlStr}`));
    }

    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && parsed.protocol !== 'http:') {
      return reject(new Error(`Unsupported protocol: ${parsed.protocol}`));
    }

    const transport = isHttps ? https : http;
    const reqHeaders = {
      'User-Agent': 'BoltDM/1.0 (Mozilla/5.0 Compatible)',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      ...(options.headers || {}),
    };

    const req = transport.request(
      parsed,
      {
        method: options.method || 'GET',
        headers: reqHeaders,
        agent: isHttps ? options.httpsAgent : options.httpAgent,
        timeout: options.timeout || REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirectCount >= MAX_REDIRECTS) {
            return reject(new Error('Too many redirects'));
          }
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(makeRequest(nextUrl, options, redirectCount + 1));
        }
        resolve({ res, finalUrl: urlStr });
      }
    );

    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(new Error('Aborted'));
        return reject(new Error('Aborted'));
      }
      const onAbort = () => req.destroy(new Error('Aborted'));
      options.signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => options.signal.removeEventListener('abort', onAbort));
    }

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });

    req.on('error', (err) => reject(err));
    req.end();
  });
}

/**
 * Probe remote URL for size, range support, filename, ETag, and resolved redirect URL.
 */
export async function probeUrl(url, customHeaders = {}, agents = {}) {
  let finalUrl = url;
  let totalSize = -1;
  let supportsRanges = false;
  let etag = null;
  let lastModified = null;
  let headers = {};

  // Try HEAD first
  try {
    const { res, finalUrl: fUrl } = await makeRequest(url, {
      method: 'HEAD',
      headers: customHeaders,
      ...agents,
    });
    res.resume();
    finalUrl = fUrl;
    headers = res.headers;

    if (res.statusCode >= 200 && res.statusCode < 300) {
      const len = parseInt(res.headers['content-length'], 10);
      if (Number.isFinite(len) && len >= 0) totalSize = len;
      if ((res.headers['accept-ranges'] || '').toLowerCase() === 'bytes') {
        supportsRanges = true;
      }
      etag = res.headers['etag'] || null;
      lastModified = res.headers['last-modified'] || null;
    }
  } catch {
    // HEAD failed — will fall back to GET Range: bytes=0-0
  }

  // Fallback / verify with GET Range: bytes=0-0 if HEAD was blocked or ambiguous
  if (!supportsRanges || totalSize < 0) {
    const controller = new AbortController();
    const { res, finalUrl: fUrl } = await makeRequest(finalUrl, {
      method: 'GET',
      headers: { ...customHeaders, Range: 'bytes=0-0' },
      signal: controller.signal,
      ...agents,
    });

    finalUrl = fUrl;
    headers = { ...headers, ...res.headers };
    etag = res.headers['etag'] || etag;
    lastModified = res.headers['last-modified'] || lastModified;

    if (res.statusCode === 206) {
      supportsRanges = true;
      const cr = res.headers['content-range'] || '';
      const match = cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
      if (match) {
        totalSize = parseInt(match[1], 10);
      }
    } else if (res.statusCode >= 200 && res.statusCode < 300) {
      supportsRanges = (res.headers['accept-ranges'] || '').toLowerCase() === 'bytes';
      const len = parseInt(res.headers['content-length'], 10);
      if (Number.isFinite(len) && len >= 0) totalSize = len;
    } else {
      res.resume();
      throw new Error(`Server responded with HTTP ${res.statusCode}`);
    }

    // Abort immediately after inspecting headers (don't download the whole file during probe!)
    controller.abort();
    res.destroy();
  }

  const filename = parseFilenameFromHeaders(headers, finalUrl);
  return {
    finalUrl,
    totalSize,
    supportsRanges: supportsRanges && totalSize > 0,
    etag,
    lastModified,
    filename,
    contentType: headers['content-type'] || 'application/octet-stream',
  };
}

/**
 * DownloadTask: Manages a single download with:
 * - Zero-merge pre-allocated direct offset writes
 * - Adaptive congestion-aware concurrency
 * - Persistent Keep-Alive work-stealing workers
 * - Multi-mirror support
 * - Crash-safe pause/resume + expired URL refresh
 * - Optional SHA-256 / MD5 auto-verification
 */
export class DownloadTask extends EventEmitter {
  constructor(opts, limiter = null) {
    super();
    this.id = opts.id || generateId();
    this.url = opts.url;
    this.mirrors = Array.isArray(opts.mirrors) ? opts.mirrors.filter(Boolean) : [];
    this.finalUrl = opts.finalUrl || opts.url;
    this.headers = opts.headers || {};
    this.downloadDir = opts.downloadDir;
    this.filename = opts.filename || null;
    this.filePath = opts.filePath || null;
    this.partPath = opts.partPath || null;
    this.metaPath = opts.metaPath || null;
    this.category = opts.category || 'other';

    this.totalSize = opts.totalSize ?? -1;
    this.downloadedBytes = opts.downloadedBytes ?? 0;
    this.supportsRanges = opts.supportsRanges ?? false;
    this.etag = opts.etag || null;
    this.lastModified = opts.lastModified || null;
    this.expectedHash = opts.expectedHash ? opts.expectedHash.trim().toLowerCase() : null;
    this.hashAlgorithm = opts.hashAlgorithm || (this.expectedHash && this.expectedHash.length === 32 ? 'md5' : 'sha256');
    this.hashStatus = opts.hashStatus || null; // null | 'verifying' | 'valid' | 'mismatch'
    this.computedHash = opts.computedHash || null;

    this.maxConnections = Math.max(1, Math.min(32, opts.maxConnections || 16));
    this.initialConnections = Math.min(this.maxConnections, opts.initialConnections || 4);
    this.targetConnections = this.initialConnections;
    this.activeWorkers = 0;

    this.state = opts.state || 'queued'; // 'queued' | 'probing' | 'downloading' | 'paused' | 'verifying' | 'completed' | 'error'
    this.error = opts.error || null;
    this.createdAt = opts.createdAt || Date.now();
    this.completedAt = opts.completedAt || null;

    this.speed = 0;
    this.peakSpeed = opts.peakSpeed || 0;
    this.eta = null;
    this.speedHistory = []; // rolling speed samples for UI sparkline

    this.limiter = limiter;
    this.chunkManager = opts.chunks && this.totalSize > 0
      ? new ChunkManager(this.totalSize, opts.chunks)
      : null;

    // Runtime state
    this._abortController = null;
    this._fileHandle = null;
    this._workersDonePromise = null;
    this._monitorTimer = null;
    this._persistTimer = null;
    this._workerCounter = 0;
    this._bytesInWindow = 0;
    this._lastSampleTime = Date.now();
    this._lastScaleCheckTime = Date.now();
    this._lastScaleSpeed = 0;
    this._rateLimitHits = 0;
    this._cooldownUntil = 0;
    this._mirrorIndex = 0;

    this._httpAgent = new http.Agent({ keepAlive: true, maxSockets: 36, keepAliveMsecs: 15_000 });
    this._httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 36, keepAliveMsecs: 15_000 });
  }

  _getAllUrls() {
    const urls = [this.finalUrl || this.url, ...this.mirrors];
    return [...new Set(urls.filter(Boolean))];
  }

  _pickUrl(workerId) {
    const urls = this._getAllUrls();
    if (urls.length === 1) return urls[0];
    return urls[(workerId + this._mirrorIndex) % urls.length];
  }

  async start() {
    if (this.state === 'downloading' || this.state === 'probing' || this.state === 'completed') {
      return;
    }

    this.error = null;
    this._abortController = new AbortController();
    this._rateLimitHits = 0;

    try {
      // 1. Probe if we don't have metadata yet
      if (!this.filePath || this.totalSize < 0) {
        this.state = 'probing';
        this.emit('update', this.getSummary());

        const info = await probeUrl(this.url, this.headers, {
          httpAgent: this._httpAgent,
          httpsAgent: this._httpsAgent,
        });

        this.finalUrl = info.finalUrl;
        this.totalSize = info.totalSize;
        this.supportsRanges = info.supportsRanges;
        this.etag = info.etag;
        this.lastModified = info.lastModified;

        if (!this.filename) {
          this.filename = info.filename;
        }
        this.category = detectCategory(this.filename);

        if (!this.filePath) {
          this.filePath = await resolveUniqueFilePath(this.downloadDir, this.filename);
          this.filename = path.basename(this.filePath);
          this.partPath = `${this.filePath}.boltdm`;
          this.metaPath = `${this.filePath}.boltdm.meta.json`;
        }

        if (this.supportsRanges && this.totalSize > 0 && !this.chunkManager) {
          this.chunkManager = new ChunkManager(this.totalSize, null, this.initialConnections);
        }
      }

      // 2. Open single target .boltdm file for zero-merge direct offset writes
      await fs.mkdir(path.dirname(this.partPath), { recursive: true });
      const exists = await fileExists(this.partPath);
      this._fileHandle = await fs.open(this.partPath, exists ? 'r+' : 'w+');

      // Pre-allocate file size immediately if newly created & size known (prevents fragmentation, zero merge!)
      if (!exists && this.totalSize > 0) {
        await this._fileHandle.truncate(this.totalSize);
      }

      this.state = 'downloading';
      this.targetConnections = this.supportsRanges ? this.initialConnections : 1;
      this._cooldownUntil = 0;
      this._lastSampleTime = Date.now();
      this._lastScaleCheckTime = Date.now();
      this._lastScaleSpeed = 0;
      this._bytesInWindow = 0;

      this._startMonitors();
      this.emit('update', this.getSummary());

      // 3. Run either multi-connection work-stealing engine or single-stream fallback
      const runWork = this.supportsRanges && this.chunkManager
        ? this._runSegmentedDownload()
        : this._runSingleStreamDownload();
      this._workersDonePromise = runWork.catch(() => {});
      await runWork;

      // Check if paused/cancelled during download
      if (this.state === 'paused') {
        return;
      }

      // 4. Close handle cleanly and atomically rename .boltdm -> final file (0 ms merge!)
      await this._closeFileHandle();
      await fs.rename(this.partPath, this.filePath);
      if (this.metaPath) {
        await fs.rm(this.metaPath, { force: true }).catch(() => {});
      }

      // 5. Optional automatic checksum verification
      if (this.expectedHash) {
        this.state = 'verifying';
        this.hashStatus = 'verifying';
        this.emit('update', this.getSummary());

        const actual = await computeFileHash(this.filePath, this.hashAlgorithm);
        this.computedHash = actual;
        this.hashStatus = actual === this.expectedHash ? 'valid' : 'mismatch';
      }

      this.state = 'completed';
      this.speed = 0;
      this.eta = 0;
      this.completedAt = Date.now();
      if (this.totalSize > 0) this.downloadedBytes = this.totalSize;

      this._stopMonitors();
      this._destroyAgents();
      this.emit('update', this.getSummary());
      this.emit('complete', this.getSummary());
    } catch (err) {
      this._stopMonitors();
      await this._closeFileHandle();

      if (this.state === 'paused') {
        this.speed = 0;
        this.eta = null;
        await this.saveMeta();
        this.emit('update', this.getSummary());
        return;
      }

      this.state = 'error';
      this.error = err.message || String(err);
      this.speed = 0;
      this.eta = null;
      await this.saveMeta();
      this.emit('update', this.getSummary());
      this.emit('error_event', { id: this.id, error: this.error });
    }
  }

  async _runSegmentedDownload() {
    const workers = new Set();

    const spawnWorker = () => {
      if (this._abortController.signal.aborted) return;
      if (workers.size >= this.targetConnections) return;
      if (!this.chunkManager.hasPendingOrStealable()) return;

      const workerId = ++this._workerCounter;
      const promise = this._workerLoop(workerId)
        .finally(() => {
          workers.delete(promise);
          this.activeWorkers = workers.size;
        });
      workers.add(promise);
      this.activeWorkers = workers.size;
    };

    // Spawn initial workers
    for (let i = 0; i < this.targetConnections; i++) {
      spawnWorker();
    }

    // Keep spawning as adaptive concurrency scales up until all chunks finish
    let fatalError = null;
    while (workers.size > 0 && !this._abortController.signal.aborted) {
      while (workers.size < this.targetConnections && this.chunkManager.hasPendingOrStealable()) {
        spawnWorker();
      }
      try {
        await Promise.race([
          ...workers,
          new Promise((r) => setTimeout(r, 250)),
        ]);
      } catch (err) {
        fatalError = err;
        this._abortController.abort();
        break;
      }
    }

    await Promise.allSettled([...workers]);

    if (fatalError) throw fatalError;
    if (!this._abortController.signal.aborted && !this.chunkManager.isComplete()) {
      throw new Error('Download ended before all chunks completed');
    }
  }

  async _workerLoop(workerId) {
    // Reusable coalescing write buffer per worker to minimize disk syscalls
    const writeBuf = Buffer.allocUnsafe(WRITE_BUFFER_SIZE);

    while (!this._abortController.signal.aborted) {
      // Scale down cleanly if adaptive controller lowered targetConnections
      if (this.activeWorkers > this.targetConnections) {
        return;
      }

      // Respect shared global 429/503 cooldown so workers don't dogpile the server
      const waitCooldown = this._cooldownUntil - Date.now();
      if (waitCooldown > 0) {
        await this._sleepAbortable(waitCooldown);
        if (this._abortController.signal.aborted) return;
        if (this.activeWorkers > this.targetConnections) return;
      }

      const chunk = this.chunkManager.claimChunk(workerId);
      if (!chunk) return;

      let retries = 0;
      let rateLimitRetries = 0;
      while (!this._abortController.signal.aborted) {
        const startByte = chunk.start + chunk.downloaded;
        const endByte = chunk.end;
        if (startByte > endByte) {
          this.chunkManager.markDone(chunk);
          break;
        }

        const url = this._pickUrl(workerId);
        try {
          await this._downloadChunkRange(chunk, url, writeBuf);
          const expected = chunk.end - chunk.start + 1;
          if (chunk.downloaded >= expected) {
            this.chunkManager.markDone(chunk);
            break;
          }
          // Chunk may have been partially read before socket close — retry remaining
          retries++;
          if (retries > MAX_RETRIES_PER_CHUNK) {
            throw new Error(`Chunk ${chunk.id} failed after ${MAX_RETRIES_PER_CHUNK} retries`);
          }
        } catch (err) {
          if (this._abortController.signal.aborted) {
            this.chunkManager.releaseChunk(chunk);
            return;
          }

          // Smart 429/503 handling: honor Retry-After, back off globally, merge pending ranges, shed extra workers
          if (err.statusCode === 429 || err.statusCode === 503) {
            const cooldownMs = this._handleRateLimit(err.retryAfterMs);
            rateLimitRetries++;
            if (rateLimitRetries > MAX_RATE_LIMIT_RETRIES) {
              this.chunkManager.releaseChunk(chunk);
              throw new Error(`Rate-limited by server (HTTP ${err.statusCode}) repeatedly. Try resuming with fewer connections.`);
            }
            // If we now exceed targetConnections, release chunk & exit this worker cleanly!
            if (this.activeWorkers > this.targetConnections) {
              this.chunkManager.releaseChunk(chunk);
              this.chunkManager.coalescePending();
              return;
            }
            await this._sleepAbortable(cooldownMs);
            continue;
          }

          // Expired signed URL (403/410) — fail fast with helpful hint
          if (err.statusCode === 403 || err.statusCode === 410) {
            this.chunkManager.releaseChunk(chunk);
            throw new Error(`Link expired or forbidden (HTTP ${err.statusCode}). Use "Refresh URL" to resume without losing progress.`);
          }

          retries++;
          if (retries > MAX_RETRIES_PER_CHUNK) {
            this.chunkManager.releaseChunk(chunk);
            throw err;
          }
          // Rotate mirror on retry if mirrors exist
          if (this.mirrors.length > 0) this._mirrorIndex++;
          const backoffMs = Math.min(4000, 300 * Math.pow(2, retries - 1));
          await this._sleepAbortable(backoffMs);
        }
      }
    }
  }

  async _downloadChunkRange(chunk, url, writeBuf) {
    const startByte = chunk.start + chunk.downloaded;
    const requestedEnd = chunk.end;

    const reqHeaders = {
      ...this.headers,
      Range: `bytes=${startByte}-${requestedEnd}`,
    };
    if (this.etag) {
      reqHeaders['If-Range'] = this.etag;
    }

    const { res } = await makeRequest(url, {
      method: 'GET',
      headers: reqHeaders,
      httpAgent: this._httpAgent,
      httpsAgent: this._httpsAgent,
      signal: this._abortController.signal,
    });

    if (res.statusCode === 429 || res.statusCode === 503 || res.statusCode === 403 || res.statusCode === 410) {
      const retryAfterHeader = res.headers['retry-after'];
      res.resume();
      const err = new Error(`HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      if (retryAfterHeader) {
        const secs = Number(retryAfterHeader);
        if (Number.isFinite(secs) && secs > 0) {
          err.retryAfterMs = Math.min(30_000, secs * 1000);
        }
      }
      throw err;
    }

    if (res.statusCode !== 206 && res.statusCode !== 200) {
      res.resume();
      throw new Error(`Unexpected HTTP status ${res.statusCode}`);
    }

    if (res.statusCode === 200 && startByte > 0) {
      res.resume();
      throw new Error('Server ignored Range header (file may have changed on server)');
    }

    let bufLen = 0;
    let bufFileOffset = startByte;
    let pendingBytes = 0;

    const flushBuffer = async () => {
      if (bufLen === 0 || !this._fileHandle) return;
      const toWrite = bufLen;
      const writeOffset = bufFileOffset;
      await this._fileHandle.write(writeBuf, 0, toWrite, writeOffset);
      bufLen = 0;
      bufFileOffset += toWrite;
      chunk.downloaded += pendingBytes;
      pendingBytes = 0;
      this.downloadedBytes = this.chunkManager.getDownloadedBytes();
    };

    try {
      for await (const data of res) {
        if (this._abortController.signal.aborted) {
          res.destroy();
          break;
        }

        // Respect dynamic work-stealing: chunk.end may have shrunk while we were reading!
        const currentPos = chunk.start + chunk.downloaded + pendingBytes;
        const maxRemaining = chunk.end - currentPos + 1;
        if (maxRemaining <= 0) {
          res.destroy();
          break;
        }

        const slice = data.length > maxRemaining ? data.subarray(0, maxRemaining) : data;

        if (this.limiter && this.limiter.bytesPerSec > 0) {
          await this.limiter.consume(slice.length);
        }

        // Copy into coalescing write buffer and flush when full
        let srcOffset = 0;
        while (srcOffset < slice.length) {
          const space = WRITE_BUFFER_SIZE - bufLen;
          const copyLen = Math.min(space, slice.length - srcOffset);
          slice.copy(writeBuf, bufLen, srcOffset, srcOffset + copyLen);
          bufLen += copyLen;
          pendingBytes += copyLen;
          srcOffset += copyLen;

          if (bufLen === WRITE_BUFFER_SIZE) {
            await flushBuffer();
          }
        }

        this._bytesInWindow += slice.length;
        this.downloadedBytes = this.chunkManager.getDownloadedBytes() + pendingBytes;

        if (chunk.start + chunk.downloaded + pendingBytes > chunk.end) {
          res.destroy();
          break;
        }
      }
      await flushBuffer();
    } catch (err) {
      // Flush whatever valid bytes we buffered before the error so resume is 100% byte-exact
      await flushBuffer().catch(() => {});
      if (
        (err.code === 'ERR_STREAM_PREMATURE_CLOSE' || err.message === 'Aborted') &&
        chunk.start + chunk.downloaded > chunk.end
      ) {
        return;
      }
      throw err;
    }
  }

  async _runSingleStreamDownload() {
    this.downloadedBytes = 0;
    const writeBuf = Buffer.allocUnsafe(WRITE_BUFFER_SIZE);
    let bufLen = 0;
    let fileOffset = 0;

    const flushBuffer = async () => {
      if (bufLen === 0 || !this._fileHandle) return;
      const toWrite = bufLen;
      const offset = fileOffset;
      bufLen = 0;
      fileOffset += toWrite;
      await this._fileHandle.write(writeBuf, 0, toWrite, offset);
    };

    const { res } = await makeRequest(this.finalUrl, {
      method: 'GET',
      headers: this.headers,
      httpAgent: this._httpAgent,
      httpsAgent: this._httpsAgent,
      signal: this._abortController.signal,
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.resume();
      throw new Error(`HTTP ${res.statusCode}`);
    }

    for await (const data of res) {
      if (this._abortController.signal.aborted) {
        res.destroy();
        break;
      }
      if (this.limiter && this.limiter.bytesPerSec > 0) {
        await this.limiter.consume(data.length);
      }

      let srcOffset = 0;
      while (srcOffset < data.length) {
        const space = WRITE_BUFFER_SIZE - bufLen;
        const copyLen = Math.min(space, data.length - srcOffset);
        data.copy(writeBuf, bufLen, srcOffset, srcOffset + copyLen);
        bufLen += copyLen;
        srcOffset += copyLen;
        if (bufLen === WRITE_BUFFER_SIZE) {
          await flushBuffer();
        }
      }

      this.downloadedBytes += data.length;
      this._bytesInWindow += data.length;
    }
    await flushBuffer();
  }

  _handleRateLimit(retryAfterMs = null) {
    this._rateLimitHits++;
    // Halve concurrency down to 1 on rate limits so we keep streaming cleanly instead of failing
    this.targetConnections = Math.max(1, Math.floor(this.targetConnections / 2));
    if (this.chunkManager) {
      this.chunkManager.coalescePending();
    }
    const baseMs = retryAfterMs || Math.min(12_000, 1500 * Math.pow(1.6, Math.min(this._rateLimitHits - 1, 5)));
    const jitter = Math.floor(Math.random() * 400);
    const totalMs = Math.round(baseMs + jitter);
    this._cooldownUntil = Math.max(this._cooldownUntil, Date.now() + totalMs);
    return totalMs;
  }

  _sleepAbortable(ms) {
    if (ms <= 0 || this._abortController?.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._abortController?.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      this._abortController?.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  _startMonitors() {
    this._stopMonitors();

    // Speed, ETA, and adaptive concurrency scaling tick (every 500ms)
    this._monitorTimer = setInterval(() => {
      const now = Date.now();
      const dtSec = Math.max(0.05, (now - this._lastSampleTime) / 1000);
      const instantSpeed = this._bytesInWindow / dtSec;
      this._bytesInWindow = 0;
      this._lastSampleTime = now;

      // Exponential moving average for smooth speed display
      this.speed = this.speed === 0 ? instantSpeed : this.speed * 0.65 + instantSpeed * 0.35;
      if (this.speed > this.peakSpeed) this.peakSpeed = this.speed;

      this.speedHistory.push(Math.round(this.speed));
      if (this.speedHistory.length > 40) this.speedHistory.shift();

      if (this.totalSize > 0 && this.speed > 100) {
        const remaining = Math.max(0, this.totalSize - this.downloadedBytes);
        this.eta = remaining / this.speed;
      } else {
        this.eta = null;
      }

      // Adaptive concurrency scaling every 3 seconds (only when not bandwidth-capped or rate-limited)
      const scaleElapsed = now - this._lastScaleCheckTime;
      if (
        this.supportsRanges &&
        scaleElapsed >= 3000 &&
        this._rateLimitHits === 0 &&
        (!this.limiter || this.limiter.bytesPerSec === 0)
      ) {
        this._lastScaleCheckTime = now;
        if (this._lastScaleSpeed === 0) {
          this._lastScaleSpeed = this.speed;
          if (this.targetConnections < this.maxConnections) {
            this.targetConnections = Math.min(this.maxConnections, this.targetConnections + 1);
          }
        } else if (this.speed > this._lastScaleSpeed * 1.12 && this.targetConnections < this.maxConnections) {
          // Throughput grew by >12% — scale up gently!
          this._lastScaleSpeed = this.speed;
          this.targetConnections = Math.min(this.maxConnections, this.targetConnections + 1);
        } else if (this.speed < this._lastScaleSpeed * 0.80 && this.targetConnections > 2) {
          // Throughput dropped >20% — back off to reduce contention
          this._lastScaleSpeed = this.speed;
          this.targetConnections = Math.max(2, this.targetConnections - 1);
        }
      }

      this.emit('update', this.getSummary());
    }, 500);

    // Persist resume checkpoint every 3 seconds
    this._persistTimer = setInterval(() => {
      this.saveMeta().catch(() => {});
    }, 3000);
  }

  _stopMonitors() {
    if (this._monitorTimer) {
      clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }
    if (this._persistTimer) {
      clearInterval(this._persistTimer);
      this._persistTimer = null;
    }
  }

  async _closeFileHandle() {
    if (this._fileHandle) {
      const fh = this._fileHandle;
      this._fileHandle = null;
      await fh.close().catch(() => {});
    }
  }

  _destroyAgents() {
    this._httpAgent.destroy();
    this._httpsAgent.destroy();
  }

  async pause() {
    if (this.state !== 'downloading' && this.state !== 'probing') return;
    this.state = 'paused';
    this._stopMonitors();
    if (this._abortController) {
      this._abortController.abort();
    }
    if (this._workersDonePromise) {
      await this._workersDonePromise;
      this._workersDonePromise = null;
    }
    await this._closeFileHandle();
    this.speed = 0;
    this.eta = null;
    await this.saveMeta();
    this.emit('update', this.getSummary());
  }

  async refreshUrl(newUrl, newHeaders = null) {
    const wasDownloading = this.state === 'downloading';
    if (wasDownloading) await this.pause();
    this.url = newUrl;
    this.finalUrl = newUrl;
    if (newHeaders && typeof newHeaders === 'object') {
      this.headers = { ...this.headers, ...newHeaders };
    }
    this.error = null;
    await this.saveMeta();
    this.emit('update', this.getSummary());
    return this.start();
  }

  async cancel(deleteFiles = true) {
    this.state = 'paused';
    this._stopMonitors();
    if (this._abortController) {
      this._abortController.abort();
    }
    if (this._workersDonePromise) {
      await this._workersDonePromise;
      this._workersDonePromise = null;
    }
    await this._closeFileHandle();
    this._destroyAgents();
    if (deleteFiles) {
      if (this.partPath) await fs.rm(this.partPath, { force: true }).catch(() => {});
      if (this.metaPath) await fs.rm(this.metaPath, { force: true }).catch(() => {});
    }
  }

  async saveMeta() {
    if (!this.metaPath || this.state === 'completed') return;
    const data = this.serialize();
    await fs.writeFile(this.metaPath, JSON.stringify(data, null, 2), 'utf8').catch(() => {});
  }

  serialize() {
    return {
      id: this.id,
      url: this.url,
      finalUrl: this.finalUrl,
      mirrors: this.mirrors,
      headers: this.headers,
      downloadDir: this.downloadDir,
      filename: this.filename,
      filePath: this.filePath,
      partPath: this.partPath,
      metaPath: this.metaPath,
      category: this.category,
      totalSize: this.totalSize,
      downloadedBytes: this.downloadedBytes,
      supportsRanges: this.supportsRanges,
      etag: this.etag,
      lastModified: this.lastModified,
      expectedHash: this.expectedHash,
      hashAlgorithm: this.hashAlgorithm,
      hashStatus: this.hashStatus,
      computedHash: this.computedHash,
      maxConnections: this.maxConnections,
      initialConnections: this.initialConnections,
      state: this.state === 'downloading' || this.state === 'probing' ? 'paused' : this.state,
      error: this.error,
      createdAt: this.createdAt,
      completedAt: this.completedAt,
      peakSpeed: this.peakSpeed,
      chunks: this.chunkManager ? this.chunkManager.serialize() : null,
    };
  }

  getSummary() {
    const progress = this.totalSize > 0
      ? Math.min(100, (this.downloadedBytes / this.totalSize) * 100)
      : (this.state === 'completed' ? 100 : 0);

    return {
      id: this.id,
      url: this.url,
      finalUrl: this.finalUrl,
      mirrors: this.mirrors,
      filename: this.filename || 'Probing...',
      filePath: this.filePath,
      downloadDir: this.downloadDir,
      category: this.category,
      totalSize: this.totalSize,
      downloadedBytes: this.downloadedBytes,
      progress: Number(progress.toFixed(2)),
      speed: Math.round(this.speed),
      peakSpeed: Math.round(this.peakSpeed),
      eta: this.eta,
      state: this.state,
      error: this.error,
      supportsRanges: this.supportsRanges,
      activeWorkers: this.activeWorkers,
      targetConnections: this.targetConnections,
      maxConnections: this.maxConnections,
      expectedHash: this.expectedHash,
      hashAlgorithm: this.hashAlgorithm,
      hashStatus: this.hashStatus,
      computedHash: this.computedHash,
      createdAt: this.createdAt,
      completedAt: this.completedAt,
      speedHistory: this.speedHistory,
      segmentMap: this.chunkManager ? this.chunkManager.getSegmentMap(64) : null,
    };
  }
}
