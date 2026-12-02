package com.echotrace.tracker

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

enum class RetentionMode(val wireValue: String) {
    CURRENT_ONLY("current_only"),
    TRAIL_24H("trail_24h")
}

/**
 * Enforces explicit, revocable user consent prior to starting foreground location tracking.
 */
@Singleton
class ConsentManager @Inject constructor(
    @ApplicationContext context: Context
) {
    private val prefs = context.getSharedPreferences("echotrace_consent_prefs", Context.MODE_PRIVATE)

    fun hasExplicitConsent(): Boolean = prefs.getBoolean(KEY_ACCEPTED, false)

    fun getRetentionMode(): RetentionMode {
        val raw = prefs.getString(KEY_RETENTION, RetentionMode.TRAIL_24H.wireValue)
        return if (raw == RetentionMode.CURRENT_ONLY.wireValue) {
            RetentionMode.CURRENT_ONLY
        } else {
            RetentionMode.TRAIL_24H
        }
    }

    fun getAcceptedTimestampMs(): Long = prefs.getLong(KEY_ACCEPTED_AT_MS, 0L)

    fun grantConsent(retentionMode: RetentionMode = RetentionMode.TRAIL_24H) {
        val now = System.currentTimeMillis()
        prefs.edit()
            .putBoolean(KEY_ACCEPTED, true)
            .putLong(KEY_ACCEPTED_AT_MS, now)
            .putString(KEY_RETENTION, retentionMode.wireValue)
            .apply()
        syncConsentDocument(accepted = true, retentionMode = retentionMode)
    }

    fun revokeConsent() {
        val currentMode = getRetentionMode()
        prefs.edit()
            .putBoolean(KEY_ACCEPTED, false)
            .apply()
        syncConsentDocument(accepted = false, retentionMode = currentMode)
    }

    private fun syncConsentDocument(accepted: Boolean, retentionMode: RetentionMode) {
        val uid = FirebaseAuth.getInstance().currentUser?.uid ?: return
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

    private companion object {
        const val KEY_ACCEPTED = "consent_accepted"
        const val KEY_ACCEPTED_AT_MS = "consent_accepted_at_ms"
        const val KEY_RETENTION = "retention_mode"
    }
}
