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
3. **Multi-Tenant Auth, Mandatory TOTP MFA & RBAC ([auth.mjs](server/auth.mjs), [mfa.mjs](server/mfa.mjs), [rbac.mjs](server/rbac.mjs), [ARCHITECTURE.md](docs/ARCHITECTURE.md))**
   - Enforced `scrypt` username/email sign-up + mandatory **RFC 6238 TOTP Multi-Factor Authentication** (with step anti-replay + 8 single-use backup recovery codes, `/api/auth/register`, `/api/auth/login`, `/api/auth/mfa/verify`, `/api/auth/switch-tenant`, default `REQUIRE_AUTH=true`, `REQUIRE_MFA=true`).
   - Strict multi-tenant isolation (`tenants`, `tenant_memberships`) with least-privilege RBAC (`tenant_admin`, `recovery_operator`, `device_owner`, `auditor`, `viewer`) across REST, SSE, WebSockets, and Cloud Firestore Security Rules.
   - Expiring, revocable, optionally PIN-protected Emergency Responder live watch links (`/watch/:shareToken`) strictly scoped to a single device.
4. **Individual Encrypted Personal Vaults & Sealed-Box Public Reporting ([db.mjs](server/db.mjs), [crypto-vault.mjs](server/crypto-vault.mjs), [store.mjs](server/store.mjs), [report.html](web/report.html))**
   - Built on Node.js `node:sqlite` (`WAL` mode, foreign keys, schema migrations v1→v4, online `backup()` snapshots).
   - **Per-User Individual Vaults (`user_vaults`)**: Every user gets a dedicated 256-bit DEK (wrapped via HKDF-SHA256 per-user KEK) and an **X25519 asymmetric keypair**. Personal PII, emergency contacts, recovery proofs (`/api/vault/*`), and coordinates use AES-256-GCM bound via `tenantId|userId|vaultId|scope` AAD—strictly inaccessible pre-MFA or to other tenant members.
   - **Zero-PII Public Lost Device Reporting (`/report`, `/api/public/*`)**: Unauthenticated Good Samaritans can report found devices or browse explicitly published zero-PII alerts using HMAC-SHA256 blind tag lookups (zero enumeration oracle) and ephemeral X25519 sealed-box encryption (`sealed:v2:`) directly into the owner's individual vault.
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
