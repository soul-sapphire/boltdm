import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DownloadTask, BandwidthLimiter } from './downloader.js';
import { getDefaultDownloadDir, getDataDir, fileExists } from './utils.js';

export class DownloadManager extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.dataDir = opts.dataDir || getDataDir();
    this.stateFile = path.join(this.dataDir, 'downloads.json');
    this.settingsFile = path.join(this.dataDir, 'settings.json');

    this.settings = {
      downloadDir: opts.downloadDir || getDefaultDownloadDir(),
      maxConcurrentDownloads: 3,
      maxConnectionsPerDownload: 16,
      initialConnections: 4,
      speedLimitBytesPerSec: 0, // 0 = unlimited
      ecoModeLimitBytesPerSec: 2 * 1024 * 1024, // 2 MB/s default eco/gaming mode
      ecoModeEnabled: false,
    };

    this.limiter = new BandwidthLimiter(0);
    /** @type {Map<string, DownloadTask>} */
    this.tasks = new Map();
    this._saveQueued = false;
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.settings.downloadDir, { recursive: true });

    // Load saved settings
    if (await fileExists(this.settingsFile)) {
      try {
        const raw = await fs.readFile(this.settingsFile, 'utf8');
        Object.assign(this.settings, JSON.parse(raw));
      } catch {
        // ignore corrupted settings
      }
    }
    this._applyBandwidthLimit();

    // Load saved downloads
    if (await fileExists(this.stateFile)) {
      try {
        const raw = await fs.readFile(this.stateFile, 'utf8');
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          for (const item of list) {
            const task = new DownloadTask(item, this.limiter);
            this._wireTaskEvents(task);
            this.tasks.set(task.id, task);
          }
        }
      } catch {
        // ignore corrupted state
      }
    }
  }

  _applyBandwidthLimit() {
    if (this.settings.ecoModeEnabled) {
      this.limiter.setLimit(this.settings.ecoModeLimitBytesPerSec);
    } else {
      this.limiter.setLimit(this.settings.speedLimitBytesPerSec);
    }
  }

  _wireTaskEvents(task) {
    task.on('update', (summary) => {
      this.emit('task_update', summary);
    });
    task.on('complete', (summary) => {
      this.scheduleSave();
      this.emit('task_complete', summary);
      this._processQueue();
    });
    task.on('error_event', () => {
      this.scheduleSave();
      this._processQueue();
    });
  }

  async addDownload(opts) {
    if (!opts || !opts.url) {
      throw new Error('URL is required');
    }

    const task = new DownloadTask(
      {
        url: opts.url.trim(),
        mirrors: Array.isArray(opts.mirrors) ? opts.mirrors : [],
        headers: opts.headers || {},
        downloadDir: opts.downloadDir || this.settings.downloadDir,
        filename: opts.filename || null,
        expectedHash: opts.expectedHash || null,
        maxConnections: opts.maxConnections || this.settings.maxConnectionsPerDownload,
        initialConnections: opts.initialConnections || this.settings.initialConnections,
        state: 'queued',
      },
      this.limiter
    );

    this._wireTaskEvents(task);
    this.tasks.set(task.id, task);
    this.scheduleSave();
    this.emit('task_update', task.getSummary());

    if (opts.autoStart !== false) {
      this._processQueue();
    }
    return task.getSummary();
  }

  _processQueue() {
    let activeCount = 0;
    for (const t of this.tasks.values()) {
      if (t.state === 'downloading' || t.state === 'probing' || t.state === 'verifying') {
        activeCount++;
      }
    }

    for (const t of this.tasks.values()) {
      if (activeCount >= this.settings.maxConcurrentDownloads) break;
      if (t.state === 'queued') {
        activeCount++;
        t.start().catch(() => {});
      }
    }
  }

  async pauseTask(id) {
    const task = this.tasks.get(id);
    if (!task) throw new Error('Download not found');
    await task.pause();
    this.scheduleSave();
    this._processQueue();
    return task.getSummary();
  }

  async resumeTask(id) {
    const task = this.tasks.get(id);
    if (!task) throw new Error('Download not found');
    if (task.state === 'completed') return task.getSummary();
    task.start().catch(() => {});
    this.scheduleSave();
    return task.getSummary();
  }

  async refreshTaskUrl(id, newUrl, newHeaders = null) {
    const task = this.tasks.get(id);
    if (!task) throw new Error('Download not found');
    if (!newUrl) throw new Error('New URL is required');
    task.refreshUrl(newUrl.trim(), newHeaders).catch(() => {});
    this.scheduleSave();
    return task.getSummary();
  }

  async removeTask(id, deleteFiles = false) {
    const task = this.tasks.get(id);
    if (!task) throw new Error('Download not found');
    await task.cancel(deleteFiles);
    if (deleteFiles && task.filePath && task.state === 'completed') {
      await fs.rm(task.filePath, { force: true }).catch(() => {});
    }
    this.tasks.delete(id);
    this.scheduleSave();
    this.emit('task_removed', { id });
    this._processQueue();
  }

  async clearCompleted() {
    const removed = [];
    for (const [id, task] of this.tasks.entries()) {
      if (task.state === 'completed') {
        this.tasks.delete(id);
        removed.push(id);
      }
    }
    this.scheduleSave();
    for (const id of removed) {
      this.emit('task_removed', { id });
    }
    return removed;
  }

  async updateSettings(patch) {
    if (patch.downloadDir) {
      await fs.mkdir(patch.downloadDir, { recursive: true });
      this.settings.downloadDir = patch.downloadDir;
    }
    if (patch.maxConcurrentDownloads !== undefined) {
      this.settings.maxConcurrentDownloads = Math.max(1, Math.min(10, Number(patch.maxConcurrentDownloads) || 3));
    }
    if (patch.maxConnectionsPerDownload !== undefined) {
      this.settings.maxConnectionsPerDownload = Math.max(1, Math.min(32, Number(patch.maxConnectionsPerDownload) || 16));
    }
    if (patch.speedLimitBytesPerSec !== undefined) {
      this.settings.speedLimitBytesPerSec = Math.max(0, Number(patch.speedLimitBytesPerSec) || 0);
    }
    if (patch.ecoModeLimitBytesPerSec !== undefined) {
      this.settings.ecoModeLimitBytesPerSec = Math.max(64 * 1024, Number(patch.ecoModeLimitBytesPerSec) || 2 * 1024 * 1024);
    }
    if (patch.ecoModeEnabled !== undefined) {
      this.settings.ecoModeEnabled = Boolean(patch.ecoModeEnabled);
    }

    this._applyBandwidthLimit();
    await fs.writeFile(this.settingsFile, JSON.stringify(this.settings, null, 2), 'utf8');
    this.emit('settings_update', this.settings);
    this._processQueue();
    return this.settings;
  }

  getAllSummaries() {
    return Array.from(this.tasks.values())
      .map((t) => t.getSummary())
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getStats() {
    let totalSpeed = 0;
    let activeCount = 0;
    let completedCount = 0;
    let totalActiveWorkers = 0;

    for (const t of this.tasks.values()) {
      if (t.state === 'downloading') {
        totalSpeed += t.speed;
        activeCount++;
        totalActiveWorkers += t.activeWorkers;
      } else if (t.state === 'completed') {
        completedCount++;
      }
    }

    return {
      totalSpeed: Math.round(totalSpeed),
      activeCount,
      completedCount,
      totalCount: this.tasks.size,
      totalActiveWorkers,
      ecoModeEnabled: this.settings.ecoModeEnabled,
      activeLimitBytesPerSec: this.limiter.bytesPerSec,
    };
  }

  scheduleSave() {
    if (this._saveQueued) return;
    this._saveQueued = true;
    setTimeout(() => {
      this._saveQueued = false;
      this.saveState().catch(() => {});
    }, 400);
  }

  async saveState() {
    const serialized = Array.from(this.tasks.values()).map((t) => t.serialize());
    await fs.writeFile(this.stateFile, JSON.stringify(serialized, null, 2), 'utf8');
  }

  async shutdown() {
    const pauses = [];
    for (const t of this.tasks.values()) {
      if (t.state === 'downloading' || t.state === 'probing') {
        pauses.push(t.pause());
      }
    }
    await Promise.allSettled(pauses);
    await this.saveState();
  }
}
