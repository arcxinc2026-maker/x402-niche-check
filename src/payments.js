// x402 payment gate. Fails closed: if payments are not configured or the
// facilitator cannot be reached, the paid route answers 503 and nobody is charged.
// The x402 middleware settles only when the handler responds with a status < 400.

export const PAID_ROUTE = 'GET /v1/check';
export const PAID_PATH = '/v1/check';

const DESCRIPTION =
  'x402 niche check: describe a service you plan to sell to AI agents and get the existing ' +
  'x402 sellers, their prices, 30-day payers and calls, and a crowded/contested/open verdict.';

const OUTPUT_EXAMPLE = {
  query: 'solana token risk check',
  verdict: 'CROWDED',
  demand: 'PROVEN',
  summary: { matchedEndpoints: 41, sellers: 9, sellersWithTraction: 4, payers30dSum: 3120 },
  matches: [
    {
      resource: 'https://example.com/v1/token-risk',
      priceUsd: 0.02,
      calls30d: 11000,
      payers30d: 2236,
      callsPerPayer: 4.92,
      flags: ['traction', 'repeat_use'],
    },
  ],
};

async function discoveryExtension() {
  const { declareDiscoveryExtension } = await import('@x402/extensions/bazaar');
  return declareDiscoveryExtension({
    input: { q: 'solana token risk check', limit: 15 },
    inputSchema: {
      properties: {
        q: { type: 'string', description: 'Plain-language description of the planned service (3-300 chars).' },
        limit: { type: 'integer', description: 'Matches to return, 1-50. Default 15.' },
      },
      required: ['q'],
    },
    output: { example: OUTPUT_EXAMPLE },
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
      lastError: this.lastError,
    };
  }

  async build() {
    const c = this.config;
    const price = `$${c.priceUsd}`;
    const extensions = await discoveryExtension();

    if (c.paymentMode === 'cdp') {
      const { createX402Server } = await import('@coinbase/cdp-sdk/x402');
      const { paymentMiddlewareFromHTTPServer } = await import('@x402/express');
      const server = await createX402Server({
        environment: c.x402Env,
        payToConfig: { type: 'address', evm: c.payTo },
        routes: {
          [PAID_ROUTE]: { price, description: DESCRIPTION, networks: [c.network], extensions },
        },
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
    const routes = {
      [PAID_ROUTE]: {
        accepts: [{ scheme: 'exact', price, network: c.network, payTo: c.payTo }],
        description: DESCRIPTION,
        mimeType: 'application/json',
        extensions,
      },
    };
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

  // Express middleware guarding the paid path only.
  gate() {
    return (req, res, next) => {
      if (req.path !== PAID_PATH || req.method !== 'GET') return next();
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
