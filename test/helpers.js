import http from 'node:http';
import { normalizeItem } from '../src/normalize.js';
import { buildIndex } from '../src/search.js';

export const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

export function rawItem({ url, name = '', description = '', tags = [], amount = '10000', calls = null, payers = null, asset = USDC_BASE, extra = { name: 'USD Coin', version: '2' } }) {
  return {
    resource: url,
    type: 'http',
    x402Version: 2,
    serviceName: name,
    description,
    tags,
    lastUpdated: '2026-12-10T00:00:00Z',
    accepts: [{ scheme: 'exact', network: 'eip155:8453', amount, asset, payTo: '0x1111111111111111111111111111111111111111', maxTimeoutSeconds: 300, extra }],
    quality: calls === null ? undefined : { l30DaysTotalCalls: calls, l30DaysUniquePayers: payers, lastCalledAt: '2026-12-11T00:00:00Z' },
  };
}

export const RAW_FIXTURE = [
  rawItem({ url: 'https://a.example/v1/token-risk', name: 'TokenGuard', description: 'Solana token risk check: mint and freeze authority, holders', tags: ['solana', 'risk'], amount: '20000', calls: 11000, payers: 2236 }),
  rawItem({ url: 'https://b.example/api/solana/token-check', name: 'SolCheck', description: 'Solana token safety risk verdict', amount: '5000', calls: 900, payers: 120 }),
  rawItem({ url: 'https://c.example/risk/solana-token', name: 'RugScan', description: 'Rug risk scan for a Solana token', amount: '10000', calls: 300, payers: 40 }),
  rawItem({ url: 'https://d.example/token-risk-solana', description: 'solana token risk', amount: '10000', calls: 2, payers: 1 }),
  rawItem({ url: 'https://geo.example/geocode', name: 'GeoPin', description: 'Forward geocoding: street address to latitude and longitude', amount: '1000', calls: 400, payers: 56 }),
  rawItem({ url: 'https://w.example/weather/forecast', name: 'SkyCast', description: 'Hourly weather forecast for coordinates', amount: '2000', calls: 0, payers: 0 }),
  rawItem({ url: 'https://w2.example/forecast/weather', name: 'RainNow', description: 'Weather forecast lookup', amount: '3000', calls: 0, payers: 0 }),
  rawItem({ url: 'https://odd.example/quote', name: 'OddCoin', description: 'Freight quote in an unknown token', amount: '5', asset: '0x9999999999999999999999999999999999999999', extra: { name: 'Mystery' }, calls: 10, payers: 3 }),
];

// Extra listings for the buyer-side routes: real sellers, a thin one, a whale-only one,
// an unreadable price, and a host whose routes all show identical scripted traffic.
export const BUYER_FIXTURE = [
  ...RAW_FIXTURE,
  rawItem({ url: 'https://s1.example/search', name: 'FindIt', description: 'web search results for a query', amount: '7000', calls: 22730, payers: 130 }),
  rawItem({ url: 'https://s2.example/web-search', name: 'CheapSearch', description: 'web search ranked results', amount: '1000', calls: 6576, payers: 155 }),
  rawItem({ url: 'https://s3.example/search/web', name: 'NewSearch', description: 'web search', amount: '500', calls: 3, payers: 2 }),
  rawItem({ url: 'https://s4.example/web/search', name: 'WhaleSearch', description: 'web search', amount: '200', calls: 9000, payers: 1 }),
  rawItem({ url: 'https://s5.example/search', name: 'OddSearch', description: 'web search in an unknown token', amount: '5', asset: '0x9999999999999999999999999999999999999999', extra: { name: 'Mystery' }, calls: 50, payers: 10 }),
  rawItem({ url: 'https://wx.example/forecast', name: 'PaidWeather', description: 'weather forecast by city', amount: '2000', calls: 700, payers: 113 }),
  ...['ping', 'time', 'uuid', 'random', 'ip', 'status'].map((r, i) => rawItem({ url: `https://farm.example/x/${r}`, name: 'Farm', description: `utility ${r} web search helper`, amount: '5000', calls: 152000 + i * 100, payers: 320 + i })),
];

export function fakeCatalog(raw = RAW_FIXTURE, { loadedAt = Date.now(), ready = true } = {}) {
  const items = raw.map(normalizeItem).filter(Boolean);
  return {
    items,
    index: buildIndex(items),
    loadedAt,
    isReady: () => ready,
    status: () => ({ ready, endpoints: items.length, snapshotAt: new Date(loadedAt).toISOString(), ageSeconds: 0, stale: false, refreshing: false, lastError: null, sources: ['fixture'] }),
  };
}

export function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

export const disabledPayments = {
  describe: () => ({ state: 'disabled', mode: 'disabled', network: null, payTo: null, priceUsd: 0.01, lastError: null }),
  gate: () => (req, res, next) => next(),
};
