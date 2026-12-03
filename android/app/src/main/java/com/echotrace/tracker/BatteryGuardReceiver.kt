package com.echotrace.tracker

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/**
 * Fires a single high-accuracy Last-Gasp SOS location capture when Android enters low battery,
 * provided the device owner has already granted explicit tracking consent.
 */
class BatteryGuardReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BATTERY_LOW) return

        val consentManager = ConsentManager(context)
        if (!consentManager.hasExplicitConsent()) return
        if (!LocationPermissionHelper.hasAnyLocationPermission(context)) return

        val sosIntent = Intent(context, LocationTrackerService::class.java).apply {
            action = LocationTrackerService.ACTION_LAST_GASP_SOS
        }
        runCatching {
            ContextCompat.startForegroundService(context, sosIntent)
        }
    }
}
