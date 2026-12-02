package com.echotrace.tracker.util

import kotlin.math.PI
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Spatial geometry & dead-reckoning helpers mirroring server/geo.mjs & server/intelligence.mjs.
 */
object SpatialMath {
    private const val EARTH_RADIUS_M = 6_371_000.0
    private const val DEG_TO_RAD = PI / 180.0
    private const val RAD_TO_DEG = 180.0 / PI

    fun haversineMeters(lat1: Double, lng1: Double, lat2: Double, lng2: Double): Double {
        val phi1 = lat1 * DEG_TO_RAD
        val phi2 = lat2 * DEG_TO_RAD
        val dPhi = (lat2 - lat1) * DEG_TO_RAD
        val dLambda = (lng2 - lng1) * DEG_TO_RAD

        val a = sin(dPhi / 2) * sin(dPhi / 2) +
            cos(phi1) * cos(phi2) * sin(dLambda / 2) * sin(dLambda / 2)
        val c = 2.0 * atan2(sqrt(a), sqrt(max(0.0, 1.0 - a)))
        return EARTH_RADIUS_M * c
    }

    fun initialBearingDeg(lat1: Double, lng1: Double, lat2: Double, lng2: Double): Double {
        val phi1 = lat1 * DEG_TO_RAD
        val phi2 = lat2 * DEG_TO_RAD
        val dLambda = (lng2 - lng1) * DEG_TO_RAD

        val y = sin(dLambda) * cos(phi2)
        val x = cos(phi1) * sin(phi2) - sin(phi1) * cos(phi2) * cos(dLambda)
        val deg = atan2(y, x) * RAD_TO_DEG
        return ((deg % 360.0) + 360.0) % 360.0
    }

    fun destinationPoint(lat: Double, lng: Double, bearingDeg: Double, distanceMeters: Double): Pair<Double, Double> {
        val delta = distanceMeters / EARTH_RADIUS_M
        val theta = bearingDeg * DEG_TO_RAD
        val phi1 = lat * DEG_TO_RAD
        val lambda1 = lng * DEG_TO_RAD

        val sinPhi2 = sin(phi1) * cos(delta) + cos(phi1) * sin(delta) * cos(theta)
        val phi2 = asin(max(-1.0, min(1.0, sinPhi2)))
        val y = sin(theta) * sin(delta) * cos(phi1)
        val x = cos(delta) - sin(phi1) * sin(phi2)
        val lambda2 = lambda1 + atan2(y, x)

        val normLng = (((lambda2 * RAD_TO_DEG) + 540.0) % 360.0) - 180.0
        val outLat = ((phi2 * RAD_TO_DEG) * 1_000_000.0).roundToInt() / 1_000_000.0
        val outLng = (normLng * 1_000_000.0).roundToInt() / 1_000_000.0
        return outLat to outLng
    }

    fun compassLabel(bearingDeg: Double?): String {
        if (bearingDeg == null || !bearingDeg.isFinite()) return "Unknown"
        val dirs = arrayOf("N", "NE", "E", "SE", "S", "SW", "W", "NW")
        val idx = ((((bearingDeg % 360.0) + 360.0) % 360.0) / 45.0).roundToInt() % 8
        return dirs[idx]
    }

    data class AlphaBetaState(
        val smoothedLat: Double,
        val smoothedLng: Double,
        val speedMps: Double,
        val headingDeg: Double?,
        val acceptedSamples: Int
    )

    /**
     * 2D Alpha-Beta filter in a local ENU tangent plane that rejects implausible GPS teleports (> 120 m/s).
     */
    fun smoothTrailAlphaBeta(points: List<Triple<Double, Double, Long>>): AlphaBetaState? {
        if (points.isEmpty()) return null
        val (lat0, lng0, t0) = points.first()
        val cosLat0 = cos(lat0 * DEG_TO_RAD)

        fun toXY(lat: Double, lng: Double): Pair<Double, Double> {
            val x = (lng - lng0) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat0
            val y = (lat - lat0) * DEG_TO_RAD * EARTH_RADIUS_M
            return x to y
        }

        var (px, py) = toXY(lat0, lng0)
        var vx = 0.0
        var vy = 0.0
        var prevMs = t0
        var accepted = 1

        val alpha = 0.65
        val beta = 0.25

        for (i in 1 until points.size) {
            val (lat, lng, tMs) = points[i]
            val dtSec = (tMs - prevMs) / 1000.0
            if (!dtSec.isFinite() || dtSec <= 0.5) continue

            val (mx, my) = toXY(lat, lng)
            val stepSpeed = hypot(mx - px, my - py) / dtSec
            if (stepSpeed > 120.0) {
                prevMs = tMs
                continue
            }

            val predX = px + vx * dtSec
            val predY = py + vy * dtSec
            val rx = mx - predX
            val ry = my - predY

            px = predX + alpha * rx
            py = predY + alpha * ry
            vx += (beta * rx) / dtSec
            vy += (beta * ry) / dtSec
            prevMs = tMs
            accepted += 1
        }

        val smoothedLat = lat0 + (py / EARTH_RADIUS_M) * RAD_TO_DEG
        val smoothedLng = lng0 + (px / (EARTH_RADIUS_M * cosLat0)) * RAD_TO_DEG
        val speed = hypot(vx, vy)
        val heading = if (speed >= 0.35) {
            val deg = atan2(vx, vy) * RAD_TO_DEG
            ((deg % 360.0) + 360.0) % 360.0
        } else {
            null
        }

        return AlphaBetaState(
            smoothedLat = (smoothedLat * 1_000_000.0).roundToInt() / 1_000_000.0,
            smoothedLng = (smoothedLng * 1_000_000.0).roundToInt() / 1_000_000.0,
            speedMps = (speed * 100.0).roundToInt() / 100.0,
            headingDeg = heading?.let { (it * 10.0).roundToInt() / 10.0 },
            acceptedSamples = accepted
        )
    }
}
