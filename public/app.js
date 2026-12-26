const state = {
  tasks: new Map(),
  settings: null,
  stats: { totalSpeed: 0, totalActiveWorkers: 0, ecoModeEnabled: false },
  filter: 'all',
  search: '',
  speedSamples: new Array(30).fill(0),
};

const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function formatEta(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--';
  if (sec === 0) return 'Done';
  if (sec < 60) return `${Math.ceil(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function updateSparkline(speed) {
  state.speedSamples.push(speed);
  if (state.speedSamples.length > 30) state.speedSamples.shift();
  const max = Math.max(1024 * 100, ...state.speedSamples);
  const pts = state.speedSamples
    .map((v, idx) => {
      const x = (idx / (state.speedSamples.length - 1)) * 120;
      const y = 26 - (v / max) * 23;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  $('sparklinePath').setAttribute('points', pts);
}

function renderHeader() {
  const s = state.stats;
  $('globalSpeed').textContent = `${formatBytes(s.totalSpeed || 0)}/s`;
  $('globalWorkers').textContent = `${s.totalActiveWorkers || 0}`;
  updateSparkline(s.totalSpeed || 0);

  const ecoBtn = $('ecoToggle');
  ecoBtn.classList.toggle('active', Boolean(s.ecoModeEnabled));
  const ecoCap = state.settings
    ? `${(state.settings.ecoModeLimitBytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
    : '2 MB/s';
  $('ecoLabel').textContent = s.ecoModeEnabled ? `Eco Mode: ${ecoCap}` : 'Eco Mode: Off';
}

function matchesFilter(task) {
  if (state.search) {
    const q = state.search.toLowerCase();
    if (
      !(task.filename || '').toLowerCase().includes(q) &&
      !(task.url || '').toLowerCase().includes(q)
    ) {
      return false;
    }
  }
  if (state.filter === 'active') {
    return ['downloading', 'probing', 'queued', 'verifying'].includes(task.state);
  }
  if (state.filter === 'completed') {
    return task.state === 'completed';
  }
  if (state.filter === 'paused') {
    return ['paused', 'error'].includes(task.state);
  }
  return true;
}

function renderCounts() {
  const all = Array.from(state.tasks.values());
  $('countAll').textContent = all.length;
  $('countActive').textContent = all.filter((t) =>
    ['downloading', 'probing', 'queued', 'verifying'].includes(t.state)
  ).length;
  $('countCompleted').textContent = all.filter((t) => t.state === 'completed').length;
  $('countPaused').textContent = all.filter((t) => ['paused', 'error'].includes(t.state)).length;
}

function buildSegmentMapHtml(segmentMap, isCompleted) {
  if (!Array.isArray(segmentMap) || segmentMap.length === 0) return '';
  const cells = segmentMap
    .map((val) => {
      if (isCompleted || val === 2) return '<span class="seg-cell done"></span>';
      if (val === 1) return '<span class="seg-cell active"></span>';
      return '<span class="seg-cell"></span>';
    })
    .join('');
  return `<div class="segment-map" title="Live byte-range map (Blue: done, Amber: active worker)">${cells}</div>`;
}

function renderTaskCard(task) {
  const isCompleted = task.state === 'completed';
  const isActive = task.state === 'downloading' || task.state === 'probing';
  const hashBadge =
    task.hashStatus === 'valid'
      ? `<span class="chip chip-valid">✓ ${task.hashAlgorithm.toUpperCase()} Verified</span>`
      : task.hashStatus === 'mismatch'
        ? `<span class="chip chip-mismatch">✕ Hash Mismatch</span>`
        : '';

  const mirrorBadge =
    task.mirrors && task.mirrors.length > 0
      ? `<span class="chip chip-queued">${task.mirrors.length + 1} Mirrors</span>`
      : '';

  const sizeText =
    task.totalSize > 0
      ? `${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalSize)} (${task.progress}%)`
      : `${formatBytes(task.downloadedBytes)}`;

  const speedText =
    task.state === 'downloading'
      ? `${formatBytes(task.speed)}/s • ETA ${formatEta(task.eta)}`
      : task.state === 'completed'
        ? `Peak ${formatBytes(task.peakSpeed)}/s • Zero-Merge Complete`
        : '';

  const workerText =
    task.state === 'downloading'
      ? `${task.activeWorkers}/${task.targetConnections} adaptive conns`
      : task.supportsRanges
        ? 'Multi-range ready'
        : 'Single stream';

  return `
    <article class="task-card" data-id="${task.id}">
      <div class="task-top">
        <div class="task-title-wrap">
          <div class="task-name-row">
            <span class="task-name">${escapeHtml(task.filename)}</span>
            <span class="chip chip-${task.state}">${task.state}</span>
            ${hashBadge}
            ${mirrorBadge}
          </div>
          <div class="task-url" title="${escapeHtml(task.url)}">${escapeHtml(task.url)}</div>
        </div>
        <div class="task-actions">
          ${isActive ? `<button class="btn btn-sm" data-action="pause" data-id="${task.id}">Pause</button>` : ''}
          ${['paused', 'error', 'queued'].includes(task.state) ? `<button class="btn btn-sm btn-primary" data-action="resume" data-id="${task.id}">Resume</button>` : ''}
          ${!isCompleted ? `<button class="btn btn-sm" data-action="refresh" data-id="${task.id}" title="Replace expired URL without losing progress">Refresh URL</button>` : ''}
          ${task.filePath ? `<button class="btn btn-sm" data-action="reveal" data-id="${task.id}">Folder</button>` : ''}
          <button class="btn btn-sm btn-danger" data-action="delete" data-id="${task.id}" title="Remove from list">✕</button>
        </div>
      </div>

      <div class="progress-track">
        <div class="progress-fill ${task.state}" style="width: ${task.progress}%"></div>
      </div>

      ${task.supportsRanges && !isCompleted ? buildSegmentMapHtml(task.segmentMap, false) : ''}

      <div class="task-meta">
        <div class="task-meta-group">
          <span>${sizeText}</span>
          ${speedText ? `<span>• ${speedText}</span>` : ''}
        </div>
        <div class="task-meta-group">
          <span>${workerText}</span>
        </div>
      </div>

      ${task.error ? `<div class="task-error-banner">${escapeHtml(task.error)}</div>` : ''}
    </article>
  `;
}

function renderList() {
  renderCounts();
  const listEl = $('downloadList');
  const tasks = Array.from(state.tasks.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .filter(matchesFilter);

  if (tasks.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">⚡</div>
        <h2>${state.tasks.size === 0 ? 'Ready for high-speed downloads' : 'No matching downloads'}</h2>
        <p>${state.tasks.size === 0
          ? 'Paste any direct link above or install the included Chrome/Edge extension to auto-capture downloads with zero rebuild wait.'
          : 'Try switching tabs or clearing your search filter.'}</p>
      </div>
    `;
    return;
  }

  listEl.innerHTML = tasks.map(renderTaskCard).join('');
}

// --- Event Wiring ---
$('toggleAdvancedBtn').addEventListener('click', () => {
  $('advancedPanel').classList.toggle('hidden');
});

$('addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('urlInput').value.trim();
  if (!url) return;

  const mirrors = $('mirrorsInput')
    .value.split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const expectedHash = $('hashInput').value.trim() || undefined;
  const filename = $('filenameInput').value.trim() || undefined;
  const maxConnections = Number($('maxConnInput').value) || 16;

  try {
    await api('/api/downloads', {
      method: 'POST',
      body: JSON.stringify({ url, mirrors, expectedHash, filename, maxConnections }),
    });
    $('urlInput').value = '';
    $('mirrorsInput').value = '';
    $('hashInput').value = '';
    $('filenameInput').value = '';
    $('advancedPanel').classList.add('hidden');
    showToast('Download started');
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
});

$('filterTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
  btn.classList.add('active');
  state.filter = btn.dataset.filter;
  renderList();
});

$('searchInput').addEventListener('input', (e) => {
  state.search = e.target.value.trim();
  renderList();
});

$('clearCompletedBtn').addEventListener('click', async () => {
  await api('/api/downloads/clear-completed', { method: 'POST' });
  showToast('Cleared completed downloads');
});

$('ecoToggle').addEventListener('click', async () => {
  const next = !state.stats.ecoModeEnabled;
  await api('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ ecoModeEnabled: next }),
  });
  showToast(next ? 'Eco Mode enabled' : 'Eco Mode disabled (Full Speed)');
});

$('downloadList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  try {
    if (action === 'pause') {
      await api(`/api/downloads/${id}/pause`, { method: 'POST' });
    } else if (action === 'resume') {
      await api(`/api/downloads/${id}/resume`, { method: 'POST' });
    } else if (action === 'reveal') {
      await api(`/api/downloads/${id}/reveal`, { method: 'POST' });
    } else if (action === 'refresh') {
      const task = state.tasks.get(id);
      $('refreshTaskId').value = id;
      $('refreshUrlInput').value = task ? task.url : '';
      $('refreshModal').classList.remove('hidden');
      $('refreshUrlInput').focus();
    } else if (action === 'delete') {
      const task = state.tasks.get(id);
      const delPartial = task && task.state !== 'completed';
      await api(`/api/downloads/${id}?deleteFiles=${delPartial}`, { method: 'DELETE' });
    }
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
});

$('settingsBtn').addEventListener('click', () => {
  if (state.settings) {
    $('setDownloadDir').value = state.settings.downloadDir;
    $('setMaxConcurrent').value = state.settings.maxConcurrentDownloads;
    $('setMaxConnections').value = state.settings.maxConnectionsPerDownload;
    $('setSpeedLimit').value = (state.settings.speedLimitBytesPerSec / (1024 * 1024)).toFixed(1);
    $('setEcoLimit').value = (state.settings.ecoModeLimitBytesPerSec / (1024 * 1024)).toFixed(1);
  }
  $('settingsModal').classList.remove('hidden');
});

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        downloadDir: $('setDownloadDir').value.trim(),
        maxConcurrentDownloads: Number($('setMaxConcurrent').value),
        maxConnectionsPerDownload: Number($('setMaxConnections').value),
        speedLimitBytesPerSec: Math.round(Number($('setSpeedLimit').value) * 1024 * 1024),
        ecoModeLimitBytesPerSec: Math.round(Number($('setEcoLimit').value) * 1024 * 1024),
      }),
    });
    $('settingsModal').classList.add('hidden');
    showToast('Settings saved');
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
});

$('refreshForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('refreshTaskId').value;
  const newUrl = $('refreshUrlInput').value.trim();
  try {
    await api(`/api/downloads/${id}/refresh-url`, {
      method: 'POST',
      body: JSON.stringify({ url: newUrl }),
    });
    $('refreshModal').classList.add('hidden');
    showToast('URL updated — resuming from checkpoint');
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
});

document.addEventListener('click', (e) => {
  const closeId = e.target.dataset?.close;
  if (closeId) $(closeId).classList.add('hidden');
});

// --- Real-time SSE connection ---
function connectEvents() {
  const es = new EventSource('/api/events');

  es.addEventListener('init', (ev) => {
    const data = JSON.parse(ev.data);
    state.tasks.clear();
    for (const t of data.tasks || []) state.tasks.set(t.id, t);
    state.settings = data.settings;
    state.stats = data.stats;
    renderHeader();
    renderList();
  });

  es.addEventListener('task_update', (ev) => {
    const { task, stats } = JSON.parse(ev.data);
    state.tasks.set(task.id, task);
    state.stats = stats;
    renderHeader();
    renderList();
  });

  es.addEventListener('task_complete', (ev) => {
    const { task, stats } = JSON.parse(ev.data);
    state.tasks.set(task.id, task);
    state.stats = stats;
    renderHeader();
    renderList();
    showToast(`Completed: ${task.filename}`);
  });

  es.addEventListener('task_removed', (ev) => {
    const { id, stats } = JSON.parse(ev.data);
    state.tasks.delete(id);
    state.stats = stats;
    renderHeader();
    renderList();
  });

  es.addEventListener('settings_update', (ev) => {
    const { settings, stats } = JSON.parse(ev.data);
    state.settings = settings;
    state.stats = stats;
    renderHeader();
  });

  es.onerror = () => {
    es.close();
    setTimeout(connectEvents, 2000);
  };
}

connectEvents();
