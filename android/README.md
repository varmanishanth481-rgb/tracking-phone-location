# EchoTrace Android Kotlin Module

This directory contains a production-oriented Android implementation upgrading the personal Last-Location Tracker pattern with explicit consent gating, visible foreground notifications, Android `Geocoder` reverse-geocoding, `BatteryGuardReceiver` Last-Gasp SOS, and GDPR/CCPA export & erase helpers.

## Files

- `AndroidManifest.xml` — Foreground location & notification permissions + `LocationTrackerService` + `BatteryGuardReceiver`.
- `build.gradle.kts` — Hilt, Google Play Services Location, Firebase Auth & Firestore BoM dependencies.
- `ConsentManager.kt` — Requires explicit opt-in (`consent_accepted`) before starting tracking and mirrors consent status to `users/{uid}/consent/status`.
- `LocationTrackerService.kt` — `@AndroidEntryPoint` foreground service publishing balanced 5-minute fixes to `users/{uid}/last_location/current` (and optional `trail_24h` subcollection) plus optional self-hosted EchoTrace dashboard webhook (`x-beacon-token`).
- `BatteryGuardReceiver.kt` — Listens for `ACTION_BATTERY_LOW` and triggers one high-accuracy `last_gasp_sos` snapshot if consent is active.
- `RecoveryDataManager.kt` — Implements GDPR/CCPA JSON export and batch deletion of Firestore location data.

## Integration Notes

1. Create a Firebase project, enable **Firebase Authentication**, create a **Cloud Firestore** database, and deploy `../firebase/firestore.rules`.
2. Add `google-services.json` to your Android app module (`app/`).
3. Before starting `LocationTrackerService`, call `consentManager.grantConsent(RetentionMode.TRAIL_24H)` only after showing an explicit opt-in dialog to the device owner.
4. Optionally store `webhook_ping_url` (e.g., `http://<LAN-IP>:4173/api/beacon/<deviceId>/ping`) and `beacon_token` in `echotrace_webhook_prefs` to stream native Android fixes straight into your local EchoTrace Command Center.
