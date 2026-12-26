const BOLTDM_API = 'http://127.0.0.1:6809';

const DEFAULT_PREFS = {
  enabled: true,
  minSizeBytes: 1024 * 1024, // Only intercept files >= 1 MB (small icons/docs stay instant in browser)
};

async function getPrefs() {
  const stored = await chrome.storage.local.get(DEFAULT_PREFS);
  return { ...DEFAULT_PREFS, ...stored };
}

async function isDaemonOnline() {
  try {
    const res = await fetch(`${BOLTDM_API}/api/health`, { method: 'GET' });
    return res.ok;
  } catch {
    return false;
  }
}

async function getCookieHeader(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (!cookies || cookies.length === 0) return '';
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  }
}

async function sendToBoltDM({ url, filename, referrer }) {
  const headers = {};
  const cookieHeader = await getCookieHeader(url);
  if (cookieHeader) headers.Cookie = cookieHeader;
  if (referrer) headers.Referer = referrer;

  const res = await fetch(`${BOLTDM_API}/api/downloads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      filename: filename || undefined,
      headers,
    }),
  });
  return res.ok;
}

// Right-click "Download with BoltDM" context menu
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'boltdm-download-link',
    title: '⚡ Download with BoltDM',
    contexts: ['link', 'video', 'audio', 'image'],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'boltdm-download-link') return;
  const targetUrl = info.linkUrl || info.srcUrl;
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return;

  const ok = await sendToBoltDM({
    url: targetUrl,
    referrer: tab?.url || info.pageUrl,
  });

  if (ok) {
    chrome.tabs.create({ url: BOLTDM_API, active: false }).catch(() => {});
  }
});

// Auto-intercept browser downloads
chrome.downloads.onCreated.addListener(async (item) => {
  const url = item.finalUrl || item.url;
  if (!url || !/^https?:\/\//i.test(url)) return; // Skip blob:, data:, file:

  const prefs = await getPrefs();
  if (!prefs.enabled) return;

  // Respect minimum size threshold when totalBytes is known
  if (item.totalBytes > 0 && item.totalBytes < prefs.minSizeBytes) {
    return;
  }

  const online = await isDaemonOnline();
  if (!online) return; // Fail open gracefully: let browser handle it if BoltDM isn't running

  try {
    // Pause immediately while handing off
    await chrome.downloads.pause(item.id).catch(() => {});

    const cleanName = item.filename ? item.filename.split(/[\\/]/).pop() : undefined;
    const sent = await sendToBoltDM({
      url,
      filename: cleanName,
      referrer: item.referrer,
    });

    if (sent) {
      await chrome.downloads.cancel(item.id).catch(() => {});
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
    } else {
      await chrome.downloads.resume(item.id).catch(() => {});
    }
  } catch {
    await chrome.downloads.resume(item.id).catch(() => {});
  }
});
