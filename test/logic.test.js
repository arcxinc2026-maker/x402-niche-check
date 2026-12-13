import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeItem, cleanText } from '../src/normalize.js';
import { tokenize, buildIndex, search } from '../src/search.js';
import { checkNiche, topEndpoints } from '../src/verdict.js';
import { loadConfig } from '../src/config.js';
import { parseCheckQuery } from '../src/app.js';
import { rawItem, fakeCatalog, USDC_BASE, BUYER_FIXTURE } from './helpers.js';
import { recommend, routeBudget, scriptedHosts } from '../src/recommend.js';
import { parseRecommendQuery, parseRouteQuery } from '../src/app.js';

test('normalize: reads USDC price, usage and host', () => {
  const n = normalizeItem(rawItem({ url: 'https://www.Example.com/a?x=1', amount: '20000', calls: 10, payers: 4 }));
  assert.equal(n.priceUsd, 0.02);
  assert.equal(n.host, 'example.com');
  assert.equal(n.calls30d, 10);
  assert.equal(n.payers30d, 4);
});

test('normalize: unknown asset gives null price, never a guess', () => {
  const n = normalizeItem(rawItem({ url: 'https://x.example/a', asset: '0x9999999999999999999999999999999999999999', extra: { name: 'Mystery' } }));
  assert.equal(n.priceUsd, null);
});

test('normalize: v1 maxAmountRequired and missing quality', () => {
  const raw = rawItem({ url: 'https://x.example/a' });
  raw.accepts = [{ network: 'eip155:8453', asset: USDC_BASE, maxAmountRequired: '1500', extra: {} }];
  const n = normalizeItem(raw);
  assert.equal(n.priceUsd, 0.0015);
  assert.equal(n.calls30d, null);
  assert.equal(n.payers30d, null);
});

test('normalize: rejects junk without throwing', () => {
  for (const bad of [null, 5, 'x', {}, { resource: 'not a url' }, { resource: 'javascript:alert(1)' }, { resource: 'ftp://x/y' }, { resource: 'https://ok.example', accepts: 'nope', quality: 7, tags: 'x' }]) {
    assert.doesNotThrow(() => normalizeItem(bad));
  }
  assert.equal(normalizeItem({ resource: 'javascript:alert(1)' }), null);
  assert.ok(normalizeItem({ resource: 'https://ok.example', accepts: 'nope', quality: 7, tags: 'x' }));
});

test('normalize: hostile amounts and negative usage do not leak through', () => {
  const raw = rawItem({ url: 'https://x.example/a', amount: '-5', calls: -3, payers: Number.NaN });
  const n = normalizeItem(raw);
  assert.equal(n.priceUsd, null);
  assert.equal(n.calls30d, null);
  assert.equal(n.payers30d, null);
  assert.equal(normalizeItem(rawItem({ url: 'https://x.example/b', amount: '1e9' })).priceUsd, null);
});

test('cleanText strips control and zero-width characters and truncates', () => {
  assert.equal(cleanText('a\u0000b​c\n\n d', 50), 'a b c d');
  assert.equal(cleanText('x'.repeat(500), 20).length, 20);
  assert.equal(cleanText(42, 10), '');
});

test('tokenize: stems, drops stopwords, ids and hashes', () => {
  assert.deepEqual(tokenize('Checking Solana tokens for the API'), ['check', 'solana', 'token']);
  assert.deepEqual(tokenize('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 12345'), []);
  assert.deepEqual(tokenize(null), []);
});

test('search: ranks relevant docs and ignores unrelated ones', () => {
  const c = fakeCatalog();
  const { hits } = search(c.index, 'solana token risk');
  const hosts = hits.map((h) => c.items[h.doc].host);
  assert.ok(hosts.includes('a.example') && hosts.includes('b.example'));
  assert.ok(!hosts.includes('geo.example') && !hosts.includes('w.example'));
});

test('search: empty index and empty query are safe', () => {
  assert.deepEqual(search(buildIndex([]), 'anything').hits, []);
  assert.deepEqual(search(fakeCatalog().index, 'the of and').hits, []);
  assert.deepEqual(search(null, 'x').hits, []);
});

test('verdict: CROWDED_BUT_TINY when >= 3 sellers have traction but spend is small', () => {
  const r = checkNiche(fakeCatalog(), 'solana token risk check');
  assert.equal(r.verdict, 'CROWDED_BUT_TINY');
  assert.equal(r.summary.estimatedSpend30dUsd, 227.52);
  assert.match(r.basis.join(' '), /below the \$1000 line/);
  assert.equal(r.demand, 'PROVEN');
  assert.equal(r.summary.sellersWithTraction, 3);
  assert.equal(r.summary.sellers, 4);
  assert.equal(r.summary.payers30dSum, 2236 + 120 + 40 + 1);
  const top = r.matches.find((m) => m.host === 'a.example');
  assert.equal(top.priceUsd, 0.02);
  assert.equal(top.callsPerPayer, 4.92);
  assert.ok(top.flags.includes('traction') && top.flags.includes('repeat_use'));
});

test('verdict: CONTESTED when buyers exist but few sellers have traction', () => {
  const r = checkNiche(fakeCatalog(), 'geocoding address to latitude longitude');
  assert.equal(r.verdict, 'CONTESTED');
  assert.equal(r.summary.sellersWithTraction, 1);
});

test('verdict: SUPPLY_WITHOUT_DEMAND when listings have no payers', () => {
  const r = checkNiche(fakeCatalog(), 'weather forecast');
  assert.equal(r.verdict, 'SUPPLY_WITHOUT_DEMAND');
  assert.equal(r.demand, 'NONE');
  assert.equal(r.summary.sellers, 2);
  assert.ok(r.matches.every((m) => m.flags.includes('no_payers_30d')));
});

test('verdict: NO_COMPARABLE_LISTING is explicit that it is not demand evidence', () => {
  const r = checkNiche(fakeCatalog(), 'violin tuning pitch detection');
  assert.equal(r.verdict, 'NO_COMPARABLE_LISTING');
  assert.equal(r.matches.length, 0);
  assert.match(r.basis.join(' '), /not evidence of demand/);
  assert.equal(r.summary.price.medianUsd, null);
  assert.equal(r.summary.estimatedSpend30dUsd, null);
});

test('verdict: unreadable prices are excluded from price stats and flagged', () => {
  const r = checkNiche(fakeCatalog(), 'freight quote');
  assert.equal(r.matches[0].priceUsd, null);
  assert.ok(r.matches[0].flags.includes('price_unreadable'));
  assert.equal(r.summary.price.pricedEndpoints, 0);
  assert.equal(r.summary.estimatedSpend30dUsd, null);
});

test('verdict: concentrated buyers are flagged', () => {
  const c = fakeCatalog([rawItem({ url: 'https://z.example/ping', description: 'uptime ping monitor', calls: 9000, payers: 1 })]);
  const r = checkNiche(c, 'uptime ping');
  assert.ok(r.matches[0].flags.includes('concentrated_buyers'));
  assert.equal(r.summary.sellersWithTraction, 0);
});

test('verdict: limit caps matches and reports truncation', () => {
  const many = Array.from({ length: 30 }, (_, i) => rawItem({ url: `https://s${i}.example/translate`, description: 'translate text', calls: 10, payers: 6 }));
  const r = checkNiche(fakeCatalog(many), 'translate text', { limit: 5 });
  assert.equal(r.matches.length, 5);
  assert.equal(r.matchesTruncated, true);
  assert.equal(r.summary.matchedEndpoints, 30);
});

test('config: defaults are safe and payments are off without a wallet', () => {
  const c = loadConfig({});
  assert.equal(c.paymentMode, 'disabled');
  assert.equal(c.x402Env, 'development');
  assert.equal(c.priceUsd, 0.01);
});

test('config: rejects bad wallet, zero address and bad numbers', () => {
  assert.equal(loadConfig({ X402_PAY_TO: 'abc' }).paymentMode, 'disabled');
  assert.equal(loadConfig({ X402_PAY_TO: `0x${'0'.repeat(40)}` }).paymentMode, 'disabled');
  const c = loadConfig({ PRICE_USD: '-4', PORT: 'x', CATALOG_URLS: 'http://insecure.example, nonsense' });
  assert.equal(c.priceUsd, 0.01);
  assert.equal(c.port, 8402);
  assert.equal(c.catalogUrls.length, 1);
  assert.match(c.catalogUrls[0], /^https:\/\/api\.cdp\.coinbase\.com/);
});

test('config: production needs keys or a facilitator; testnet has a default', () => {
  const addr = `0x${'1'.repeat(40)}`;
  assert.equal(loadConfig({ X402_PAY_TO: addr, X402_ENV: 'production' }).paymentMode, 'disabled');
  assert.equal(loadConfig({ X402_PAY_TO: addr, X402_ENV: 'production', CDP_API_KEY_ID: 'a', CDP_API_KEY_SECRET: 'b' }).paymentMode, 'cdp');
  const dev = loadConfig({ X402_PAY_TO: addr });
  assert.equal(dev.paymentMode, 'facilitator');
  assert.equal(dev.network, 'eip155:84532');
  assert.equal(loadConfig({ X402_PAY_TO: addr, X402_ENV: 'production' }).network, 'eip155:8453');
});

test('input validation', () => {
  assert.ok(parseCheckQuery({}).error);
  assert.ok(parseCheckQuery({ q: ['a', 'b'] }).error);
  assert.ok(parseCheckQuery({ q: 'ab' }).error);
  assert.ok(parseCheckQuery({ q: 'x'.repeat(301) }).error);
  assert.ok(parseCheckQuery({ q: 'the of and' }).error);
  assert.ok(parseCheckQuery({ q: 'weather', limit: '0' }).error);
  assert.ok(parseCheckQuery({ q: 'weather', limit: '51' }).error);
  assert.ok(parseCheckQuery({ q: 'weather', limit: '5; drop' }).error);
  assert.deepEqual(parseCheckQuery({ q: '  weather\u0000 forecast ', limit: '7' }), { q: 'weather forecast', limit: 7 });
});

test('verdict: matches are ordered by coverage, then paying wallets', () => {
  const r = checkNiche(fakeCatalog(), 'solana token risk check');
  const payers = r.matches.filter((m) => m.termCoverage === r.matches[0].termCoverage).map((m) => m.payers30d);
  assert.deepEqual(payers, [...payers].sort((a, b) => b - a));
  assert.equal(r.matches[0].host, 'a.example');
  assert.match(r.caveats.join(' '), /other facilitators/);
});

test('verdict: CROWDED only when estimated spend reaches the size line', () => {
  const big = ['p', 'q', 'r'].map((h) => rawItem({ url: `https://${h}.example/ocr`, description: 'invoice ocr extraction', amount: '500000', calls: 1000, payers: 50 }));
  const r = checkNiche(fakeCatalog(big), 'invoice ocr');
  assert.equal(r.verdict, 'CROWDED');
  assert.equal(r.summary.estimatedSpend30dUsd, 1500);
});

test('verdict: crowded with unreadable prices says size is unknown instead of guessing', () => {
  const odd = ['p', 'q', 'r'].map((h) => rawItem({ url: `https://${h}.example/ocr`, description: 'invoice ocr extraction', asset: '0x9999999999999999999999999999999999999999', extra: { name: 'Mystery' }, calls: 1000, payers: 50 }));
  const r = checkNiche(fakeCatalog(odd), 'invoice ocr');
  assert.equal(r.verdict, 'CROWDED');
  assert.match(r.basis.join(' '), /could not be estimated/);
});

test('verdict: many listings with 1-4 payers each are not called demand', () => {
  const thin = Array.from({ length: 30 }, (_, i) => rawItem({ url: `https://t${i}.example/joke`, description: 'random joke generator', calls: 4, payers: 2 }));
  const r = checkNiche(fakeCatalog(thin), 'joke generator');
  assert.equal(r.verdict, 'SUPPLY_WITHOUT_DEMAND');
  assert.equal(r.demand, 'PROVEN');
});

test('top: ranks by spend, payers and repeat use, and hides thin-buyer endpoints', () => {
  const c = fakeCatalog();
  const spend = topEndpoints(c, { by: 'spend' });
  assert.equal(spend.top[0].host, 'a.example');
  assert.equal(spend.top[0].estSpendUsd, 220);
  assert.ok(spend.top.every((t) => t.payers30d >= 5));
  assert.ok(!spend.top.some((t) => t.host === 'd.example' || t.host === 'odd.example'));
  assert.equal(topEndpoints(c, { by: 'payers' }).top[0].payers30d, 2236);
  const rep = topEndpoints(c, { by: 'repeat' }).top.map((t) => t.callsPerPayer);
  assert.deepEqual(rep, [...rep].sort((a, b) => b - a));
  assert.equal(topEndpoints(fakeCatalog([]), {}).top.length, 0);
});

const buyers = () => fakeCatalog(BUYER_FIXTURE);

test('scripted traffic: a host with identical heavy traffic on every route is detected, real suites are not', () => {
  const c = buyers();
  const hosts = scriptedHosts(c.items);
  assert.deepEqual([...hosts], ['farm.example']);
  const suite = ['a', 'b', 'c', 'd', 'e', 'f'].map((r) => rawItem({ url: `https://suite.example/${r}`, description: `scrape ${r}`, calls: 6500, payers: 154 }));
  assert.equal(scriptedHosts(fakeCatalog(suite).items).size, 0, 'uniform but modest use is not flagged');
});

test('top: scripted hosts are left out of the leaderboard and counted', () => {
  const t = topEndpoints(buyers(), { by: 'spend' });
  assert.ok(!t.top.some((x) => x.host === 'farm.example'));
  assert.equal(t.excludedScriptedPattern, 6);
});

test('recommend: proven sellers first, then by buyers and price; suspect ones last', () => {
  const r = recommend(buyers(), 'web search', { limit: 25 });
  const hosts = r.recommendations.map((x) => x.host);
  assert.deepEqual(hosts.slice(0, 2), ['s2.example', 's1.example']);
  assert.equal(r.recommendations[0].evidence, 'PROVEN');
  const ev = Object.fromEntries(r.recommendations.map((x) => [x.host, x.evidence]));
  assert.equal(ev['s3.example'], 'THIN');
  assert.equal(ev['s4.example'], 'SUSPECT');
  assert.equal(ev['farm.example'], 'SUSPECT');
  assert.ok(hosts.indexOf('s3.example') < hosts.indexOf('s4.example'));
  assert.ok(hosts.indexOf('s4.example') > hosts.indexOf('s1.example'));
  assert.equal(r.found, true);
  assert.equal(r.recommendations[0].rank, 1);
});

test('recommend: price ceiling removes dearer and unreadable-price endpoints and says so', () => {
  const r = recommend(buyers(), 'web search', { maxPriceUsd: 0.002 });
  assert.ok(r.recommendations.every((x) => x.priceUsd !== null && x.priceUsd <= 0.002));
  assert.ok(!r.recommendations.some((x) => x.host === 's1.example' || x.host === 's5.example'));
  assert.ok(r.summary.excludedOverPrice >= 1);
  assert.equal(r.summary.excludedPriceUnreadable, 1);
});

test('recommend: nothing found is reported plainly', () => {
  const r = recommend(buyers(), 'violin tuning pitch detection');
  assert.equal(r.found, false);
  assert.deepEqual(r.recommendations, []);
});

test('route: cheapest plan uses proven sellers and fits the budget', () => {
  const r = routeBudget(buyers(), ['web search', 'weather forecast'], 0.05);
  assert.equal(r.feasible, true);
  assert.deepEqual(r.cheapestPlan.picks.map((p) => p.host), ['s2.example', 'wx.example']);
  assert.equal(r.cheapestPlan.totalUsd, 0.003);
  assert.ok(r.cheapestPlan.picks.every((p) => p.evidence === 'PROVEN'));
  assert.ok(r.bestWithinBudget.totalUsd <= 0.05);
  assert.equal(r.bestWithinBudget.unspentUsd, Math.round((0.05 - r.bestWithinBudget.totalUsd) * 1e6) / 1e6);
});

test('route: never picks suspect or unreadable-price endpoints, even when cheaper', () => {
  const r = routeBudget(buyers(), ['web search', 'weather forecast'], 1);
  const hosts = [...r.cheapestPlan.picks, ...r.bestWithinBudget.picks].map((p) => p.host);
  assert.ok(!hosts.includes('s4.example') && !hosts.includes('s5.example') && !hosts.includes('farm.example'));
});

test('route: over budget and unserved tasks are explained, not guessed', () => {
  const tight = routeBudget(buyers(), ['web search', 'weather forecast'], 0.001);
  assert.equal(tight.feasible, false);
  assert.equal(tight.bestWithinBudget, null);
  assert.match(tight.reason, /over the budget by/);
  const missing = routeBudget(buyers(), ['web search', 'violin tuning pitch detection'], 1);
  assert.equal(missing.feasible, false);
  assert.deepEqual(missing.unservedTasks, ['violin tuning pitch detection']);
  assert.equal(missing.cheapestPlan.picks.length, 1);
});

test('route: falls back to thin evidence only when nothing is proven, and flags it', () => {
  const c = fakeCatalog([
    rawItem({ url: 'https://t.example/ocr', description: 'invoice ocr', amount: '3000', calls: 4, payers: 2 }),
    rawItem({ url: 'https://u.example/geo', description: 'geocode address', amount: '1000', calls: 400, payers: 56 }),
  ]);
  const r = routeBudget(c, ['invoice ocr', 'geocode address'], 1);
  const ocr = r.cheapestPlan.picks.find((p) => p.task === 'invoice ocr');
  assert.equal(ocr.evidence, 'THIN');
  assert.equal(ocr.evidenceFallback, true);
  assert.equal(r.cheapestPlan.picks.find((p) => p.task === 'geocode address').evidenceFallback, false);
});

test('input validation: recommend and route', () => {
  assert.ok(parseRecommendQuery({}).error);
  assert.ok(parseRecommendQuery({ task: 'ab' }).error);
  assert.ok(parseRecommendQuery({ task: 'web search', limit: '26' }).error);
  assert.ok(parseRecommendQuery({ task: 'web search', max_price: '-1' }).error);
  assert.ok(parseRecommendQuery({ task: 'web search', max_price: '1e3' }).error);
  assert.ok(parseRecommendQuery({ task: 'web search', max_price: '0' }).error);
  assert.deepEqual(parseRecommendQuery({ task: ' web search ', max_price: '0.02', limit: '5' }), { task: 'web search', limit: 5, maxPriceUsd: 0.02 });
  assert.ok(parseRouteQuery({}).error);
  assert.ok(parseRouteQuery({ tasks: 'web search', budget: '1' }).error);
  assert.ok(parseRouteQuery({ tasks: 'a|b|c|d|e|f', budget: '1' }).error);
  assert.ok(parseRouteQuery({ tasks: 'web search|web search', budget: '1' }).error);
  assert.ok(parseRouteQuery({ tasks: 'web search|the of', budget: '1' }).error);
  assert.ok(parseRouteQuery({ tasks: 'web search|weather', budget: 'lots' }).error);
  assert.ok(parseRouteQuery({ tasks: 'web search|weather' }).error);
  assert.deepEqual(parseRouteQuery({ tasks: 'web search | weather forecast', budget: '0.05' }), { tasks: ['web search', 'weather forecast'], budgetUsd: 0.05 });
});
