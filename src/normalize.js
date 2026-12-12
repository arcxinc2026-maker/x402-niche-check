// Turns one raw Bazaar discovery item into a small, validated record.
// Anything that cannot be read with confidence becomes null; nothing is guessed.

const KNOWN_USD_STABLES = new Set(
  [
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC, Base
    '0x036cbd53842c5426634e7929541ec2318f3dcf7e', // USDC, Base Sepolia
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC, Solana
    '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', // USDC, Solana devnet
  ].map((s) => s.toLowerCase()),
);

const cp = (n) => String.fromCodePoint(n);
// Control, zero-width, bidi and line-separator characters (built from code points so the
// source file itself stays plain ASCII).
const CONTROL_CHARS = new RegExp(
  `[${cp(0)}-${cp(0x1f)}${cp(0x7f)}-${cp(0x9f)}${cp(0x200b)}-${cp(0x200f)}${cp(0x2028)}-${cp(0x202f)}${cp(0x2060)}-${cp(0x206f)}${cp(0xfeff)}]`,
  'g',
);

export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  const s = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function nonNegInt(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function isoOrNull(value) {
  if (typeof value !== 'string') return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Price in USD for one payment option, or null when the asset is not a
// recognised 6-decimal USD stablecoin (we do not assume decimals).
function acceptPriceUsd(accept) {
  if (!accept || typeof accept !== 'object') return null;
  const rawAmount = accept.amount ?? accept.maxAmountRequired;
  if (typeof rawAmount !== 'string' && typeof rawAmount !== 'number') return null;
  const amountStr = String(rawAmount).trim();
  if (!/^\d{1,30}$/.test(amountStr)) return null;

  const asset = typeof accept.asset === 'string' ? accept.asset.toLowerCase() : '';
  const extra = accept.extra && typeof accept.extra === 'object' ? accept.extra : {};
  const name = typeof extra.name === 'string' ? extra.name : '';
  let decimals = null;
  if (Number.isInteger(extra.decimals) && extra.decimals >= 0 && extra.decimals <= 18) {
    decimals = /usd/i.test(name) || KNOWN_USD_STABLES.has(asset) ? extra.decimals : null;
  } else if (KNOWN_USD_STABLES.has(asset) || /^(usd ?coin|usdc)$/i.test(name.trim())) {
    decimals = 6;
  }
  if (decimals === null) return null;

  const usd = Number(BigInt(amountStr)) / 10 ** decimals;
  return Number.isFinite(usd) ? usd : null;
}

export function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.resource !== 'string' || raw.resource.length > 2000) return null;
  let url;
  try {
    url = new URL(raw.resource);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const accepts = Array.isArray(raw.accepts) ? raw.accepts.slice(0, 20) : [];
  const prices = [];
  const networks = new Set();
  for (const a of accepts) {
    if (a && typeof a.network === 'string' && a.network.length <= 80) networks.add(a.network);
    const p = acceptPriceUsd(a);
    if (p !== null) prices.push(p);
  }

  const quality = raw.quality && typeof raw.quality === 'object' ? raw.quality : {};
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t) => typeof t === 'string').slice(0, 10).map((t) => cleanText(t, 40))
    : [];

  return {
    resource: url.toString(),
    host: url.hostname.toLowerCase().replace(/^www\./, ''),
    path: url.pathname,
    name: cleanText(raw.serviceName, 80),
    description: cleanText(raw.description, 280),
    tags,
    category: cleanText(raw.category, 40),
    priceUsd: prices.length ? Math.min(...prices) : null,
    networks: [...networks].slice(0, 8),
    calls30d: nonNegInt(quality.l30DaysTotalCalls),
    payers30d: nonNegInt(quality.l30DaysUniquePayers),
    lastCalledAt: isoOrNull(quality.lastCalledAt),
    lastUpdated: isoOrNull(raw.lastUpdated),
  };
}
