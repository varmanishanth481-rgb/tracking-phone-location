import { createAppServer, ServerMetrics } from './app.mjs';
import { PROJECT_ROOT, loadConfig, loadEnvFiles } from './config.mjs';
import { generateToken } from './security.mjs';
import { RecoveryVaultStore } from './store.mjs';

loadEnvFiles({ rootDir: PROJECT_ROOT });

const cfg = loadConfig(process.env);
const ownerKey = cfg.ownerKey || generateToken('own_');
const metrics = new ServerMetrics();

const store = await RecoveryVaultStore.create({
  dbFile: cfg.dbFile,
  keyFile: cfg.keyFile,
  masterKeySecret: cfg.masterKeySecret,
  legacyVaultFile: cfg.legacyVaultFile,
  autoSeed: true,
  allowLocalWebhooks: cfg.allowLocalWebhooks,
  metrics
});

const { server, closeAll } = createAppServer({
  store,
  webDir: cfg.webDir,
  dataDir: cfg.dataDir,
  ownerKey,
  sessionSecret: cfg.sessionSecret,
  requireAuth: cfg.requireAuth,
  requireMfa: cfg.requireMfa,
  googleClientIds: cfg.googleClientIds,
  firebaseProjectId: cfg.firebaseProjectId,
  firebaseConfig: cfg.firebaseConfig,
  googleTrustsMfa: cfg.googleTrustsMfa,
  watchdogIntervalMs: cfg.watchdogIntervalMs,
  geocodeOptions: cfg.offlineOnlyGeocode ? { offlineOnly: true } : {},
  corsOrigins: cfg.corsOrigins,
  metrics
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signal}. Closing WebSockets, HTTP server, and SQLite WAL vault cleanly...`);
  closeAll().finally(() => {
    store.db.close();
    process.exit(0);
  });
  setTimeout(() => {
    store.db.close();
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

server.listen(cfg.port, cfg.host, () => {
  const dbStats = store.db.getStats();
  console.log(`\nEchoTrace Recovery Command Center v3 (SQLite WAL + AES-256-GCM + RFC-6455 WebSockets) running at:`);
  console.log(`  Local Dashboard : http://127.0.0.1:${cfg.port}`);
  console.log(`  Mobile Beacon   : http://127.0.0.1:${cfg.port}/beacon`);
  console.log(`  SQLite Vault    : ${cfg.dbFile} (${dbStats.journalMode})`);
  console.log(`  Owner Key (LAN) : ${cfg.ownerKey ? '[configured via OWNER_KEY env]' : ownerKey}`);
  if (!cfg.masterKeySecret || !cfg.sessionSecret) {
    console.log(`  Notice: Using local key fallback. Run "npm run vault:key" to store ECHOTRACE_VAULT_KEY & SESSION_SECRET in .env.`);
  }
  if (cfg.host === '127.0.0.1') {
    console.log(`  Tip: To pair a real phone on the same Wi-Fi, run with HOST=0.0.0.0\n`);
  }
});
