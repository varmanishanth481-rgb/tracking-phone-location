# EchoTrace — Secure, Scalable Multi-Tenant Public Recovery Architecture

## 1. Architectural Goals & Security Guarantees

EchoTrace is designed as a **zero-trust, multi-tenant, privacy-preserving public device recovery platform** supporting personal users, multi-user households/organizations, field beacons, and anonymous Good Samaritan public reporting.

Core invariants enforced across the API layer, storage engine, cryptographic vaults, real-time hubs, and Cloud Firestore rules:

1. **Multi-Tenant Isolation**: Every workspace (`personal` or `organization`) has a hard `tenant_id` boundary across SQLite/Postgres records, WebSocket/SSE fan-out channels, Firestore paths, and AES-GCM Additional Authenticated Data (AAD).
2. **Role-Based Access Control (RBAC)**: Strict least-privilege tenant roles (`tenant_admin`, `recovery_operator`, `device_owner`, `auditor`, `viewer`) enforced on every route and command.
3. **Standard Sign-Up + Mandatory Multi-Factor Authentication (MFA)**: Personal vaults and authenticated tenant resources require verified **RFC 6238 TOTP** (with anti-replay step tracking) or single-use **scrypt-hashed backup recovery codes**. Pre-MFA sessions are strictly denied (`403 MFA_REQUIRED`).
4. **Individual Encrypted Personal Vaults**: Every registered user owns an isolated **256-bit AES-256-GCM Vault Data Encryption Key (DEK)** plus an **X25519 asymmetric keypair**. Personal PII, emergency contacts, recovery serial proofs, and private device telemetry are cryptographically bound to `tenantId | userId | vaultId | recordScope` via GCM AAD. Even `tenant_admin` or `auditor` accounts **cannot** decrypt another member's personal vault.
5. **Zero-PII Public Lost Device Reporting**: Unauthenticated members of the public can report found devices or inspect explicitly published lost alerts without **ever** exposing user identities, tenant metadata, exact locations, or account existence (zero enumeration oracle). Matched reports are **asymmetrically sealed (`X25519` + `HKDF-SHA256` + `AES-256-GCM`)** directly to the owner's vault public key while the owner is offline.

---

## 2. High-Level System Architecture

```mermaid
flowchart TB
    subgraph Public["Public & Field Edge (Unauthenticated / Beacon)"]
        Finder["Good Samaritan Browser (/found/:code, /report)"]
        Beacon["Mobile Beacon (Android Kotlin / Web /ws/beacon)"]
    end

    subgraph Edge["Stateless API & Real-Time Gateway"]
        Auth["Auth & TOTP MFA Gate (Scrypt + HMAC-SHA256 + RFC 6238)"]
        RBAC["Tenant & RBAC Policy Guard"]
        Rate["Sliding/Fixed Window Rate Limiters"]
        PubIntake["Zero-PII Public Reporting & Blind HMAC Matcher"]
        WSHub["Tenant-Scoped RFC-6455 WebSocket & SSE Hub"]
    end

    subgraph Crypto["Individual Cryptographic Vault Engine"]
        Master["Root KEK / KMS Secret"]
        HKDF["HKDF-SHA256 Per-User KEK"]
        DEK["Per-User 256-bit Vault DEK (AES-256-GCM + AAD)"]
        X25519["Per-User X25519 Sealed-Box Keypair"]
    end

    subgraph Data["Tenant-Partitioned Data Stores"]
        DB["SQLite WAL / Partitioned PostgreSQL (tenant_id, owner_uid)"]
        FS["Cloud Firestore (/tenants/{tenantId}/..., /users/{uid}/vault/...)"]
        Outbox["Durable HMAC-Signed Webhook Outbox"]
    end

    Finder -->|Rate-Limited HTTPS| Rate --> PubIntake
    PubIntake -->|Blind HMAC-SHA256 Lookup| DB
    PubIntake -->|Ephemeral X25519 Sealed Box| X25519
    Beacon -->|x-beacon-token + Consent Check| Rate --> WSHub
    WSHub -->|Tenant + Owner Scoped Broadcast| Auth
    Auth -->|mfaVerified=true| RBAC --> DB
    Master --> HKDF --> DEK --> DB
    DEK --> X25519
    DB --> Outbox
    FS -.->|Mirrored Rules Enforcement| RBAC
```

---

## 3. Multi-Tenant Data Isolation & RBAC Matrix

### 3.1 Tenant Topology

- **Personal Tenant (`tier: 'personal'`)**: Auto-provisioned upon sign-up. The registering user is assigned `tenant_admin` within their private tenant, isolating all devices, trails, shares, and audit chains.
- **Organization / Family Tenant (`tier: 'organization'`)**: Supports multiple members across distinct roles. Users may hold memberships in multiple tenants and switch active workspace context via `POST /api/auth/switch-tenant`, issuing a freshly signed session token bound to `(userId, tenantId, role, mfaVerified)`.

### 3.2 RBAC Role & Permission Matrix

| Capability / Permission | `tenant_admin` | `recovery_operator` | `device_owner` | `auditor` | `viewer` |
| --- | :---: | :---: | :---: | :---: | :---: |
| Manage tenant settings (`tenant:manage`) | Yes | No | No | No | No |
| Invite / assign / remove members (`members:manage`) | Yes | No | No | No | No |
| Read all tenant devices (`devices:read`) | Yes | Yes | Own only | Yes | Yes |
| Create / update / configure devices (`devices:write`) | Yes | Yes | Own only | No | No |
| Dispatch remote commands (`devices:command`) | Yes | Yes | Own only | No | No |
| Erase / delete devices (`devices:erase`) | Yes | No | Own only | No | No |
| Manage emergency responder shares (`shares:manage`) | Yes | Yes | Own only | No | No |
| Read & verify hash-chained audits (`audit:read`) | Yes | Yes | Own only | Yes | No |
| Triage finder & public reports (`reports:triage`) | Yes | Yes | Own only | No | No |
| Rotate tenant / system keys (`vault:rekey`) | Yes | No | No | No | No |
| **Read / decrypt another user's Personal Vault** | **NO** | **NO** | **Own MFA only** | **NO** | **NO** |

---

## 4. Authentication & Mandatory MFA Flow

```mermaid
sequenceDiagram
    actor User
    participant Client as Web / Android Client
    participant API as EchoTrace API
    participant Vault as Individual Vault Store

    Note over User,Vault: Standard Sign-Up + TOTP Enrollment
    User->>Client: Submit username/email, password, optional workspace
    Client->>API: POST /api/auth/register
    API->>Vault: Create User + Personal Tenant + Individual DEK & X25519 Keypair
    API->>API: Provision TOTP Secret (otpauth://) + 8 Backup Codes (scrypt)
    API-->>Client: 201 { mfaRequired: true, mfaToken (enroll), mfaSetup }
    Note over Client,API: Pre-MFA token blocked (403 MFA_REQUIRED) on /api/vault/* and /api/owner/*
    User->>Client: Enter 6-digit TOTP code from authenticator
    Client->>API: POST /api/auth/mfa/verify { mfaToken, code }
    API-->>Client: 200 { mfaVerified: true, sessionToken, HttpOnly Cookie }

    Note over User,Vault: Standard Sign-In + MFA Challenge
    User->>Client: Submit identifier + password
    Client->>API: POST /api/auth/login
    API-->>Client: 200 { mfaRequired: true, mfaToken (challenge) }
    User->>Client: Enter TOTP or single-use backup recovery code
    Client->>API: POST /api/auth/mfa/verify { mfaToken, code }
    API-->>Client: 200 { mfaVerified: true, sessionToken, HttpOnly Cookie }
    Client->>API: GET /api/vault (with verified MFA session)
    API->>Vault: Unwrap user DEK via HKDF(Master, tenantId:userId) & decrypt with AAD
    Vault-->>Client: 200 Decrypted Personal Recovery Profile & Vault Entries
```

Security controls on authentication & MFA:
- Passwords and backup recovery codes hashed with salted **scrypt** (`64`-byte derived key) and verified via `crypto.timingSafeEqual`.
- **TOTP Anti-Replay**: Tracks `last_used_step` per user in `user_mfa` so a valid 30-second TOTP token can never be replayed twice.
- **Session Claims**: Signed HMAC-SHA256 tokens embed `uid`, `tid` (active tenant), `role`, `mfaVerified: true`, `iat`, and `exp`.

---

## 5. Individual Cryptographic Vault Architecture

### 5.1 Key Hierarchy

1. **Root Master Key (`KEK_root`)**: 256-bit key loaded from `ECHOTRACE_VAULT_KEY` / HSM / KMS.
2. **Per-User KEK (`KEK_user`)**: Derived dynamically using **HKDF-SHA256**:
   - `IKM = KEK_root`
   - `Salt = "${tenantId}:${userId}:v${keyVersion}"`
   - `Info = "echotrace-individual-vault-kek-v2"`
3. **Individual User Vault DEK (`DEK_user`)**: Unique random 256-bit AES key generated per user, wrapped at rest with `KEK_user` via AES-256-GCM (`AAD = "vault-dek|${vaultId}|${userId}|v${keyVersion}"`).
4. **Individual Asymmetric Keypair (`X25519`)**: Generated per user vault (`x25519_public_key` stored in SPKI DER; `x25519_private_key_wrapped` encrypted with `DEK_user`).

### 5.2 Encryption Formats & Cryptographic Binding

- **Personal Vault Envelopes (`uv1:`)**: Encrypted with `DEK_user` using AES-256-GCM (12-byte random IV, 16-byte auth tag) and strict **AAD**:
  `AAD = "${tenantId}|${userId}|${vaultId}|${recordScope}"`
  Copying ciphertext across users, tenants, or record types fails GCM tag authentication immediately.
- **Sealed Public / Asynchronous Envelopes (`sealed:v2:`)**: Used when an anonymous finder or public report targets a registered user whose private vault is locked:
  1. Generate ephemeral `X25519` keypair `(ephPub, ephPriv)`.
  2. Compute ECDH shared secret `SS = X25519(ephPriv, ownerPublicKey)`.
  3. Derive 256-bit key via `HKDF-SHA256(SS, salt=vaultId, info="echotrace-sealed-box-v2")`.
  4. Encrypt payload via AES-256-GCM (`AAD = "sealed|${vaultId}|${recordScope}"`).
  5. Store `sealed:v2:${ephPub}:${iv}:${tag}:${ciphertext}`. Only the owner's individual vault private key can unseal it.

---

## 6. Privacy-Preserving Public Lost Device Reporting

```mermaid
flowchart LR
    Pub["Public Reporter (Unauthenticated)"] -->|POST /api/public/reports| Gate["Rate Limiter & Sanitizer"]
    Gate -->|Normalize identifier| Blind["HMAC-SHA256 Blind Tag Lookup"]
    Blind -->|Match Found| Seal["Seal with Owner X25519 Public Key (sealed:v2:)"]
    Blind -->|No Match| Escrow["Encrypt into Public Intake Escrow (v1:)"]
    Seal --> Inbox["Owner Device Finder Inbox (Owner Unseals Post-MFA)"]
    Seal --> Generic["Identical Non-Enumerating Receipt { trackingCode, claimSecret }"]
    Escrow --> Generic
```

Privacy guarantees for public reporting:
- **Zero Enumeration Oracle**: `POST /api/public/reports` returns the exact same generic response structure whether a serial/IMEI/recovery tag matched an existing device or entered encrypted escrow. Attackers cannot probe whether a device serial or user exists in the system.
- **Blind Tag Indexing**: Registered recovery tags (e.g. serial number, IMEI, Bluetooth tag ID) are stored as salted **HMAC-SHA256 blind hashes** (`device_recovery_tags.tag_hash`) rather than queryable plaintext.
- **Zero-PII Public Lost Alerts (`GET /api/public/alerts`)**: Owners can explicitly opt in to publish a sanitized lost device card showing **only** device category/label, coarse neighborhood/city, safe return instructions, and an opaque finder portal code—never `uid`, `tenantId`, email, phone, or exact GPS coordinates.

---

## 7. Horizontal Scalability Blueprint

For multi-region production deployment beyond single-node SQLite WAL:
- **Stateless Compute Tier**: Any API node can verify HMAC/JWT session claims, derive `KEK_user` from KMS/HSM root material, and serve requests without sticky sessions.
- **Database Sharding & RLS**: Partition relational tables (`devices`, `location_points`, `finder_reports`, `audit_logs`, `public_lost_reports`) by `tenant_id` (PostgreSQL Row-Level Security policies matching `current_setting('app.tenant_id')` and `app.user_id`), and offload cold location trails to time-partitioned tables with 24h TTL retention.
- **Real-Time Pub/Sub Fan-Out**: Replace the in-process `WebSocketHub` / `sseClients` map with a Redis Pub/Sub or Cloud Pub/Sub channel keyed by `tenant:${tenantId}:owner:${ownerUid}` and `watch:${deviceId}`.
- **Key Management**: Replace local `.vault.key` root KEK with Cloud KMS / AWS KMS / HashiCorp Vault envelope wrapping for `KEK_root` while keeping per-user `DEK_user` and `X25519` sealed-box semantics unchanged.
