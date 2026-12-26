import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.heic',
  '.heif',
  '.pdf',
  '.doc',
  '.docx',
]);

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

export function resolveAllowedExtension(originalName = '', mimeType = '') {
  const rawExt = path.extname(String(originalName || '')).toLowerCase();
  if (rawExt && ALLOWED_EXTENSIONS.has(rawExt)) {
    return rawExt === '.jpeg' ? '.jpg' : rawExt;
  }
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanMime]) {
    return MIME_TO_EXT[cleanMime];
  }
  return null;
}

function sanitizeSegment(value, fallback = 'item') {
  const cleaned = String(value || '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

/**
 * Generates clean, predictable filenames for CRM/PM: e.g. D-4821_passport_01.jpg.
 */
export function buildCleanUploadFileName({ orderId, docType, sequenceNumber, extension }) {
  const safeOrder = sanitizeSegment(orderId, 'ORDER');
  const safeType = sanitizeSegment(docType, 'doc');
  const seq = String(Math.max(1, Number(sequenceNumber || 1))).padStart(2, '0');
  return `${safeOrder}_${safeType}_${seq}${extension}`;
}

function assertUploadAllowed(buffer, maxFileBytes) {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw Object.assign(new Error('Файл порожній'), { statusCode: 400 });
  }
  if (buffer.byteLength > maxFileBytes) {
    throw Object.assign(new Error(`Файл перевищує ліміт ${Math.round(maxFileBytes / (1024 * 1024))} МБ`), {
      statusCode: 413,
    });
  }
}

/**
 * In-memory file store for unit and HTTP integration tests.
 */
export class MemoryUploadStore {
  constructor({ maxFileBytes = 50 * 1024 * 1024 } = {}) {
    this.maxFileBytes = maxFileBytes;
    this.files = new Map();
  }

  async saveFile({ orderId, fileName, buffer }) {
    assertUploadAllowed(buffer, this.maxFileBytes);
    const key = `${sanitizeSegment(orderId)}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${path.basename(fileName)}`;
    this.files.set(key, Buffer.from(buffer));
    return key;
  }

  async readFile(storagePath) {
    const buf = this.files.get(storagePath);
    if (!buf) {
      throw Object.assign(new Error('Файл не знайдено у сховищі'), { statusCode: 404 });
    }
    return buf;
  }

  async deleteFile(storagePath) {
    this.files.delete(storagePath);
  }
}

/**
 * Disk-backed upload store with path-traversal protection for WebApp uploads.
 */
export class DiskUploadStore {
  constructor(baseDir, { maxFileBytes = 50 * 1024 * 1024 } = {}) {
    this.baseDir = path.resolve(baseDir);
    this.maxFileBytes = maxFileBytes;
  }

  _resolveSafePath(relativePath) {
    const resolved = path.resolve(this.baseDir, String(relativePath || ''));
    if (resolved !== this.baseDir && !resolved.startsWith(`${this.baseDir}${path.sep}`)) {
      throw Object.assign(new Error('Некоректний шлях до файлу'), { statusCode: 400 });
    }
    return resolved;
  }

  async saveFile({ orderId, fileName, buffer }) {
    assertUploadAllowed(buffer, this.maxFileBytes);
    const safeOrder = sanitizeSegment(orderId, 'order');
    const safeName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${path.basename(fileName).replace(/[^A-Za-z0-9._-]/g, '_')}`;
    const relPath = path.join(safeOrder, safeName);
    const absPath = this._resolveSafePath(relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, buffer);
    return relPath;
  }

  async readFile(storagePath) {
    const absPath = this._resolveSafePath(storagePath);
    return fs.readFile(absPath);
  }

  async deleteFile(storagePath) {
    if (!storagePath) return;
    const absPath = this._resolveSafePath(storagePath);
    try {
      await fs.unlink(absPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  async cleanupOldFiles({ maxAgeMs = 30 * 24 * 60 * 60 * 1000, activeStoragePaths = null, nowMs = Date.now() } = {}) {
    let deletedFiles = 0;
    const cutoff = nowMs - Number(maxAgeMs);
    let entries;
    try {
      entries = await fs.readdir(this.baseDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return { deletedFiles: 0 };
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subDir = path.join(this.baseDir, entry.name);
      const files = await fs.readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (!f.isFile()) continue;
        const relPath = path.join(entry.name, f.name);
        if (activeStoragePaths && activeStoragePaths.has(relPath)) continue;
        const fullPath = path.join(subDir, f.name);
        const st = await fs.stat(fullPath).catch(() => null);
        if (st && st.mtimeMs <= cutoff) {
          await fs.unlink(fullPath).catch(() => {});
          deletedFiles += 1;
        }
      }
      const remaining = await fs.readdir(subDir).catch(() => []);
      if (remaining.length === 0) {
        await fs.rmdir(subDir).catch(() => {});
      }
    }
    return { deletedFiles };
  }
}
