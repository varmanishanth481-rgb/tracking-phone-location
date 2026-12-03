# EchoTrace — Consent-First Lost Phone Recovery Suite (v3)

A complete, privacy-enforced personal lost-device recovery platform featuring an **AES-256-GCM Encrypted SQLite WAL Vault**, **Pure-Node RFC-6455 WebSocket Hub**, **2D Alpha-Beta/Kalman Spatial Intelligence**, **Emergency Responder Scoped Shares**, **Durable Outbox Webhooks**, **Lock-Screen QR "Good Samaritan" Cards**, **Production Android Kotlin Modules**, and **Firebase Firestore Security Rules**.

---

## Architecture & Capabilities

1. **Pure-Node RFC-6455 WebSocket Hub ([ws.mjs](server/ws.mjs))**
   - Native HTTP `'upgrade'` handling for `/ws/owner`, `/ws/beacon`, and `/ws/watch` with frame masking, fragment reassembly, and heartbeat ping/pong.
   - Delivers remote commands (`ring`, `high_freq_sos`, `normal_mode`, `lock_message`, `request_checkin`) to connected beacons immediately and processes live ACKs.
2. **Spatial Intelligence Engine ([intelligence.mjs](server/intelligence.mjs))**
   - 2D Alpha-Beta (Kalman-lite) position & velocity filter in a local ENU tangent plane that rejects extreme GPS teleport spikes (`> 120 m/s`).
   - Dwell-time hotspot clustering (`detectDwellHotspots`) identifying extended stop anchors.
   - Multi-tier dead-reckoning probability cones (`50%` 5-min, `80%` 10-min, `95%` 15-min).
3. **Multi-User Auth & Emergency Responder Shares ([auth.mjs](server/auth.mjs), [watch.html](web/watch.html), [watch.js](web/js/watch.js))**
   - Enforced `scrypt` username/email accounts + HMAC-SHA256 signed `HttpOnly` sessions (`/api/auth/register`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/me`, default `REQUIRE_AUTH=true`, opt-out `REQUIRE_AUTH=false`) with Sign Up / Sign In gates on both Web Dashboard and Android App and strict per-user device isolation.
   - Expiring, revocable, optionally PIN-protected Emergency Responder live watch links (`/watch/:shareToken`) strictly scoped to a single device.
4. **Encrypted SQLite WAL Vault & Key Lifecycle ([db.mjs](server/db.mjs), [crypto-vault.mjs](server/crypto-vault.mjs), [store.mjs](server/store.mjs))**
   - Built on Node.js `node:sqlite` (`WAL` mode, foreign keys, schema migrations v1→v2, online `backup()` snapshots).
   - AES-256-GCM authenticated encryption-at-rest for coordinates, addresses, beacon previews, finder notes, and webhook credentials—plus live atomic **Master Key Re-Keying** (`POST /api/owner/vault/rekey`) and a **SHA-256 Hash-Chained Audit Log** (`GET /api/owner/devices/:id/audit/verify`).
5. **Batch Sync, Safe-Zone Geofences & Anomaly Detection ([analyzer.mjs](server/analyzer.mjs))**
   - Offline buffered batch ingestion (`POST /api/beacon/:id/pings/batch`, up to 50 chronological fixes in one transaction).
   - Safe-Zone boundary breach detection (`geofence_exit`), critical battery SOS (`low_battery_sos`), and teleport spoof detection (`teleport_anomaly`).
6. **Watchdog, Tier-2 Escalation & Reliable Outbox Webhooks ([watchdog.mjs](server/watchdog.mjs))**
   - Background watchdog sweeps for missed heartbeats, auto-escalates silent devices (`Tier 2: Lost Mode`), prunes 24h TTL trails, and retries failed HMAC-signed webhooks (`webhook_deliveries`) with exponential backoff + dead-lettering.
7. **Multi-Format Exports & Observability ([geo.mjs](server/geo.mjs), [app.mjs](server/app.mjs))**
   - Export trails in **GDPR JSON**, **GeoJSON**, **GPX 1.1**, or formula-safe **CSV** (`?format=json|geojson|gpx|csv`).
   - Filtered trail queries (`GET /api/owner/devices/:id/trail`) and OpenMetrics/Prometheus scraping (`GET /api/owner/metrics/prometheus`).

---

## Quick Start

Requirements: **Node.js >= 22.13** (verified on Node v24.19.0; zero external npm packages required).

```bash
npm start
```

Open **<http://127.0.0.1:4173>** in your browser.

Run the full automated unit & integration test suite:

```bash
npm test
```

Compile the frontend into the static `dist/` directory:

```bash
npm run build
```

Serve the compiled static output directory locally with the Node backend:

```bash
WEB_DIR=dist npm start
```

GitHub Pages deploys directly from `dist/` via `.github/workflows/deploy-pages.yml` (`actions/upload-pages-artifact` -> `path: ./dist`). In GitHub repository **Settings → Pages**, ensure **Build and deployment → Source** is set to **GitHub Actions**.

- **Static Preview Mode (default on `*.github.io`)**: Runs completely in-browser via `localStorage` across Dashboard, Mobile Beacon, Finder Portal, and Emergency Responder Watch with zero backend 404 errors.
- **Connected Live Backend Mode**: Set the repository variable `ECHOTRACE_API_URL` (or build with `API_BASE_URL=https://your-server.example.com npm run build`, or open with `?api=https://your-server.example.com`) and configure `CORS_ORIGINS=https://varmanishanth481-rgb.github.io` on the Node backend.
- **Vault Master Passphrase (`.env`)**: Run `npm run vault:key` (or copy `.env.example` to `.env`) to generate a 256-bit `ECHOTRACE_VAULT_KEY` and `SESSION_SECRET` and re-key any existing local `data/echotrace.db` rows automatically.
