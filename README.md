# x402 Niche Check

A pay-per-call service for AI agents, sold over the [x402](https://x402.org) payment protocol.

**What it answers:** "I plan to sell *this* to agents. How crowded is it?"
Send a plain-language description. Get back the existing x402 sellers that match, their
prices, 30-day paying wallets and calls, and a rule-based verdict.

Deterministic. No model calls. Data comes from the public Coinbase x402 discovery catalog,
refreshed every 6 hours.

## Endpoints

| Path | Cost | Purpose |
|---|---|---|
| `GET /v1/check?q=<description>&limit=<1-50>` | $0.01 USDC per **successful** call | The niche check |
| `GET /v1/sample` | free | Sample response for a fixed query |
| `GET /health` | free | Catalog age, payment state, thresholds |
| `GET /openapi.json`, `GET /llms.txt` | free | Machine-readable docs |

## Verdicts

| Verdict | Rule (applied in order) |
|---|---|
| `NO_COMPARABLE_LISTING` | Nothing matched. Not evidence of demand. |
| `SUPPLY_WITHOUT_DEMAND` | Listings exist, but no seller has an endpoint with 5+ paying wallets in 30 days |
| `CONTESTED` | 1 or 2 sellers have such an endpoint |
| `CROWDED_BUT_TINY` | 3 or more do, but estimated 30-day spend across matches is under $1,000 |
| `CROWDED` | 3 or more do, and estimated 30-day spend is $1,000 or more |

The $1,000 line is a policy choice, not a measured cutoff. Thresholds are returned in every
response. A separate `demand` field (PROVEN / WEAK / NONE) reports buyer activity on its own.

Measured fields (price, calls, payers) come straight from the catalog. Derived fields
(calls per payer, flags, verdict, estimated spend) are labelled as derived. A price that
cannot be read with confidence is returned as `null`, never guessed.

## Safety properties

- **Charged only on HTTP 200.** Invalid input (400) and outages (503) are never settled.
- **Fails closed.** No wallet or no facilitator means the paid route returns 503, not free data.
- **Never serves half a catalog.** A partial or suspiciously shrunken download is rejected
  and the last good snapshot keeps serving, flagged `stale` when old; after 72 hours it stops.
- **Self-healing.** Catalog and payment set-up retry in the background with backoff.
- **Bounded.** Rate limits, input limits, request timeouts, fixed upstream URLs only.

## Run

```bash
npm ci
npm test         # 44 tests, including a full paid x402 round trip against a mock facilitator
npm start
```

Configuration is by environment variable; see `.env.example`.

## Going live

1. Set `X402_PAY_TO` to the wallet that should receive USDC. This alone enables **test
   network** payments (Base Sepolia).
2. For real payments set `X402_ENV=production` plus `CDP_API_KEY_ID` and
   `CDP_API_KEY_SECRET` from a Coinbase Developer Platform account. Using the Coinbase
   facilitator also lists the service in the Bazaar catalog after its first paid call.
