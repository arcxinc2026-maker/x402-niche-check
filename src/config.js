// Environment parsing. Every value is validated; bad values fall back to safe defaults
// or disable payments (fail closed) instead of crashing the service.

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/;

function int(value, fallback, min, max) {
  const n = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function price(value, fallback) {
  const n = Number.parseFloat(value ?? '');
  if (!Number.isFinite(n) || n <= 0 || n > 100) return fallback;
  return Math.round(n * 1e6) / 1e6;
}

function urlList(value, fallback) {
  const out = [];
  for (const raw of (value ?? '').split(',')) {
    const s = raw.trim();
    if (!s) continue;
    try {
      const u = new URL(s);
      if (u.protocol === 'https:') out.push(u.toString());
    } catch {
      /* ignore malformed entries */
    }
  }
  return out.length ? out : fallback;
}

export const DEFAULT_CATALOG_URL =
  'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources';

export function loadConfig(env = process.env) {
  const problems = [];

  const x402Env = env.X402_ENV === 'production' ? 'production' : 'development';
  const network = x402Env === 'production' ? 'eip155:8453' : 'eip155:84532';

  let payTo = (env.X402_PAY_TO ?? '').trim();
  if (payTo && (!EVM_ADDRESS.test(payTo) || ZERO_ADDRESS.test(payTo))) {
    problems.push('X402_PAY_TO is not a valid EVM address; payments disabled');
    payTo = '';
  }

  const cdpKeyId = (env.CDP_API_KEY_ID ?? '').trim();
  const cdpKeySecret = (env.CDP_API_KEY_SECRET ?? '').trim();
  const hasCdp = Boolean(cdpKeyId && cdpKeySecret);

  let facilitatorUrl = (env.FACILITATOR_URL ?? '').trim();
  if (facilitatorUrl) {
    try {
      const u = new URL(facilitatorUrl);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (u.protocol !== 'https:' && !local) throw new Error('not https');
      facilitatorUrl = u.toString().replace(/\/$/, '');
    } catch {
      problems.push('FACILITATOR_URL is not a valid https URL; ignoring it');
      facilitatorUrl = '';
    }
  }

  let paymentMode = 'disabled';
  if (payTo && hasCdp) paymentMode = 'cdp';
  else if (payTo && facilitatorUrl) paymentMode = 'facilitator';
  else if (payTo && x402Env === 'development') {
    paymentMode = 'facilitator';
    facilitatorUrl = 'https://x402.org/facilitator';
  } else if (payTo) {
    problems.push(
      'Production payments need CDP_API_KEY_ID + CDP_API_KEY_SECRET or FACILITATOR_URL; payments disabled',
    );
  }

  let publicUrl = (env.PUBLIC_URL ?? env.RENDER_EXTERNAL_URL ?? '').trim().replace(/\/$/, '');
  if (publicUrl) {
    try {
      publicUrl = new URL(publicUrl).toString().replace(/\/$/, '');
    } catch {
      publicUrl = '';
    }
  }

  return {
    port: int(env.PORT, 8402, 1, 65535),
    publicUrl,
    x402Env,
    network,
    payTo,
    paymentMode,
    facilitatorUrl,
    priceUsd: price(env.PRICE_USD, 0.01),
    catalogUrls: urlList(env.CATALOG_URLS, [DEFAULT_CATALOG_URL]),
    pageSize: int(env.CATALOG_PAGE_SIZE, 500, 10, 5000),
    fetchTimeoutMs: int(env.CATALOG_TIMEOUT_MS, 20000, 1000, 120000),
    refreshMs: int(env.CATALOG_REFRESH_MINUTES, 360, 5, 10080) * 60_000,
    maxStaleMs: int(env.CATALOG_MAX_STALE_HOURS, 72, 1, 720) * 3_600_000,
    maxItems: int(env.CATALOG_MAX_ITEMS, 120000, 100, 1000000),
    cacheEnabled: env.CATALOG_CACHE !== 'off',
    cacheFile: (env.CATALOG_CACHE_FILE ?? '').trim(),
    freeRatePerMin: int(env.FREE_RATE_PER_MIN, 60, 1, 10000),
    paidRatePerMin: int(env.PAID_RATE_PER_MIN, 300, 1, 100000),
    problems,
  };
}
