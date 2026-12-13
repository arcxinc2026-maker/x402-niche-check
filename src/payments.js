// x402 payment gate. Fails closed: if payments are not configured or the
// facilitator cannot be reached, paid routes answer 503 and nobody is charged.
// The x402 middleware settles only when the handler responds with a status < 400.

export const PAID = Object.freeze({
  '/v1/check': {
    description:
      'x402 niche check: describe a service you plan to sell to AI agents and get the existing ' +
      'x402 sellers, their prices, 30-day payers and calls, and a verdict that separates crowding from market size.',
    input: { q: 'solana token risk check', limit: 15 },
    properties: {
      q: { type: 'string', description: 'Plain-language description of the planned service (3-300 chars).' },
      limit: { type: 'integer', description: 'Matches to return, 1-50. Default 15.' },
    },
    required: ['q'],
    output: {
      query: 'solana token risk check',
      verdict: 'CROWDED_BUT_TINY',
      demand: 'PROVEN',
      summary: { matchedEndpoints: 220, sellers: 116, sellersWithTraction: 14, estimatedSpend30dUsd: 9.46 },
    },
  },
  '/v1/recommend': {
    description:
      'x402 recommend: describe a task and get the best paid x402 endpoints for it, ranked by real ' +
      'buyer evidence (30-day paying wallets, repeat use) and then price, with suspicious traffic patterns demoted.',
    input: { task: 'web search', max_price: 0.02, limit: 10 },
    properties: {
      task: { type: 'string', description: 'Plain-language description of what the agent needs done (3-300 chars).' },
      max_price: { type: 'number', description: 'Optional price ceiling per call in USD.' },
      limit: { type: 'integer', description: 'Recommendations to return, 1-25. Default 10.' },
    },
    required: ['task'],
    output: {
      task: 'web search',
      found: true,
      recommendations: [
        { rank: 1, resource: 'https://example.com/search', priceUsd: 0.007, evidence: 'PROVEN', payers30d: 130, callsPerPayer: 174.8, flags: ['repeat_use'] },
      ],
    },
  },
  '/v1/route': {
    description:
      'x402 budget router: give 2-5 tasks and a spending limit and get the cheapest workable set of paid ' +
      'x402 endpoints (one per task) with proven buyers, plus an upgraded set that uses the remaining budget.',
    input: { tasks: 'web search|weather forecast', budget: 0.05 },
    properties: {
      tasks: { type: 'string', description: 'Two to five task descriptions separated by "|" (each 3-200 chars).' },
      budget: { type: 'number', description: 'Total spending limit in USD for one call per task.' },
    },
    required: ['tasks', 'budget'],
    output: {
      feasible: true,
      cheapestPlan: { totalUsd: 0.003, picks: [{ task: 'web search', resource: 'https://example.com/search', priceUsd: 0.001, evidence: 'PROVEN' }] },
    },
  },
});

export const PAID_PATHS = Object.freeze(Object.keys(PAID));
export const isPaidPath = (p) => Object.prototype.hasOwnProperty.call(PAID, p);

async function discoveryExtension(spec) {
  const { declareDiscoveryExtension } = await import('@x402/extensions/bazaar');
  return declareDiscoveryExtension({
    input: spec.input,
    inputSchema: { properties: spec.properties, required: spec.required },
    output: { example: spec.output },
  });
}

export class Payments {
  constructor(config, logger = () => {}) {
    this.config = config;
    this.log = logger;
    this.state = config.paymentMode === 'disabled' ? 'disabled' : 'starting';
    this.middleware = null;
    this.lastError = null;
    this.failures = 0;
    this.timer = null;
    this.stopped = false;
  }

  describe() {
    const c = this.config;
    return {
      state: this.state,
      mode: c.paymentMode,
      environment: c.x402Env,
      network: c.paymentMode === 'disabled' ? null : c.network,
      payTo: c.payTo || null,
      priceUsd: c.priceUsd,
      paidRoutes: PAID_PATHS,
      lastError: this.lastError,
    };
  }

  async build() {
    const c = this.config;
    const price = `$${c.priceUsd}`;

    if (c.paymentMode === 'cdp') {
      const { createX402Server } = await import('@coinbase/cdp-sdk/x402');
      const { paymentMiddlewareFromHTTPServer } = await import('@x402/express');
      const routes = {};
      for (const [path, spec] of Object.entries(PAID)) {
        routes[`GET ${path}`] = {
          price,
          description: spec.description,
          networks: [c.network],
          extensions: await discoveryExtension(spec),
        };
      }
      const server = await createX402Server({
        environment: c.x402Env,
        payToConfig: { type: 'address', evm: c.payTo },
        routes,
      });
      return paymentMiddlewareFromHTTPServer(server);
    }

    const { x402ResourceServer, HTTPFacilitatorClient } = await import('@x402/core/server');
    const { ExactEvmScheme } = await import('@x402/evm/exact/server');
    const { bazaarResourceServerExtension } = await import('@x402/extensions/bazaar');
    const { paymentMiddleware } = await import('@x402/express');
    const facilitator = new HTTPFacilitatorClient({ url: c.facilitatorUrl });
    const server = new x402ResourceServer(facilitator).register(c.network, new ExactEvmScheme());
    server.registerExtension(bazaarResourceServerExtension);
    // Probe the facilitator now so an outage shows up as a clean 503 from our gate
    // (with retries in the background) instead of an error from inside the middleware.
    await server.initialize();
    const routes = {};
    for (const [path, spec] of Object.entries(PAID)) {
      routes[`GET ${path}`] = {
        accepts: [{ scheme: 'exact', price, network: c.network, payTo: c.payTo }],
        description: spec.description,
        mimeType: 'application/json',
        extensions: await discoveryExtension(spec),
      };
    }
    return paymentMiddleware(routes, server);
  }

  async init() {
    if (this.config.paymentMode === 'disabled' || this.stopped) return false;
    try {
      this.middleware = await this.build();
      this.state = 'ready';
      this.lastError = null;
      this.failures = 0;
      this.log('info', `payments ready (${this.config.paymentMode}, ${this.config.network})`);
      return true;
    } catch (err) {
      this.failures++;
      this.state = 'error';
      this.lastError = String(err?.message ?? err).slice(0, 200);
      this.log('error', `payments init failed: ${this.lastError}`);
      const delay = Math.min(15_000 * 2 ** (this.failures - 1), 10 * 60_000);
      this.timer = setTimeout(() => this.init(), delay);
      this.timer.unref?.();
      return false;
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  // Express middleware guarding the paid paths only.
  gate() {
    return (req, res, next) => {
      if (!isPaidPath(req.path) || req.method !== 'GET') return next();
      const mw = this.middleware;
      if (!mw) {
        res.set('Retry-After', '60');
        return res.status(503).json({
          error: this.state === 'disabled' ? 'payments_not_configured' : 'payments_unavailable',
          message:
            this.state === 'disabled'
              ? 'This paid endpoint is not accepting payments yet. Try /v1/sample for the response shape.'
              : 'Payment processing is temporarily unavailable. You have not been charged.',
        });
      }
      const fail = (err) => {
        this.lastError = String(err?.message ?? err).slice(0, 200);
        this.log('error', `payment middleware error: ${this.lastError}`);
        if (res.headersSent) return;
        res.set('Retry-After', '30');
        res.status(503).json({
          error: 'payments_unavailable',
          message: 'Payment processing failed before the request ran. You have not been charged.',
        });
      };
      try {
        Promise.resolve(mw(req, res, (err) => (err ? fail(err) : next()))).catch(fail);
      } catch (err) {
        fail(err);
      }
    };
  }
}
