import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { ROOT_DIR } from './config.js';

const MAX_SOURCE_BYTES = 6 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const ALLOWED_HOSTS = [
  'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokcdn-in.com',
  'tiktokv.com', 'ibytedtos.com', 'byteimg.com',
];

function isAllowedUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ALLOWED_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

function cacheFileName(userId, sourceUrl) {
  return `${createHash('sha256').update(`${userId}\n${sourceUrl}`).digest('hex')}.webp`;
}

export class AvatarCache {
  constructor(store, { directory = path.join(ROOT_DIR, 'LocalData', 'avatars') } = {}) {
    this.store = store;
    this.directory = directory;
    this.pending = new Map();
    fs.mkdirSync(this.directory, { recursive: true });
  }

  cache(userId, sourceUrl) {
    const id = String(userId || '');
    if (!id || !isAllowedUrl(sourceUrl)) return Promise.resolve(null);

    const fileName = cacheFileName(id, sourceUrl);
    const localUrl = `/api/avatars/${fileName}`;
    const destination = path.join(this.directory, fileName);
    if (fs.existsSync(destination)) {
      this.store.setCachedAvatar(id, sourceUrl, localUrl);
      return Promise.resolve(localUrl);
    }
    if (this.pending.has(fileName)) return this.pending.get(fileName);

    const task = this.#download(sourceUrl, destination)
      .then(() => {
        this.store.setCachedAvatar(id, sourceUrl, localUrl);
        return localUrl;
      })
      .catch(() => null)
      .finally(() => this.pending.delete(fileName));
    this.pending.set(fileName, task);
    return task;
  }

  async cacheExisting(limit = 10_000) {
    const rows = this.store.listRemoteAvatars(limit).filter((row) => isAllowedUrl(row.avatarUrl));
    let next = 0;
    let failedBeforeSuccess = 0;
    let halted = false;
    const workers = Array.from({ length: 4 }, async () => {
      while (!halted && next < rows.length) {
        const row = rows[next++];
        const result = await this.cache(row.userId, row.avatarUrl);
        if (result) failedBeforeSuccess = 0;
        else if (++failedBeforeSuccess >= 4) halted = true;
      }
    });
    await Promise.all(workers);
  }

  async #download(sourceUrl, destination) {
    let url = new URL(sourceUrl);
    let response;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      if (!isAllowedUrl(url.href)) throw new Error('Avatar host is not allowed.');
      response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5' },
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      if (!location || redirects === MAX_REDIRECTS) throw new Error('Too many avatar redirects.');
      url = new URL(location, url);
    }
    if (!response?.ok) throw new Error(`Avatar request failed (${response?.status || 'no response'}).`);
    const sourceType = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (!sourceType.startsWith('image/')) throw new Error('Avatar response is not an image.');
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_SOURCE_BYTES) throw new Error('Avatar image is too large.');
    const input = Buffer.from(await response.arrayBuffer());
    if (!input.length || input.length > MAX_SOURCE_BYTES) throw new Error('Avatar image size is invalid.');

    const tempPath = `${destination}.${process.pid}.tmp`;
    try {
      await sharp(input, { limitInputPixels: 20_000_000, animated: false })
        .rotate()
        .resize(256, 256, { fit: 'cover', withoutEnlargement: true })
        .webp({ quality: 78, effort: 4 })
        .toFile(tempPath);
      fs.renameSync(tempPath, destination);
    } finally {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
    }
  }

  serve(res, pathname, method = 'GET') {
    const fileName = pathname.slice('/api/avatars/'.length);
    if (!/^[a-f\d]{64}\.webp$/i.test(fileName)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const fullPath = path.join(this.directory, fileName);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const stat = fs.statSync(fullPath);
    res.writeHead(200, {
      'Content-Type': 'image/webp',
      'Content-Length': stat.size,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    if (method === 'HEAD') return res.end();
    fs.createReadStream(fullPath).pipe(res);
  }
}
