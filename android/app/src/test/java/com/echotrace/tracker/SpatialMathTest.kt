package com.echotrace.tracker

import com.echotrace.tracker.util.SpatialMath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpatialMathTest {

    @Test
    fun destinationPointAndHaversineRoundTrip() {
        val lat1 = 17.44418
        val lng1 = 78.37692
        val (lat2, lng2) = SpatialMath.destinationPoint(lat1, lng1, 55.0, 500.0)
        val dist = SpatialMath.haversineMeters(lat1, lng1, lat2, lng2)
        assertTrue("Expected ~500m, got $dist", kotlin.math.abs(dist - 500.0) < 2.0)

        val bearing = SpatialMath.initialBearingDeg(lat1, lng1, lat2, lng2)
        assertTrue("Expected ~55 deg, got $bearing", kotlin.math.abs(bearing - 55.0) < 1.0)
        assertEquals("NE", SpatialMath.compassLabel(bearing))
    }

    @Test
    fun alphaBetaSmootherRejectsTeleportSpikes() {
        val t0 = 1_700_000_000_000L
        val pts = listOf(
            Triple(17.4420, 78.3740, t0),
            Triple(17.4425, 78.3746, t0 + 60_000L),
            // Impossible 50km jump in 5 seconds (> 120 m/s) should be ignored
            Triple(17.9500, 78.9500, t0 + 65_000L),
            Triple(17.4430, 78.3752, t0 + 120_000L)
        )
        val state = SpatialMath.smoothTrailAlphaBeta(pts)
        assertNotNull(state)
        assertEquals(3, state!!.acceptedSamples)
        assertTrue("Smoothed speed should stay pedestrian/urban", state.speedMps < 10.0)
    }
}
