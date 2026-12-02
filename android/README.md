# EchoTrace Native Android App

A full-featured Jetpack Compose + Material 3 Android application built from the EchoTrace Recovery Suite (`server/`, `web/`, `firebase/`, and `android/`).

## Capabilities

1. **Beacon Guard (`BeaconGuardScreen.kt`, `LocationTrackerService.kt`, `BatteryGuardReceiver.kt`)**
   - Explicit consent gate (`ConsentManager.kt`) before any GPS fix is ever collected or transmitted.
   - Foreground service with persistent notification, Stop Sharing button, balanced 5-min GPS updates (`PRIORITY_BALANCED_POWER_ACCURACY`), and dynamic 30s High-Frequency SOS mode (`PRIORITY_HIGH_ACCURACY`).
   - Last-Gasp Battery SOS triggered on `ACTION_BATTERY_LOW` or manually.
   - Offline fix buffer (`OfflinePingQueue.kt`, up to 50 points) that syncs atomically to `POST /api/beacon/:id/pings/batch` when connectivity returns.
   - Real-time RFC-6455 WebSocket listener (`/ws/beacon`) + polling fallback for owner remote commands (`ring` alarm tone/vibration, `high_freq_sos`, `normal_mode`, `lock_message`, `request_checkin`).
   - Optional Firebase Auth + Firestore mirroring (`users/{uid}/consent/status`, `last_location/current`, `trail_24h`).

2. **Owner Command Center & Radar (`OwnerRadarScreen.kt`)**
   - Live `/ws/owner` stream, multi-device switcher, device vault registration, and one-tap pairing.
   - Native Tactical Recovery Radar Canvas plotting breadcrumbs, Safe-Zone geofences, dead-reckoning search cones, probability tiers, and Good Samaritan drop-off pins.
   - Remote command dispatcher, Geofence manager, Field Scenario Simulator, Emergency Responder `/watch/:token` share creator & viewer, and live Firestore REST reader.

3. **Lock-Screen QR & Finder Portal (`QrFinderScreen.kt`, `QrCodeRenderer.kt`)**
   - ISO-18004 QR code card for `/found/:finderCode` with custom lock-screen return instructions.
   - One-tap **Export Lock-Screen Card PNG** (`1080x1920`) ready to share or set as a lock-screen wallpaper.
   - Finder Drop-Off Inbox + in-app Good Samaritan submission form.

4. **Privacy, GDPR Vault & Find My Readiness (`PrivacyTriageScreen.kt`, `RecoveryDataManager.kt`)**
   - Retention policy switcher (`trail_24h` vs `current_only`), GDPR JSON / GeoJSON / GPX 1.1 / CSV exports via Android Share Sheet, beacon token rotation, AES-256 vault re-keying, SQLite backup, SHA-256 audit hash-chain verifier, and hard history erasure.
   - Persistent 6-step Android Find My Device readiness checklist.

## Build & Run

```powershell
cd android
.\gradlew.bat testDebugUnitTest assembleDebug
```

Debug APK output:
`android/app/build/outputs/apk/debug/app-debug.apk`

To install onto a connected Android device/emulator:

```powershell
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

### Connecting to Your Local EchoTrace Server

- **Android Emulator**: Default server URL `http://10.0.2.2:4173` maps to `127.0.0.1:4173` on your host PC. Start the server with `npm start`.
- **Physical Android Phone (Wi-Fi)**: Start the server with `HOST=0.0.0.0 npm start`, then enter `http://<YOUR_PC_LAN_IP>:4173` (or paste the `/beacon?id=...&token=...` link from the Web Dashboard).
- **Optional Firebase Sync**: Place your `google-services.json` inside `android/app/` and deploy `../firebase/firestore.rules`. The Gradle build detects `google-services.json` automatically.
