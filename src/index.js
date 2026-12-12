import { loadConfig } from './config.js';
import { Catalog } from './catalog.js';
import { Payments } from './payments.js';
import { createApp } from './app.js';

const log = (level, msg) => {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg });
  (level === 'error' ? console.error : console.log)(line);
};

const config = loadConfig();
for (const p of config.problems) log('warn', `config: ${p}`);

const catalog = new Catalog({
  urls: config.catalogUrls,
  pageSize: config.pageSize,
  timeoutMs: config.fetchTimeoutMs,
  refreshMs: config.refreshMs,
  maxStaleMs: config.maxStaleMs,
  maxItems: config.maxItems,
  cacheFile: config.cacheFile,
  cacheEnabled: config.cacheEnabled,
  logger: log,
});
const payments = new Payments(config, log);
const app = createApp({ config, catalog, payments, logger: log });

const server = app.listen(config.port, () => {
  log('info', `listening on ${config.port}; payments=${config.paymentMode}; env=${config.x402Env}`);
});
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 65_000;

catalog.start().catch((e) => log('error', `catalog start: ${e?.message}`));
payments.init().catch((e) => log('error', `payments init: ${e?.message}`));

process.on('unhandledRejection', (e) => log('error', `unhandledRejection: ${e?.stack ?? e}`));
process.on('uncaughtException', (e) => log('error', `uncaughtException: ${e?.stack ?? e}`));

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  log('info', `${signal}: shutting down`);
  catalog.stop();
  payments.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
