package com.echotrace.tracker

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

enum class RetentionMode(val wireValue: String) {
    CURRENT_ONLY("current_only"),
    TRAIL_24H("trail_24h");

    companion object {
        fun fromWire(raw: String?): RetentionMode {
            return if (raw == CURRENT_ONLY.wireValue) CURRENT_ONLY else TRAIL_24H
        }
    }
}

/**
 * Enforces explicit, revocable user consent prior to starting foreground location tracking.
 * Mirrors consent state to Firebase Firestore whenever Firebase is configured & signed in.
 */
@Singleton
class ConsentManager @Inject constructor(
    @param:ApplicationContext private val context: Context
) {
    private val prefs = context.getSharedPreferences("echotrace_consent_prefs", Context.MODE_PRIVATE)

    fun hasExplicitConsent(): Boolean = prefs.getBoolean(KEY_ACCEPTED, false)

    fun getRetentionMode(): RetentionMode {
        return RetentionMode.fromWire(prefs.getString(KEY_RETENTION, RetentionMode.TRAIL_24H.wireValue))
    }

    fun getIntervalSeconds(): Int = prefs.getInt(KEY_INTERVAL_SECONDS, 300).coerceIn(30, 3600)

    fun setIntervalSeconds(seconds: Int) {
        prefs.edit().putInt(KEY_INTERVAL_SECONDS, seconds.coerceIn(30, 3600)).apply()
    }

    fun setRetentionMode(retentionMode: RetentionMode) {
        prefs.edit().putString(KEY_RETENTION, retentionMode.wireValue).apply()
    }

    fun getAcceptedTimestampMs(): Long = prefs.getLong(KEY_ACCEPTED_AT_MS, 0L)

    fun getRevokedTimestampMs(): Long = prefs.getLong(KEY_REVOKED_AT_MS, 0L)

    fun isFirebaseConfigured(): Boolean = runCatching {
        FirebaseApp.getApps(context).isNotEmpty()
    }.getOrDefault(false)

    fun currentFirebaseUid(): String? {
        if (!isFirebaseConfigured()) return null
        return runCatching { FirebaseAuth.getInstance().currentUser?.uid }.getOrNull()
    }

    fun grantConsent(
        retentionMode: RetentionMode = getRetentionMode(),
        intervalSeconds: Int = getIntervalSeconds()
    ) {
        val now = System.currentTimeMillis()
        val safeInterval = intervalSeconds.coerceIn(30, 3600)
        prefs.edit()
            .putBoolean(KEY_ACCEPTED, true)
            .putLong(KEY_ACCEPTED_AT_MS, now)
            .remove(KEY_REVOKED_AT_MS)
            .putString(KEY_RETENTION, retentionMode.wireValue)
            .putInt(KEY_INTERVAL_SECONDS, safeInterval)
            .apply()
        syncConsentDocument(accepted = true, retentionMode = retentionMode)
    }

    fun revokeConsent() {
        val currentMode = getRetentionMode()
        val now = System.currentTimeMillis()
        prefs.edit()
            .putBoolean(KEY_ACCEPTED, false)
            .putLong(KEY_REVOKED_AT_MS, now)
            .apply()
        syncConsentDocument(accepted = false, retentionMode = currentMode)
    }

    private fun syncConsentDocument(accepted: Boolean, retentionMode: RetentionMode) {
        val uid = currentFirebaseUid() ?: return
        runCatching {
            val payload = mapOf(
                "uid" to uid,
                "accepted" to accepted,
                "retentionMode" to retentionMode.wireValue,
                "purpose" to "Personal lost-device recovery (explicit foreground consent)",
                "updatedAt" to FieldValue.serverTimestamp()
            )
            FirebaseFirestore.getInstance()
                .collection("users").document(uid)
                .collection("consent").document("status")
                .set(payload, SetOptions.merge())
        }
    }

    private companion object {
        const val KEY_ACCEPTED = "consent_accepted"
        const val KEY_ACCEPTED_AT_MS = "consent_accepted_at_ms"
        const val KEY_REVOKED_AT_MS = "consent_revoked_at_ms"
        const val KEY_RETENTION = "retention_mode"
        const val KEY_INTERVAL_SECONDS = "interval_seconds"
    }
}
