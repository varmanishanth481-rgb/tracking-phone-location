package com.echotrace.tracker

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.echotrace.tracker.data.EchoTracePreferences

/**
 * Resumes foreground recovery tracking on device reboot ONLY if explicit consent
 * and auto-start-on-boot are enabled by the owner.
 */
class BootRestoreReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val consentManager = ConsentManager(context)
        val prefs = EchoTracePreferences(context)
        if (!consentManager.hasExplicitConsent() || !prefs.autoStartOnBoot) return
        if (!LocationPermissionHelper.hasAnyLocationPermission(context)) return

        val serviceIntent = Intent(context, LocationTrackerService::class.java).apply {
            action = LocationTrackerService.ACTION_START_TRACKING
        }
        runCatching {
            ContextCompat.startForegroundService(context, serviceIntent)
        }
    }
}
