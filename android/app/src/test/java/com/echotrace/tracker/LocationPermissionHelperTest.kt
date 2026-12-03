package com.echotrace.tracker

import com.google.android.gms.location.Granularity
import com.google.android.gms.location.Priority
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocationPermissionHelperTest {

    @Test
    fun evaluatesPreciseCoarseAndDeniedAccessLevels() {
        assertEquals(
            LocationAccessLevel.PRECISE_GRANTED,
            LocationPermissionHelper.evaluateAccessLevel(fineGranted = true, coarseGranted = true)
        )
        assertEquals(
            LocationAccessLevel.PRECISE_GRANTED,
            LocationPermissionHelper.evaluateAccessLevel(fineGranted = true, coarseGranted = false)
        )
        assertEquals(
            LocationAccessLevel.COARSE_ONLY,
            LocationPermissionHelper.evaluateAccessLevel(fineGranted = false, coarseGranted = true)
        )
        assertEquals(
            LocationAccessLevel.DENIED,
            LocationPermissionHelper.evaluateAccessLevel(fineGranted = false, coarseGranted = false)
        )
    }

    @Test
    fun resolvesPromptOutcomesForDenialAndPermanentDenial() {
        val granted = LocationPermissionHelper.resolvePromptOutcome(
            fineGranted = true,
            coarseGranted = true,
            notificationsGranted = true,
            shouldShowFineRationale = false,
            hasPromptedBefore = true
        )
        assertTrue(granted.hasPreciseLocation)
        assertTrue(granted.hasAnyLocation)
        assertFalse(granted.permanentlyDenied)
        assertNull(granted.denialMessage)

        val coarseOnly = LocationPermissionHelper.resolvePromptOutcome(
            fineGranted = false,
            coarseGranted = true,
            notificationsGranted = true,
            shouldShowFineRationale = true,
            hasPromptedBefore = true
        )
        assertEquals(LocationAccessLevel.COARSE_ONLY, coarseOnly.accessLevel)
        assertTrue(coarseOnly.hasAnyLocation)
        assertFalse(coarseOnly.hasPreciseLocation)
        assertFalse(coarseOnly.permanentlyDenied)
        assertNotNull(coarseOnly.denialMessage)

        val firstDenial = LocationPermissionHelper.resolvePromptOutcome(
            fineGranted = false,
            coarseGranted = false,
            notificationsGranted = false,
            shouldShowFineRationale = true,
            hasPromptedBefore = true
        )
        assertEquals(LocationAccessLevel.DENIED, firstDenial.accessLevel)
        assertFalse(firstDenial.hasAnyLocation)
        assertFalse(firstDenial.permanentlyDenied)
        assertTrue(firstDenial.denialMessage!!.contains("denied", ignoreCase = true))

        val permanentDenial = LocationPermissionHelper.resolvePromptOutcome(
            fineGranted = false,
            coarseGranted = false,
            notificationsGranted = false,
            shouldShowFineRationale = false,
            hasPromptedBefore = true
        )
        assertEquals(LocationAccessLevel.DENIED, permanentDenial.accessLevel)
        assertTrue(permanentDenial.permanentlyDenied)
        assertTrue(permanentDenial.denialMessage!!.contains("App Settings", ignoreCase = true))
    }

    @Test
    fun buildsHighAccuracyLocationAndCurrentRequests() {
        val normalInterval = LocationPermissionHelper.computeLocationIntervalMs(
            highFreq = false,
            intervalSeconds = 300
        )
        assertEquals(300_000L, normalInterval)

        val sosInterval = LocationPermissionHelper.computeLocationIntervalMs(
            highFreq = true,
            intervalSeconds = 300
        )
        assertEquals(30_000L, sosInterval)

        val req = LocationPermissionHelper.buildHighAccuracyLocationRequest(normalInterval)
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, req.priority)
        assertTrue(req.isWaitForAccurateLocation)
        assertEquals(300_000L, req.intervalMillis)
        assertEquals(150_000L, req.minUpdateIntervalMillis)
        assertEquals(Granularity.GRANULARITY_PERMISSION_LEVEL, req.granularity)

        val currentReq = LocationPermissionHelper.buildCurrentLocationRequest()
        assertEquals(Priority.PRIORITY_HIGH_ACCURACY, currentReq.priority)
        assertEquals(0L, currentReq.maxUpdateAgeMillis)
        assertEquals(Granularity.GRANULARITY_PERMISSION_LEVEL, currentReq.granularity)
    }

    @Test
    fun buildsBalancedLocationRequestsWhenHighAccuracyDisabled() {
        val interval = LocationPermissionHelper.computeLocationIntervalMs(
            highFreq = false,
            intervalSeconds = 300
        )
        val balancedReq = LocationPermissionHelper.buildLocationRequest(interval, highAccuracy = false)
        assertEquals(Priority.PRIORITY_BALANCED_POWER_ACCURACY, balancedReq.priority)
        assertFalse(balancedReq.isWaitForAccurateLocation)
        assertEquals(300_000L, balancedReq.intervalMillis)

        val balancedCurrentReq = LocationPermissionHelper.buildCurrentLocationRequest(highAccuracy = false)
        assertEquals(Priority.PRIORITY_BALANCED_POWER_ACCURACY, balancedCurrentReq.priority)
        assertEquals(LocationPermissionHelper.BALANCED_FIX_MAX_AGE_MS, balancedCurrentReq.maxUpdateAgeMillis)

        assertNull(
            LocationPermissionHelper.buildDenialMessage(
                accessLevel = LocationAccessLevel.COARSE_ONLY,
                permanentlyDenied = false,
                highAccuracyEnabled = false
            )
        )
        assertNotNull(
            LocationPermissionHelper.buildDenialMessage(
                accessLevel = LocationAccessLevel.DENIED,
                permanentlyDenied = false,
                highAccuracyEnabled = false
            )
        )
    }
}
