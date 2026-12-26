import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import os from 'node:os';

export function getDefaultDownloadDir() {
  return path.join(os.homedir(), 'Downloads', 'BoltDM');
}

export function getDataDir() {
  return path.join(os.homedir(), '.boltdm');
}

export function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return 'download.bin';
  let clean = name.trim();
  // Strip path separators & Windows reserved chars
  clean = clean.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  // Avoid reserved Windows device names
  const upper = clean.toUpperCase().replace(/\.[^.]+$/, '');
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(upper)) {
    clean = `_${clean}`;
  }
  clean = clean.replace(/^\.+/, '').trim();
  if (!clean) return 'download.bin';
  if (clean.length > 200) {
    const ext = path.extname(clean);
    clean = clean.slice(0, 200 - ext.length) + ext;
  }
  return clean;
}

export function parseFilenameFromHeaders(headers, urlString) {
  const cd = headers['content-disposition'] || headers['Content-Disposition'];
  if (cd) {
    // RFC 5987 filename*=UTF-8''...
    const starMatch = cd.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i);
    if (starMatch) {
      try {
        return sanitizeFilename(decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, '')));
      } catch {
        return sanitizeFilename(starMatch[1]);
      }
    }
    // Standard filename="..." or filename=...
    const stdMatch = cd.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
    if (stdMatch) {
      return sanitizeFilename((stdMatch[1] || stdMatch[2]).trim());
    }
  }

  try {
    const parsed = new URL(urlString);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length > 0) {
      const last = decodeURIComponent(segments[segments.length - 1]);
      if (last && last !== '/') {
        return sanitizeFilename(last);
      }
    }
  } catch {
    // ignore URL parse error
  }
  return `download_${Date.now()}.bin`;
}

export async function resolveUniqueFilePath(dir, filename) {
  await fs.mkdir(dir, { recursive: true });
  const ext = path.extname(filename);
  const base = ext ? filename.slice(0, -ext.length) : filename;

  let candidate = path.join(dir, filename);
  let counter = 1;
  while (true) {
    const existsFinal = await fileExists(candidate);
    const existsPart = await fileExists(`${candidate}.boltdm`);
    if (!existsFinal && !existsPart) {
      return candidate;
    }
    candidate = path.join(dir, `${base} (${counter})${ext}`);
    counter++;
  }
}

export async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

export async function computeFileHash(filePath, algorithm = 'sha256') {
  const hash = crypto.createHash(algorithm.toLowerCase());
  const fh = await fs.open(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024); // 1 MB read buffer
  try {
    let offset = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

export function generateId() {
  return crypto.randomBytes(8).toString('hex');
}

export function detectCategory(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.m4v'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.opus'].includes(ext)) return 'audio';
  if (['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.iso'].includes(ext)) return 'archive';
  if (['.exe', '.msi', '.dmg', '.pkg', '.deb', '.rpm', '.appimage', '.apk'].includes(ext)) return 'program';
  if (['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv'].includes(ext)) return 'document';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif'].includes(ext)) return 'image';
  return 'other';
}
