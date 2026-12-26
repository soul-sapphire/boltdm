const BOLTDM_API = 'http://127.0.0.1:6809';

async function init() {
  const statusEl = document.getElementById('statusBadge');
  try {
    const res = await fetch(`${BOLTDM_API}/api/health`);
    if (res.ok) {
      statusEl.textContent = 'Connected';
      statusEl.className = 'status online';
    } else {
      throw new Error();
    }
  } catch {
    statusEl.textContent = 'Offline';
    statusEl.className = 'status offline';
  }

  const prefs = await chrome.storage.local.get({ enabled: true, minSizeBytes: 1024 * 1024 });
  const toggle = document.getElementById('enabledToggle');
  const minInput = document.getElementById('minSizeMb');

  toggle.checked = prefs.enabled;
  minInput.value = (prefs.minSizeBytes / (1024 * 1024)).toFixed(1);

  toggle.addEventListener('change', () => {
    chrome.storage.local.set({ enabled: toggle.checked });
  });

  minInput.addEventListener('change', () => {
    const mb = Math.max(0, Number(minInput.value) || 0);
    chrome.storage.local.set({ minSizeBytes: Math.round(mb * 1024 * 1024) });
  });

  document.getElementById('openDash').addEventListener('click', () => {
    chrome.tabs.create({ url: BOLTDM_API });
  });
}

init();
