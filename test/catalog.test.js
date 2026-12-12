import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Catalog } from '../src/catalog.js';
import { rawItem } from './helpers.js';

const BASE = 'https://catalog.test/resources';
const makeItems = (n, prefix = 's') =>
  Array.from({ length: n }, (_, i) => rawItem({ url: `https://${prefix}${i}.example/x`, description: `thing ${i}`, calls: i, payers: 1 }));

function json(body, status = 200, headers = {}) {
  return { ok: status >= 200 && status < 300, status, headers: new Map(Object.entries(headers)), json: async () => body };
}

// Fake upstream with offset/limit pagination and a server-side page cap.
function upstream(all, { cap = 100, failFirst = 0, status = 500 } = {}) {
  const state = { calls: 0, failures: failFirst };
  const fetchImpl = async (url) => {
    state.calls++;
    if (state.failures > 0) {
      state.failures--;
      return json({ error: 'boom' }, status);
    }
    const u = new URL(url);
    const offset = Number(u.searchParams.get('offset'));
    const limit = Math.min(Number(u.searchParams.get('limit')), cap);
    return json({ x402Version: 2, items: all.slice(offset, offset + limit), pagination: { limit, offset, total: all.length } });
  };
  return { fetchImpl, state };
}

const tmpFile = () => path.join(os.tmpdir(), `nc-test-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
const make = (opts) => new Catalog({ urls: [BASE], backoffBaseMs: 1, timeoutMs: 200, cacheFile: tmpFile(), ...opts });

test('catalog: follows pagination with a server page cap', async () => {
  const { fetchImpl, state } = upstream(makeItems(950));
  const c = make({ fetchImpl, pageSize: 1000 });
  assert.equal(await c.refresh(), true);
  assert.equal(c.items.length, 950);
  assert.equal(state.calls, 10);
  assert.ok(c.isReady());
});

test('catalog: retries transient 5xx and 429', async () => {
  for (const status of [500, 429]) {
    const { fetchImpl } = upstream(makeItems(20), { failFirst: 2, status });
    const c = make({ fetchImpl });
    assert.equal(await c.refresh(), true);
    assert.equal(c.items.length, 20);
  }
});

test('catalog: gives up on 4xx without endless retries and stays not-ready', async () => {
  const { fetchImpl, state } = upstream(makeItems(20), { failFirst: 99, status: 404 });
  const c = make({ fetchImpl });
  assert.equal(await c.refresh(), false);
  assert.equal(state.calls, 1);
  assert.equal(c.isReady(), false);
  assert.match(c.lastError, /404/);
});

test('catalog: timeout is handled', async () => {
  const fetchImpl = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  const c = make({ fetchImpl, timeoutMs: 20, maxAttempts: 2 });
  assert.equal(await c.refresh(), false);
  assert.match(c.lastError, /timeout/);
});

test('catalog: a failed refresh keeps the last good copy', async () => {
  const good = upstream(makeItems(200));
  const c = make({ fetchImpl: good.fetchImpl });
  await c.refresh();
  const before = c.loadedAt;
  c.fetch = async () => json({ nope: true });
  assert.equal(await c.refresh(), false);
  assert.equal(c.items.length, 200);
  assert.equal(c.loadedAt, before);
  assert.ok(c.isReady());
});

test('catalog: refuses a partial catalog (page failure mid-walk)', async () => {
  const all = makeItems(500);
  let n = 0;
  const fetchImpl = async (url) => {
    n++;
    const u = new URL(url);
    const offset = Number(u.searchParams.get('offset'));
    if (offset >= 200) return json({ error: 'x' }, 500);
    return json({ items: all.slice(offset, offset + 100), pagination: { limit: 100, offset, total: 500 } });
  };
  const c = make({ fetchImpl, maxAttempts: 2 });
  assert.equal(await c.refresh(), false);
  assert.equal(c.items.length, 0);
  assert.ok(n > 2);
});

test('catalog: refuses a suspicious shrink', async () => {
  const c = make({ fetchImpl: upstream(makeItems(400)).fetchImpl });
  await c.refresh();
  c.fetch = upstream(makeItems(50)).fetchImpl;
  assert.equal(await c.refresh(), false);
  assert.equal(c.items.length, 400);
  assert.match(c.lastError, /shrink/);
});

test('catalog: drops invalid items and de-duplicates by resource', async () => {
  const items = [...makeItems(5), { resource: 'javascript:1' }, null, 7, makeItems(1)[0]];
  const c = make({ fetchImpl: upstream(items).fetchImpl });
  await c.refresh();
  assert.equal(c.items.length, 5);
});

test('catalog: one bad source does not block a good one', async () => {
  const good = upstream(makeItems(30));
  const fetchImpl = async (url) => (url.startsWith('https://bad.test') ? json({}, 404) : good.fetchImpl(url));
  const c = make({ fetchImpl, urls: ['https://bad.test/r', BASE] });
  assert.equal(await c.refresh(), true);
  assert.equal(c.items.length, 30);
});

test('catalog: cache round-trip, and stale cache is ignored', async () => {
  const cacheFile = tmpFile();
  const a = make({ fetchImpl: upstream(makeItems(40)).fetchImpl, cacheFile });
  await a.refresh();
  await a.saveCache();
  const b = make({ fetchImpl: async () => json({}, 500), cacheFile });
  assert.equal(await b.loadCache(), true);
  assert.equal(b.items.length, 40);
  assert.ok(b.isReady());
  const old = make({ cacheFile, now: () => Date.now() + 100 * 3_600_000 });
  assert.equal(await old.loadCache(), false);
  await fs.writeFile(cacheFile, '{not json');
  assert.equal(await make({ cacheFile }).loadCache(), false);
  await fs.rm(cacheFile, { force: true });
});

test('catalog: goes not-ready once the snapshot is too old to trust', async () => {
  let t = Date.now();
  const c = make({ fetchImpl: upstream(makeItems(10)).fetchImpl, now: () => t, maxStaleMs: 3_600_000 });
  await c.refresh();
  assert.ok(c.isReady());
  t += 2 * 3_600_000;
  assert.equal(c.isReady(), false);
});

test('catalog: concurrent refresh calls share one run; backoff grows after failures', async () => {
  const up = upstream(makeItems(10));
  const c = make({ fetchImpl: up.fetchImpl });
  await Promise.all([c.refresh(), c.refresh(), c.refresh()]);
  assert.equal(up.state.calls, 1);
  c.failures = 1;
  assert.equal(c.nextDelay(), 30_000);
  c.failures = 20;
  assert.equal(c.nextDelay(), 30 * 60_000);
});
