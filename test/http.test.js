// End-to-end HTTP tests. The payment tests run the real x402 middleware and a real
// x402 client against a local mock facilitator, with a throwaway key generated in-test.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp, rateLimiter } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Payments } from '../src/payments.js';
import { fakeCatalog, listen, disabledPayments, BUYER_FIXTURE } from './helpers.js';

const PAY_TO = '0x2222222222222222222222222222222222222222';

async function serve(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

function mockFacilitator({ verifyValid = true, settleOk = true } = {}) {
  const seen = { supported: 0, verify: 0, settle: 0 };
  const handler = (req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.method === 'GET' && req.url.endsWith('/supported')) {
        seen.supported++;
        return send({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: ['bazaar'], signers: {} });
      }
      if (req.method === 'POST' && req.url.endsWith('/verify')) {
        seen.verify++;
        return send(verifyValid ? { isValid: true, payer: '0x3333333333333333333333333333333333333333' } : { isValid: false, invalidReason: 'insufficient_funds' });
      }
      if (req.method === 'POST' && req.url.endsWith('/settle')) {
        seen.settle++;
        return send(settleOk
          ? { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'eip155:84532', payer: '0x3333333333333333333333333333333333333333' }
          : { success: false, errorReason: 'settle_failed', transaction: '', network: 'eip155:84532' });
      }
      send({ error: 'not found' }, 404);
    });
  };
  return listen(handler).then((s) => ({ ...s, seen }));
}

async function payingFetch() {
  const { x402Client } = await import('@x402/core/client');
  const { registerExactEvmScheme } = await import('@x402/evm/exact/client');
  const { wrapFetchWithPayment } = await import('@x402/fetch');
  const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: privateKeyToAccount(generatePrivateKey()) });
  return wrapFetchWithPayment(fetch, client);
}

async function paidStack({ catalog = fakeCatalog(), facilitatorOpts } = {}) {
  const fac = await mockFacilitator(facilitatorOpts);
  const config = loadConfig({ X402_PAY_TO: PAY_TO, FACILITATOR_URL: fac.url });
  const payments = new Payments(config);
  assert.equal(await payments.init(), true);
  const app = await serve(createApp({ config, catalog, payments }));
  return { fac, app, payments, close: async () => { payments.stop(); await app.close(); await fac.close(); } };
}

test('free routes: index, health, openapi, llms, sample, 404, 405', async () => {
  const app = await serve(createApp({ config: loadConfig({}), catalog: fakeCatalog(), payments: disabledPayments }));
  try {
    for (const p of ['/', '/health', '/openapi.json', '/v1/sample']) {
      const r = await fetch(app.url + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), /json/);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('x-powered-by'), null);
    }
    const sample = await (await fetch(`${app.url}/v1/sample`)).json();
    assert.equal(sample.verdict, 'CROWDED_BUT_TINY');
    assert.equal(sample.matches.length, 3);
    assert.match(await (await fetch(`${app.url}/llms.txt`)).text(), /x402 Niche Check/);
    const top = await (await fetch(`${app.url}/v1/top?by=payers&limit=2`)).json();
    assert.equal(top.top.length, 2);
    assert.equal(top.top[0].host, 'a.example');
    assert.equal((await fetch(`${app.url}/v1/top?by=bogus&limit=abc`)).status, 200);
    assert.equal((await fetch(`${app.url}/nope`)).status, 404);
    assert.equal((await fetch(`${app.url}/v1/check?q=weather`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${app.url}/v1/check`, { method: 'OPTIONS' })).status, 204);
    assert.equal((await fetch(`${app.url}/?${'a'.repeat(3000)}`)).status, 414);
  } finally {
    await app.close();
  }
});

test('payments not configured: paid route fails closed with 503, never free data', async () => {
  const config = loadConfig({});
  const payments = new Payments(config);
  const app = await serve(createApp({ config, catalog: fakeCatalog(), payments }));
  try {
    const r = await fetch(`${app.url}/v1/check?q=weather%20forecast`);
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.equal(body.error, 'payments_not_configured');
    assert.equal(body.verdict, undefined);
    assert.equal(body.matches, undefined);
  } finally {
    await app.close();
  }
});

test('catalog not ready: sample answers 503 with Retry-After', async () => {
  const app = await serve(createApp({ config: loadConfig({}), catalog: fakeCatalog(undefined, { ready: false }), payments: disabledPayments }));
  try {
    const r = await fetch(`${app.url}/v1/sample`);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '30');
    assert.equal((await fetch(`${app.url}/ready`)).status, 503);
    assert.equal((await fetch(`${app.url}/health`)).status, 200);
  } finally {
    await app.close();
  }
});

test('rate limiter: blocks past the limit, resets next window, bounded memory', () => {
  let t = 1_000_000 * 60_000;
  const limit = rateLimiter({ perMinute: 3, now: () => t, maxKeys: 5 });
  const run = (ip) => {
    let status = 200;
    const res = { set() {}, status(c) { status = c; return { json() {} }; } };
    limit({ ip }, res, () => {});
    return status;
  };
  assert.deepEqual([run('a'), run('a'), run('a'), run('a')], [200, 200, 200, 429]);
  assert.equal(run('b'), 200);
  t += 60_000;
  assert.equal(run('a'), 200);
  for (let i = 0; i < 50; i++) run(`ip${i}`);
  assert.equal(run('zzz'), 200);
});

test('x402: unpaid call gets a 402 with correct payment requirements', async () => {
  const s = await paidStack();
  try {
    const r = await fetch(`${s.app.url}/v1/check?q=solana%20token%20risk`);
    assert.equal(r.status, 402);
    const header = r.headers.get('payment-required');
    assert.ok(header, 'PAYMENT-REQUIRED header present');
    const req = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    assert.equal(req.x402Version, 2);
    const accept = req.accepts[0];
    assert.equal(accept.scheme, 'exact');
    assert.equal(accept.network, 'eip155:84532');
    assert.equal(accept.payTo.toLowerCase(), PAY_TO);
    assert.equal(accept.amount, '10000'); // $0.01 in 6-decimal USDC
    assert.equal(accept.asset.toLowerCase(), '0x036cbd53842c5426634e7929541ec2318f3dcf7e');
    assert.ok(req.extensions?.bazaar, 'bazaar discovery metadata declared');
    assert.equal(s.fac.seen.settle, 0);
    const body = await r.text();
    assert.ok(!body.includes('a.example'), '402 body leaks no paid data');
  } finally {
    await s.close();
  }
});

test('x402: paid call returns the verdict and settles exactly once', async () => {
  const s = await paidStack();
  try {
    const pay = await payingFetch();
    const r = await pay(`${s.app.url}/v1/check?q=solana%20token%20risk&limit=2`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.verdict, 'CROWDED_BUT_TINY');
    assert.equal(body.matches.length, 2);
    assert.equal(body.data.stale, false);
    assert.equal(s.fac.seen.verify, 1);
    assert.equal(s.fac.seen.settle, 1);
    assert.ok(r.headers.get('payment-response'), 'settlement receipt header present');
    await fetch(`${s.app.url}/v1/check?q=weather`);
    const health = await (await fetch(`${s.app.url}/health`)).json();
    assert.equal(health.usage.paid200, 1);
    assert.ok(health.usage.unpaid402 >= 2, 'unpaid probes are counted');
    assert.ok(health.usage.lastPaidAt);
  } finally {
    await s.close();
  }
});

test('x402: paid call with invalid input gets 400 and is NOT settled', async () => {
  const s = await paidStack();
  try {
    const pay = await payingFetch();
    const r = await pay(`${s.app.url}/v1/check?q=ab`);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'invalid_input');
    assert.equal(s.fac.seen.settle, 0);
  } finally {
    await s.close();
  }
});

test('x402: paid call while catalog is not ready gets 503 and is NOT settled', async () => {
  const s = await paidStack({ catalog: fakeCatalog(undefined, { ready: false }) });
  try {
    const pay = await payingFetch();
    const r = await pay(`${s.app.url}/v1/check?q=solana%20token%20risk`);
    assert.equal(r.status, 503);
    assert.equal(s.fac.seen.settle, 0);
  } finally {
    await s.close();
  }
});

test('x402: rejected payment gets no data', async () => {
  const s = await paidStack({ facilitatorOpts: { verifyValid: false } });
  try {
    const pay = await payingFetch();
    const r = await pay(`${s.app.url}/v1/check?q=solana%20token%20risk`).catch((e) => ({ status: 402, text: async () => String(e) }));
    assert.equal(r.status, 402);
    assert.ok(!(await r.text()).includes('a.example'));
    assert.equal(s.fac.seen.settle, 0);
  } finally {
    await s.close();
  }
});

test('x402: failed settlement does not hand out data', async () => {
  const s = await paidStack({ facilitatorOpts: { settleOk: false } });
  try {
    const pay = await payingFetch();
    const r = await pay(`${s.app.url}/v1/check?q=solana%20token%20risk`).catch((e) => ({ status: 402, text: async () => String(e) }));
    assert.notEqual(r.status, 200);
    assert.ok(!(await r.text()).includes('a.example'));
  } finally {
    await s.close();
  }
});

test('x402: facilitator unreachable means 503, no crash, no free data', async () => {
  const dead = await listen(() => {});
  await dead.close(); // a port with nothing listening on it
  const config = loadConfig({ X402_PAY_TO: PAY_TO, FACILITATOR_URL: dead.url });
  const payments = new Payments(config);
  assert.equal(await payments.init(), false);
  assert.equal(payments.describe().state, 'error');
  const app = await serve(createApp({ config, catalog: fakeCatalog(), payments }));
  try {
    const r = await fetch(`${app.url}/v1/check?q=solana%20token%20risk`);
    assert.equal(r.status, 503);
    const text = await r.text();
    assert.match(text, /payments_unavailable/);
    assert.ok(!text.includes('a.example'));
    assert.equal((await fetch(`${app.url}/health`)).status, 200);
  } finally {
    payments.stop();
    await app.close();
  }
});

test('x402: payments recover on their own once the facilitator comes back', async () => {
  const fac = await mockFacilitator();
  const config = loadConfig({ X402_PAY_TO: PAY_TO, FACILITATOR_URL: fac.url });
  await fac.close();
  const payments = new Payments(config);
  assert.equal(await payments.init(), false);
  // Bring a facilitator back on the same port, then retry as the background timer would.
  const port = Number(new URL(fac.url).port);
  const back = await mockFacilitator();
  await back.close();
  const revived = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:84532' }], extensions: [], signers: {} }));
  });
  await new Promise((r) => revived.listen(port, '127.0.0.1', r));
  try {
    assert.equal(await payments.init(), true);
    assert.equal(payments.describe().state, 'ready');
  } finally {
    payments.stop();
    revived.closeAllConnections?.();
    await new Promise((r) => revived.close(r));
  }
});

test('x402: every paid route demands payment, then serves and settles once each', async () => {
  const s = await paidStack({ catalog: fakeCatalog(BUYER_FIXTURE) });
  try {
    const urls = [
      `${s.app.url}/v1/recommend?task=web%20search&max_price=0.01`,
      `${s.app.url}/v1/route?tasks=web%20search%7Cweather%20forecast&budget=0.05`,
    ];
    for (const u of urls) {
      const unpaid = await fetch(u);
      assert.equal(unpaid.status, 402, u);
      const req = JSON.parse(Buffer.from(unpaid.headers.get('payment-required'), 'base64').toString('utf8'));
      assert.equal(req.accepts[0].amount, '10000');
      assert.equal(req.accepts[0].payTo.toLowerCase(), PAY_TO);
      assert.ok(!(await unpaid.text()).includes('s2.example'), '402 leaks no paid data');
    }
    const pay = await payingFetch();
    const rec = await pay(urls[0]);
    assert.equal(rec.status, 200);
    assert.equal((await rec.json()).recommendations[0].host, 's2.example');
    const route = await pay(urls[1]);
    assert.equal(route.status, 200);
    assert.equal((await route.json()).feasible, true);
    assert.equal(s.fac.seen.settle, 2);

    const bad = await pay(`${s.app.url}/v1/route?tasks=only%20one&budget=1`);
    assert.equal(bad.status, 400);
    assert.equal(s.fac.seen.settle, 2, 'invalid input is not charged');

    const health = await (await fetch(`${s.app.url}/health`)).json();
    assert.equal(health.usage.byRoute['/v1/recommend'].paid200, 1);
    assert.equal(health.usage.byRoute['/v1/route'].paid200, 1);
    assert.equal(health.usage.byRoute['/v1/route'].invalid400, 1);
    assert.equal(health.usage.byRoute['/v1/check'].paid200, 0);
    assert.equal(health.usage.paid200, 2);
    assert.deepEqual(health.payments.paidRoutes, ['/v1/check', '/v1/recommend', '/v1/route']);
  } finally {
    await s.close();
  }
});

test('new routes: fail closed without payments; free samples work', async () => {
  const config = loadConfig({});
  const app = await serve(createApp({ config, catalog: fakeCatalog(BUYER_FIXTURE), payments: new Payments(config) }));
  try {
    for (const p of ['/v1/recommend?task=web%20search', '/v1/route?tasks=web%20search%7Cweather&budget=1']) {
      const r = await fetch(app.url + p);
      assert.equal(r.status, 503, p);
      assert.ok(!(await r.text()).includes('s2.example'));
    }
    const rec = await (await fetch(`${app.url}/v1/sample?route=recommend`)).json();
    assert.equal(rec.route, 'recommend');
    assert.equal(rec.recommendations.length, 3);
    const route = await (await fetch(`${app.url}/v1/sample?route=route`)).json();
    assert.equal(route.feasible, true);
    assert.equal((await (await fetch(`${app.url}/v1/sample?route=bogus`)).json()).route, 'check');
    const spec = await (await fetch(`${app.url}/openapi.json`)).json();
    assert.ok(spec.paths['/v1/recommend'] && spec.paths['/v1/route']);
  } finally {
    await app.close();
  }
});

test('discovery: OpenAPI carries x-payment-info and the well-known manifest lists full URLs', async () => {
  const config = loadConfig({ PUBLIC_URL: 'https://svc.example' });
  const app = await serve(createApp({ config, catalog: fakeCatalog(), payments: disabledPayments }));
  try {
    const spec = await (await fetch(`${app.url}/openapi.json`)).json();
    for (const p of ['/v1/check', '/v1/recommend', '/v1/route']) {
      const op = spec.paths[p].get;
      assert.deepEqual(op['x-payment-info'], { protocols: ['x402'], price: { mode: 'fixed', currency: 'USD', amount: '0.01' } });
      assert.ok(op.responses['402']);
    }
    assert.equal(spec.paths['/v1/sample'].get['x-payment-info'], undefined, 'free routes carry no payment info');
    assert.equal(spec.servers[0].url, 'https://svc.example');
    const wk = await fetch(`${app.url}/.well-known/x402`);
    assert.equal(wk.status, 200);
    assert.match(wk.headers.get('content-type'), /json/);
    const m = await wk.json();
    assert.equal(m.version, 1);
    assert.deepEqual(m.resources, ['https://svc.example/v1/check', 'https://svc.example/v1/recommend', 'https://svc.example/v1/route']);
    assert.equal(m.openapiUrl, 'https://svc.example/openapi.json');
  } finally {
    await app.close();
  }
});

test('discovery: without a configured public URL the manifest uses the request host', async () => {
  const app = await serve(createApp({ config: loadConfig({}), catalog: fakeCatalog(), payments: disabledPayments }));
  try {
    const m = await (await fetch(`${app.url}/.well-known/x402`)).json();
    assert.ok(m.resources.every((r) => r.startsWith(app.url)));
  } finally {
    await app.close();
  }
});

test('discovery: a bare unpaid probe of each listed route reaches the 402 before validation', async () => {
  const s = await paidStack();
  try {
    for (const p of ['/v1/check', '/v1/recommend', '/v1/route']) {
      const r = await fetch(s.app.url + p);
      assert.equal(r.status, 402, p);
      const req = JSON.parse(Buffer.from(r.headers.get('payment-required'), 'base64').toString('utf8'));
      assert.equal(req.accepts[0].amount, '10000');
      assert.ok(req.extensions?.bazaar?.info, 'bazaar input schema present');
    }
  } finally {
    await s.close();
  }
});
