// Keeps an in-memory copy of the public x402 discovery catalog.
// Design goals: never serve half a catalog, never crash on upstream trouble,
// keep serving the last good copy (flagged stale) while upstream is down.

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeItem } from './normalize.js';
import { buildIndex } from './search.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Catalog {
  constructor(opts) {
    this.urls = opts.urls;
    this.pageSize = opts.pageSize ?? 500;
    this.timeoutMs = opts.timeoutMs ?? 20000;
    this.refreshMs = opts.refreshMs ?? 6 * 3_600_000;
    this.maxStaleMs = opts.maxStaleMs ?? 72 * 3_600_000;
    this.maxItems = opts.maxItems ?? 120000;
    this.cacheEnabled = opts.cacheEnabled ?? true;
    this.cacheMaxItems = opts.cacheMaxItems ?? 40000;
    this.concurrency = opts.concurrency ?? 4;
    this.maxAttempts = opts.maxAttempts ?? 4;
    this.backoffBaseMs = opts.backoffBaseMs ?? 500;
    this.cacheFile = opts.cacheFile || path.join(os.tmpdir(), 'niche-check-catalog.json');
    this.fetch = opts.fetchImpl ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? (() => {});

    this.items = [];
    this.index = null;
    this.loadedAt = 0;
    this.lastAttemptAt = 0;
    this.lastError = null;
    this.failures = 0;
    this.refreshing = null;
    this.timer = null;
    this.stopped = false;
  }

  status() {
    const age = this.loadedAt ? this.now() - this.loadedAt : null;
    return {
      ready: this.isReady(),
      endpoints: this.items.length,
      snapshotAt: this.loadedAt ? new Date(this.loadedAt).toISOString() : null,
      ageSeconds: age === null ? null : Math.round(age / 1000),
      stale: age !== null && age > this.refreshMs * 2,
      refreshing: Boolean(this.refreshing),
      lastError: this.lastError,
      sources: this.urls,
    };
  }

  isReady() {
    return Boolean(this.index) && this.now() - this.loadedAt <= this.maxStaleMs;
  }

  async fetchJson(url) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const res = await this.fetch(url, {
          signal: ctrl.signal,
          headers: { accept: 'application/json', 'user-agent': 'x402-niche-check/1.0' },
          redirect: 'error',
        });
        if (res.ok) {
          const body = await res.json();
          if (!body || typeof body !== 'object') throw new Error('response is not a JSON object');
          return body;
        }
        const retryable = res.status === 429 || res.status >= 500;
        lastErr = new Error(`HTTP ${res.status}`);
        if (!retryable) throw Object.assign(lastErr, { fatal: true });
        const ra = Number.parseInt(res.headers?.get?.('retry-after') ?? '', 10);
        if (Number.isFinite(ra) && ra > 0) await sleep(Math.min(ra, 30) * 1000);
      } catch (err) {
        if (err?.fatal) throw err;
        lastErr = err?.name === 'AbortError' ? new Error('timeout') : err;
      } finally {
        clearTimeout(timer);
      }
      if (attempt < this.maxAttempts) {
        await sleep(this.backoffBaseMs * 2 ** (attempt - 1) * (0.5 + Math.random()));
      }
    }
    throw lastErr ?? new Error('fetch failed');
  }

  pageUrl(base, offset, limit) {
    const u = new URL(base);
    u.searchParams.set('limit', String(limit));
    u.searchParams.set('offset', String(offset));
    return u.toString();
  }

  // Streams one source page by page into `sink` (raw items are normalised and
  // dropped immediately so memory stays flat). Returns how many raw items were seen.
  async fetchSource(base, sink) {
    const first = await this.fetchJson(this.pageUrl(base, 0, this.pageSize));
    if (!Array.isArray(first.items)) throw new Error('response has no items array');
    // The server may cap the page size; trust what it actually returned.
    const step = first.items.length;
    let seen = step;
    sink(first.items);
    const total = Number.isInteger(first.pagination?.total) ? first.pagination.total : null;
    if (step === 0 || (total !== null && step >= total)) return seen;

    if (total !== null) {
      const want = Math.min(total, this.maxItems);
      const offsets = [];
      for (let o = step; o < want; o += step) offsets.push(o);
      let next = 0;
      const worker = async () => {
        while (next < offsets.length) {
          const offset = offsets[next++];
          const page = await this.fetchJson(this.pageUrl(base, offset, step));
          if (!Array.isArray(page.items)) throw new Error('page has no items array');
          seen += page.items.length;
          sink(page.items);
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.concurrency, offsets.length) }, worker));
      // A partial catalog would produce wrong "nobody sells this" answers.
      if (seen < want * 0.9) throw new Error(`incomplete catalog: got ${seen} of ${total}`);
      return seen;
    }

    // No total reported: walk pages until one comes back short or empty.
    for (let offset = step; offset < this.maxItems; offset += step) {
      const page = await this.fetchJson(this.pageUrl(base, offset, step));
      if (!Array.isArray(page.items) || page.items.length === 0) break;
      seen += page.items.length;
      sink(page.items);
      if (page.items.length < step) break;
    }
    return seen;
  }

  install(items, loadedAt) {
    const index = buildIndex(items); // build fully before swapping in
    this.items = items;
    this.index = index;
    this.loadedAt = loadedAt;
  }

  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      this.lastAttemptAt = this.now();
      try {
        const byResource = new Map();
        let okSources = 0;
        let firstErr = null;
        for (const base of this.urls) {
          try {
            // Collect per source and merge only if the whole source succeeded.
            const fromSource = new Map();
            await this.fetchSource(base, (rawItems) => {
              for (const r of rawItems) {
                const item = normalizeItem(r);
                if (!item) continue;
                const prev = fromSource.get(item.resource);
                if (!prev || (item.calls30d ?? -1) > (prev.calls30d ?? -1)) {
                  fromSource.set(item.resource, item);
                }
              }
            });
            okSources++;
            for (const [key, item] of fromSource) {
              const prev = byResource.get(key);
              if (!prev || (item.calls30d ?? -1) > (prev.calls30d ?? -1)) byResource.set(key, item);
            }
          } catch (err) {
            firstErr ??= err;
            this.log('warn', `catalog source failed: ${base}: ${err?.message}`);
          }
        }
        if (okSources === 0) throw firstErr ?? new Error('no catalog source reachable');
        const items = [...byResource.values()].slice(0, this.maxItems);
        if (items.length === 0) throw new Error('catalog came back empty');
        if (this.items.length && items.length < this.items.length * 0.5) {
          throw new Error(
            `refusing suspicious shrink: ${items.length} vs ${this.items.length} previously`,
          );
        }
        this.install(items, this.now());
        this.lastError = null;
        this.failures = 0;
        this.log('info', `catalog loaded: ${items.length} endpoints`);
        // Serialising a very large catalog costs more memory than the cache is worth.
        if (this.cacheEnabled && items.length <= this.cacheMaxItems) {
          this.saveCache().catch((e) => this.log('warn', `cache write failed: ${e?.message}`));
        }
        return true;
      } catch (err) {
        this.failures++;
        this.lastError = String(err?.message ?? err).slice(0, 200);
        this.log('error', `catalog refresh failed: ${this.lastError}`);
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  async saveCache() {
    // Unique temp name per write so overlapping saves cannot clobber each other.
    this.saveSeq = (this.saveSeq ?? 0) + 1;
    const tmp = `${this.cacheFile}.${process.pid}.${this.saveSeq}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify({ v: 1, loadedAt: this.loadedAt, items: this.items }));
      await fs.rename(tmp, this.cacheFile);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async loadCache() {
    if (!this.cacheEnabled) return false;
    try {
      const data = JSON.parse(await fs.readFile(this.cacheFile, 'utf8'));
      if (data?.v !== 1 || !Array.isArray(data.items) || !Number.isFinite(data.loadedAt)) return false;
      if (this.now() - data.loadedAt > this.maxStaleMs || data.items.length === 0) return false;
      const items = data.items.filter((i) => i && typeof i.resource === 'string' && typeof i.host === 'string');
      if (!items.length) return false;
      this.install(items, data.loadedAt);
      this.log('info', `catalog restored from cache: ${items.length} endpoints`);
      return true;
    } catch {
      return false;
    }
  }

  nextDelay() {
    if (this.failures === 0) return this.refreshMs;
    // Retry sooner after failures: 30s, 1m, 2m ... capped at 30m.
    return Math.min(30_000 * 2 ** (this.failures - 1), 30 * 60_000);
  }

  async start() {
    await this.loadCache();
    const loop = async () => {
      if (this.stopped) return;
      const fresh = this.loadedAt && this.now() - this.loadedAt < this.refreshMs;
      if (!fresh) await this.refresh();
      if (this.stopped) return;
      this.timer = setTimeout(loop, this.nextDelay());
      this.timer.unref?.();
    };
    // Do not block startup on the network: the server answers 503 until ready.
    loop();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
