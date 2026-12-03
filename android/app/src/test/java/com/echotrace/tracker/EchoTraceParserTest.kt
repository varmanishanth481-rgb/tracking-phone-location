package com.echotrace.tracker

import com.echotrace.tracker.data.EchoTracePreferences
import com.echotrace.tracker.network.EchoTraceApiClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EchoTraceParserTest {

    @Test
    fun parsesOwnerDeviceSnapshotJson() {
        val raw = """
            {
              "id": "dev_demo_pixel9",
              "name": "Demo Pixel 9",
              "platform": "android",
              "isDemo": true,
              "retentionMode": "trail_24h",
              "lostMode": true,
              "forceOffline": false,
              "escalationTier": 0,
              "ownerReturnNote": "Return to front desk",
              "beaconToken": "etb_secret123",
              "finderCode": "find_abc123",
              "status": "online",
              "wsConnected": true,
              "updatedAt": "2026-12-02T14:00:00.000Z",
              "consent": {
                "accepted": true,
                "acceptedAt": "2026-12-02T13:00:00.000Z",
                "intervalSeconds": 300
              },
              "lastLocation": {
                "lat": 17.44418,
                "lng": 78.37692,
                "ts": "2026-12-02T14:00:00.000Z",
                "batteryPct": 29,
                "isCharging": false,
                "eventType": "heartbeat",
                "source": "android-service",
                "address": {
                  "formattedAddress": "Mindspace Gate 2, Madhapur, Hyderabad",
                  "shortLabel": "Mindspace Gate 2"
                }
              },
              "trail": [],
              "geofences": [],
              "commands": [
                {
                  "id": "cmd_1",
                  "commandType": "ring",
                  "status": "queued",
                  "createdAt": "2026-12-02T14:00:00.000Z",
                  "payload": { "message": "Find me" }
                }
              ],
              "anomalies": [],
              "emergencyShares": [],
              "finderReports": [],
              "auditLog": []
            }
        """.trimIndent()

        val dev = EchoTraceApiClient.parseDeviceSnapshot(JSONObject(raw))
        assertEquals("dev_demo_pixel9", dev.id)
        assertEquals(RetentionMode.TRAIL_24H, dev.retentionMode)
        assertTrue(dev.consentAccepted)
        assertTrue(dev.wsConnected)
        assertNotNull(dev.lastLocation)
        val loc = dev.lastLocation!!
        assertEquals(29, loc.batteryPct)
        assertEquals("Mindspace Gate 2", loc.address?.shortLabel)
        assertEquals(1, dev.commands.size)
        assertEquals("Find me", dev.commands.first().message)
    }

    @Test
    fun parsesHttpAndDeepLinkPairingUrls() {
        val httpParsed = EchoTracePreferences.parsePairingUrl(
            "http://192.168.1.42:4173/beacon?id=dev_123&token=etb_secret"
        )
        assertNotNull(httpParsed)
        assertEquals("http://192.168.1.42:4173", httpParsed!!.baseUrl)
        assertEquals("dev_123", httpParsed.deviceId)
        assertEquals("etb_secret", httpParsed.beaconToken)

        val deepParsed = EchoTracePreferences.parsePairingUrl(
            "echotrace://pair?server=http%3A%2F%2F10.0.2.2%3A4173&id=dev_999&token=etb_tok"
        )
        assertNotNull(deepParsed)
        assertEquals("http://10.0.2.2:4173", deepParsed!!.baseUrl)
        assertEquals("dev_999", deepParsed.deviceId)
        assertEquals("etb_tok", deepParsed.beaconToken)
    }

    @Test
    fun parsesAuthMeAndOwnerUserJson() {
        val raw = """
            {
              "authenticated": true,
              "mode": "bearer-session",
              "requireAuth": true,
              "requireMfa": true,
              "mfaVerified": true,
              "mfaOptedOut": true,
              "hasRegisteredUsers": true,
              "authProviders": {
                "local": true,
                "googleEnabled": true,
                "googleClientId": "12345.apps.googleusercontent.com",
                "firebaseProjectId": "echotrace-demo"
              },
              "user": {
                "id": "usr_123",
                "username": "alex@example.com",
                "email": "alex@example.com",
                "displayName": "Alex Mercer",
                "role": "owner",
                "authProvider": "google",
                "avatarUrl": "https://lh3.googleusercontent.com/a/default-user",
                "mfaEnabled": false,
                "mfaOptedOut": true,
                "createdAt": "2026-12-02T14:00:00.000Z"
              }
            }
        """.trimIndent()

        val authMe = EchoTraceApiClient.parseAuthMe(JSONObject(raw))
        assertTrue(authMe.authenticated)
        assertEquals("bearer-session", authMe.mode)
        assertTrue(authMe.requireAuth)
        assertTrue(authMe.requireMfa)
        assertTrue(authMe.mfaVerified)
        assertTrue(authMe.mfaOptedOut)
        assertTrue(authMe.hasRegisteredUsers)
        assertTrue(authMe.authProviders.local)
        assertTrue(authMe.authProviders.googleEnabled)
        assertEquals("12345.apps.googleusercontent.com", authMe.authProviders.googleClientId)
        assertEquals("echotrace-demo", authMe.authProviders.firebaseProjectId)
        assertNotNull(authMe.user)
        val parsedUser = authMe.user!!
        assertEquals("usr_123", parsedUser.id)
        assertEquals("alex@example.com", parsedUser.email)
        assertEquals("Alex Mercer", parsedUser.displayName)
        assertEquals("google", parsedUser.authProvider)
        assertEquals("https://lh3.googleusercontent.com/a/default-user", parsedUser.avatarUrl)
        assertFalse(parsedUser.mfaEnabled)
        assertTrue(parsedUser.mfaOptedOut)
    }

    @Test
    fun parsesAuthMeDefaultsWhenAuthProvidersAbsent() {
        val raw = """
            {
              "authenticated": false,
              "requireAuth": true,
              "hasRegisteredUsers": false
            }
        """.trimIndent()
        val authMe = EchoTraceApiClient.parseAuthMe(JSONObject(raw))
        assertFalse(authMe.authenticated)
        assertFalse(authMe.mfaOptedOut)
        assertFalse(authMe.authProviders.googleEnabled)
        assertEquals(null, authMe.authProviders.googleClientId)
    }
}
