package com.echotrace.tracker

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.Granularity
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.Priority

enum class LocationAccessLevel {
    PRECISE_GRANTED,
    COARSE_ONLY,
    DENIED
}

data class LocationPermissionUiState(
    val accessLevel: LocationAccessLevel = LocationAccessLevel.DENIED,
    val notificationsGranted: Boolean = true,
    val permanentlyDenied: Boolean = false,
    val denialMessage: String? = null
) {
    val hasAnyLocation: Boolean
        get() = accessLevel != LocationAccessLevel.DENIED

    val hasPreciseLocation: Boolean
        get() = accessLevel == LocationAccessLevel.PRECISE_GRANTED
}

object LocationPermissionHelper {
    const val HIGH_ACCURACY_PRIORITY = Priority.PRIORITY_HIGH_ACCURACY
    const val BALANCED_ACCURACY_PRIORITY = Priority.PRIORITY_BALANCED_POWER_ACCURACY
    const val MIN_UPDATE_INTERVAL_MS = 15_000L
    const val SOS_INTERVAL_MS = 30_000L
    const val SINGLE_FIX_MAX_AGE_MS = 0L
    const val BALANCED_FIX_MAX_AGE_MS = 60_000L
    const val SINGLE_FIX_DURATION_MS = 15_000L

    fun evaluateAccessLevel(fineGranted: Boolean, coarseGranted: Boolean): LocationAccessLevel {
        return when {
            fineGranted -> LocationAccessLevel.PRECISE_GRANTED
            coarseGranted -> LocationAccessLevel.COARSE_ONLY
            else -> LocationAccessLevel.DENIED
        }
    }

    fun buildDenialMessage(
        accessLevel: LocationAccessLevel,
        permanentlyDenied: Boolean,
        highAccuracyEnabled: Boolean = true
    ): String? {
        return when (accessLevel) {
            LocationAccessLevel.PRECISE_GRANTED -> null
            LocationAccessLevel.COARSE_ONLY -> {
                if (!highAccuracyEnabled) {
                    null
                } else if (permanentlyDenied) {
                    "Only Approximate location is allowed. Open App Settings and enable Precise location for high-accuracy GPS recovery."
                } else {
                    "Only Approximate location is granted. Enable Precise location so EchoTrace can acquire high-accuracy GPS fixes."
                }
            }
            LocationAccessLevel.DENIED -> {
                if (permanentlyDenied) {
                    "Location permission was permanently denied. Open App Settings → Permissions → Location and allow Precise access."
                } else {
                    "Location permission denied. Grant Precise Location access to share GPS recovery updates."
                }
            }
        }
    }

    fun resolvePromptOutcome(
        fineGranted: Boolean,
        coarseGranted: Boolean,
        notificationsGranted: Boolean,
        shouldShowFineRationale: Boolean,
        hasPromptedBefore: Boolean,
        highAccuracyEnabled: Boolean = true
    ): LocationPermissionUiState {
        val level = evaluateAccessLevel(fineGranted, coarseGranted)
        val permanentlyDenied = level != LocationAccessLevel.PRECISE_GRANTED &&
            hasPromptedBefore &&
            !shouldShowFineRationale
        return LocationPermissionUiState(
            accessLevel = level,
            notificationsGranted = notificationsGranted,
            permanentlyDenied = permanentlyDenied,
            denialMessage = buildDenialMessage(level, permanentlyDenied, highAccuracyEnabled)
        )
    }

    fun computeLocationIntervalMs(highFreq: Boolean, intervalSeconds: Int): Long {
        return if (highFreq) {
            SOS_INTERVAL_MS
        } else {
            intervalSeconds.toLong().coerceAtLeast(30L) * 1000L
        }
    }

    fun buildLocationRequest(intervalMs: Long, highAccuracy: Boolean = true): LocationRequest {
        val safeInterval = intervalMs.coerceAtLeast(MIN_UPDATE_INTERVAL_MS)
        val minUpdateInterval = (safeInterval / 2L).coerceAtLeast(MIN_UPDATE_INTERVAL_MS)
        val priority = if (highAccuracy) HIGH_ACCURACY_PRIORITY else BALANCED_ACCURACY_PRIORITY
        return LocationRequest.Builder(priority, safeInterval)
            .setMinUpdateIntervalMillis(minUpdateInterval)
            .setGranularity(Granularity.GRANULARITY_PERMISSION_LEVEL)
            .setWaitForAccurateLocation(highAccuracy)
            .build()
    }

    fun buildHighAccuracyLocationRequest(intervalMs: Long): LocationRequest {
        return buildLocationRequest(intervalMs, highAccuracy = true)
    }

    fun buildCurrentLocationRequest(highAccuracy: Boolean = true): CurrentLocationRequest {
        val priority = if (highAccuracy) HIGH_ACCURACY_PRIORITY else BALANCED_ACCURACY_PRIORITY
        val maxAge = if (highAccuracy) SINGLE_FIX_MAX_AGE_MS else BALANCED_FIX_MAX_AGE_MS
        return CurrentLocationRequest.Builder()
            .setPriority(priority)
            .setGranularity(Granularity.GRANULARITY_PERMISSION_LEVEL)
            .setMaxUpdateAgeMillis(maxAge)
            .setDurationMillis(SINGLE_FIX_DURATION_MS)
            .build()
    }

    fun hasFineLocationPermission(context: Context): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun hasCoarseLocationPermission(context: Context): Boolean {
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_COARSE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun checkAccessLevel(context: Context): LocationAccessLevel {
        return evaluateAccessLevel(
            fineGranted = hasFineLocationPermission(context),
            coarseGranted = hasCoarseLocationPermission(context)
        )
    }

    fun hasAnyLocationPermission(context: Context): Boolean {
        return checkAccessLevel(context) != LocationAccessLevel.DENIED
    }

    fun isNotificationsGranted(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun checkCurrentUiState(
        context: Context,
        previousPermanentlyDenied: Boolean = false,
        highAccuracyEnabled: Boolean = true
    ): LocationPermissionUiState {
        val level = checkAccessLevel(context)
        val permanentlyDenied = if (level == LocationAccessLevel.PRECISE_GRANTED) {
            false
        } else {
            previousPermanentlyDenied
        }
        return LocationPermissionUiState(
            accessLevel = level,
            notificationsGranted = isNotificationsGranted(context),
            permanentlyDenied = permanentlyDenied,
            denialMessage = buildDenialMessage(level, permanentlyDenied, highAccuracyEnabled)
        )
    }
}
